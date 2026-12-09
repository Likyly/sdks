import Foundation

/// The SDK version, sent in the User-Agent header.
public let likylyVersion = "1.0.1" // x-release-please-version

/// Client options.
public struct LikylyOptions: Sendable {
    /// Defaults to https://api.likyly.com.
    public var baseURL: String
    /// Which of your catalogs to use, if your account has several. Leave nil if you have one.
    public var catalog: String?
    /// Per-attempt timeout in seconds of every call but recommendations and events (see `recommendTimeout`). Default 10.
    public var timeout: TimeInterval
    /// Automatic retries on transient failures (429, 502, 503, 504, dropped connections). Default 2.
    public var maxRetries: Int
    /// Appended to the SDK's User-Agent, e.g. "my-shop-ios/4.2".
    public var userAgent: String?
    /// Placement answers are cached for one hour. nil turns the cache off.
    public var cache: RecommendCacheOptions?
    /// The HTTP transport. Default: `URLSession.shared`.
    public var transport: LikylyTransport
    /// Time limit of a recommendation call (`placements.recommend`, `recommendations.get`) in seconds, counted from
    /// the moment it is sent. Default 2.5: a screen is never held longer by LIKYLY. `RequestOptions.timeout` overrides it.
    public var recommendTimeout: TimeInterval
    /// Time limit of an event call (`events`) in seconds. Default 2.
    public var eventTimeout: TimeInterval
    /// The circuit breaker of recommendations and events, on by default: after a timeout, a network error, a 5xx or
    /// a 429, nothing is sent for 30 s (or the `Retry-After` of a 429 / 503, between 1 and 300 s) - recommendations
    /// throw `LikylyError.paused` at once and events are skipped - and those calls are never retried.
    public var circuitBreaker: Bool
    /// Where the circuit breaker keeps its state. Default: `UserDefaults.standard`, shared by the whole app.
    public var circuitStore: any CircuitStore
    /// When LIKYLY fails or the breaker is open, return the last good answer of the same recommendation call (same
    /// placement and context) if it is less than 24 hours old, instead of throwing. Kept in memory. Default false.
    public var lastGoodAnswer: Bool

    public init(baseURL: String = "https://api.likyly.com", catalog: String? = nil, timeout: TimeInterval = 10,
                maxRetries: Int = 2, userAgent: String? = nil, cache: RecommendCacheOptions? = RecommendCacheOptions(),
                transport: LikylyTransport = URLSessionTransport(), recommendTimeout: TimeInterval = 2.5,
                eventTimeout: TimeInterval = 2, circuitBreaker: Bool = true,
                circuitStore: any CircuitStore = UserDefaultsCircuitStore(), lastGoodAnswer: Bool = false) {
        self.baseURL = baseURL
        self.catalog = catalog
        self.timeout = timeout
        self.maxRetries = maxRetries
        self.userAgent = userAgent
        self.cache = cache
        self.transport = transport
        self.recommendTimeout = recommendTimeout
        self.eventTimeout = eventTimeout
        self.circuitBreaker = circuitBreaker
        self.circuitStore = circuitStore
        self.lastGoodAnswer = lastGoodAnswer
    }
}

/// The LIKYLY client for iOS, iPadOS, macOS, tvOS and watchOS apps. It runs on the visitor's device, so it
/// takes the **public** key and covers what that key allows:
///
///     likyly.placements       what to show, where (recommended)
///     likyly.events           what visitors do
///     likyly.recommendations  what to show, strategy by strategy (advanced)
///
/// Your catalog (items, users) is synced from your backend with a server SDK and the secret key.
/// A `Likyly` is safe to share across tasks: create one for the app.
public final class Likyly: Sendable {
    public let events: Events
    public let placements: Placements
    public let recommendations: Recommendations

    /// Key prefixes: "sk_" secret, "pk_" public, "lk_" developer (older unprefixed keys keep working).
    static let unsafePrefixes = ["sk_", "lk_"]

    public convenience init(apiKey: String, options: LikylyOptions = LikylyOptions()) throws {
        try self.init(apiKey: apiKey, options: options, sleep: { try await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) },
                      random: { Double.random(in: 0..<1) }, now: { Date() })
    }

    init(apiKey: String, options: LikylyOptions, sleep: @escaping @Sendable (TimeInterval) async throws -> Void,
         random: @escaping @Sendable () -> Double, now: @escaping @Sendable () -> Date) throws {
        if apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw validation("apiKey is required (create one in your LIKYLY account)")
        }
        // Anything shipped in an app binary can be extracted from it: a secret or developer key there gives
        // anyone write access to the catalog. Recommendations and events only ever need the public key.
        if Self.unsafePrefixes.contains(where: apiKey.hasPrefix) {
            throw validation("This looks like a secret or developer key. An app ships to visitors' devices, where its keys can be read: " +
                             "use the restricted public key (\"pk_...\", account page's \"Clé publique\") and keep the secret key on your server.")
        }
        var ua = "likyly-swift/\(likylyVersion)"
        if let suffix = options.userAgent, !suffix.isEmpty { ua += " " + suffix }
        // `cache.pauseSeconds` predates the breaker: still honoured as its pause, 0 turning it off.
        let pause = options.cache?.pauseSeconds ?? 30
        let core = Core(apiKey: apiKey, baseURL: options.baseURL, catalog: options.catalog, timeout: options.timeout,
                        maxRetries: options.maxRetries, userAgent: ua, transport: options.transport, sleep: sleep, random: random,
                        recommendTimeout: options.recommendTimeout, eventTimeout: options.eventTimeout,
                        circuitStore: options.circuitBreaker && pause > 0 ? options.circuitStore : nil, pause: pause,
                        lastGoodAnswer: options.lastGoodAnswer, now: now)
        events = Events(core: core)
        recommendations = Recommendations(core: core)
        placements = Placements(core: core, cache: options.cache.map { RecommendCache($0, now: now) })
    }

    /// Shorthand for `placements.recommend`.
    public func recommend(_ placement: String, context: PlacementContext? = nil, limit: Int? = nil,
                          options: RequestOptions? = nil) async throws -> PlacementRecommendation {
        try await placements.recommend(placement, context: context, limit: limit, options: options)
    }

    /// Forget every cached placement answer (e.g. after "Vider le cache" in the LIKYLY console).
    public func clearRecommendationCache() async {
        await placements.cache?.clear()
    }
}
