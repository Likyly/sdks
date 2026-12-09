import Foundation

/// How placement answers are cached on the device, and how long calls pause after LIKYLY fails.
public struct RecommendCacheOptions: Sendable {
    /// How long an answer is reused, in seconds. Default 3600. 0 disables the cache.
    public var ttlSeconds: TimeInterval
    /// After LIKYLY fails (offline, timeout, 429, 5xx), how long the circuit breaker skips calls, in seconds, when the
    /// answer carries no `Retry-After`. Default 30. 0 turns the breaker off (prefer `LikylyOptions.circuitBreaker`).
    public var pauseSeconds: TimeInterval
    public init(ttlSeconds: TimeInterval = 3600, pauseSeconds: TimeInterval = 30) {
        self.ttlSeconds = ttlSeconds
        self.pauseSeconds = pauseSeconds
    }
}

/// In-memory cache for `placements.recommend`, so a screen does not call LIKYLY on every appearance. A reused
/// answer keeps its `recommendationId`, so impressions and clicks stay attributed. (The circuit breaker, which
/// stops calls while LIKYLY is down, is the client's: see `LikylyOptions.circuitBreaker`.)
actor RecommendCache {
    static let maxEntries = 500
    private let ttl: TimeInterval
    private let now: @Sendable () -> Date
    private var entries: [String: (expires: Date, value: PlacementRecommendation)] = [:]
    private var order: [String] = []

    init(_ options: RecommendCacheOptions, now: @escaping @Sendable () -> Date) {
        ttl = max(0, options.ttlSeconds)
        self.now = now
    }

    func get(_ key: String) -> PlacementRecommendation? {
        guard ttl > 0, let entry = entries[key] else { return nil }
        if entry.expires <= now() {
            entries[key] = nil
            order.removeAll { $0 == key }
            return nil
        }
        return entry.value
    }

    func set(_ key: String, _ value: PlacementRecommendation) {
        guard ttl > 0 else { return }
        if entries[key] == nil { order.append(key) }
        entries[key] = (now().addingTimeInterval(ttl), value)
        if order.count > Self.maxEntries { entries[order.removeFirst()] = nil }
    }

    func clear() {
        entries.removeAll()
        order.removeAll()
    }
}

/// `likyly.placements`: the recommended way to ask for recommendations. A placement ("what to recommend,
/// where, with what fallback and filters") is configured once in LIKYLY (console or MCP admin tools, never
/// from the app) and called by its slug from here on.
public final class Placements: Sendable {
    let core: Core
    let cache: RecommendCache?
    init(core: Core, cache: RecommendCache?) {
        self.core = core
        self.cache = cache
    }

    /// Recommendations for one placement. Send whatever context you have (`itemId`, `userId`,
    /// `sessionId`, ...): the placement's own configuration decides the strategy, fallback and filters.
    /// Send `recommendationId` back on the events that follow to attribute them.
    ///
    /// Time limit 2.5 s, no retry. For a short while after LIKYLY failed (the circuit breaker is open) it sends
    /// nothing and throws `LikylyError.paused` at once - or returns the last good answer, with
    /// `LikylyOptions.lastGoodAnswer` - so the screen shows its own fallback.
    public func recommend(_ placement: String, context: PlacementContext? = nil, limit: Int? = nil,
                          options: RequestOptions? = nil) async throws -> PlacementRecommendation {
        let slug = try requireId(placement, "placement")
        try requireLimit(limit)
        var body: [String: Any] = [:]
        if let context { body["context"] = Self.contextBody(context) }
        if let limit { body["limit"] = limit }

        let key = Self.cacheKey(slug, body)
        if let hit = await cache?.get(key) { return hit }
        // A read in effect: each call mints a fresh recommendation id, so repeating it is harmless.
        let response = try await core.request(Call(method: "POST", path: "/placements/\(encodeSegment(slug))/recommend",
                                                   body: body, idempotent: true, options: options, guarded: .recommend))
        let w = try response.json()
        let result = PlacementRecommendation(recommendationId: w["recommendation_id"]?.string ?? "",
                                             placement: w["placement"]?.string ?? slug,
                                             strategyUsed: w["strategy_used"]?.string ?? "",
                                             items: items(w))
        if !response.fallback { await cache?.set(key, result) }
        return result
    }

    static func contextBody(_ c: PlacementContext) -> [String: Any] {
        var body: [String: Any] = [:]
        let fields: [(String, String?)] = [
            ("current_item_id", c.itemId), ("category_id", c.categoryId), ("collection_id", c.collectionId),
            ("user_id", c.userId), ("anonymous_id", c.anonymousId), ("session_id", c.sessionId), ("locale", c.locale),
        ]
        for (key, value) in fields { if let value, !value.isEmpty { body[key] = value } }
        if let ids = c.cartItemIds { body["cart_item_ids"] = ids }
        if let ids = c.excludeItemIds { body["exclude_item_ids"] = ids }
        if let custom = c.customContext { body["custom_context"] = custom.mapValues(\.foundation) }
        return body
    }

    /// Same placement, limit and context = same answer; who the anonymous visitor is does not count.
    static func cacheKey(_ placement: String, _ body: [String: Any]) -> String {
        var context = body["context"] as? [String: Any] ?? [:]
        context["session_id"] = nil
        context["anonymous_id"] = nil
        let json = (try? JSONSerialization.data(withJSONObject: context, options: [.sortedKeys])).map { String(decoding: $0, as: UTF8.self) } ?? ""
        return "\(placement)|\(body["limit"].map { "\($0)" } ?? "")|\(json)"
    }
}
