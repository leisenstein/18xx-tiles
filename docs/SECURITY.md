# Security and protection checklist

What should protect the public 18xx Tiles site, modeled on what CoolBox (coolbox3d.com) already runs. Each item says where the work is done:
**Dashboard** (a setting, no code), **Code** (a change in this repository), or **Habit** (something you keep doing).

Status as of 2026-12-16. The site runs on Railway (project `18xx-tiles`).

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

- [ ] **Origin secret header** (as CoolBox's `ORIGIN_SECRET`): a Cloudflare Transform Rule (Rules → Transform Rules → Modify Request Header) adds
      a header such as `X-Tiles-Origin: <long random value>` to every request. A small middleware in `Program.cs` refuses (403) any request without it,
      except `/api/health`. Setting: `Security:OriginSecret`, empty = off. Change the rule first, then the variable, when rotating it.
- [ ] **Remove the Railway-generated domain** (`*.up.railway.app`) from the service once the custom domain works, or rely on the origin secret.
- [ ] **Real visitor IP:** behind Cloudflare and Railway, `RemoteIpAddress` is a proxy's address, so every visitor shares one rate-limit bucket
      (the `auth` limit would lock out everyone at once). Read `CF-Connecting-IP` (which visitors cannot fake through Cloudflare, once the origin
      secret is on) and use it as the client address. `ASPNETCORE_FORWARDEDHEADERS_ENABLED=true` alone trusts `X-Forwarded-For`, which a visitor can
      fill with any value. Log the address with sign-in failures.

## 3. Robots and scrapers (Code)

- [ ] **Add `web/public/robots.txt`** (served as `/robots.txt`). Allow the public pages, disallow private ones, the same pattern as CoolBox's
      `ROBOTS_DISALLOWED`:
      ```
      User-agent: *
      Disallow: /api/
      Disallow: /admin
      Disallow: /account
      Disallow: /login
      Disallow: /register
      Disallow: /forgot-password
      Disallow: /reset-password
      Disallow: /submit
      Disallow: /dev/

      User-agent: GPTBot
      User-agent: ClaudeBot
      User-agent: CCBot
      User-agent: Bytespider
      Disallow: /
      ```
      robots.txt only stops polite bots; Cloudflare (section 1) stops the rest.
- [ ] **Rate limit the public read API** (`/api/tiles`, `/api/games`, `/api/history`): add a global per-IP limiter, for example 300 requests per
      minute (CoolBox uses 300 per minute per address or account, and logs `rate.limited` as an error). The current limits cover only sign-in and
      submissions, so a scraper can page through every tile as fast as it likes.
- [ ] **Log when a limit is hit**, with the IP, so you can see an attack and block it in Cloudflare.
- [ ] Optional: `X-Robots-Tag: noindex` on `/api/` responses.

## 4. Security headers (Code)

None are sent today. Add one small middleware (or set them in a Cloudflare Transform Rule → Modify Response Header):

- [ ] `X-Content-Type-Options: nosniff`
- [ ] `Referrer-Policy: strict-origin-when-cross-origin`
- [ ] `X-Frame-Options: DENY` and CSP `frame-ancestors 'none'` (stops the site being framed for clickjacking)
- [ ] `Permissions-Policy: camera=(), microphone=(), geolocation=()`
- [ ] **Content-Security-Policy.** Start as CoolBox did: enforce only `frame-ancestors 'none'; base-uri 'self'; object-src 'none'`, and send the full
      policy (`default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'`) as
      `Content-Security-Policy-Report-Only` for a while. Enforce it once nothing in the browser console complains (the PDF/PNG sticker downloads use
      `blob:` and the font is loaded with `fetch`, so check those pages).
- [ ] `Cache-Control: no-store` on `/api/account/*`, `/api/admin/*`, and other signed-in answers.
- [ ] Check the result at https://securityheaders.com and https://observatory.mozilla.org.

## 5. Signup, sign-in, and email abuse (Code + Dashboard)

- [ ] **Cloudflare Turnstile** (the free "I am human" check) on Register and Forgot password, and on Sign in after a failure, as CoolBox has on its
      sign-in form. Settings `Turnstile:SiteKey` / `Turnstile:SecretKey`; off until both are set; let the request through (and log it) if Cloudflare
      cannot be reached. Add both the bare and `www` hostnames to the widget.
- [ ] **Daily cap on outgoing email** (CoolBox: 50 sign-in links a day site-wide, 1 a minute and 5 an hour per address). Registration, resend
      confirmation, and forgot password each send email through Resend; a bot can burn the free allowance (100 a day) and get the domain flagged.
      Cap per address and site-wide, and log an error when the site-wide cap is reached.
- [ ] **Do not reveal whether an email has an account.** Check that register and forgot-password give the same answer either way (Identity's
      forgot-password already does).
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

- [ ] **Dependabot:** add `.github/dependabot.yml` (weekly updates for `npm` in `/web`, `nuget` in `/api`, `docker` at `/`, and
      `github-actions`), copying CoolBox's file, and turn on **Dependabot security updates** (Settings → Advanced Security).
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
2. Real visitor IP from `CF-Connecting-IP` and the origin secret (section 2). Do these together, right after step 1, or the sign-in rate limit is
   shared by everyone.
3. `robots.txt`, a global API rate limit, and security headers (sections 3 and 4).
4. Railway healthcheck, uptime monitor, usage alert, off-site backup (sections 8 and 9).
5. Dependabot, secret scanning, 2FA on all service accounts (sections 6 and 10).
6. Turnstile and the email cap (section 5), then admin 2FA.
