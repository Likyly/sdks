import Foundation
import XCTest
@testable import Likyly

/// The shared resilience cases C1-C14 of docs/RESILIENCE.md: time limit, circuit breaker and fallback.
final class ResilienceTests: XCTestCase {
    let ok: [String: Any] = ["recommendation_id": "rec_1", "placement": "pdp", "strategy_used": "hybrid", "items": [[String: Any]]()]
    let ok2: [String: Any] = ["recommendation_id": "rec_2", "placement": "pdp", "strategy_used": "hybrid", "items": [[String: Any]]()]
    let recorded: [String: Any] = ["message": "ok", "event_id": NSNull(), "duplicate": false]
    let down: [String: Any] = ["detail": "down"]
    let view = EventInput(itemId: "SKU-1", sessionId: "s")

    func status(_ code: Int, retryAfter: String? = nil) -> ScriptedTransport.Reply {
        .init(status: code, headers: retryAfter.map { ["Retry-After": $0] } ?? [:], body: down)
    }

    func timedOut() -> ScriptedTransport.Reply { .init(status: 0, error: URLError(.timedOut)) }

    func recommend(_ likyly: Likyly, item: String = "SKU-1") async throws -> PlacementRecommendation {
        try await likyly.recommend("pdp", context: PlacementContext(itemId: item))
    }

    /// Asserts that the call failed at once with `LikylyError.paused`, and returns its `resumeIn`.
    @discardableResult
    func assertPaused(_ likyly: Likyly, file: StaticString = #filePath, line: UInt = #line) async -> Int? {
        do {
            _ = try await recommend(likyly)
            XCTFail("expected LikylyError.paused", file: file, line: line)
        } catch LikylyError.paused(let resumeIn) {
            return resumeIn
        } catch {
            XCTFail("expected LikylyError.paused, got \(error)", file: file, line: line)
        }
        return nil
    }

    func assertFails(_ likyly: Likyly, file: StaticString = #filePath, line: UInt = #line,
                     _ check: (LikylyError) -> Bool) async {
        do {
            _ = try await recommend(likyly)
            XCTFail("expected an error", file: file, line: line)
        } catch let error as LikylyError {
            XCTAssertTrue(check(error), "\(error)", file: file, line: line)
        } catch {
            XCTFail("\(error)", file: file, line: line)
        }
    }

    // MARK: - what trips the breaker

    func testC1NoAnswerWithinTheTimeLimitOpensTheBreaker() async throws {
        let transport = ScriptedTransport([timedOut(), .init(status: 200, body: ok)])
        let clock = Clock()
        let likyly = try makeClient(transport, clock: clock)
        await assertFails(likyly) { if case .timeout = $0 { return true }; return false }
        XCTAssertEqual(transport.count, 1, "sent once: no retry inside the screen's time")
        clock.advance(29)
        let resumeIn = await assertPaused(likyly)
        XCTAssertEqual(resumeIn, 1)
        await XCTAssertThrowsAsync { try await likyly.recommendations.get() }
        XCTAssertEqual(transport.count, 1, "a second call within 30 s sends no request")
    }

    func testC1TheTimeLimitCutsASlowAnswer() async throws {
        let transport = ScriptedTransport([.init(status: 200, body: ok, delay: 10)])
        let likyly = try makeClient(transport, recommendTimeout: 0.2)
        let started = Date()
        await assertFails(likyly) { if case .timeout(let seconds) = $0 { return seconds == 0.2 }; return false }
        XCTAssertLessThan(Date().timeIntervalSince(started), 5)
        await assertPaused(likyly)
    }

    func testC2ANetworkErrorOpensTheBreaker() async throws {
        let transport = ScriptedTransport([.init(status: 0, error: URLError(.cannotConnectToHost)), .init(status: 200, body: ok)])
        let likyly = try makeClient(transport)
        await assertFails(likyly) { if case .network = $0 { return true }; return false }
        await assertPaused(likyly)
        XCTAssertEqual(transport.count, 1)
    }

    func testC3A5xxOpensTheBreaker() async throws {
        for code in [500, 502, 503] {
            let transport = ScriptedTransport([status(code), .init(status: 200, body: ok)])
            let likyly = try makeClient(transport)
            await assertFails(likyly) { $0.statusCode == code }
            await assertPaused(likyly)
            XCTAssertEqual(transport.count, 1, "\(code)")
        }
    }

    func testC4A429WithoutRetryAfterOpensItFor30Seconds() async throws {
        let transport = ScriptedTransport([status(429), .init(status: 200, body: ok)])
        let clock = Clock()
        let likyly = try makeClient(transport, clock: clock)
        await assertFails(likyly) { if case .rateLimit = $0 { return true }; return false }
        clock.advance(29.9)
        await assertPaused(likyly)
        clock.advance(0.1)
        _ = try await recommend(likyly)
        XCTAssertEqual(transport.count, 2)
    }

    func testC5RetryAfterSetsThePauseBetween1And300Seconds() async throws {
        let transport = ScriptedTransport([status(429, retryAfter: "120"), status(503, retryAfter: "3600"), .init(status: 200, body: ok)])
        let clock = Clock()
        let likyly = try makeClient(transport, clock: clock)
        await assertFails(likyly) { $0.statusCode == 429 }
        clock.advance(119)
        await assertPaused(likyly)
        clock.advance(1)
        await assertFails(likyly) { $0.statusCode == 503 } // sent: the 503 with Retry-After: 3600
        XCTAssertEqual(transport.count, 2)
        clock.advance(299)
        await assertPaused(likyly)
        clock.advance(1)
        _ = try await recommend(likyly)
        XCTAssertEqual(transport.count, 3)
    }

    func testC5RetryAfterAsAnHTTPDate() async throws {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "GMT")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        let date = formatter.string(from: Date().addingTimeInterval(120))
        let transport = ScriptedTransport([status(503, retryAfter: date), .init(status: 200, body: ok)])
        let clock = Clock()
        let likyly = try makeClient(transport, clock: clock)
        await assertFails(likyly) { $0.statusCode == 503 }
        clock.advance(100)
        await assertPaused(likyly)
        clock.advance(25)
        _ = try await recommend(likyly)
        XCTAssertEqual(transport.count, 2)
    }

    func testC6AClientErrorIsRaisedAndNeverTripsTheBreaker() async throws {
        for code in [400, 401, 403, 404, 409, 422] {
            let transport = ScriptedTransport([status(code), .init(status: 200, body: ok)])
            let likyly = try makeClient(transport)
            await assertFails(likyly) { $0.statusCode == code }
            let next = try await recommend(likyly)
            XCTAssertEqual(next.recommendationId, "rec_1", "\(code): the next call sends a request")
            XCTAssertEqual(transport.count, 2, "\(code)")
        }
    }

    func testC7ADegradedAnswerIsASuccess() async throws {
        let transport = ScriptedTransport([.init(status: 200, headers: ["X-Likyly-Cache": "DEGRADED"], body: ok), .init(status: 200, body: ok2)])
        let likyly = try makeClient(transport)
        let first = try await recommend(likyly)
        XCTAssertEqual(first.recommendationId, "rec_1")
        let second = try await recommend(likyly)
        XCTAssertEqual(second.recommendationId, "rec_2")
        XCTAssertEqual(transport.count, 2)
    }

    func testC8AfterThePauseOneRequestIsSentAndASuccessClosesTheBreaker() async throws {
        let transport = ScriptedTransport([timedOut(), .init(status: 200, body: ok)])
        let clock = Clock()
        let likyly = try makeClient(transport, clock: clock)
        await assertFails(likyly) { if case .timeout = $0 { return true }; return false }
        clock.advance(30)
        let answer = try await recommend(likyly)
        XCTAssertEqual(answer.recommendationId, "rec_1")
        XCTAssertEqual(transport.count, 2)
        _ = try await recommend(likyly)
        XCTAssertEqual(transport.count, 3, "closed: every call is sent again")
    }

    func testC9AfterThePauseAnotherFailureOpensANewPause() async throws {
        let transport = ScriptedTransport([timedOut(), status(502), .init(status: 200, body: ok)])
        let clock = Clock()
        let likyly = try makeClient(transport, clock: clock)
        await assertFails(likyly) { if case .timeout = $0 { return true }; return false }
        clock.advance(30)
        await assertFails(likyly) { $0.statusCode == 502 }
        XCTAssertEqual(transport.count, 2)
        clock.advance(29)
        await assertPaused(likyly)
        XCTAssertEqual(transport.count, 2)
        clock.advance(1)
        _ = try await recommend(likyly)
        XCTAssertEqual(transport.count, 3)
    }

    func testC10ClientsSharingAStoreShareTheOpenBreaker() async throws {
        let defaults = UserDefaults(suiteName: "likyly-tests-\(UUID().uuidString)")!
        let clock = Clock()
        let first = ScriptedTransport([status(503)])
        let second = ScriptedTransport([.init(status: 200, body: ok)])
        let a = try makeClient(first, clock: clock, store: UserDefaultsCircuitStore(defaults: defaults))
        let b = try makeClient(second, clock: clock, store: UserDefaultsCircuitStore(defaults: defaults))
        await assertFails(a) { $0.statusCode == 503 }
        await assertPaused(b)
        let event = try await b.events.view(view)
        XCTAssertTrue(event.skipped)
        XCTAssertEqual(second.count, 0)

        let apart = ScriptedTransport([.init(status: 200, body: ok)])
        _ = try await recommend(try makeClient(apart, clock: clock)) // its own store: not affected
        XCTAssertEqual(apart.count, 1)
    }

    func testC11TheTimeLimitStartsWhenTheCallIsSent() async throws {
        let transport = ScriptedTransport([.init(status: 200, body: ok, delay: 0.3)])
        let clock = Clock()
        let likyly = try makeClient(transport, clock: clock, recommendTimeout: 1.5)
        clock.advance(5) // this block waited for another one first
        let answer = try await recommend(likyly) // its own call still has its whole limit
        XCTAssertEqual(answer.recommendationId, "rec_1")
        XCTAssertEqual(transport.requests[0].timeoutInterval, 1.5)

        let defaults = ScriptedTransport([.init(status: 200, body: recorded)])
        let client = try makeClient(defaults)
        try await client.events.view(view)
        XCTAssertEqual(defaults.requests[0].timeoutInterval, 2, "events: 2 s")
    }

    func testC12EventsAreSkippedWhileTheBreakerIsOpen() async throws {
        let transport = ScriptedTransport([status(503), .init(status: 200, body: recorded)])
        let clock = Clock()
        let likyly = try makeClient(transport, clock: clock)
        await XCTAssertThrowsAsync { try await likyly.events.view(self.view) } // an event trips it too
        let click = try await likyly.events.click(view)
        XCTAssertTrue(click.skipped)
        let batch = try await likyly.events.trackMany([TypedEvent("view", view)])
        XCTAssertTrue(batch.skipped)
        let identify = try await likyly.events.identify(userId: "u", sessionId: "s")
        XCTAssertTrue(identify.skipped)
        await assertPaused(likyly) // one breaker for recommendations and events
        XCTAssertEqual(transport.count, 1)

        clock.advance(30)
        let sent = try await likyly.events.view(view)
        XCTAssertFalse(sent.skipped)
        XCTAssertEqual(transport.count, 2)
    }

    func testC13TheLastGoodAnswerYoungerThan24HoursIsShown() async throws {
        let transport = ScriptedTransport([.init(status: 200, body: ok), timedOut(), status(503)])
        let clock = Clock()
        let likyly = try makeClient(transport, clock: clock, lastGoodAnswer: true)
        let fresh = try await recommend(likyly)
        XCTAssertEqual(fresh.recommendationId, "rec_1")
        clock.advance(23 * 3600)
        let failing = try await recommend(likyly)
        XCTAssertEqual(failing.recommendationId, "rec_1", "the failing call itself falls back")
        let paused = try await recommend(likyly)
        XCTAssertEqual(paused.recommendationId, "rec_1", "and so does a call while the breaker is open")
        XCTAssertEqual(transport.count, 2)

        do {
            _ = try await recommend(likyly, item: "SKU-2")
            XCTFail("another context has no answer of its own")
        } catch LikylyError.paused {}

        clock.advance(3600) // 24 h old: too old, and the pause is over
        await assertFails(likyly) { $0.statusCode == 503 }
        XCTAssertEqual(transport.count, 3)
    }

    func testC14WithNoLastGoodAnswerTheAppShowsItsOwnFallback() async throws {
        let transport = ScriptedTransport([timedOut()])
        let likyly = try makeClient(transport, lastGoodAnswer: true)
        await assertFails(likyly) { if case .timeout = $0 { return true }; return false }
        await assertPaused(likyly)
        XCTAssertEqual(transport.count, 1)
    }

    // MARK: - what the breaker leaves alone

    func testOtherCallsIgnoreTheBreaker() async throws {
        let transport = ScriptedTransport([status(503), .init(status: 200, body: ["recommendation_id": "r", "strategy": "popular", "items": [[String: Any]]()])])
        let likyly = try makeClient(transport)
        await assertFails(likyly) { $0.statusCode == 503 }
        _ = try await likyly.recommendations.popular()
        XCTAssertEqual(transport.count, 2)
    }

    func testTheBreakerCanBeTurnedOff() async throws {
        let transport = ScriptedTransport([status(503), .init(status: 200, body: recorded)])
        let likyly = try makeClient(transport, circuitBreaker: false)
        let result = try await likyly.events.view(EventInput(itemId: "i", userId: "u", eventId: "e1"))
        XCTAssertFalse(result.skipped)
        XCTAssertEqual(transport.count, 2, "retried as before")
    }

    func testTheDefaultStoreIsTheAppsUserDefaults() throws {
        let defaults = UserDefaults(suiteName: "likyly-tests-\(UUID().uuidString)")!
        let store = UserDefaultsCircuitStore(defaults: defaults)
        store.set("likyly:circuit:https://api.likyly.com", "123", ttl: 30)
        XCTAssertEqual(UserDefaultsCircuitStore(defaults: defaults).get("likyly:circuit:https://api.likyly.com"), "123",
                       "another client of the app (or the next launch) reads it back")
        XCTAssertTrue(LikylyOptions().circuitStore is UserDefaultsCircuitStore)
    }
}
