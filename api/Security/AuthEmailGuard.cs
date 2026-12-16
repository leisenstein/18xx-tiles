using Microsoft.AspNetCore.Identity.Data;

namespace Tiles18xx.Api.Security;

// Runs in front of Identity's endpoints under /api/auth (Program.cs B2) and guards the three that send email: register, resendConfirmationEmail,
// and forgotPassword. Other /api/auth endpoints (login, confirmEmail, resetPassword, ...) pass straight through.
//   1. The person check (Turnstile), when it is on: refused with 400 and a message for the form if it fails.
//   2. The email limits (EmailQuota): refused with 429 and a message saying how long to wait.
// The person check comes first, so a bot's requests never use up the email allowance.
public sealed class AuthEmailGuard(TurnstileSettings turnstile, TurnstileVerifier verifier, EmailQuota quota) : IEndpointFilter
{
    public const string HumanCheckKey = "humanCheck";

    public async ValueTask<object?> InvokeAsync(EndpointFilterInvocationContext context, EndpointFilterDelegate next)
    {
        var email = context.Arguments.Select(EmailOf).FirstOrDefault(e => e is not null);
        if (email is null)
        {
            return await next(context); // not an endpoint that sends email
        }

        var http = context.HttpContext;
        if (turnstile.Enabled)
        {
            var token = http.Request.Headers[TurnstileSettings.TokenHeader].ToString();
            var result = await verifier.VerifyAsync(token, http.Connection.RemoteIpAddress?.ToString(), http.Request.Path);
            if (result == TurnstileResult.Failed)
            {
                return Results.ValidationProblem(
                    new Dictionary<string, string[]> { [HumanCheckKey] = ["The \"are you a person\" check did not pass. Complete it and try again."] },
                    detail: "HumanCheckFailed");
            }
        }

        var message = quota.TryReserve(email) switch
        {
            EmailQuota.Result.AddressPerMinute => "An email was just sent to this address. Wait a minute before asking for another.",
            EmailQuota.Result.AddressPerHour => "Too many emails were sent to this address in the last hour. Wait an hour and try again.",
            EmailQuota.Result.SiteDaily => "The site has sent its emails for today. Try again tomorrow.",
            _ => null,
        };
        if (message is not null)
        {
            return Results.Problem(detail: message, statusCode: StatusCodes.Status429TooManyRequests, title: "Too many emails");
        }

        return await next(context);
    }

    private static string? EmailOf(object? argument) => argument switch
    {
        RegisterRequest r => r.Email,
        ResendConfirmationEmailRequest r => r.Email,
        ForgotPasswordRequest r => r.Email,
        _ => null,
    };
}
