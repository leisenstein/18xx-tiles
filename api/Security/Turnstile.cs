using System.Text.Json.Serialization;

namespace Tiles18xx.Api.Security;

// Cloudflare Turnstile: the free "are you a person?" check on the forms that send email (register, resend confirmation, forgot password),
// docs/SECURITY.md section 5. The website shows Cloudflare's widget, which hands it a one-time token; the website sends the token in the
// X-Turnstile-Token header, and AuthEmailGuard asks Cloudflare whether it is good before the request goes on.
//
// Settings (off until both keys are set):
//   Turnstile:SiteKey    public; the website reads it from GET /api/site/settings
//   Turnstile:SecretKey  secret (user-secrets in development; Turnstile__SecretKey on Railway)
// Cloudflare's test keys, for trying it locally (https://developers.cloudflare.com/turnstile/troubleshooting/testing/):
//   always passes: site key 1x00000000000000000000AA, secret 1x0000000000000000000000000000000AA
//   always fails:  site key 2x00000000000000000000AB, secret 2x0000000000000000000000000000000AA
public sealed class TurnstileSettings
{
    public const string TokenHeader = "X-Turnstile-Token";

    public string? SiteKey { get; init; }
    public string? SecretKey { get; init; }
    public string VerifyUrl { get; init; } = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

    public bool Enabled => SiteKey is not null && SecretKey is not null;

    public static TurnstileSettings From(IConfiguration configuration) => new()
    {
        SiteKey = Blank(configuration["Turnstile:SiteKey"]),
        SecretKey = Blank(configuration["Turnstile:SecretKey"]),
        // Only for tests: a local stand-in for Cloudflare. Leave unset otherwise.
        VerifyUrl = Blank(configuration["Turnstile:VerifyUrl"]) ?? "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    };

    private static string? Blank(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();
}

public enum TurnstileResult
{
    Passed,
    Failed,
    Unreachable, // Cloudflare could not be asked; the request is let through (and logged), so an outage at Cloudflare does not lock people out
}

public sealed class TurnstileVerifier(HttpClient http, TurnstileSettings settings, ILogger<TurnstileVerifier> logger)
{
    // Failures in the last hour, to email-worthy-log a bot at the forms (CoolBox's signin.bots): an error after this many in an hour.
    private const int FailuresBeforeAlert = 20;
    private static readonly Queue<DateTime> RecentFailures = new();
    private static DateTime lastAlert = DateTime.MinValue;

    public async Task<TurnstileResult> VerifyAsync(string? token, string? visitorAddress, string path)
    {
        if (string.IsNullOrWhiteSpace(token) || token.Length > 2048)
        {
            NoteFailure(path, visitorAddress, "no token");
            return TurnstileResult.Failed;
        }

        var form = new Dictionary<string, string> { ["secret"] = settings.SecretKey!, ["response"] = token };
        if (visitorAddress is not null)
        {
            form["remoteip"] = visitorAddress;
        }

        try
        {
            using var response = await http.PostAsync(settings.VerifyUrl, new FormUrlEncodedContent(form));
            if (!response.IsSuccessStatusCode)
            {
                logger.LogWarning("Person check could not be verified: Cloudflare answered {Status}. Request to {Path} let through.", (int)response.StatusCode, path);
                return TurnstileResult.Unreachable;
            }
            var answer = await response.Content.ReadFromJsonAsync<SiteVerifyAnswer>();
            if (answer?.Success == true)
            {
                return TurnstileResult.Passed;
            }
            NoteFailure(path, visitorAddress, string.Join(", ", answer?.ErrorCodes ?? []));
            return TurnstileResult.Failed;
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or System.Text.Json.JsonException)
        {
            logger.LogWarning(ex, "Person check could not be verified: Cloudflare could not be reached. Request to {Path} let through.", path);
            return TurnstileResult.Unreachable;
        }
    }

    private void NoteFailure(string path, string? visitorAddress, string reason)
    {
        logger.LogWarning("Person check failed on {Path} from {Address}: {Reason}.", path, visitorAddress ?? "unknown", reason);
        lock (RecentFailures)
        {
            var now = DateTime.UtcNow;
            RecentFailures.Enqueue(now);
            while (RecentFailures.Count > 0 && now - RecentFailures.Peek() > TimeSpan.FromHours(1))
            {
                RecentFailures.Dequeue();
            }
            if (RecentFailures.Count >= FailuresBeforeAlert && now - lastAlert > TimeSpan.FromHours(1))
            {
                lastAlert = now;
                logger.LogError("{Count} failed person checks in the last hour: a bot is probably at the sign-up or password forms. " +
                    "Consider a Cloudflare WAF rule (docs/SECURITY.md section 1).", RecentFailures.Count);
            }
        }
    }

    private sealed class SiteVerifyAnswer
    {
        [JsonPropertyName("success")]
        public bool Success { get; init; }

        [JsonPropertyName("error-codes")]
        public string[]? ErrorCodes { get; init; }
    }
}
