# Incident report — 2026-09-29 — Cloudflare 521s, and a chronic 5xx rate behind them

> Public repo: infrastructure addresses, panel URLs, zone ids, IP lists and the affected user's
> details are deliberately **not** in this file. The full internal version lives outside version
> control at `~/dev/hercules/incident-521-cloudflare-bans-20260929.md`.

**Reported:** a colleague working from Asia could not save changes in WordPress admin on the UK site,
and could not send a quote from the Missive CRM. Both failed with Cloudflare's
"Web server is down — Error 521". Other users, and the same site from Europe, were unaffected.

**Status:** root cause fixed the same day. A larger, pre-existing problem was found during the
investigation and is still open (§4).

---

## 1. Root cause

The origin's **fail2ban was banning Cloudflare's own egress addresses**.

The sites are behind Cloudflare and the origin does not restore the real client IP
(no `mod_remoteip` / nginx `real_ip`), so Apache records **Cloudflare** as the client of every
request. A backdoor scanner had been probing all week — `/em.php`, `/hp.php`, `/wso.php`,
`/shell.php`, `/this_is_a_new_hello_world.php`, `wp_filemanager.php` and similar. MalCare blocked
each probe correctly with a 403, but each of those 403s was attributed to a **Cloudflare** address,
and the `recidive` jail (week-long bans) then banned them server-wide.

Cloudflare allocates egress addresses by region, so the result looked geographic: colos serving
Asia were largely blocked while European ones mostly were not.

**Evidence:** at the time of the report, **77 of the 193 banned addresses belonged to Cloudflare**,
nearly all under `recidive` — including the exact ranges the affected user's requests arrived
through.

### Why it looked intermittent
Cloudflare served her page views **from cache**, so browsing worked. Only requests that must reach
the origin — saving a post, submitting a quote — failed. In one 2.5-hour window her traffic showed
170 POSTs returning 521 with no origin response, alongside 519 cached GETs that returned 200
without touching the origin at all.

### Ruled out
- **MalCare** — 3,568 requests from that user since Sep 15, **0 blocked**; geo-blocking off; malware
  scan clean.
- **The user's network / MTU** — disproved by edge analytics: her POSTs reached Cloudflare.
- **An origin outage at that moment** — no 5xx in Apache, no ModSecurity denials, no PHP fatals, no
  worker-pool exhaustion, load 2.0, web server up for a week.
- `POST /wp-load.php?<random>` and a 64-hex-named `.php` at web root — these are **MalCare/BlogVault's
  own backup agent**, not an intrusion.

---

## 2. Fix applied — firewall

Cloudflare's published IP ranges (15 IPv4 + 7 IPv6, from `cloudflare.com/ips-v4` and `/ips-v6`) were
added to the server firewall's **trusted list**, which is the configuration Cloudflare documents for
origins behind its proxy. Adding them **automatically cleared the existing bans**: the ban list went
from 193 to 118 entries with **no Cloudflare addresses remaining**. The 118 genuine attacker entries
were left in place.

Operational notes for next time:
- Each trusted-entry save takes roughly 20 seconds, because the panel rewrites and reloads every
  jail. A batch must be run as a background sequence, not awaited one call at a time.
- One IPv6 range reports success but does not persist in the list — cosmetic, unrelated to our
  traffic, worth a retry.

---

## 3. Fix applied — Cloudflare WAF rule (all four zones)

To stop the scanner at the edge so the origin never emits those 403s, and the firewall gets nothing
to act on, a custom rule named **"Block PHP shell probes (2026-09-29)"** (action: Block) was added to
the UK, FR, DE and NL zones:

```
(ends_with(lower(http.request.uri.path), ".php")
 and not starts_with(http.request.uri.path, "/wp-admin/")
 and not starts_with(http.request.uri.path, "/wp-includes/")
 and not starts_with(http.request.uri.path, "/wp-content/")
 and not lower(http.request.uri.path) in {"/index.php" "/wp-login.php" "/wp-cron.php" "/wp-load.php"
   "/wp-signup.php" "/wp-activate.php" "/wp-comments-post.php" "/wp-trackback.php"
   "/wp-links-opml.php" "/wp-mail.php"}
 and not http.user_agent contains "BlogVault")
or (lower(http.request.uri.path) contains "/hellopress/")
or (ends_with(lower(http.request.uri.path), "/wp-content/plugins/index.php"))
```

Design notes:
- No regex, so it works on the Free plan.
- The allow-list is taken from a day of real access logs: `admin-ajax.php`, `wp-load.php`,
  `index.php`, `load-scripts.php`, `load-styles.php`, `post.php`, `wp-login.php`, `wp-cron.php`,
  `async-upload.php`.
- The `BlogVault` user-agent exemption is required: MalCare's backup agent requests a randomly named
  `.php` file at web root, which the rule would otherwise block.
- UK and FR already had a `skip` rule for `admin-ajax.php` POSTs. Both were preserved and this rule
  was appended after them. DE and NL had no custom-rules entrypoint; one was created holding this
  rule only.
- `/xmlrpc.php` alone accounted for 408 of the UK origin's 930 daily 403s, all now absorbed at the
  edge.

Rollback: delete the rule in each zone under WAF → Custom rules.

---

## 4. Verification

| Check | Result |
|---|---|
| POST from a previously blocked colo | 404 from WordPress (reaches origin) instead of 521 |
| UK 521s, 35 min after the fix | **zero** |
| DE 521s | stopped within minutes |
| `/em.php`, `/xmlrpc.php`, `wp_filemanager.php` — all 4 zones | **403 from Cloudflare** |
| `/wp-login.php` / `/index.php` — all 4 zones | 200 / 301 |
| MalCare random-hex `.php` without its user-agent / with it | 403 / **404** (reaches origin) |
| `POST /wp-load.php` as BlogVault | 200 |
| Storefronts UK / FR / DE / NL-staging | 200 in 0.81 / 0.74 / 0.68 / 0.35 s |

---

## 5. Still open

### 5a. Chronic 504s — the bigger problem (needs server-level access)
While tracing the 521s, edge analytics showed roughly **one request in ten failing, every day, for
the whole 8-day retention window**:

| Zone | 2026-09-29 (00:00–15:00 UTC) | rate | 8-day range |
|---|---|---|---|
| FR | 13,540 of 123,005 | **11.0 %** | 10.3–14.2 % |
| UK | 10,301 of 107,591 | **9.6 %** | 7.8–14.1 % |
| DE | 2,743 of 62,495 | 4.4 % | 0.7–5.7 % |
| NL | 109 of 5,150 | 2.1 % | — |

With the 521 portion now fixed, the remainder is **504** — the origin accepting the connection and
not answering in time — concentrated on European colos and ordinary page loads. It is not a traffic
problem: the machine has 24 GB RAM with roughly 19.8 GB free, 6 cores, load 2.0. The causes are
configuration:

- every PHP-FPM pool runs `pm = ondemand` with **`pm.max_children = 10`** and a 10-second idle
  timeout, so workers are killed constantly and nearly every request pays a cold start
- **opcache runs on stock defaults** — every directive in the PHP 8.4 opcache ini is commented out —
  against roughly 72,000 PHP files across the vhosts

Proposed: raise opcache (memory 512 MB, interned strings 32 MB, accelerated files 50,000,
revalidate 60 s) and move the live pools to `pm = dynamic` with warm spares — FR 30, UK 25, DE 15
children, which is about 15 GB worst case against 19.8 GB free. Requires one PHP-FPM restart,
ideally outside the 10–11 CET peak. Target afterwards: under 0.5 % 5xx.

### 5b. Restore real client IPs (needs server-level access)
Add `set_real_ip_from` for the Cloudflare ranges plus `real_ip_header CF-Connecting-IP` (and Apache
`mod_remoteip`). Until this is done, the origin cannot distinguish visitors from the proxy, which is
what caused this incident in the first place; the WAF rule in §3 covers the gap at the edge
meanwhile. This is the change that makes §2 correct rather than merely effective.

### 5c. Smaller items
- A secondary domain answers with an invalid origin certificate on most of its (low) traffic —
  either issue a certificate or terminate the domain at the edge with a redirect.
- A separate set of scanner rules drafted on 2026-09-27 was never applied; worth adding next to §3.
- A UK mu-plugin logs a `preg_match()` "No ending delimiter" warning on every admin REST request.

---

## 6. Re-checking this

Query the Cloudflare GraphQL analytics API for `httpRequestsAdaptiveGroups` filtered on
`edgeResponseStatus_geq: 500`, grouped by `coloCode`, `edgeResponseStatus`,
`originResponseStatus` and `clientRequestHTTPMethodName`; add a `clientIP` filter to trace a single
user. `originResponseStatus: 0` means the origin never answered, which is the signature of both
failure modes described here. Note that an analytics-scoped API token is required — the Workers/Pages
token used by CI does not carry that permission.
