using System.Threading.RateLimiting;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Identity;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Tiles18xx.Api.Auth;
using Tiles18xx.Api.Data;
using Tiles18xx.Api.Data.Backups;
using Tiles18xx.Api.Data.Migrations;
using Tiles18xx.Api.Data.Repositories;
using Tiles18xx.Api.Data.Seeding;
using Tiles18xx.Api.Security;

// Program.cs runs once when the API starts. It has two halves:
//   Part A: register "services" (the building blocks the app can use) on builder.Services.
//   Part B: build the app, prepare the database, and set up the "pipeline" every web request passes through.

var builder = WebApplication.CreateBuilder(args);

// Hosts such as Railway, Render, and Fly.io tell the app which port to listen on through the PORT environment variable. Use it when it is set, unless
// an address was given explicitly (--urls or ASPNETCORE_URLS). Without PORT: the launch profile in development (https://localhost:7299), and port
// 8080 in the Docker image.
if (int.TryParse(Environment.GetEnvironmentVariable("PORT"), out var hostPort) && hostPort is > 0 and < 65536
    && string.IsNullOrEmpty(builder.Configuration["urls"]))
{
    builder.WebHost.UseUrls($"http://+:{hostPort}");
}

// Do not announce the web server's name and version ("Server: Kestrel") to scanners.
builder.WebHost.ConfigureKestrel(options => options.AddServerHeader = false);

// =====================================================================================================================
// Part A: services
// =====================================================================================================================

// ---- A1. Controllers ----
// API controllers live in the Controllers folder ([ApiController] classes). Validation error keys are camelCase ("game", not "Game") to match the JSON.
builder.Services.AddControllers().AddJsonOptions(options => options.JsonSerializerOptions.DictionaryKeyPolicy = System.Text.Json.JsonNamingPolicy.CamelCase);

// OpenAPI describes the API's endpoints (served at /openapi/v1.json in development). https://aka.ms/aspnet/openapi
builder.Services.AddOpenApi();

// ---- A2. Database location ----
// Read the connection string, fail with a clear error if it is missing, turn a relative path into a full path, and create the data folder. SQLite creates
// the database file itself, but not missing folders.
var tilesConnectionString = builder.Configuration.GetConnectionString("Tiles") ?? throw new InvalidOperationException("Connection string 'Tiles' is missing.");

var sqliteBuilder = new SqliteConnectionStringBuilder(tilesConnectionString);

if (string.IsNullOrWhiteSpace(sqliteBuilder.DataSource))
{
    throw new InvalidOperationException("Connection string 'Tiles' has no Data Source.");
}

if (!Path.IsPathRooted(sqliteBuilder.DataSource))
{
    sqliteBuilder.DataSource = Path.GetFullPath(Path.Combine(builder.Environment.ContentRootPath, sqliteBuilder.DataSource));
}

Directory.CreateDirectory(Path.GetDirectoryName(sqliteBuilder.DataSource)!);

// ---- A3. App data (games and tiles), read with Dapper ----
// Repositories are stateless, so one shared instance is fine.
builder.Services.AddSingleton(new SqliteConnectionFactory(sqliteBuilder.ToString()));
builder.Services.AddSingleton<GamesRepository>();
builder.Services.AddSingleton<TilesRepository>();
builder.Services.AddSingleton<ChangeRequestsRepository>();
builder.Services.AddSingleton<ImportRunsRepository>();
builder.Services.AddSingleton<HistoryRepository>();
builder.Services.AddSingleton<GameTilesRepository>();

// ---- A4. Accounts: ASP.NET Core Identity (Phase 3) ----
//
// How signing in works, in plain terms:
//   1. Register: the browser sends an email and password. Identity stores the user in the AspNetUsers table. The password is never stored, only a
//      one-way "hash" of it, so even the database cannot reveal it.
//   2. Confirm: Identity emails a one-time link. Until the user clicks it, they cannot sign in.
//   3. Sign in: the browser sends the email and password again. If they match, Identity creates a "ticket" (who the user is and which roles they have,
//      such as Admin) and puts it in an encrypted cookie.
//   4. Every later request: the browser sends the cookie back automatically. ASP.NET Core decrypts it and knows who is asking. [Authorize] on a
//      controller then allows or refuses the request.
//   5. Sign out: the cookie is deleted.
//
// The pieces below set this up. The endpoints are mapped in B2 (MapIdentityApi, plus AccountController for "who am I?" and sign-out).
// Sign-in, registration, and change requests are rate limited in A5.

// A4a. Where users and roles are stored: the AspNet* tables in the same SQLite file. Identity reads and writes them through EF Core (AuthDbContext),
//      separate from our Dapper code.
builder.Services.AddDbContext<AuthDbContext>(options => options.UseSqlite(sqliteBuilder.ToString()));

// A4b. Identity itself: users, password rules, and roles. AddIdentityApiEndpoints also prepares the ready-made register/login/confirm/reset endpoints.
builder.Services
    .AddIdentityApiEndpoints<IdentityUser>(options =>
    {
        options.SignIn.RequireConfirmedEmail = true; // step 2 above: must click the emailed link before signing in
        options.User.RequireUniqueEmail = true;      // one account per email address
        options.Password.RequiredLength = 10;        // plus Identity's defaults: upper, lower, digit, and symbol
    })
    .AddRoles<IdentityRole>()                       // roles such as "Admin" (stored in AspNetRoles / AspNetUserRoles)
    .AddEntityFrameworkStores<AuthDbContext>();      // store everything through A4a

// A4c. The sign-in cookie from step 3 above. Secure: only sent over HTTPS. SameSite=Strict: never sent when another website triggers the request, which
//      blocks "cross-site request forgery" (a malicious site acting as the signed-in user). The cookie is also HttpOnly by default, so JavaScript in the
//      page cannot read or steal it.
//      Auth:SecureCookie (default true) = always HTTPS-only. false = HTTPS-only when the request came over HTTPS, so signing in also works over plain
//      HTTP, for example Docker on a home network reached from a tablet at http://192.168.x.x:8080 (browsers drop HTTPS-only cookies sent over HTTP;
//      only localhost is exempt). Behind a host's HTTPS proxy with ASPNETCORE_FORWARDEDHEADERS_ENABLED the request counts as HTTPS, so the cookie is
//      still HTTPS-only there. Keep true on any public site.
var secureCookie = builder.Configuration.GetValue("Auth:SecureCookie", true);
builder.Services.ConfigureApplicationCookie(options =>
{
    options.Cookie.SecurePolicy = secureCookie ? CookieSecurePolicy.Always : CookieSecurePolicy.SameAsRequest;
    options.Cookie.SameSite = SameSiteMode.Strict;
});
// Re-check each signed-in cookie against the database every minute (Identity's default is 30): new roles take effect, and deleted or disabled
// accounts are signed out, within a minute of an admin's change on the Users page (UsersController).
builder.Services.Configure<SecurityStampValidatorOptions>(options => options.ValidationInterval = TimeSpan.FromMinutes(1));

// A4d. The keys that encrypt the cookie ("Data Protection"). If the keys were lost on every restart, every cookie would become unreadable and everyone
//      would be signed out. So they are saved to disk: data/keys in development, /data/keys in Docker (DESIGN.md section 11a). Keep this folder private.
var keysPath = builder.Configuration["DataProtection:KeysPath"] ?? "../data/keys";
if (!Path.IsPathRooted(keysPath))
{
    keysPath = Path.GetFullPath(Path.Combine(builder.Environment.ContentRootPath, keysPath));
}
builder.Services.AddDataProtection().PersistKeysToFileSystem(new DirectoryInfo(keysPath)).SetApplicationName("Tiles18xx");

// A4f. Nightly database snapshots, kept only when the data changed (Data/Backups; settings under Backup:, see BackupSettings and the runbook).
builder.Services.AddSingleton(BackupSettings.From(builder.Configuration, builder.Environment.ContentRootPath, keysPath));
builder.Services.AddHostedService<DatabaseBackupService>();

// A4e. Emails (confirmation link, password reset). Identity calls this "sender" whenever it needs to email someone (DESIGN.md open item 2).
//      With Email:ResendApiKey set, emails go out through Resend; Email:From must then be set too, or startup stops with a clear message.
//      Without a key (normal in development), they are written to the API log instead.
if (!string.IsNullOrWhiteSpace(builder.Configuration[ResendEmailSender.ApiKeySetting]))
{
    if (string.IsNullOrWhiteSpace(builder.Configuration[ResendEmailSender.FromSetting]))
    {
        throw new InvalidOperationException($"{ResendEmailSender.FromSetting} must be set when {ResendEmailSender.ApiKeySetting} is.");
    }
    builder.Services.AddHttpClient<IEmailSender<IdentityUser>, ResendEmailSender>(client => ResendEmailSender.Configure(client, builder.Configuration));
}
else
{
    builder.Services.AddSingleton<IEmailSender<IdentityUser>, LogEmailSender>();
}

// A4g. Guards on the forms that send email (register, resend confirmation, forgot password), applied to /api/auth in B2 (Security/AuthEmailGuard):
//      the Turnstile person check (Turnstile:SiteKey and Turnstile:SecretKey; off until both are set), then the email limits (Email:DailyLimit a day
//      for the whole site, default 80; 1 a minute and 5 an hour per address). docs/SECURITY.md section 5.
var turnstileSettings = TurnstileSettings.From(builder.Configuration);
builder.Services.AddSingleton(turnstileSettings);
builder.Services.AddHttpClient<TurnstileVerifier>(client => client.Timeout = TimeSpan.FromSeconds(10));
builder.Services.AddSingleton<EmailQuota>();
builder.Services.AddScoped<AuthEmailGuard>();

// ---- A5. Rate limiting ----
// Caps how often one visitor (one IP address) can call the sign-in and registration endpoints: 10 requests per minute, then "429 Too Many Requests"
// until the minute is up. Slows down password guessing and bulk fake signups. Identity's own lockout also locks an account for 5 minutes after 5 wrong
// passwords. The visitor's address: behind Railway's proxy, ASPNETCORE_FORWARDEDHEADERS_ENABLED; behind Cloudflare, Security:ClientIpHeader (A7).
//
// Every /api call (except /api/health) also counts toward a general limit, RateLimit:ApiPerMinute per address (default 300, 0 = off), so a scraper
// cannot page through the whole site as fast as it likes. Normal use stays far below it. The first refusal for an address each minute is logged.
var apiPerMinute = builder.Configuration.GetValue("RateLimit:ApiPerMinute", 300);
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.OnRejected = (context, _) =>
    {
        EdgeProtection.LogRateLimited(context.HttpContext, EdgeProtection.ClientKey(context.HttpContext));
        return ValueTask.CompletedTask;
    };

    options.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(context =>
        apiPerMinute > 0 && context.Request.Path.StartsWithSegments("/api") && !context.Request.Path.StartsWithSegments("/api/health")
            ? RateLimitPartition.GetFixedWindowLimiter(EdgeProtection.ClientKey(context),
                _ => new FixedWindowRateLimiterOptions { PermitLimit = apiPerMinute, Window = TimeSpan.FromMinutes(1) })
            : RateLimitPartition.GetNoLimiter("unlimited"));

    options.AddPolicy("auth", context => RateLimitPartition.GetFixedWindowLimiter(
        EdgeProtection.ClientKey(context),
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 10, Window = TimeSpan.FromMinutes(1) }));

    // Change requests (Phase 4): 30 per hour per signed-in user (DESIGN.md section 8), so one account cannot flood the review queue.
    options.AddPolicy("submissions", context => RateLimitPartition.GetFixedWindowLimiter(
        context.User.Identity?.Name ?? EdgeProtection.ClientKey(context),
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 30, Window = TimeSpan.FromHours(1) }));
});

// ---- A6. Cross-site requests (CORS), optional ----
// Only needed when the website is served from a different address than the API (VITE_API_BASE_URL in web/.env). List the website's address(es) in
// Cors:AllowedOrigins, comma-separated, for example "https://example.com" (Docker: Cors__AllowedOrigins). The browser then lets that site call the API
// with the sign-in cookie. The cookie is limited to the same site (SameSite=Strict), so the website and API must share a domain (example.com and
// api.example.com). Empty (the default, and the normal setup): no cross-site calls are allowed.
var corsOrigins = (builder.Configuration["Cors:AllowedOrigins"] ?? "")
    .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
    .Select(o => o.TrimEnd('/'))
    .ToArray();
if (corsOrigins.Length > 0)
{
    builder.Services.AddCors(options => options.AddDefaultPolicy(policy =>
        policy.WithOrigins(corsOrigins).AllowCredentials().AllowAnyHeader().AllowAnyMethod()));
}

// ---- A7. Cloudflare in front: origin lock and the visitor's real address (docs/SECURITY.md section 2) ----
// Security:OriginSecret: a long random value that a Cloudflare Transform Rule adds to every request in the Security:OriginHeader header (default
// X-Tiles-Origin). Requests without it are refused with 403, except /api/health. Empty (the default): off.
// Security:ClientIpHeader: CF-Connecting-IP behind Cloudflare, so rate limits see each visitor, not Cloudflare's servers. Empty (the default): off.
var edgeSettings = EdgeSettings.From(builder.Configuration);

// =====================================================================================================================
// Part B: build the app, prepare the database, and set up the request pipeline
// =====================================================================================================================

var app = builder.Build();

// ---- B1. Database: our tables (DbUp), initial data, then the Identity tables (EF Core) and the admin account ----
DatabaseMigrator.Upgrade(sqliteBuilder.ToString());
// Apply the seed files (Data/Seeding/SeedFiles) if their tobymao/18xx commit is new: everything into an empty database, otherwise only new games, tiles,
// links, and empty counts. Nothing edited in the app is overwritten. DESIGN.md section 6.4.
DataImporter.Run(app.Services.GetRequiredService<SqliteConnectionFactory>(), app.Logger);

// Create or update the AspNet* tables from the migrations in Auth/Migrations. Like DbUp, EF Core records which migrations already ran (in the
// __EFMigrationsHistory table), so each one runs only once. AuthDbContext is a "scoped" service (one per request), so borrow one in a temporary scope.
using (var scope = app.Services.CreateScope())
{
    scope.ServiceProvider.GetRequiredService<AuthDbContext>().Database.Migrate();
}

// Create the Admin role and the first admin account (from user-secrets or environment variables) if missing.
await AdminSeeder.SeedAsync(app.Services, app.Configuration, app.Logger);

app.Logger.LogInformation(turnstileSettings.Enabled
    ? "Person check (Turnstile) on for register, resend confirmation, and forgot password."
    : "Person check (Turnstile) off: Turnstile:SiteKey and Turnstile:SecretKey are not both set.");
app.Logger.LogInformation("Email limit: {Limit} a day for the whole site (Email:DailyLimit), 1 a minute and 5 an hour per address.",
    app.Services.GetRequiredService<EmailQuota>().DailyLimit);

// ---- B2. Pipeline: each request passes through these steps in order ----

// First: refuse requests that did not come through Cloudflare and use the visitor's real address (A7), then add security headers to every answer
// (X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy, Content-Security-Policy; /api answers are never cached or indexed).
app.UseOriginLock(edgeSettings, app.Logger);
app.UseSecurityHeaders();

// OpenAPI document, in development only.
if (app.Environment.IsDevelopment())
{
    app.MapOpenApi();
}

// HSTS tells browsers to use HTTPS for this site from now on, even if a user types http://. Not in development, because it would stick to "localhost" in
// your browser.
if (!app.Environment.IsDevelopment())
{
    app.UseHsts();
}

app.UseHttpsRedirection();

// Serve the built React app (index.html, JavaScript, CSS) from the wwwroot folder.
app.UseDefaultFiles();
app.UseStaticFiles();

// Find which endpoint the request is for, then (only if Cors:AllowedOrigins is set) answer cross-site checks, then read the sign-in cookie and check
// [Authorize]. ASP.NET Core would add routing and the sign-in steps by itself, but CORS has to sit between them, so the order is written out here.
app.UseRouting();
if (corsOrigins.Length > 0)
{
    app.UseCors();
}
app.UseAuthentication();
app.UseAuthorization();

// Rate limiting (A5). Must come before the endpoints it protects.
app.UseRateLimiter();

// Routes from all controllers (GamesController, HealthController, AccountController, AdminController, ...).
app.MapControllers();

// Built-in Identity endpoints under /api/auth: register, login, confirmEmail, resendConfirmationEmail, forgotPassword, resetPassword, and manage/info.
// Login with ?useCookies=true sets the sign-in cookie (step 3 in A4). All of them use the "auth" rate limit from A5.
// AuthEmailGuard (A4g) runs before the ones that send email: the person check, then the email limits.
var authGroup = app.MapGroup("/api/auth");
authGroup.AddEndpointFilter<AuthEmailGuard>();
authGroup.MapIdentityApi<IdentityUser>().RequireRateLimiting("auth");

// If an /api address does not exist, return "404 Not Found".
app.MapFallback("/api/{**rest}", () => Results.NotFound());

// Any other unknown address loads the React app, so pages like /tiles/42 work on refresh.
app.MapFallbackToFile("index.html");

app.Run();
