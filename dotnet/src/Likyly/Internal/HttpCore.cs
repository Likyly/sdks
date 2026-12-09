using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Likyly.Internal;

/// <summary>A parsed successful response.</summary>
internal sealed record Result(int Status, IReadOnlyDictionary<string, string> Headers, JsonNode? Data);

/// <summary>
/// The only place that talks HTTP. Every resource goes through <see cref="RequestAsync"/>: auth header, catalog
/// parameter, timeout, retries with exponential backoff + jitter, and the error mapping.
/// </summary>
internal sealed class HttpCore
{
    private const double RetryBaseMs = 500;
    private const double RetryCapMs = 8_000;

    /// <summary>A Retry-After longer than this is not waited for: the RateLimitException is thrown instead.</summary>
    private const double MaxRetryAfterSeconds = 60;

    private readonly HttpClient _http;
    private readonly string _apiKey;
    private readonly string _baseUrl;
    private readonly string? _catalog;
    private readonly TimeSpan _timeout;
    private readonly int _maxRetries;
    private readonly string _userAgent;

    /// <summary>Test hooks.</summary>
    internal Func<TimeSpan, CancellationToken, Task> Delay { get; set; } = Task.Delay;

    internal Func<double> Random { get; set; } = System.Random.Shared.NextDouble;

    /// <summary>Test hook: the clock of the circuit breaker and the last good answers, in epoch milliseconds.</summary>
    internal Func<long> NowMs { get; set; } = () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private const long PauseMs = 30_000;
    private const long MinPauseMs = 1_000;
    private const long MaxPauseMs = 300_000;

    private readonly TimeSpan _recommendTimeout;
    private readonly TimeSpan _eventTimeout;
    private readonly ICircuitStore? _circuitStore;
    private readonly string _circuitKey;
    private readonly LastGoodAnswers? _lastGood;

    // circuitStore: where the circuit breaker keeps its state; null turns the breaker off.
    public HttpCore(HttpClient http, string apiKey, string baseUrl, string? catalog, TimeSpan timeout, int maxRetries, string userAgent,
                    TimeSpan recommendTimeout, TimeSpan eventTimeout, ICircuitStore? circuitStore, bool lastGoodAnswer)
    {
        _http = http;
        _apiKey = apiKey;
        _baseUrl = baseUrl;
        _catalog = catalog;
        _timeout = timeout;
        _maxRetries = maxRetries;
        _userAgent = userAgent;
        _recommendTimeout = recommendTimeout;
        _eventTimeout = eventTimeout;
        _circuitStore = circuitStore;
        _circuitKey = "likyly:circuit:" + baseUrl;
        _lastGood = lastGoodAnswer ? new LastGoodAnswers() : null;
    }

    /// <summary>
    /// A recommendation or event call (docs/RESILIENCE.md): its own time limit, and the circuit breaker. With the breaker
    /// on, the call is sent once (a retry would make the page wait again); while the breaker is open nothing is sent - a
    /// recommendation throws <see cref="CircuitOpenException"/> (or returns the last good answer), an event returns null
    /// (skipped). With the breaker off, it is retried like any other call.
    /// </summary>
    public async Task<Result?> GuardedAsync(Guarded kind, HttpMethod method, string path, JsonObject? body, bool idempotent, CancellationToken ct)
    {
        var limit = kind == Guarded.Recommend ? _recommendTimeout : _eventTimeout;
        var uri = BuildUri(path, null);
        if (_circuitStore is null)
        {
            return await SendAsync(method, uri, body, idempotent, limit, ct).ConfigureAwait(false);
        }

        var fallbackKey = kind == Guarded.Recommend && _lastGood is not null ? $"{method} {uri} {body?.ToJsonString()}" : null;
        var remaining = await PauseRemainingMsAsync(_circuitStore, ct).ConfigureAwait(false);
        if (remaining > 0)
        {
            if (kind == Guarded.Event)
            {
                return null;
            }

            return LastGood(fallbackKey) ?? throw new CircuitOpenException(remaining / 1000.0);
        }

        try
        {
            var result = await OnceAsync(method, uri, body, limit, ct).ConfigureAwait(false);
            if (fallbackKey is not null)
            {
                _lastGood!.Put(fallbackKey, result, NowMs());
            }

            return result;
        }
        catch (LikylyException error) when (Trips(error))
        {
            await OpenAsync(_circuitStore, error, ct).ConfigureAwait(false);
            if (LastGood(fallbackKey) is { } stale)
            {
                return stale;
            }

            throw;
        }
    }

    private Result? LastGood(string? key) => key is null ? null : _lastGood!.Get(key, NowMs());

    /// <summary>A timeout, a network error, a 5xx or a 429: LIKYLY down or overloaded, not a mistake in the call.</summary>
    internal static bool Trips(LikylyException e) =>
        e is RequestTimeoutException or NetworkException || e.StatusCode is 429 or >= 500;

    /// <summary>30 s, or the Retry-After of a 429 / 503 between 1 s and 300 s.</summary>
    internal static long PauseFor(LikylyException e) =>
        e.StatusCode is 429 or 503 && e.RetryAfter is { } seconds
            ? Math.Clamp((long)Math.Ceiling(seconds * 1000), MinPauseMs, MaxPauseMs)
            : PauseMs;

    private async Task<long> PauseRemainingMsAsync(ICircuitStore store, CancellationToken ct)
    {
        string? value;
        try
        {
            value = await store.GetAsync(_circuitKey, ct).ConfigureAwait(false);
        }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            return 0; // an unreachable store must never block LIKYLY
        }

        return long.TryParse(value, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var until)
            ? Math.Max(0, until - NowMs())
            : 0;
    }

    private async Task OpenAsync(ICircuitStore store, LikylyException error, CancellationToken ct)
    {
        var pause = PauseFor(error);
        try
        {
            var until = (NowMs() + pause).ToString(System.Globalization.CultureInfo.InvariantCulture);
            await store.SetAsync(_circuitKey, until, TimeSpan.FromMilliseconds(pause), ct).ConfigureAwait(false);
        }
        catch (Exception) when (!ct.IsCancellationRequested)
        {
            // the store is down: this call still failed, the next one is sent
        }
    }

    // idempotent: safe to send again if the outcome is unknown (a timeout, a 5xx, a dropped connection)? False for
    // events without an EventId, where a blind retry could record the event twice.
    public Task<Result> RequestAsync(HttpMethod method, string path, IEnumerable<KeyValuePair<string, string>>? query, JsonObject? body, bool idempotent, CancellationToken ct) =>
        SendAsync(method, BuildUri(path, query), body, idempotent, _timeout, ct);

    private async Task<Result> SendAsync(HttpMethod method, Uri uri, JsonObject? body, bool idempotent, TimeSpan limit, CancellationToken ct)
    {
        var attempt = 0;
        while (true)
        {
            try
            {
                return await OnceAsync(method, uri, body, limit, ct).ConfigureAwait(false);
            }
            catch (LikylyException error)
            {
                var delay = RetryDelay(error, attempt, idempotent);
                if (delay is null || attempt >= _maxRetries)
                {
                    throw;
                }

                attempt++;
                await Delay(delay.Value, ct).ConfigureAwait(false);
            }
        }
    }

    private TimeSpan? RetryDelay(LikylyException error, int attempt, bool idempotent)
    {
        var backoff = TimeSpan.FromMilliseconds(Random() * Math.Min(RetryCapMs, RetryBaseMs * Math.Pow(2, attempt))); // full jitter
        if (error.StatusCode == 429)
        {
            // Rejected by the rate limiter before reaching the application: nothing was processed, so retrying is safe for every request.
            return error.RetryAfter is { } ra ? AfterHeader(ra) : backoff;
        }

        if (!idempotent)
        {
            return null; // the outcome is unknown - never risk a duplicate
        }

        if (error.StatusCode is 502 or 503 or 504)
        {
            return error.RetryAfter is { } ra ? AfterHeader(ra) : backoff;
        }

        return error is NetworkException or RequestTimeoutException ? backoff : null;
    }

    private static TimeSpan? AfterHeader(double seconds) => seconds <= MaxRetryAfterSeconds ? TimeSpan.FromSeconds(seconds) : null;

    private Uri BuildUri(string path, IEnumerable<KeyValuePair<string, string>>? query)
    {
        var sb = new StringBuilder(_baseUrl).Append(path);
        var parameters = new List<KeyValuePair<string, string>>(query ?? []);
        if (!string.IsNullOrEmpty(_catalog))
        {
            parameters.Add(new("data_product_type", _catalog));
        }

        var separator = '?';
        foreach (var (key, value) in parameters)
        {
            sb.Append(separator).Append(Encode(key)).Append('=').Append(Encode(value));
            separator = '&';
        }

        return new Uri(sb.ToString(), UriKind.Absolute);
    }

    private async Task<Result> OnceAsync(HttpMethod method, Uri uri, JsonObject? body, TimeSpan limit, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(method, uri);
        request.Headers.TryAddWithoutValidation("X-API-Key", _apiKey);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        request.Headers.TryAddWithoutValidation("User-Agent", _userAgent);
        if (body is not null)
        {
            request.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
        }

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(limit);

        HttpResponseMessage response;
        string text;
        try
        {
            response = await _http.SendAsync(request, HttpCompletionOption.ResponseContentRead, timeout.Token).ConfigureAwait(false);
            text = await response.Content.ReadAsStringAsync(timeout.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new RequestTimeoutException($"LIKYLY request timed out after {(int)limit.TotalMilliseconds} ms");
        }
        catch (HttpRequestException e)
        {
            throw new NetworkException($"Could not reach the LIKYLY API: {e.Message}", e);
        }

        using (response)
        {
            JsonNode? node = null;
            object? parsed = null;
            if (text.Length > 0)
            {
                try
                {
                    node = JsonNode.Parse(text);
                    parsed = Json.ToObject(node);
                }
                catch (JsonException)
                {
                    parsed = text; // e.g. an HTML 502 page from a proxy
                }
            }

            var headers = new Dictionary<string, string>();
            foreach (var h in response.Headers.Concat(response.Content.Headers))
            {
                headers[h.Key.ToLowerInvariant()] = string.Join(", ", h.Value);
            }

            var status = (int)response.StatusCode;
            if (status >= 400)
            {
                headers.TryGetValue("x-request-id", out var requestId);
                if (requestId is null && parsed is Dictionary<string, object?> m && m.TryGetValue("request_id", out var rid))
                {
                    requestId = rid?.ToString();
                }

                headers.TryGetValue("retry-after", out var retryAfter);
                throw LikylyException.FromResponse(status, parsed, requestId, ParseRetryAfter(retryAfter));
            }

            return new Result(status, headers, node);
        }
    }

    private static double? ParseRetryAfter(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return null;
        }

        if (double.TryParse(value, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var seconds))
        {
            return seconds >= 0 ? seconds : null;
        }

        return DateTimeOffset.TryParse(value, out var date) ? Math.Max(0, (date - DateTimeOffset.UtcNow).TotalSeconds) : null;
    }

    /// <summary>Percent-encodes everything outside RFC 3986 unreserved (A-Z a-z 0-9 - . _ ~), '/' included.</summary>
    internal static string Encode(string value)
    {
        var sb = new StringBuilder();
        foreach (var b in Encoding.UTF8.GetBytes(value))
        {
            if (b is (>= (byte)'A' and <= (byte)'Z') or (>= (byte)'a' and <= (byte)'z') or (>= (byte)'0' and <= (byte)'9') or (byte)'-' or (byte)'.' or (byte)'_' or (byte)'~')
            {
                sb.Append((char)b);
            }
            else
            {
                sb.Append('%').Append(b.ToString("X2"));
            }
        }

        return sb.ToString();
    }
}
