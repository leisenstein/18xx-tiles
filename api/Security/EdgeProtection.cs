using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace Tiles18xx.Api.Security;

// Protections that sit at the very front of the request pipeline (docs/SECURITY.md sections 2 and 4):
//   1. Origin lock: with Security:OriginSecret set, every request must carry that secret in a header that only Cloudflare adds (a Transform Rule),
//      so nobody can reach the server around Cloudflare (for example at its *.up.railway.app address). /api/health is exempt for Railway's check.
//   2. Real visitor address: behind Cloudflare, the connection comes from a Cloudflare server, so every visitor would share one rate-limit bucket.
//      With Security:ClientIpHeader set (CF-Connecting-IP), the address in that header is used instead. Only trustworthy with the origin lock on,
//      because a request that skips Cloudflare could fill the header with anything.
//   3. Security headers on every response.
public sealed class EdgeSettings
{
    public const string DefaultOriginHeader = "X-Tiles-Origin";

    public string? OriginSecret { get; init; }
    public string OriginHeader { get; init; } = DefaultOriginHeader;
    public string? ClientIpHeader { get; init; }

    public static EdgeSettings From(IConfiguration configuration) => new()
    {
        OriginSecret = Blank(configuration["Security:OriginSecret"]),
        OriginHeader = Blank(configuration["Security:OriginHeader"]) ?? DefaultOriginHeader,
        ClientIpHeader = Blank(configuration["Security:ClientIpHeader"]),
    };

    private static string? Blank(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();
}

public static class EdgeProtection
{
    // Enforced now: nothing may frame the site (clickjacking), no <base> or plugin tricks, forms post only here.
    public const string CspEnforced = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'";

    // The full policy, only reported (in the browser console) for now. Enforce it once the site runs a while with no reports, by moving it to
    // Content-Security-Policy. 'unsafe-inline' styles: React's style={...} attributes. blob: and data: images: the tile sticker previews and downloads.
    // challenges.cloudflare.com: the Turnstile person check's script and frame (Turnstile.cs).
    public const string CspReportOnly =
        "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
        "font-src 'self' data:; connect-src 'self'; frame-src https://challenges.cloudflare.com; worker-src 'self' blob:; " + CspEnforced;

    // Adds the origin lock and the visitor-address step. Call first in the pipeline, so refused requests do no other work.
    public static IApplicationBuilder UseOriginLock(this IApplicationBuilder app, EdgeSettings settings, ILogger logger)
    {
        if (settings.OriginSecret is null)
        {
            logger.LogInformation("Origin lock off (Security:OriginSecret is not set).");
        }
        else
        {
            logger.LogInformation("Origin lock on: requests without the {Header} header are refused, except /api/health.", settings.OriginHeader);
        }

        if (settings.ClientIpHeader is not null)
        {
            if (settings.OriginSecret is null)
            {
                logger.LogWarning(
                    "Security:ClientIpHeader is set without Security:OriginSecret: anyone who reaches the server directly can fake their address in {Header}.",
                    settings.ClientIpHeader);
            }
            else
            {
                logger.LogInformation("Visitor addresses are read from the {Header} header.", settings.ClientIpHeader);
            }
        }

        if (settings.OriginSecret is null && settings.ClientIpHeader is null)
        {
            return app;
        }

        var expected = settings.OriginSecret is null ? null : Encoding.UTF8.GetBytes(settings.OriginSecret);
        return app.Use(async (context, next) =>
        {
            if (expected is not null && !context.Request.Path.StartsWithSegments("/api/health"))
            {
                var sent = context.Request.Headers[settings.OriginHeader].ToString();
                // Compared in constant time, so the answer's timing does not give the secret away one character at a time.
                if (!CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(sent), expected))
                {
                    context.Response.StatusCode = StatusCodes.Status403Forbidden;
                    await context.Response.WriteAsync("Forbidden");
                    return;
                }
            }

            if (settings.ClientIpHeader is not null
                && IPAddress.TryParse(context.Request.Headers[settings.ClientIpHeader].ToString().Trim(), out var visitor))
            {
                context.Connection.RemoteIpAddress = visitor;
            }

            await next();
        });
    }

    // Security headers on every response (unless something already set one). /api answers are also never cached or indexed.
    public static IApplicationBuilder UseSecurityHeaders(this IApplicationBuilder app) => app.Use(async (context, next) =>
    {
        context.Response.OnStarting(() =>
        {
            var headers = context.Response.Headers;
            headers.TryAdd("X-Content-Type-Options", "nosniff");
            headers.TryAdd("X-Frame-Options", "DENY");
            headers.TryAdd("Referrer-Policy", "strict-origin-when-cross-origin");
            headers.TryAdd("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
            headers.TryAdd("Content-Security-Policy", CspEnforced);
            headers.TryAdd("Content-Security-Policy-Report-Only", CspReportOnly);
            if (context.Request.Path.StartsWithSegments("/api"))
            {
                headers.TryAdd("Cache-Control", "no-store");
                headers.TryAdd("X-Robots-Tag", "noindex");
            }
            return Task.CompletedTask;
        });
        await next();
    });

    // The visitor's address as a rate-limit key (after UseOriginLock has replaced it, when configured).
    public static string ClientKey(HttpContext context) => context.Connection.RemoteIpAddress?.ToString() ?? "unknown";

    // Logs a refused request at most once a minute per key, so a scraper sending thousands of requests does not flood the log.
    private static readonly ConcurrentDictionary<string, DateTime> LastLogged = new();

    public static void LogRateLimited(HttpContext context, string key)
    {
        var now = DateTime.UtcNow;
        if (LastLogged.TryGetValue(key, out var last) && now - last < TimeSpan.FromMinutes(1))
        {
            return;
        }
        if (LastLogged.Count > 10_000)
        {
            LastLogged.Clear(); // keep memory bounded if many addresses are refused
        }
        LastLogged[key] = now;
        context.RequestServices.GetRequiredService<ILoggerFactory>().CreateLogger("Tiles18xx.Api.RateLimit")
            .LogWarning("Rate limit reached: {Key} on {Method} {Path} (429). Further refusals for this address are not logged for a minute.",
                key, context.Request.Method, context.Request.Path);
    }
}
