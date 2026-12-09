using Likyly.Internal;

namespace Likyly;

/// <summary>Client configuration. Only <see cref="ApiKey"/> is required.</summary>
public sealed class LikylyClientOptions
{
    /// <summary>
    /// Your API key. The <b>secret</b> key (backend only: items, users, everything) or the <b>public</b> key (recommendations
    /// and event tracking only). Never put the secret key in code that ships to a browser.
    /// </summary>
    public required string ApiKey { get; init; }

    /// <summary>Defaults to <c>https://api.likyly.com</c>.</summary>
    public string BaseUrl { get; init; } = LikylyClient.DefaultBaseUrl;

    /// <summary>Which of your catalogs to use, if your account has several (omit it if you have one).</summary>
    public string? Catalog { get; init; }

    /// <summary>Per-request timeout of every call but recommendations and events (see <see cref="RecommendTimeout"/>). Default 10 s.</summary>
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>
    /// Time limit of a recommendation call (<c>Placements.RecommendAsync</c>, <c>Recommendations.GetAsync</c>), counted from
    /// the moment it is sent. Default 2 s: a page is never held longer by LIKYLY.
    /// </summary>
    public TimeSpan RecommendTimeout { get; init; } = TimeSpan.FromSeconds(2);

    /// <summary>Time limit of an event call (<c>Events</c>: track, track many, identify and the shortcuts). Default 2 s.</summary>
    public TimeSpan EventTimeout { get; init; } = TimeSpan.FromSeconds(2);

    /// <summary>
    /// The circuit breaker of recommendations and events, on by default: after a timeout, a network error, a 5xx or a 429,
    /// nothing is sent for 30 s (or the <c>Retry-After</c> of a 429 / 503, between 1 and 300 s) - recommendations throw
    /// <see cref="CircuitOpenException"/> at once and events are skipped - and those calls are never retried. Turn it off for
    /// back-office jobs (an event backfill) that must send everything: the calls are then retried like the others.
    /// </summary>
    public bool CircuitBreaker { get; init; } = true;

    /// <summary>Where the circuit breaker keeps its state. Default: in this client's memory. Share one to share the state.</summary>
    public ICircuitStore? CircuitStore { get; init; }

    /// <summary>
    /// When LIKYLY fails or the breaker is open, return the last good answer of the same recommendation call (same placement
    /// and context) if it is less than 24 hours old, instead of throwing. Kept in memory. Default false.
    /// </summary>
    public bool LastGoodAnswer { get; init; }

    /// <summary>Automatic retries on transient failures - 429, 502, 503, 504, dropped connections. Default 2; 0 disables.</summary>
    public int MaxRetries { get; init; } = 2;

    /// <summary>Appended to the SDK's User-Agent, e.g. <c>my-shop/1.4</c>.</summary>
    public string? UserAgent { get; init; }
}

/// <summary>
/// The LIKYLY client. Five things to know:
/// <code>
/// client.Items            your catalog
/// client.Users            your users (optional)
/// client.Events           what visitors do
/// client.Placements       what to show them, as configured per placement (recommended)
/// client.Recommendations  what to show them, one strategy per call (advanced)
/// </code>
/// Thread-safe: create one and share it. With dependency injection, register it as a singleton and pass an
/// <c>HttpClient</c> from <c>IHttpClientFactory</c>: <c>new LikylyClient(options, httpClientFromFactory)</c>.
/// </summary>
public sealed class LikylyClient
{
    public const string Version = "1.0.2"; // x-release-please-version
    public const string DefaultBaseUrl = "https://api.likyly.com";

    /// <summary>Uses the given API key and the defaults.</summary>
    public LikylyClient(string apiKey) : this(new LikylyClientOptions { ApiKey = apiKey })
    {
    }

    /// <param name="options">Configuration.</param>
    /// <param name="httpClient">Your own <c>HttpClient</c> (proxy, handler, IHttpClientFactory). Its <c>Timeout</c> is not used - the SDK applies <see cref="LikylyClientOptions.Timeout"/> per request.</param>
    public LikylyClient(LikylyClientOptions options, HttpClient? httpClient = null)
        : this(options, httpClient, null, null)
    {
    }

    internal LikylyClient(LikylyClientOptions options, HttpClient? httpClient, Func<TimeSpan, CancellationToken, Task>? delay, Func<double>? random, Func<long>? nowMs = null)
    {
        if (string.IsNullOrWhiteSpace(options?.ApiKey))
        {
            throw new ValidationException("ApiKey is required (create one in your LIKYLY account)");
        }

        var http = new HttpCore(
            httpClient ?? new HttpClient { Timeout = System.Threading.Timeout.InfiniteTimeSpan },
            options.ApiKey,
            options.BaseUrl.TrimEnd('/'),
            options.Catalog,
            options.Timeout,
            options.MaxRetries,
            options.UserAgent is null ? $"likyly-dotnet/{Version}" : $"likyly-dotnet/{Version} {options.UserAgent}",
            options.RecommendTimeout,
            options.EventTimeout,
            options.CircuitBreaker ? options.CircuitStore ?? new InMemoryCircuitStore() : null,
            options.LastGoodAnswer);
        if (nowMs is not null)
        {
            http.NowMs = nowMs;
        }

        if (delay is not null)
        {
            http.Delay = delay;
        }

        if (random is not null)
        {
            http.Random = random;
        }

        Items = new ItemsResource(http);
        Users = new UsersResource(http);
        Events = new EventsResource(http);
        Recommendations = new RecommendationsResource(http);
        Placements = new PlacementsResource(http);
    }

    public ItemsResource Items { get; }

    public UsersResource Users { get; }

    public EventsResource Events { get; }

    public RecommendationsResource Recommendations { get; }

    public PlacementsResource Placements { get; }
}
