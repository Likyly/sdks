using System.Diagnostics;
using System.Globalization;
using Xunit;

namespace Likyly.Tests;

/// <summary>The shared resilience cases C1-C14 of docs/RESILIENCE.md: time limit, circuit breaker and fallback.</summary>
public class ResilienceTests
{
    private const string Placement = """{"recommendation_id":"rec_1","placement":"pdp","strategy_used":"hybrid","items":[]}""";
    private const string Placement2 = """{"recommendation_id":"rec_2","placement":"pdp","strategy_used":"hybrid","items":[]}""";
    private const string Evt = """{"message":"ok","event_id":null,"duplicate":false}""";
    private const string ItemJson = """{"item_id":"a","title":"t"}""";
    private const string Down = """{"detail":"down"}""";

    private static readonly PlacementRecommendRequest Pdp = new() { Placement = "pdp", Context = new PlacementContext { ItemId = "SKU-1" } };
    private static readonly EventInput View = new() { ItemId = "SKU-1", SessionId = "s" };

    /// <summary>A client on a fake handler and a settable clock (starts at the real time, for HTTP-date Retry-After).</summary>
    private sealed class Rig
    {
        private long _now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

        public Rig(LikylyClientOptions? options, params Step[] script)
        {
            var (client, handler, _) = Harness.Make(options ?? new LikylyClientOptions { ApiKey = "pk_test" }, () => _now, script);
            Client = client;
            Handler = handler;
        }

        public Rig(params Step[] script) : this(null, script)
        {
        }

        public LikylyClient Client { get; }

        public FakeHandler Handler { get; }

        public int Sent => Handler.Calls.Count;

        public void Advance(TimeSpan d) => _now += (long)d.TotalMilliseconds;

        public Task<PlacementRecommendResponse> RecommendAsync(PlacementRecommendRequest? request = null) => Client.Placements.RecommendAsync(request ?? Pdp);
    }

    private static Step Timeout() => new(Failure: new TaskCanceledException("slow"));

    private static Step Status(int status, string? retryAfter = null) =>
        new(status, Down, retryAfter is null ? null : new Dictionary<string, string> { ["Retry-After"] = retryAfter });

    // ---- what trips the breaker

    [Fact]
    public async Task C1_NoAnswerWithinTheTimeLimitOpensTheBreaker()
    {
        var r = new Rig(Timeout(), new Step(Body: Placement));
        await Assert.ThrowsAsync<RequestTimeoutException>(() => r.RecommendAsync());
        Assert.Equal(1, r.Sent); // sent once: no retry inside the page's time
        r.Advance(TimeSpan.FromSeconds(29));
        var open = await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync());
        Assert.Equal(1.0, open.RetryAfter);
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.Client.Recommendations.GetAsync());
        Assert.Equal(1, r.Sent); // a second call within 30 s sends no request
    }

    [Fact]
    public async Task C1_TheTimeLimitCutsASlowAnswer()
    {
        var r = new Rig(new LikylyClientOptions { ApiKey = "k", RecommendTimeout = TimeSpan.FromMilliseconds(200) },
            new Step(Body: Placement, Delay: TimeSpan.FromSeconds(10)));
        var watch = Stopwatch.StartNew();
        await Assert.ThrowsAsync<RequestTimeoutException>(() => r.RecommendAsync());
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(5), $"took {watch.Elapsed}");
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync());
    }

    [Fact]
    public async Task C2_ANetworkErrorOpensTheBreaker()
    {
        var r = new Rig(new Step(Failure: new HttpRequestException("connection refused")), new Step(Body: Placement));
        await Assert.ThrowsAsync<NetworkException>(() => r.RecommendAsync());
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync());
        Assert.Equal(1, r.Sent);
    }

    [Theory]
    [InlineData(500)]
    [InlineData(502)]
    [InlineData(503)]
    public async Task C3_A5xxOpensTheBreaker(int status)
    {
        var r = new Rig(Status(status), new Step(Body: Placement));
        var e = await Assert.ThrowsAsync<ApiException>(() => r.RecommendAsync());
        Assert.Equal(status, e.StatusCode);
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync());
        Assert.Equal(1, r.Sent);
    }

    [Fact]
    public async Task C4_A429WithoutRetryAfterOpensItFor30Seconds()
    {
        var r = new Rig(Status(429), new Step(Body: Placement));
        await Assert.ThrowsAsync<RateLimitException>(() => r.RecommendAsync());
        r.Advance(TimeSpan.FromMilliseconds(29_999));
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync());
        r.Advance(TimeSpan.FromMilliseconds(1));
        await r.RecommendAsync();
        Assert.Equal(2, r.Sent);
    }

    [Fact]
    public async Task C5_RetryAfterSetsThePauseBetween1And300Seconds()
    {
        var r = new Rig(Status(429, "120"), Status(503, "3600"), new Step(Body: Placement));
        await Assert.ThrowsAsync<RateLimitException>(() => r.RecommendAsync());
        r.Advance(TimeSpan.FromSeconds(119));
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync());
        r.Advance(TimeSpan.FromSeconds(1));
        await Assert.ThrowsAsync<ApiException>(() => r.RecommendAsync()); // sent: the 503 with Retry-After: 3600
        Assert.Equal(2, r.Sent);
        r.Advance(TimeSpan.FromSeconds(299));
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync());
        r.Advance(TimeSpan.FromSeconds(1));
        await r.RecommendAsync();
        Assert.Equal(3, r.Sent);
    }

    [Fact]
    public async Task C5_RetryAfterAsAnHttpDate()
    {
        var date = DateTimeOffset.UtcNow.AddSeconds(120).ToString("r", CultureInfo.InvariantCulture);
        var r = new Rig(Status(503, date), new Step(Body: Placement));
        await Assert.ThrowsAsync<ApiException>(() => r.RecommendAsync());
        r.Advance(TimeSpan.FromSeconds(100));
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync());
        r.Advance(TimeSpan.FromSeconds(25));
        await r.RecommendAsync();
        Assert.Equal(2, r.Sent);
    }

    [Theory]
    [InlineData(400)]
    [InlineData(401)]
    [InlineData(403)]
    [InlineData(404)]
    [InlineData(409)]
    [InlineData(422)]
    public async Task C6_AClientErrorIsRaisedAndNeverTripsTheBreaker(int status)
    {
        var r = new Rig(Status(status), new Step(Body: Placement));
        var e = await Assert.ThrowsAnyAsync<LikylyException>(() => r.RecommendAsync());
        Assert.Equal(status, e.StatusCode);
        Assert.Equal("rec_1", (await r.RecommendAsync()).RecommendationId); // the next call sends a request
        Assert.Equal(2, r.Sent);
    }

    [Fact]
    public async Task C7_ADegradedAnswerIsASuccess()
    {
        var r = new Rig(new Step(Body: Placement, Headers: new() { ["X-Likyly-Cache"] = "DEGRADED" }), new Step(Body: Placement2));
        Assert.Equal("rec_1", (await r.RecommendAsync()).RecommendationId);
        Assert.Equal("rec_2", (await r.RecommendAsync()).RecommendationId);
        Assert.Equal(2, r.Sent);
    }

    [Fact]
    public async Task C8_AfterThePauseOneRequestIsSentAndASuccessClosesTheBreaker()
    {
        var r = new Rig(Timeout(), new Step(Body: Placement));
        await Assert.ThrowsAsync<RequestTimeoutException>(() => r.RecommendAsync());
        r.Advance(TimeSpan.FromSeconds(30));
        Assert.Equal("rec_1", (await r.RecommendAsync()).RecommendationId);
        Assert.Equal(2, r.Sent);
        await r.RecommendAsync();
        Assert.Equal(3, r.Sent); // closed: every call is sent again
    }

    [Fact]
    public async Task C9_AfterThePauseAnotherFailureOpensANewPause()
    {
        var r = new Rig(Timeout(), Status(502), new Step(Body: Placement));
        await Assert.ThrowsAsync<RequestTimeoutException>(() => r.RecommendAsync());
        r.Advance(TimeSpan.FromSeconds(30));
        await Assert.ThrowsAsync<ApiException>(() => r.RecommendAsync());
        Assert.Equal(2, r.Sent);
        r.Advance(TimeSpan.FromSeconds(29));
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync());
        Assert.Equal(2, r.Sent);
        r.Advance(TimeSpan.FromSeconds(1));
        await r.RecommendAsync();
        Assert.Equal(3, r.Sent);
    }

    [Fact]
    public async Task C10_ClientsSharingAStoreShareTheOpenBreaker()
    {
        var shared = new InMemoryCircuitStore();
        var first = new Rig(new LikylyClientOptions { ApiKey = "k", CircuitStore = shared }, Status(503));
        var second = new Rig(new LikylyClientOptions { ApiKey = "k", CircuitStore = shared }, new Step(Body: Placement));
        await Assert.ThrowsAsync<ApiException>(() => first.RecommendAsync());
        await Assert.ThrowsAsync<CircuitOpenException>(() => second.RecommendAsync());
        Assert.True((await second.Client.Events.ViewAsync(View)).Skipped);
        Assert.Equal(0, second.Sent);

        var apart = new Rig(new Step(Body: Placement)); // its own store: not affected
        await apart.RecommendAsync();
        Assert.Equal(1, apart.Sent);
    }

    [Fact]
    public async Task C11_TheTimeLimitStartsWhenTheCallIsSent()
    {
        var r = new Rig(new LikylyClientOptions { ApiKey = "k", RecommendTimeout = TimeSpan.FromMilliseconds(1500) },
            new Step(Body: Placement, Delay: TimeSpan.FromMilliseconds(300)));
        r.Advance(TimeSpan.FromSeconds(5)); // this block waited for another one first
        Assert.Equal("rec_1", (await r.RecommendAsync()).RecommendationId); // its own call still has its whole limit
        Assert.Equal(1, r.Sent);
    }

    [Fact]
    public async Task C12_EventsAreSkippedWhileTheBreakerIsOpen()
    {
        var r = new Rig(Status(503), new Step(Body: Evt));
        await Assert.ThrowsAsync<ApiException>(() => r.Client.Events.ViewAsync(View)); // an event trips it too
        var watch = Stopwatch.StartNew();
        Assert.True((await r.Client.Events.ClickAsync(View)).Skipped);
        Assert.True((await r.Client.Events.TrackManyAsync([new TypedEventInput { Type = "view", ItemId = "SKU-1", SessionId = "s" }])).Skipped);
        Assert.True((await r.Client.Events.IdentifyAsync(new IdentifyInput { UserId = "u", SessionId = "s" })).Skipped);
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(1));
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync()); // one breaker for recommendations and events
        Assert.Equal(1, r.Sent);

        r.Advance(TimeSpan.FromSeconds(30));
        Assert.False((await r.Client.Events.ViewAsync(View)).Skipped);
        Assert.Equal(2, r.Sent);
    }

    [Fact]
    public async Task C13_TheLastGoodAnswerYoungerThan24HoursIsShown()
    {
        var r = new Rig(new LikylyClientOptions { ApiKey = "k", LastGoodAnswer = true }, new Step(Body: Placement), Timeout(), Status(503));
        Assert.Equal("rec_1", (await r.RecommendAsync()).RecommendationId);
        r.Advance(TimeSpan.FromHours(23));
        Assert.Equal("rec_1", (await r.RecommendAsync()).RecommendationId); // the failing call itself falls back
        Assert.Equal("rec_1", (await r.RecommendAsync()).RecommendationId); // and so does a call while the breaker is open
        Assert.Equal(2, r.Sent);

        var other = new PlacementRecommendRequest { Placement = "pdp", Context = new PlacementContext { ItemId = "SKU-2" } };
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync(other)); // another context has no answer of its own

        r.Advance(TimeSpan.FromHours(1)); // 24 h old: too old, and the pause is over
        await Assert.ThrowsAsync<ApiException>(() => r.RecommendAsync());
        Assert.Equal(3, r.Sent);
    }

    [Fact]
    public async Task C14_WithNoLastGoodAnswerTheCallerShowsItsOwnFallback()
    {
        var r = new Rig(new LikylyClientOptions { ApiKey = "k", LastGoodAnswer = true }, Timeout());
        await Assert.ThrowsAsync<RequestTimeoutException>(() => r.RecommendAsync());
        await Assert.ThrowsAsync<CircuitOpenException>(() => r.RecommendAsync());
        Assert.Equal(1, r.Sent);
    }

    // ---- what the breaker leaves alone

    [Fact]
    public async Task BackOfficeCallsIgnoreTheBreaker()
    {
        var r = new Rig(Status(503), new Step(Body: ItemJson));
        await Assert.ThrowsAsync<ApiException>(() => r.RecommendAsync());
        Assert.Equal("a", (await r.Client.Items.GetAsync("a")).ItemId);
        Assert.Equal(2, r.Sent);
    }

    private sealed class BrokenStore : ICircuitStore
    {
        public ValueTask<string?> GetAsync(string key, CancellationToken ct = default) => throw new InvalidOperationException("redis down");

        public ValueTask SetAsync(string key, string value, TimeSpan ttl, CancellationToken ct = default) => throw new InvalidOperationException("redis down");
    }

    [Fact]
    public async Task AStoreThatFailsNeverBlocksLikyly()
    {
        var r = new Rig(new LikylyClientOptions { ApiKey = "k", CircuitStore = new BrokenStore() }, Status(503), new Step(Body: Placement));
        await Assert.ThrowsAsync<ApiException>(() => r.RecommendAsync());
        await r.RecommendAsync();
        Assert.Equal(2, r.Sent);
    }

    [Fact]
    public async Task TheBreakerCanBeTurnedOffForBackOfficeJobs()
    {
        var r = new Rig(new LikylyClientOptions { ApiKey = "k", CircuitBreaker = false }, Status(503), new Step(Body: Evt));
        Assert.False((await r.Client.Events.ViewAsync(new EventInput { ItemId = "i", UserId = "u", EventId = "e1" })).Skipped);
        Assert.Equal(2, r.Sent); // retried as before
    }
}
