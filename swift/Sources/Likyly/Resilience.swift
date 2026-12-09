import Foundation

/// Where the circuit breaker keeps its state (docs/RESILIENCE.md in the repository). The default,
/// `UserDefaultsCircuitStore`, keeps it for the whole app, across launches: one failure protects every screen and
/// every client of the app. Implementations must be thread-safe.
public protocol CircuitStore: Sendable {
    /// The value stored under `key`, or nil when there is none (or it has expired).
    func get(_ key: String) -> String?
    /// Stores `value` under `key`; it may be dropped once `ttl` seconds have passed.
    func set(_ key: String, _ value: String, ttl: TimeInterval)
}

/// The default `CircuitStore`: `UserDefaults` (`.standard` unless you pass a suite), so the state is shared by the
/// whole app and survives a relaunch. The value is the time the pause ends, so an old one simply means "closed".
public final class UserDefaultsCircuitStore: CircuitStore, @unchecked Sendable {
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func get(_ key: String) -> String? { defaults.string(forKey: key) }

    public func set(_ key: String, _ value: String, ttl: TimeInterval) { defaults.set(value, forKey: key) }
}

/// A `CircuitStore` in this process's memory only (tests, or an app extension that must not share it).
public final class InMemoryCircuitStore: CircuitStore, @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [String: (value: String, expires: Date)] = [:]

    public init() {}

    public func get(_ key: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = entries[key] else { return nil }
        if entry.expires <= Date() {
            entries[key] = nil
            return nil
        }
        return entry.value
    }

    public func set(_ key: String, _ value: String, ttl: TimeInterval) {
        lock.lock()
        defer { lock.unlock() }
        entries[key] = (value, Date().addingTimeInterval(max(0, ttl)))
    }
}

/// The calls a screen waits for, covered by the resilience contract.
enum Guarded: Sendable {
    /// `placements.recommend` and `recommendations.get`.
    case recommend
    /// Every `events` call.
    case event
}

/// One breaker per LIKYLY API address, shared by recommendations and events. It opens on the first timeout, network
/// error, 5xx or 429, for `pause` seconds (30 by default) - or for the `Retry-After` of a 429 / 503, between 1 and
/// 300 s. While it is open no request is sent; after the pause the next call is sent. Its state is one value in the
/// `CircuitStore`: the epoch milliseconds until which it is open.
struct CircuitBreaker: Sendable {
    static let minPause: TimeInterval = 1
    static let maxPause: TimeInterval = 300

    let store: any CircuitStore
    let key: String
    let pause: TimeInterval
    let now: @Sendable () -> Date

    init(store: any CircuitStore, baseURL: String, pause: TimeInterval, now: @escaping @Sendable () -> Date) {
        self.store = store
        self.key = "likyly:circuit:" + baseURL
        self.pause = pause
        self.now = now
    }

    /// Seconds left in the pause; 0 when the breaker is closed.
    func remaining() -> TimeInterval {
        guard let value = store.get(key), let until = Double(value) else { return 0 }
        return max(0, until / 1000 - now().timeIntervalSince1970)
    }

    func open(after error: LikylyError) {
        let seconds = pause(for: error)
        let until = (now().timeIntervalSince1970 + seconds) * 1000
        store.set(key, String(Int64(until.rounded(.up))), ttl: seconds)
    }

    func pause(for error: LikylyError) -> TimeInterval {
        let details: APIErrorDetails
        switch error {
        case .rateLimit(let d): details = d
        case .api(let d) where d.statusCode == 503: details = d
        default: return pause
        }
        guard let after = details.retryAfter else { return pause }
        return min(Self.maxPause, max(Self.minPause, after))
    }
}

/// The last good recommendation answer per call (same placement and context), kept up to 24 hours, in memory.
final class LastGoodAnswers: @unchecked Sendable {
    static let maxAge: TimeInterval = 24 * 60 * 60
    static let maxEntries = 500
    private let lock = NSLock()
    private var entries: [String: (data: Data, saved: Date)] = [:]
    private var order: [String] = []

    func put(_ key: String, _ data: Data, at date: Date) {
        lock.lock()
        defer { lock.unlock() }
        if entries[key] == nil { order.append(key) }
        entries[key] = (data, date)
        if order.count > Self.maxEntries { entries[order.removeFirst()] = nil }
    }

    func get(_ key: String, at date: Date) -> Data? {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = entries[key], date.timeIntervalSince(entry.saved) < Self.maxAge else { return nil }
        return entry.data
    }
}
