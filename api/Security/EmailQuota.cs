namespace Tiles18xx.Api.Security;

// Caps how many emails visitors can make the site send (docs/SECURITY.md section 5), so a bot cannot burn through Resend's allowance (the free plan
// sends 100 a day) or get the sending domain flagged as spam. Counted per request to the forms that send email (register, resend confirmation,
// forgot password), whether or not an account exists, so the limits never reveal who has an account.
//
//   Per address: 1 a minute and 5 an hour.
//   Whole site:  Email:DailyLimit a day (default 80, leaving room in Resend's 100 for an admin's password resets from the Users page).
//                The admin's own address (Admin:Email) is never refused for the site-wide limit, so the admin can always reset their password.
//
// Kept in memory: a restart starts the counts again, which is fine for limits this short.
public sealed class EmailQuota(IConfiguration configuration, ILogger<EmailQuota> logger)
{
    public const int DefaultDailyLimit = 80;
    private const int PerAddressPerMinute = 1;
    private const int PerAddressPerHour = 5;

    private readonly int dailyLimit = configuration.GetValue("Email:DailyLimit", DefaultDailyLimit);
    private readonly string? adminEmail = Normalize(configuration["Admin:Email"]);
    private readonly object gate = new();
    private readonly Queue<DateTime> siteRequests = new();                       // the last 24 hours, whole site
    private readonly Dictionary<string, Queue<DateTime>> addressRequests = new(); // the last hour, per address
    private DateTime lastSiteAlert = DateTime.MinValue;

    public enum Result
    {
        Allowed,
        AddressPerMinute,
        AddressPerHour,
        SiteDaily,
    }

    public int DailyLimit => dailyLimit;

    // Checks the limits for one more email to this address and, when allowed, counts it.
    public Result TryReserve(string email)
    {
        var address = Normalize(email) ?? "";
        var now = DateTime.UtcNow;
        lock (gate)
        {
            while (siteRequests.Count > 0 && now - siteRequests.Peek() > TimeSpan.FromDays(1))
            {
                siteRequests.Dequeue();
            }
            if (addressRequests.Count > 5_000)
            {
                PruneAddresses(now);
            }

            var mine = addressRequests.TryGetValue(address, out var queue) ? queue : addressRequests[address] = new Queue<DateTime>();
            while (mine.Count > 0 && now - mine.Peek() > TimeSpan.FromHours(1))
            {
                mine.Dequeue();
            }

            if (mine.Count(t => now - t < TimeSpan.FromMinutes(1)) >= PerAddressPerMinute)
            {
                logger.LogWarning("Email limit: {Email} already had an email in the last minute; refused.", address);
                return Result.AddressPerMinute;
            }
            if (mine.Count >= PerAddressPerHour)
            {
                logger.LogWarning("Email limit: {Email} already had {Count} emails in the last hour; refused.", address, mine.Count);
                return Result.AddressPerHour;
            }
            if (dailyLimit > 0 && siteRequests.Count >= dailyLimit && address != adminEmail)
            {
                if (now - lastSiteAlert > TimeSpan.FromHours(1))
                {
                    lastSiteAlert = now;
                    logger.LogError("Email limit: the site reached {Limit} emails in 24 hours (Email:DailyLimit). Everyone but the admin is refused " +
                        "until older requests age out. Many at once usually means a bot at the sign-up or password forms.", dailyLimit);
                }
                return Result.SiteDaily;
            }

            mine.Enqueue(now);
            siteRequests.Enqueue(now);
            return Result.Allowed;
        }
    }

    private void PruneAddresses(DateTime now)
    {
        foreach (var key in addressRequests.Where(kv => kv.Value.All(t => now - t > TimeSpan.FromHours(1))).Select(kv => kv.Key).ToList())
        {
            addressRequests.Remove(key);
        }
    }

    private static string? Normalize(string? email) => string.IsNullOrWhiteSpace(email) ? null : email.Trim().ToLowerInvariant();
}
