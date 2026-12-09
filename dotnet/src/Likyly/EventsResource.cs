using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Likyly.Internal;

namespace Likyly;

/// <summary>
/// <c>client.Events</c> - what your visitors do. Works with the <b>public</b> key from a browser-facing service, or the
/// secret key. <see cref="TrackAsync"/> is the one mechanism; <see cref="ViewAsync"/>, <see cref="ClickAsync"/>, ... are
/// shortcuts that call it with the matching event type. Event types are open strings (<c>favorite</c>, <c>share</c>, ...):
/// the six helpers are conveniences, not a closed list.
/// <para>Every call has a 2 s time limit and goes through the circuit breaker: after LIKYLY failed (a timeout, a network
/// error, a 5xx or a 429), events are skipped for the pause - nothing is sent, the result says <c>Skipped</c> - and a failed
/// event is not retried. With <see cref="LikylyClientOptions.CircuitBreaker"/> off (a back-office backfill), a failed call is
/// retried automatically when it carries an <c>EventId</c> (then a replay is harmless); without one, an ambiguous failure is
/// thrown rather than risking a duplicate.</para>
/// </summary>
public sealed partial class EventsResource
{
    private const string SkippedMessage = "skipped: LIKYLY is paused after a failure";
    private readonly HttpCore _http;

    internal EventsResource(HttpCore http) => _http = http;

    [GeneratedRegex("^[A-Za-z0-9_-]{1,64}$")]
    private static partial Regex TypePattern();

    /// <summary>Records one event of any type. Needs <c>ItemId</c> and a <c>UserId</c> and/or a <c>SessionId</c>.</summary>
    public async Task<EventResult> TrackAsync(string type, EventInput evt, CancellationToken ct = default)
    {
        var result = await _http.GuardedAsync(Guarded.Event, HttpMethod.Post, $"/events/{HttpCore.Encode(CheckType(type))}", ToWire(evt), evt.EventId is not null, ct).ConfigureAwait(false);
        return result is null ? new EventResult(SkippedMessage, evt.EventId, false) { Skipped = true } : Wire.EventResult(result.Data);
    }

    /// <summary>Up to 1000 events in one call, each with its own <c>Type</c>. All-or-nothing validation.</summary>
    public async Task<EventBatchResult> TrackManyAsync(IReadOnlyList<TypedEventInput> events, CancellationToken ct = default)
    {
        if (events is null || events.Count == 0)
        {
            throw new ValidationException("events must be a non-empty list");
        }

        var array = new JsonArray();
        foreach (var e in events)
        {
            var entry = new JsonObject { ["event_type"] = CheckType(e.Type) };
            foreach (var (key, value) in ToWire(e))
            {
                entry[key] = value?.DeepClone();
            }

            array.Add(entry);
        }

        var allIdempotent = events.All(e => e.EventId is not null);
        var result = await _http.GuardedAsync(Guarded.Event, HttpMethod.Post, "/events/batch", new JsonObject { ["events"] = array }, allIdempotent, ct).ConfigureAwait(false);
        return result is null ? new EventBatchResult(0, 0, 0) { Skipped = true } : Wire.EventBatch(result.Data);
    }

    /// <summary>The item was shown to the visitor (send the <c>RecommendationId</c> it came with).</summary>
    public Task<EventResult> ImpressionAsync(EventInput evt, CancellationToken ct = default) => TrackAsync("impression", evt, ct);

    /// <summary>The visitor looked at the item (a product page, an article).</summary>
    public Task<EventResult> ViewAsync(EventInput evt, CancellationToken ct = default) => TrackAsync("view", evt, ct);

    /// <summary>The visitor clicked the item.</summary>
    public Task<EventResult> ClickAsync(EventInput evt, CancellationToken ct = default) => TrackAsync("click", evt, ct);

    public Task<EventResult> AddToCartAsync(EventInput evt, CancellationToken ct = default) => TrackAsync("add_to_cart", evt, ct);

    public Task<EventResult> RemoveFromCartAsync(EventInput evt, CancellationToken ct = default) => TrackAsync("remove_from_cart", evt, ct);

    /// <summary>Set <c>EventId</c> (e.g. <c>purchase_{orderId}_{itemId}</c>) so a retry can never count the purchase twice.</summary>
    public Task<EventResult> PurchaseAsync(EventInput evt, CancellationToken ct = default) => TrackAsync("purchase", evt, ct);

    /// <summary>
    /// Call right after login or signup, once you know <c>UserId</c>, for the <c>SessionId</c> the visitor browsed under
    /// anonymously: every past interaction of that session not already attributed to a user is reassigned to <c>UserId</c>, so
    /// it counts as that user's history from then on. Safe to call more than once.
    /// </summary>
    public async Task<IdentifyResult> IdentifyAsync(IdentifyInput input, CancellationToken ct = default)
    {
        var body = new JsonObject
        {
            ["user_id"] = Support.RequireId(input?.UserId, "userId"),
            ["session_id"] = Support.RequireId(input!.SessionId, "sessionId"),
        };

        // Only ever reassigns not-yet-attributed interactions: replaying it is harmless.
        var result = await _http.GuardedAsync(Guarded.Event, HttpMethod.Post, "/events/identify", body, true, ct).ConfigureAwait(false);
        return result is null ? new IdentifyResult(0) { Skipped = true } : Wire.Identify(result.Data);
    }

    private static string CheckType(string? type) =>
        type is not null && TypePattern().IsMatch(type)
            ? type
            : throw new ValidationException("event type must be 1-64 characters of letters, digits, \"_\" or \"-\" (e.g. \"view\", \"add_to_cart\", \"favorite\")");

    private static JsonObject ToWire(EventInput e)
    {
        Support.RequireId(e.ItemId, "itemId");
        if (e.UserId is null && e.SessionId is null)
        {
            throw new ValidationException("an event needs a UserId or a SessionId (or both)");
        }

        if (e.UserId is not null)
        {
            Support.RequireId(e.UserId, "userId");
        }

        if (e.SessionId is not null)
        {
            Support.RequireId(e.SessionId, "sessionId");
        }

        var node = new JsonObject();
        Support.Put(node, "event_id", e.EventId);
        Support.Put(node, "user_id", e.UserId);
        Support.Put(node, "session_id", e.SessionId);
        node["item_id"] = e.ItemId;
        Support.Put(node, "recommendation_id", e.RecommendationId);
        Support.Put(node, "placement", e.Placement);
        Support.Put(node, "quantity", e.Quantity);
        Support.Put(node, "occurred_at", e.OccurredAt?.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.FFFFFFF'Z'", System.Globalization.CultureInfo.InvariantCulture));
        Support.PutProperties(node, e.Properties);
        return node;
    }
}
