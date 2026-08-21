/**
 * hercules-uptime-monitor
 *
 * Cron-driven (every minute) uptime checks for the 3 Hercules locales, with
 * SEPARATE monitors for the Astro frontend and the WordPress backend of each.
 * Alerts by email (Brevo) on DOWN / RECOVERED, reminder every REMINDER_MINUTES
 * while anything stays down. State lives in one KV key, written only on change
 * (plus a 5-min heartbeat so /status stays fresh).
 *
 * KV is eventually consistent (~60s), so in rare cases a duplicate DOWN email
 * is possible; downSince in the subject makes duplicates self-identifying.
 * If that ever becomes annoying, the upgrade path is a Durable Object.
 */

export interface Env {
  STATE_KV: KVNamespace;
  BREVO_API_KEY: string;
  TEST_TOKEN?: string;
  ALERT_EMAILS: string;
  SENDER_EMAIL: string;
  SENDER_NAME: string;
  DOWN_THRESHOLD: string;
  REMINDER_MINUTES: string;
}

type MonitorKind = 'astro' | 'wp';

interface Monitor {
  id: string;
  name: string;
  url: string;
  kind: MonitorKind;
}

// URLs match src/config/sites.ts of the daily health check. Kept flat so a
// fallback (e.g. *.pages.dev) is a one-line swap.
const MONITORS: Monitor[] = [
  { id: 'uk-astro', name: 'UK Astro frontend', url: 'https://hercules-merchandise.co.uk/', kind: 'astro' },
  { id: 'uk-wp', name: 'UK WordPress', url: 'https://hercules-merchandise.co.uk/wp-json/hercules/v1/session', kind: 'wp' },
  { id: 'de-astro', name: 'DE Astro frontend', url: 'https://hercules-merchandise.de/', kind: 'astro' },
  { id: 'de-wp', name: 'DE WordPress', url: 'https://hercules-merchandise.de/wp-json/hercules/v1/session', kind: 'wp' },
  { id: 'fr-astro', name: 'FR Astro frontend', url: 'https://hercules-merchandising.fr/', kind: 'astro' },
  { id: 'fr-wp', name: 'FR WordPress', url: 'https://hercules-merchandising.fr/wp-json/hercules/v1/session', kind: 'wp' },
];

// Same UA prefix as the daily health check — already tolerated by the WAF/MalCare.
const USER_AGENT = 'HerculesHealthCheck/1.0 (uptime-monitor)';
const PROBE_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 2_000;
const HEARTBEAT_MS = 5 * 60_000;
const STATE_KEY = 'state';
const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';

type MonitorStatus = 'up' | 'down' | 'blocked';

interface MonitorState {
  status: MonitorStatus;
  consecutiveFails: number;
  hardStreak: number; // consecutive non-firewall failures
  blockedStreak: number; // consecutive firewall-403/challenge results
  firstFailAt?: number;
  downSince?: number;
  notifiedDownAt?: number;
  blockedSince?: number;
  notifiedBlockedAt?: number;
  pendingRecovery?: { downSince: number; recoveredAt: number };
  lastError?: string;
  lastCheckedAt?: number;
}

interface State {
  monitors: Record<string, MonitorState>;
  lastReminderAt?: number;
  lastTickAt?: number;
  lastHeartbeatWriteAt?: number;
  simulate?: Record<string, number>; // monitor id -> fail until (ms epoch)
}

interface ProbeResult {
  ok: boolean;
  blocked: boolean;
  error?: string;
}

// Signature list ported verbatim from health-check src/checks/helpers.ts —
// a 403 with these markers means the CHECKER got firewalled, not that
// customers are down.
function isFirewallBlock(body: string): boolean {
  const lower = body.toLowerCase();
  return lower.includes('blocked because of malicious')
    || lower.includes('security plugin')
    || lower.includes('firewall')
    || lower.includes('malware scanner')
    || lower.includes('reference id:');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function probeOnce(m: Monitor): Promise<ProbeResult> {
  const sep = m.url.includes('?') ? '&' : '?';
  try {
    const res = await fetch(`${m.url}${sep}hc=${Date.now()}`, {
      headers: { 'User-Agent': USER_AGENT, 'Cache-Control': 'no-cache' },
      redirect: 'follow',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const body = await res.text();
    if (res.status === 403 && (isFirewallBlock(body) || res.headers.get('cf-mitigated') === 'challenge')) {
      return { ok: false, blocked: true, error: 'HTTP 403 — checker blocked by firewall/challenge' };
    }
    if (m.kind === 'astro') {
      if (res.status !== 200) return { ok: false, blocked: false, error: `HTTP ${res.status}` };
      if (!body.includes('</html>')) return { ok: false, blocked: false, error: 'HTTP 200 but incomplete HTML' };
      return { ok: true, blocked: false };
    }
    // wp: expect the session JSON shape the daily check validates (availability.ts 1.4)
    if (res.status !== 200) return { ok: false, blocked: false, error: `HTTP ${res.status}` };
    try {
      const json = JSON.parse(body);
      const valid = json && typeof json.logged_in !== 'undefined' && json.cart;
      return valid
        ? { ok: true, blocked: false }
        : { ok: false, blocked: false, error: 'HTTP 200 but invalid session JSON structure' };
    } catch {
      return { ok: false, blocked: false, error: 'HTTP 200 but response is not JSON' };
    }
  } catch (e: any) {
    const msg = e?.name === 'TimeoutError' ? `timeout (${PROBE_TIMEOUT_MS / 1000}s)` : String(e?.message ?? e);
    return { ok: false, blocked: false, error: msg };
  }
}

async function probe(m: Monitor): Promise<ProbeResult> {
  const first = await probeOnce(m);
  if (first.ok) return first;
  await sleep(RETRY_DELAY_MS);
  return probeOnce(m);
}

function fmtUTC(ts: number): string {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function fmtDur(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function recipients(env: Env): { email: string }[] {
  return env.ALERT_EMAILS.split(',').map((e) => ({ email: e.trim() })).filter((r) => r.email);
}

async function sendBrevo(env: Env, subject: string, htmlContent: string, textContent: string): Promise<boolean> {
  if (!env.BREVO_API_KEY) {
    console.error('BREVO_API_KEY not set — cannot send alert');
    return false;
  }
  try {
    const res = await fetch(BREVO_API_URL, {
      method: 'POST',
      headers: { accept: 'application/json', 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({
        sender: { name: env.SENDER_NAME, email: env.SENDER_EMAIL },
        to: recipients(env),
        subject,
        htmlContent,
        textContent,
      }),
    });
    if (!res.ok) {
      console.error(`Brevo API error: ${res.status} - ${await res.text()}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error('Brevo send error:', e);
    return false;
  }
}

function initialMonitorState(): MonitorState {
  return { status: 'up', consecutiveFails: 0, hardStreak: 0, blockedStreak: 0 };
}

async function runTick(env: Env): Promise<void> {
  const now = Date.now();
  const threshold = parseInt(env.DOWN_THRESHOLD, 10) || 3;
  const reminderMs = (parseInt(env.REMINDER_MINUTES, 10) || 30) * 60_000;

  const state: State = (await env.STATE_KV.get(STATE_KEY, 'json')) ?? { monitors: {} };
  state.monitors ??= {};
  let changed = false;

  // Drop expired simulations
  if (state.simulate) {
    for (const [id, until] of Object.entries(state.simulate)) {
      if (until <= now) {
        delete state.simulate[id];
        changed = true;
      }
    }
    if (Object.keys(state.simulate).length === 0) delete state.simulate;
  }

  const results = await Promise.all(
    MONITORS.map((m) => {
      const failUntil = state.simulate?.[m.id];
      if (failUntil && failUntil > now) {
        return Promise.resolve<ProbeResult>({ ok: false, blocked: false, error: 'simulated outage (test)' });
      }
      return probe(m);
    })
  );

  const newDown: Monitor[] = [];
  const newBlocked: Monitor[] = [];
  const recovered: { m: Monitor; downSince: number; recoveredAt: number }[] = [];
  const blockCleared: Monitor[] = [];

  MONITORS.forEach((m, i) => {
    const r = results[i];
    const ms = state.monitors[m.id] ?? initialMonitorState();
    state.monitors[m.id] = ms;
    ms.lastCheckedAt = now;

    if (r.ok) {
      if (ms.status === 'down') {
        ms.pendingRecovery = { downSince: ms.downSince ?? ms.firstFailAt ?? now, recoveredAt: now };
        changed = true;
      } else if (ms.status === 'blocked') {
        blockCleared.push(m);
        changed = true;
      }
      if (ms.consecutiveFails > 0 || ms.lastError) changed = true;
      ms.status = 'up';
      ms.consecutiveFails = 0;
      ms.hardStreak = 0;
      ms.blockedStreak = 0;
      delete ms.firstFailAt;
      delete ms.downSince;
      delete ms.notifiedDownAt;
      delete ms.blockedSince;
      delete ms.notifiedBlockedAt;
      delete ms.lastError;
    } else {
      changed = true;
      ms.consecutiveFails += 1;
      if (ms.consecutiveFails === 1) ms.firstFailAt = now;
      if (r.blocked) {
        ms.blockedStreak += 1;
        ms.hardStreak = 0;
      } else {
        ms.hardStreak += 1;
        ms.blockedStreak = 0;
      }
      ms.lastError = r.error;

      // A sustained run of real failures is an outage — even if the monitor was
      // previously classed as firewall-blocked. Firewall 403s never downgrade
      // an existing outage.
      if (ms.status !== 'down' && ms.hardStreak >= threshold) {
        ms.status = 'down';
        ms.downSince = ms.firstFailAt ?? now;
        delete ms.notifiedDownAt;
      } else if (ms.status === 'up' && ms.blockedStreak >= threshold) {
        ms.status = 'blocked';
        ms.blockedSince = ms.firstFailAt ?? now;
        delete ms.notifiedBlockedAt;
      }
    }

    if (ms.status === 'down' && !ms.notifiedDownAt) newDown.push(m);
    if (ms.status === 'blocked' && !ms.notifiedBlockedAt) newBlocked.push(m);
    if (ms.pendingRecovery) recovered.push({ m, ...ms.pendingRecovery });
  });

  const stillDown = MONITORS.filter((m) => state.monitors[m.id]?.status === 'down');
  const allDownNotified = stillDown.every((m) => state.monitors[m.id].notifiedDownAt);
  const reminderDue =
    stillDown.length > 0 && allDownNotified && now - (state.lastReminderAt ?? 0) >= reminderMs && newDown.length === 0;

  if (newDown.length || newBlocked.length || recovered.length || reminderDue) {
    const { subject, html, text } = buildEmail(state, { now, newDown, newBlocked, recovered, blockCleared, stillDown, reminderDue });
    const sent = await sendBrevo(env, subject, html, text);
    if (sent) {
      changed = true;
      for (const m of newDown) state.monitors[m.id].notifiedDownAt = now;
      for (const m of newBlocked) state.monitors[m.id].notifiedBlockedAt = now;
      for (const { m } of recovered) delete state.monitors[m.id].pendingRecovery;
      if (newDown.length || reminderDue) state.lastReminderAt = now;
    }
    // On a failed send: flags stay unset, so the email is retried next tick.
  }

  state.lastTickAt = now;
  if (changed || now - (state.lastHeartbeatWriteAt ?? 0) >= HEARTBEAT_MS) {
    state.lastHeartbeatWriteAt = now;
    await env.STATE_KV.put(STATE_KEY, JSON.stringify(state));
  }
}

interface EmailInput {
  now: number;
  newDown: Monitor[];
  newBlocked: Monitor[];
  recovered: { m: Monitor; downSince: number; recoveredAt: number }[];
  blockCleared: Monitor[];
  stillDown: Monitor[];
  reminderDue: boolean;
}

function buildEmail(state: State, input: EmailInput): { subject: string; html: string; text: string } {
  const { now, newDown, newBlocked, recovered, blockCleared, stillDown, reminderDue } = input;
  const lines: string[] = [];

  for (const m of newDown) {
    const ms = state.monitors[m.id];
    lines.push(`🔴 DOWN: ${m.name} — since ${fmtUTC(ms.downSince ?? now)} — last error: ${ms.lastError ?? 'unknown'} — ${m.url}`);
  }
  if (reminderDue) {
    for (const m of stillDown) {
      const ms = state.monitors[m.id];
      lines.push(`⏰ STILL DOWN: ${m.name} — for ${fmtDur(now - (ms.downSince ?? now))} (since ${fmtUTC(ms.downSince ?? now)}) — last error: ${ms.lastError ?? 'unknown'}`);
    }
  }
  for (const { m, downSince, recoveredAt } of recovered) {
    lines.push(`🟢 RECOVERED: ${m.name} — was down ${fmtDur(recoveredAt - downSince)} (since ${fmtUTC(downSince)})`);
  }
  for (const m of newBlocked) {
    const ms = state.monitors[m.id];
    lines.push(`🟠 CHECKER BLOCKED: ${m.name} — uptime checks are being firewalled (403), the site itself is probably fine. Verify manually, then allowlist the checker. Since ${fmtUTC(ms.blockedSince ?? now)}.`);
  }
  for (const m of blockCleared) {
    lines.push(`ℹ️ Firewall block on ${m.name} checks has cleared.`);
  }

  let subject: string;
  if (newDown.length) {
    const first = state.monitors[newDown[0].id];
    const extra = newDown.length > 1 ? ` (+${newDown.length - 1} more)` : '';
    subject = `[Hercules DOWN] ${newDown[0].name}${extra} — since ${fmtUTC(first.downSince ?? now)}`;
  } else if (reminderDue) {
    const first = state.monitors[stillDown[0].id];
    const extra = stillDown.length > 1 ? ` (+${stillDown.length - 1} more)` : '';
    subject = `[Hercules STILL DOWN] ${stillDown[0].name}${extra} — ${fmtDur(now - (first.downSince ?? now))} and counting`;
  } else if (recovered.length) {
    const extra = recovered.length > 1 ? ` (+${recovered.length - 1} more)` : '';
    subject = `[Hercules RECOVERED] ${recovered[0].m.name}${extra} — downtime ${fmtDur(recovered[0].recoveredAt - recovered[0].downSince)}`;
  } else {
    subject = `[Hercules WARN] uptime checks firewalled: ${newBlocked.map((m) => m.name).join(', ')}`;
  }

  const html =
    `<h2 style="font-family:sans-serif">Hercules uptime monitor</h2>` +
    `<ul style="font-family:sans-serif;line-height:1.6">` +
    lines.map((l) => `<li>${l}</li>`).join('') +
    `</ul>` +
    `<p style="font-family:sans-serif;color:#666">Checks run every minute from a Cloudflare Worker. ` +
    `Live state: https://hercules-uptime-monitor-production.gilles-86d.workers.dev/status</p>`;

  return { subject, html, text: lines.join('\n') };
}

export default {
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    if (event.cron !== '* * * * *') return;
    ctx.waitUntil(runTick(env));
  },

  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body, null, 2), { status, headers: { 'content-type': 'application/json' } });

    if (req.method === 'GET' && url.pathname === '/status') {
      const state: State = (await env.STATE_KV.get(STATE_KEY, 'json')) ?? { monitors: {} };
      return json({
        now: new Date().toISOString(),
        lastTickAt: state.lastTickAt ? new Date(state.lastTickAt).toISOString() : null,
        note: 'state persists on change + 5-min heartbeat, so lastTickAt can lag up to 5 minutes while all is quiet',
        monitors: MONITORS.map((m) => ({ id: m.id, name: m.name, url: m.url, ...(state.monitors[m.id] ?? initialMonitorState()) })),
        activeSimulations: state.simulate ?? {},
      });
    }

    const token = url.searchParams.get('token');
    const authorized = !!env.TEST_TOKEN && token === env.TEST_TOKEN;

    if (req.method === 'POST' && url.pathname === '/simulate') {
      if (!authorized) return json({ error: 'unauthorized' }, 403);
      const target = url.searchParams.get('monitor') ?? '';
      const minutes = Math.min(60, Math.max(1, parseInt(url.searchParams.get('minutes') ?? '5', 10) || 5));
      const ids = target === 'all' ? MONITORS.map((m) => m.id) : [target];
      if (!ids.every((id) => MONITORS.some((m) => m.id === id))) {
        return json({ error: `unknown monitor — use one of: all, ${MONITORS.map((m) => m.id).join(', ')}` }, 400);
      }
      const state: State = (await env.STATE_KV.get(STATE_KEY, 'json')) ?? { monitors: {} };
      state.simulate ??= {};
      const until = Date.now() + minutes * 60_000;
      for (const id of ids) state.simulate[id] = until;
      await env.STATE_KV.put(STATE_KEY, JSON.stringify(state));
      return json({ ok: true, simulating: ids, failUntil: new Date(until).toISOString() });
    }

    if (req.method === 'POST' && url.pathname === '/test-alert') {
      if (!authorized) return json({ error: 'unauthorized' }, 403);
      const sent = await sendBrevo(
        env,
        '[Hercules TEST] uptime monitor alert path check',
        '<p style="font-family:sans-serif">Test alert from hercules-uptime-monitor — the Brevo alert path works.</p>',
        'Test alert from hercules-uptime-monitor — the Brevo alert path works.'
      );
      return json({ ok: sent }, sent ? 200 : 502);
    }

    return json({ error: 'not found', endpoints: ['GET /status', 'POST /simulate?token=&monitor=&minutes=', 'POST /test-alert?token='] }, 404);
  },
};
