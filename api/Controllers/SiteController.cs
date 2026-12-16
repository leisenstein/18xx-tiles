using Microsoft.AspNetCore.Mvc;
using Tiles18xx.Api.Security;

namespace Tiles18xx.Api.Controllers;

// GET /api/site/settings -> public settings the website needs before anyone signs in. Today only the Turnstile site key (null while the person
// check is off), which the register, forgot-password, and resend-confirmation forms use to show Cloudflare's widget. Nothing secret goes here.
[ApiController]
[Route("api/site")]
public sealed class SiteController(TurnstileSettings turnstile) : ControllerBase
{
    [HttpGet("settings")]
    public IActionResult Settings() => Ok(new { turnstileSiteKey = turnstile.Enabled ? turnstile.SiteKey : null });
}
