# Security and protection checklist

What should protect the public 18xx Tiles site, modeled on what CoolBox (coolbox3d.com) already runs. Each item says where the work is done:
**Dashboard** (a setting, no code), **Code** (a change in this repository), or **Habit** (something you keep doing).

Status as of 2026-12-16. Items marked [x] are done in code (on branch `ccr-8e625e56-irnke8` until merged). The site runs on Railway (project `18xx-tiles`).

## Already in place

| Protection | Where |
| --- | --- |
| Passwords hashed by ASP.NET Identity; 10+ characters with upper, lower, digit, symbol | `Program.cs` A4b |
| Email must be confirmed before signing in; one account per email | `Program.cs` A4b |
| Account lockout: 5 wrong passwords locks the account for 5 minutes | Identity default |
| Sign-in cookie: HttpOnly, Secure, SameSite=Strict (blocks cross-site request forgery) | `Program.cs` A4c |
| Roles re-checked every minute, so a disabled or demoted account loses access quickly | `Program.cs` A4c |
| Admins can disable accounts | `UsersController` |
| Rate limits: `/api/auth` 10 per minute per IP; change requests 30 per hour per user | `Program.cs` A5 |
| CORS off by default (no cross-site API calls) | `Program.cs` A6 |
| HSTS and HTTPS redirect outside development | `Program.cs` B2 |
| OpenAPI description served only in development | `Program.cs` B2 |
| Page size capped (tiles 200, history 100), so one request cannot pull everything | `Dtos/*QueryDto.cs` |
| Container runs as a normal user, not root | `Dockerfile` |
| Nightly database snapshots, kept only when data changed | `Data/Backups` |
| Admin documents served only to admins | `AdminController` |
| `robots.txt`: crawlers kept out of private pages and the API; AI training crawlers kept out entirely | `web/public/robots.txt` |
| General API rate limit: 300 `/api` calls per minute per address, refusals logged | `Program.cs` A5 |
| Origin lock and real visitor address, ready to turn on once Cloudflare is in front (off until set) | `Security/EdgeProtection.cs`, `Program.cs` A7 |
| Security headers on every answer; `/api` answers never cached or indexed; no `Server` header | `Security/EdgeProtection.cs` |
| Dependabot weekly updates (npm, NuGet, Docker) | `.github/dependabot.yml` |

## 1. Cloudflare in front of the site (Dashboard)

CoolBox's biggest protections come from Cloudflare, and they are all free. This is the first thing to do.

- [ ] **Put the domain on Cloudflare DNS** and turn on the proxy (orange cloud) for the site's records. Point the record at Railway's custom-domain
      target. This alone gives DDoS protection, hides Railway's address, and caches static files.
- [ ] **SSL/TLS mode: Full (strict).** Railway serves a valid certificate, so strict works. Never use Flexible (it sends traffic to Railway unencrypted
      and can cause redirect loops with `UseHttpsRedirection`).
- [ ] **Always Use HTTPS** and **Minimum TLS version 1.2** (SSL/TLS → Edge Certificates).
- [ ] **DDoS protection:** on automatically once proxied (HTTP DDoS attack protection managed ruleset). Leave it at the default sensitivity.
- [ ] **Bot Fight Mode** (Security → Bots): challenges known bad bots. CoolBox has had it on since 2026-11-14. 18xx Tiles has no webhooks from
      outside services, so there is nothing it can break here.
- [ ] **Block AI crawlers** (Security → Bots → "Block AI bots", and **AI Crawl Control**): refuses GPTBot, ClaudeBot, Bytespider, CCBot and similar.
- [ ] **Managed robots.txt** (optional): Cloudflare can add AI-crawler `Disallow` lines on top of our own robots.txt (see section 3).
- [ ] **Rate limiting rule** (Security → WAF → Rate limiting rules, free plan allows one): for example, more than 100 requests to `/api/` in 10
      seconds from one IP → block for 10 seconds. This stops scrapers before they reach Railway (and Railway's bill).
- [ ] **WAF custom rules** (free plan allows five). Suggested:
  - Block requests for paths the app never serves: `/wp-admin`, `/wp-login.php`, `/.env`, `/.git`, `/phpmyadmin`, `*.php`. These are scanners.
  - Managed Challenge for `/api/auth/register` and `/api/auth/forgotPassword` when the threat score is high, or from countries you never expect
    (only if signups ever get abused).
  - Optionally a Managed Challenge on `/admin` for everyone but your own country.
- [ ] **Security level / Browser Integrity Check:** leave on (defaults).
- [ ] **Email Address Obfuscation** (Scrape Shield): on, so addresses shown on pages are hidden from harvesting bots.
- [ ] **Hotlink Protection** (Scrape Shield): optional, stops other sites from embedding our images and costing us bandwidth.
- [ ] **Caching:** let Cloudflare cache `/assets/*` (Vite's hashed files) for a long time. Never cache `/api/*` (add a Cache Rule "bypass" for `/api/`
      so a signed-in answer is never served to someone else).
- [ ] **www redirect rule:** redirect `www.` to the bare domain (or the reverse) as CoolBox does.
- [ ] **DNSSEC:** on (DNS → Settings). Free, protects against DNS spoofing.
- [ ] **Registrar:** keep auto-renew on and registrar lock on, and turn on 2FA on the Cloudflare account.

## 2. Lock the server to Cloudflare (Code + Dashboard)

Once Cloudflare is in front, nothing should be able to reach Railway directly (the `*.up.railway.app` address would skip every rule above).

- [x] **Origin secret header** (as CoolBox's `ORIGIN_SECRET`), built in `Security/EdgeProtection.cs`, off until configured. To turn it on, once
      the site works through Cloudflare:
  1. Make a long random value (for example `openssl rand -hex 32`, or a password manager's generator) and keep it in your password manager.
  2. Cloudflare → Rules → Transform Rules → **Modify Request Header** → create a rule "Add 18xx Tiles origin header": all incoming requests,
     **Set static** header `X-Tiles-Origin` to the value. Deploy it.
  3. Railway → the service's Variables: add `Security__OriginSecret` = the same value. Railway restarts the server; its log says "Origin lock on".
  4. Check: the site still works at your domain, and the `*.up.railway.app` address answers "Forbidden" (except `/api/health`).

  To change the value, change the Cloudflare rule first, then the variable; the site refuses everyone in between. If everyone ever sees a bare
  "Forbidden", the two do not match: delete `Security__OriginSecret` to let everything in again.
- [ ] **Remove the Railway-generated domain** (`*.up.railway.app`) from the service once the custom domain works, or rely on the origin secret.
- [x] **Real visitor IP**, built in, off until configured. Today `ASPNETCORE_FORWARDEDHEADERS_ENABLED=true` gives the address that connected to
      Railway. Once Cloudflare is in front, that is a Cloudflare server, shared by many visitors, so they would share one rate-limit bucket (the
      sign-in limit of 10 a minute could lock out everyone at once). In the same step as the origin lock, add the Railway variable
      `Security__ClientIpHeader` = `CF-Connecting-IP`. Only Cloudflare sets that header, and with the origin lock on nobody can reach the server
      without going through Cloudflare, so it cannot be faked. Without the origin lock the server logs a warning.

## 3. Robots and scrapers (Code)

- [x] **`web/public/robots.txt`** (served as `/robots.txt`). Allow the public pages, disallow private ones, the same pattern as CoolBox's
      `ROBOTS_DISALLOWED`:
      AI training crawlers (GPTBot, ClaudeBot, CCBot, Google-Extended, Bytespider and others) are disallowed everywhere.
      robots.txt only stops polite bots; Cloudflare (section 1) stops the rest.
- [x] **Rate limit the whole API:** 300 `/api` calls per minute per address (`RateLimit:ApiPerMinute`, as CoolBox), on top of the sign-in and
      submission limits. `/api/health` is not counted.
- [x] **Log when a limit is hit**, with the address: "Rate limit reached: <address> on GET /api/...", at most once a minute per address. Block a
      repeat offender in Cloudflare (Security → WAF → Tools → IP Access Rules).
- [x] `X-Robots-Tag: noindex` on `/api/` responses.

## 4. Security headers (Code)

Sent on every answer by `UseSecurityHeaders` (`Security/EdgeProtection.cs`):

- [x] `X-Content-Type-Options: nosniff`
- [x] `Referrer-Policy: strict-origin-when-cross-origin`
- [x] `X-Frame-Options: DENY` and CSP `frame-ancestors 'none'` (stops the site being framed for clickjacking)
- [x] `Permissions-Policy: camera=(), microphone=(), geolocation=()`
- [x] **Content-Security-Policy**, as CoolBox did: enforced `frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'`; the
      full policy (`default-src 'self'`, scripts only from the site, styles from the site plus inline, images also `data:` and `blob:`) is sent as
      `Content-Security-Policy-Report-Only`. Checked in a browser on 2026-12-16 with no reports: the public pages, sign-in, account, every admin
      page (the hosting guide included), and the sticker SVG, PNG, and PDF downloads.
- [ ] **Enforce the full policy:** after a few weeks with nothing reported in the browser console, rename `Content-Security-Policy-Report-Only` to
      join `Content-Security-Policy` (`CspReportOnly` in `EdgeProtection.cs`). Not suitable if the website is ever served from another address than
      the API (`VITE_API_BASE_URL`): `connect-src` would then need that address.
- [x] `Cache-Control: no-store` on every `/api` answer, so a signed-in answer is never cached by a browser or by Cloudflare.
- [x] No `Server: Kestrel` header.
- [ ] Check the result at https://securityheaders.com and https://observatory.mozilla.org.

## 5. Signup, sign-in, and email abuse (Code + Dashboard)

- [x] **Cloudflare Turnstile** (the free "are you a person?" check), built in, off until both keys are set. It guards the three forms that send
      email: Register, Forgot password, and "Resend confirmation email" on Sign in (`Security/AuthEmailGuard.cs`, `Security/Turnstile.cs`, the
      website's `useHumanCheck`). Sign in itself is not checked: it sends no email and already has a rate limit and account lockout. If Cloudflare
      cannot be reached, the request is let through and logged. Each failure is logged; 20 in an hour logs an error ("a bot is probably at the
      sign-up or password forms"). To turn it on:
  1. Cloudflare dashboard → **Turnstile** → **Add widget**. Name it "18xx Tiles", add the hostnames (the bare domain and `www`), mode **Managed**.
  2. Copy the **site key** and **secret key** into Railway Variables as `Turnstile__SiteKey` and `Turnstile__SecretKey`. Railway restarts the
     server; its log says "Person check (Turnstile) on".
  3. Open Register: the check appears above the button, and the button stays disabled until it passes.

  To try it on your PC, use Cloudflare's test keys (always pass: site key `1x00000000000000000000AA`, secret
  `1x0000000000000000000000000000000AA`) in user-secrets. If the check shows "Unable to connect to website" or an error code, the hostname is
  missing from the widget's list. To turn it off, delete either variable.
- [x] **Cap on outgoing email** (`Security/EmailQuota.cs`), always on: per address 1 a minute and 5 an hour; the whole site
      `Email:DailyLimit` a day (default 80, leaving room in Resend's free 100 for admin password resets from the Users page). Counted per request,
      whether or not the account exists, so it never reveals who has one. The admin's address is never refused for the site-wide cap. Refusals
      are 429 with a message saying how long to wait; reaching the site-wide cap logs an error. Counts are kept in memory, so a restart clears them.
- [ ] **Do not reveal whether an email has an account.** Forgot password and resend confirmation already give the same answer either way.
      Register does not: Identity answers "already taken" for an existing address. Turnstile and the email cap make checking many addresses slow;
      fully closing it means answering "check your email" either way and emailing the owner instead.
- [ ] **Resend domain:** SPF, DKIM, and a DMARC record (`v=DMARC1; p=quarantine; rua=mailto:...`) for the sending domain.
- [ ] Optional: block disposable email domains on registration.

## 6. Admin accounts (Code + Habit)

- [ ] **Two-factor sign-in for admins.** Identity already supports authenticator apps (`/api/auth/manage/2fa`, `TwoFactorEnabled` column); add a
      page to set it up and require it for the Admin role.
- [ ] **Long unique admin password** in a password manager; remove `Admin__Password` from Railway variables after the first start (the seeder only
      needs it to create the account).
- [ ] **Log admin actions** (role changes, account disables, game edits, restores) with who did them. `History` covers tile and game changes;
      add user/role changes.
- [ ] **2FA on every service account:** GitHub, Railway, Cloudflare, Resend, the domain registrar, and the email inbox that can reset them.

## 7. Secrets and configuration (Habit)

- [ ] Secrets (Resend key, admin password, origin secret, Turnstile secret) only in Railway Variables or `dotnet user-secrets`; never in `.env` files
      in git, documents, chats, or commits.
- [ ] `Auth__SecureCookie=true` on Railway (the docker-compose default is false for home-network use).
- [ ] `ASPNETCORE_ENVIRONMENT=Production` on Railway (keeps OpenAPI off and HSTS on).
- [ ] The Data Protection keys (`/data/keys`) stay on the volume and in backups only; anyone with them can forge sign-in cookies.
- [ ] Log the settings in use at startup with secrets shown only as "set" or "not set" (CoolBox's `server.settings` event).

## 8. Backups and recovery (Dashboard + Habit)

- [ ] **Off-site copy.** Snapshots in `/data/backups` sit on the same Railway volume as the database, so they do not survive losing it. Download a
      backup regularly, or copy it nightly to Cloudflare R2 / Backblaze B2 (see the going-live guide).
- [ ] **Railway volume backups** (service → Volume → Backups): turn on the daily schedule if your plan offers it.
- [ ] **Practice a restore once** on a copy, following the runbook.
- [ ] Optional: a **maintenance mode** setting (as CoolBox's `MAINTENANCE_MODE`) to close the site to everyone but admins during a restore.

## 9. Monitoring (Dashboard)

- [ ] **Railway healthcheck path** set to `/api/health`, so a broken deploy never replaces a working one.
- [ ] **Uptime monitor** (UptimeRobot free plan, every 5 minutes) on `https://<domain>/api/health`, emailing you when it fails.
- [ ] **Railway usage alert** in billing settings, so a scraper or attack cannot quietly run up the bill.
- [ ] **Cloudflare notifications:** turn on alerts for DDoS attacks and for SSL/TLS certificate problems.
- [ ] Look at Cloudflare's Security → Events now and then for blocked traffic.

## 10. Code and dependencies (GitHub)

- [x] **Dependabot:** `.github/dependabot.yml`, weekly grouped updates for `npm` in `/web`, `nuget` in `/api`, and the Docker base images.
- [ ] Turn on **Dependabot security updates** on GitHub (Settings → Advanced Security → Enable beside "Dependabot security updates").
- [x] ASP.NET packages updated 10.0.12 → 10.0.16 on 2026-12-16 (10.0.12 of Identity.EntityFrameworkCore had a moderate advisory).
- [ ] **Secret scanning and push protection:** on (Settings → Advanced Security), so a committed key is caught.
- [ ] **Branch protection** on `main` if pushes there deploy: no force-push, no deletion.
- [ ] Keep the repository private, or make sure no history contains secrets before making it public.
- [ ] Run `dotnet list package --vulnerable` and `npm audit` before each release.
- [ ] Pin the Docker base images to a digest or check them monthly for updates.

## 11. Legal and contact (optional but good)

- [ ] `/.well-known/security.txt` with a contact address for anyone reporting a problem.
- [ ] A short privacy page: what is stored (email, hashed password, submissions), why, and how to delete an account.
- [ ] A way for users to delete their own account.

## Suggested order

1. Cloudflare in front (section 1), with Full (strict), Bot Fight Mode, AI-bot blocking, and the scanner-path WAF rule.
2. Turn on the origin lock and `CF-Connecting-IP` (section 2; the code is ready). Do both together, right after step 1, or the sign-in rate limit is
   shared by everyone.
3. ~~`robots.txt`, a global API rate limit, and security headers (sections 3 and 4).~~ Done in code; deploys when merged.
4. Railway healthcheck, uptime monitor, usage alert, off-site backup (sections 8 and 9).
5. Dependabot, secret scanning, 2FA on all service accounts (sections 6 and 10).
6. ~~Turnstile and the email cap (section 5)~~ Done in code; Turnstile needs its keys (section 5). Then admin 2FA.
