package com.likyly

import kotlinx.coroutines.runBlocking
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.nio.file.Files
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/** The shared resilience cases C1-C14 of docs/RESILIENCE.md: time limit, circuit breaker and fallback. */
class ResilienceTest {
    private fun answer(id: String = "rec_1") =
        mapOf("recommendation_id" to id, "placement" to "pdp", "strategy_used" to "hybrid", "items" to emptyList<Any>())

    private val recorded = mapOf("message" to "ok", "event_id" to null, "duplicate" to false)
    private val down = mapOf("detail" to "down")
    private val pdp = PlacementRequest("pdp", PlacementContext(itemId = "SKU-1"))
    private val view = EventInput(itemId = "SKU-1", sessionId = "s")

    /** The placement cache is off here, so that every call reaches the transport or the breaker. */
    private fun client(options: LikylyOptions = LikylyOptions()) = TestClient(options.copy(cache = null))

    private suspend fun TestClient.recommend(request: PlacementRequest = pdp) = likyly.recommend(request)

    // ---- what trips the breaker

    @Test
    fun c1_noAnswerWithinTheTimeLimitOpensTheBreaker() = runBlocking {
        val t = client()
        t.transport.fail(SocketTimeoutException("slow")).reply(200, answer())
        assertFailsWith<TimeoutException> { t.recommend() }
        assertEquals(1, t.transport.requests.size, "sent once: no retry inside the screen's time")
        t.clock += 29_000
        val paused = assertFailsWith<PausedException> { t.recommend() }
        assertEquals(1, paused.retryInSeconds)
        assertFailsWith<PausedException> { t.likyly.recommendations.get() }
        assertEquals(1, t.transport.requests.size, "a second call within 30 s sends no request")
    }

    @Test
    fun c1_theTimeLimitCutsASlowAnswer() = runBlocking {
        val t = client(LikylyOptions(recommendTimeoutMillis = 200))
        t.transport.replyAfter(10_000, 200, answer())
        val started = System.currentTimeMillis()
        val e = assertFailsWith<TimeoutException> { t.recommend() }
        assertEquals(200, e.timeoutMillis)
        assertTrue(System.currentTimeMillis() - started < 5_000)
        assertFailsWith<PausedException> { t.recommend() }
    }

    @Test
    fun c2_aNetworkErrorOpensTheBreaker() = runBlocking {
        val t = client()
        t.transport.fail(ConnectException("connection refused")).reply(200, answer())
        assertFailsWith<NetworkException> { t.recommend() }
        assertFailsWith<PausedException> { t.recommend() }
        assertEquals(1, t.transport.requests.size)
    }

    @Test
    fun c3_a5xxOpensTheBreaker() = runBlocking {
        for (status in listOf(500, 502, 503)) {
            val t = client()
            t.transport.reply(status, down).reply(200, answer())
            val e = assertFailsWith<ApiException> { t.recommend() }
            assertEquals(status, e.statusCode)
            assertFailsWith<PausedException> { t.recommend() }
            assertEquals(1, t.transport.requests.size, "$status")
        }
    }

    @Test
    fun c4_a429WithoutRetryAfterOpensItFor30Seconds() = runBlocking {
        val t = client()
        t.transport.reply(429, down).reply(200, answer())
        assertFailsWith<RateLimitException> { t.recommend() }
        t.clock += 29_999
        assertFailsWith<PausedException> { t.recommend() }
        t.clock += 1
        t.recommend()
        assertEquals(2, t.transport.requests.size)
    }

    @Test
    fun c5_retryAfterSetsThePauseBetween1And300Seconds() = runBlocking {
        val t = client()
        t.transport.reply(429, down, mapOf("Retry-After" to "120")).reply(503, down, mapOf("Retry-After" to "3600")).reply(200, answer())
        assertFailsWith<RateLimitException> { t.recommend() }
        t.clock += 119_000
        assertFailsWith<PausedException> { t.recommend() }
        t.clock += 1_000
        assertFailsWith<ApiException> { t.recommend() } // sent: the 503 with Retry-After: 3600
        assertEquals(2, t.transport.requests.size)
        t.clock += 299_000
        assertFailsWith<PausedException> { t.recommend() }
        t.clock += 1_000
        t.recommend()
        assertEquals(3, t.transport.requests.size)
    }

    @Test
    fun c5_retryAfterAsAnHttpDate() = runBlocking {
        val fmt = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US).apply { timeZone = TimeZone.getTimeZone("GMT") }
        val t = client()
        t.transport.reply(503, down, mapOf("Retry-After" to fmt.format(Date(System.currentTimeMillis() + 120_000)))).reply(200, answer())
        assertFailsWith<ApiException> { t.recommend() }
        t.clock += 100_000
        assertFailsWith<PausedException> { t.recommend() }
        t.clock += 25_000
        t.recommend()
        assertEquals(2, t.transport.requests.size)
    }

    @Test
    fun c6_aClientErrorIsRaisedAndNeverTripsTheBreaker() = runBlocking {
        for (status in listOf(400, 401, 403, 404, 409, 422)) {
            val t = client()
            t.transport.reply(status, mapOf("detail" to "setup problem")).reply(200, answer())
            val e = assertFailsWith<LikylyException> { t.recommend() }
            assertEquals(status, e.httpStatus, "$status")
            assertEquals("rec_1", t.recommend().recommendationId, "$status: the next call sends a request")
            assertEquals(2, t.transport.requests.size, "$status")
        }
    }

    @Test
    fun c7_aDegradedAnswerIsASuccess() = runBlocking {
        val t = client()
        t.transport.reply(200, answer("rec_1"), mapOf("X-Likyly-Cache" to "DEGRADED")).reply(200, answer("rec_2"))
        assertEquals("rec_1", t.recommend().recommendationId)
        assertEquals("rec_2", t.recommend().recommendationId)
        assertEquals(2, t.transport.requests.size)
    }

    @Test
    fun c8_afterThePauseOneRequestIsSentAndASuccessClosesTheBreaker() = runBlocking {
        val t = client()
        t.transport.fail(SocketTimeoutException("slow")).reply(200, answer()).reply(200, answer())
        assertFailsWith<TimeoutException> { t.recommend() }
        t.clock += 30_000
        assertEquals("rec_1", t.recommend().recommendationId)
        assertEquals(2, t.transport.requests.size)
        t.recommend()
        assertEquals(3, t.transport.requests.size, "closed: every call is sent again")
    }

    @Test
    fun c9_afterThePauseAnotherFailureOpensANewPause() = runBlocking {
        val t = client()
        t.transport.fail(SocketTimeoutException("slow")).reply(502, down).reply(200, answer())
        assertFailsWith<TimeoutException> { t.recommend() }
        t.clock += 30_000
        assertFailsWith<ApiException> { t.recommend() }
        assertEquals(2, t.transport.requests.size)
        t.clock += 29_000
        assertFailsWith<PausedException> { t.recommend() }
        assertEquals(2, t.transport.requests.size)
        t.clock += 1_000
        t.recommend()
        assertEquals(3, t.transport.requests.size)
    }

    @Test
    fun c10_clientsSharingAStoreShareTheOpenBreaker() = runBlocking {
        val dir = Files.createTempDirectory("likyly").toFile()
        val first = client(LikylyOptions(circuitStore = FileCircuitStore(dir)))
        val second = client(LikylyOptions(circuitStore = FileCircuitStore(dir))) // another client - or the app relaunched
        first.transport.reply(503, down)
        assertFailsWith<ApiException> { first.recommend() }
        assertFailsWith<PausedException> { second.recommend() }
        assertTrue(second.likyly.events.view(view).skipped)
        assertTrue(second.transport.requests.isEmpty())

        val apart = client() // its own store: not affected
        apart.transport.reply(200, answer())
        apart.recommend()
        assertEquals(1, apart.transport.requests.size)
        dir.deleteRecursively()
    }

    @Test
    fun c11_theTimeLimitStartsWhenTheCallIsSent() = runBlocking {
        val t = client(LikylyOptions(recommendTimeoutMillis = 1_500))
        t.transport.replyAfter(300, 200, answer()).reply(200, recorded)
        t.clock += 5_000 // this block waited for another one first
        assertEquals("rec_1", t.recommend().recommendationId) // its own call still has its whole limit
        t.likyly.events.view(view)
        assertEquals(listOf(1_500L, 2_000L), t.transport.requests.map { it.timeoutMillis })
    }

    @Test
    fun c12_eventsAreSkippedWhileTheBreakerIsOpen() = runBlocking {
        val t = client()
        t.transport.reply(503, down).reply(200, recorded)
        assertFailsWith<ApiException> { t.likyly.events.view(view) } // an event trips it too
        val started = System.currentTimeMillis()
        assertTrue(t.likyly.events.click(view).skipped)
        assertTrue(t.likyly.events.trackMany(listOf(TypedEvent("view", view))).skipped)
        assertTrue(t.likyly.events.identify("u", "s").skipped)
        assertTrue(System.currentTimeMillis() - started < 1_000)
        assertFailsWith<PausedException> { t.recommend() } // one breaker for recommendations and events
        assertEquals(1, t.transport.requests.size)

        t.clock += 30_000
        assertFalse(t.likyly.events.view(view).skipped)
        assertEquals(2, t.transport.requests.size)
    }

    @Test
    fun c13_theLastGoodAnswerYoungerThan24HoursIsShown() = runBlocking {
        val t = client(LikylyOptions(lastGoodAnswer = true))
        t.transport.reply(200, answer()).fail(SocketTimeoutException("slow")).reply(503, down)
        assertEquals("rec_1", t.recommend().recommendationId)
        t.clock += 23 * 3_600_000L
        assertEquals("rec_1", t.recommend().recommendationId, "the failing call itself falls back")
        assertEquals("rec_1", t.recommend().recommendationId, "and so does a call while the breaker is open")
        assertEquals(2, t.transport.requests.size)

        assertFailsWith<PausedException>("another context has no answer of its own") {
            t.recommend(PlacementRequest("pdp", PlacementContext(itemId = "SKU-2")))
        }

        t.clock += 3_600_000L // 24 h old: too old, and the pause is over
        assertFailsWith<ApiException> { t.recommend() }
        assertEquals(3, t.transport.requests.size)
    }

    @Test
    fun c14_withNoLastGoodAnswerTheAppShowsItsOwnFallback() = runBlocking {
        val t = client(LikylyOptions(lastGoodAnswer = true))
        t.transport.fail(SocketTimeoutException("slow"))
        assertFailsWith<TimeoutException> { t.recommend() }
        assertFailsWith<PausedException> { t.recommend() }
        assertEquals(1, t.transport.requests.size)
    }

    // ---- what the breaker leaves alone

    @Test
    fun otherCallsIgnoreTheBreaker() = runBlocking {
        val t = client()
        t.transport.reply(503, down).reply(200, mapOf("recommendation_id" to "r", "strategy" to "popular", "items" to emptyList<Any>()))
        assertFailsWith<ApiException> { t.recommend() }
        t.likyly.recommendations.popular()
        assertEquals(2, t.transport.requests.size)
    }

    @Test
    fun aStoreThatFailsNeverBlocksLikyly() = runBlocking {
        val broken = object : CircuitStore {
            override fun get(key: String): String? = throw IOException("storage down")
            override fun set(key: String, value: String, ttlMillis: Long): Unit = throw IOException("storage down")
        }
        val t = client(LikylyOptions(circuitStore = broken))
        t.transport.reply(503, down).reply(200, answer())
        assertFailsWith<ApiException> { t.recommend() }
        t.recommend()
        assertEquals(2, t.transport.requests.size)
    }

    @Test
    fun theBreakerCanBeTurnedOff() = runBlocking {
        val t = client(LikylyOptions(circuitBreaker = false))
        t.transport.reply(503, down).reply(200, recorded)
        assertFalse(t.likyly.events.view(EventInput(itemId = "i", userId = "u", eventId = "e1")).skipped)
        assertEquals(2, t.transport.requests.size, "retried as before")
    }

    @Test
    fun clearingTheCacheEndsThePause() = runBlocking {
        val t = client()
        t.transport.reply(503, down).reply(200, answer())
        assertFailsWith<ApiException> { t.recommend() }
        t.likyly.clearRecommendationCache()
        t.recommend()
        assertEquals(2, t.transport.requests.size)
    }

    @Test
    fun byDefaultEveryClientOfTheAppSharesOneStore() {
        val store = InMemoryCircuitStore.shared
        assertSame(store, InMemoryCircuitStore.shared)
        assertNull(LikylyOptions().circuitStore)
    }
}
