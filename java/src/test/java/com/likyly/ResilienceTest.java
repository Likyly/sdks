package com.likyly;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.likyly.FakeTransport.Step;
import com.likyly.error.ApiException;
import com.likyly.error.CircuitOpenException;
import com.likyly.error.LikylyException;
import com.likyly.error.NetworkException;
import com.likyly.error.RateLimitException;
import com.likyly.error.TimeoutException;
import com.likyly.model.EventInput;
import com.likyly.model.IdentifyInput;
import com.likyly.model.PlacementContext;
import com.likyly.model.PlacementRecommendOptions;
import com.likyly.model.PlacementRecommendResponse;
import com.likyly.model.RecommendationRequest;
import com.likyly.model.TypedEventInput;
import com.likyly.resilience.CircuitStore;
import com.likyly.resilience.InMemoryCircuitStore;
import java.io.IOException;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

/** The shared resilience cases C1-C14 of docs/RESILIENCE.md: time limit, circuit breaker and fallback. */
class ResilienceTest {
    static final String PLACEMENT = "{\"recommendation_id\":\"rec_1\",\"placement\":\"pdp\",\"strategy_used\":\"hybrid\",\"items\":[]}";
    static final String PLACEMENT_2 = "{\"recommendation_id\":\"rec_2\",\"placement\":\"pdp\",\"strategy_used\":\"hybrid\",\"items\":[]}";
    static final String EVT = "{\"message\":\"ok\",\"event_id\":null,\"duplicate\":false}";
    static final String ITEM = "{\"item_id\":\"a\",\"title\":\"t\"}";
    static final PlacementRecommendOptions PDP = PlacementRecommendOptions.builder().placement("pdp")
        .context(PlacementContext.builder().itemId("SKU-1").build()).build();
    static final EventInput VIEW = EventInput.builder().itemId("SKU-1").sessionId("s").build();

    /** A client on a fake transport and a settable clock (starts at the real time, for HTTP-date Retry-After). */
    static final class Rig {
        final FakeTransport transport;
        final AtomicLong clock = new AtomicLong(System.currentTimeMillis());
        final Likyly client;

        Rig(Likyly.Builder builder, Step... steps) {
            transport = new FakeTransport(List.of(steps));
            client = builder.apiKey("pk_test").baseUrl("https://api.example.test").transport(transport)
                .sleeper(ms -> { }).random(() -> 1.0).clock(clock::get).build();
        }

        Rig(Step... steps) {
            this(Likyly.builder(), steps);
        }

        void advance(Duration d) {
            clock.addAndGet(d.toMillis());
        }

        int sent() {
            return transport.calls.size();
        }

        PlacementRecommendResponse recommend() {
            return client.placements().recommend(PDP);
        }
    }

    static Step timeout() {
        return Step.fail(new HttpTimeoutException("slow"));
    }

    // ---- what trips the breaker

    @Test
    void c1_noAnswerWithinTheTimeLimitOpensTheBreaker() {
        Rig r = new Rig(timeout(), Step.ok(PLACEMENT));
        assertThrows(TimeoutException.class, r::recommend);
        assertEquals(1, r.sent(), "sent once: no retry inside the page's time");
        r.advance(Duration.ofSeconds(29));
        CircuitOpenException open = assertThrows(CircuitOpenException.class, r::recommend);
        assertEquals(1.0, open.retryAfter());
        assertThrows(CircuitOpenException.class, () -> r.client.recommendations().get(RecommendationRequest.builder().build()));
        assertEquals(1, r.sent(), "a second call within 30 s sends no request");
    }

    @Test
    void c2_aNetworkErrorOpensTheBreaker() {
        Rig r = new Rig(Step.fail(new IOException("connection refused")), Step.ok(PLACEMENT));
        assertThrows(NetworkException.class, r::recommend);
        assertThrows(CircuitOpenException.class, r::recommend);
        assertEquals(1, r.sent());
    }

    @ParameterizedTest
    @ValueSource(ints = {500, 502, 503})
    void c3_a5xxOpensTheBreaker(int status) {
        Rig r = new Rig(Step.status(status, "{\"detail\":\"down\"}"), Step.ok(PLACEMENT));
        ApiException e = assertThrows(ApiException.class, r::recommend);
        assertEquals(status, e.statusCode());
        assertThrows(CircuitOpenException.class, r::recommend);
        assertEquals(1, r.sent());
    }

    @Test
    void c4_a429WithoutRetryAfterOpensItFor30Seconds() {
        Rig r = new Rig(Step.status(429, "{\"detail\":\"slow down\"}"), Step.ok(PLACEMENT));
        assertThrows(RateLimitException.class, r::recommend);
        r.advance(Duration.ofMillis(29_999));
        assertThrows(CircuitOpenException.class, r::recommend);
        r.advance(Duration.ofMillis(1));
        r.recommend();
        assertEquals(2, r.sent());
    }

    @Test
    void c5_retryAfterSetsThePauseBetween1And300Seconds() {
        Rig r = new Rig(Step.status(429, Map.of("retry-after", "120"), "{\"detail\":\"x\"}"),
            Step.status(503, Map.of("retry-after", "3600"), "{\"detail\":\"x\"}"), Step.ok(PLACEMENT));
        assertThrows(RateLimitException.class, r::recommend);
        r.advance(Duration.ofSeconds(119));
        assertThrows(CircuitOpenException.class, r::recommend);
        r.advance(Duration.ofSeconds(1));
        assertThrows(ApiException.class, r::recommend); // sent: the 503 with Retry-After: 3600
        assertEquals(2, r.sent());
        r.advance(Duration.ofSeconds(299));
        assertThrows(CircuitOpenException.class, r::recommend);
        r.advance(Duration.ofSeconds(1));
        r.recommend();
        assertEquals(3, r.sent());
    }

    @Test
    void c5_retryAfterAsAnHttpDate() {
        String date = DateTimeFormatter.RFC_1123_DATE_TIME.format(Instant.now().plusSeconds(120).atOffset(ZoneOffset.UTC));
        Rig r = new Rig(Step.status(503, Map.of("retry-after", date), "{\"detail\":\"x\"}"), Step.ok(PLACEMENT));
        assertThrows(ApiException.class, r::recommend);
        r.advance(Duration.ofSeconds(100));
        assertThrows(CircuitOpenException.class, r::recommend);
        r.advance(Duration.ofSeconds(25));
        r.recommend();
        assertEquals(2, r.sent());
    }

    @Test
    void c5_aTinyRetryAfterStillPausesOneSecond() {
        Rig r = new Rig(Step.status(429, Map.of("retry-after", "0"), "{\"detail\":\"x\"}"), Step.ok(PLACEMENT));
        assertThrows(RateLimitException.class, r::recommend);
        r.advance(Duration.ofMillis(999));
        assertThrows(CircuitOpenException.class, r::recommend);
        r.advance(Duration.ofMillis(1));
        r.recommend();
    }

    @ParameterizedTest
    @ValueSource(ints = {400, 401, 403, 404, 409, 422})
    void c6_aClientErrorIsRaisedAndNeverTripsTheBreaker(int status) {
        Rig r = new Rig(Step.status(status, "{\"detail\":\"setup problem\"}"), Step.ok(PLACEMENT));
        LikylyException e = assertThrows(LikylyException.class, r::recommend);
        assertEquals(status, e.statusCode());
        assertEquals("rec_1", r.recommend().recommendationId(), "the next call sends a request");
        assertEquals(2, r.sent());
    }

    @Test
    void c7_aDegradedAnswerIsASuccess() {
        Rig r = new Rig(Step.status(200, Map.of("x-likyly-cache", "DEGRADED"), PLACEMENT), Step.ok(PLACEMENT_2));
        assertEquals("rec_1", r.recommend().recommendationId());
        assertEquals("rec_2", r.recommend().recommendationId());
        assertEquals(2, r.sent());
    }

    @Test
    void c8_afterThePauseOneRequestIsSentAndASuccessClosesTheBreaker() {
        Rig r = new Rig(timeout(), Step.ok(PLACEMENT));
        assertThrows(TimeoutException.class, r::recommend);
        r.advance(Duration.ofSeconds(30));
        assertEquals("rec_1", r.recommend().recommendationId());
        assertEquals(2, r.sent());
        r.recommend();
        assertEquals(3, r.sent(), "closed: every call is sent again");
    }

    @Test
    void c9_afterThePauseAnotherFailureOpensANewPause() {
        Rig r = new Rig(timeout(), Step.status(502, "{\"detail\":\"x\"}"), Step.ok(PLACEMENT));
        assertThrows(TimeoutException.class, r::recommend);
        r.advance(Duration.ofSeconds(30));
        assertThrows(ApiException.class, r::recommend);
        assertEquals(2, r.sent());
        r.advance(Duration.ofSeconds(29));
        assertThrows(CircuitOpenException.class, r::recommend);
        assertEquals(2, r.sent());
        r.advance(Duration.ofSeconds(1));
        r.recommend();
        assertEquals(3, r.sent());
    }

    @Test
    void c10_clientsSharingAStoreShareTheOpenBreaker() {
        CircuitStore shared = new InMemoryCircuitStore();
        Rig first = new Rig(Likyly.builder().circuitStore(shared), Step.status(503, "{\"detail\":\"x\"}"));
        Rig second = new Rig(Likyly.builder().circuitStore(shared), Step.ok(PLACEMENT));
        assertThrows(ApiException.class, first::recommend);
        assertThrows(CircuitOpenException.class, second::recommend);
        assertTrue(second.client.events().view(VIEW).skipped());
        assertEquals(0, second.sent());

        Rig apart = new Rig(Step.ok(PLACEMENT)); // its own store: not affected
        apart.recommend();
        assertEquals(1, apart.sent());
    }

    @Test
    void c11_theTimeLimitStartsWhenTheCallIsSent() {
        Rig r = new Rig(Step.ok(PLACEMENT), Step.ok(EVT), Step.ok(ITEM));
        r.advance(Duration.ofMillis(1_500)); // this block waited for another one first
        r.recommend();
        r.client.events().view(VIEW);
        r.client.items().get("a");
        assertEquals(List.of(Duration.ofSeconds(2), Duration.ofSeconds(2), Duration.ofSeconds(10)), r.transport.timeouts,
            "the whole limit for each call; other calls keep the client's timeout");

        Rig tuned = new Rig(Likyly.builder().recommendTimeout(Duration.ofMillis(800)).eventTimeout(Duration.ofMillis(500)),
            Step.ok(PLACEMENT), Step.ok(EVT));
        tuned.recommend();
        tuned.client.events().view(VIEW);
        assertEquals(List.of(Duration.ofMillis(800), Duration.ofMillis(500)), tuned.transport.timeouts);
    }

    @Test
    void c12_eventsAreSkippedWhileTheBreakerIsOpen() {
        Rig r = new Rig(Step.status(503, "{\"detail\":\"x\"}"), Step.ok(EVT));
        assertThrows(ApiException.class, () -> r.client.events().view(VIEW)); // an event trips it too
        assertTrue(r.client.events().click(VIEW).skipped());
        assertTrue(r.client.events().trackMany(List.of(TypedEventInput.of("view", VIEW))).skipped());
        assertTrue(r.client.events().identify(new IdentifyInput("u", "s")).skipped());
        assertThrows(CircuitOpenException.class, r::recommend); // one breaker for recommendations and events
        assertEquals(1, r.sent());

        r.advance(Duration.ofSeconds(30));
        assertFalse(r.client.events().view(VIEW).skipped());
        assertEquals(2, r.sent());
    }

    @Test
    void c13_theLastGoodAnswerYoungerThan24HoursIsShown() {
        Rig r = new Rig(Likyly.builder().lastGoodAnswer(true), Step.ok(PLACEMENT), timeout(), Step.status(503, "{\"detail\":\"x\"}"));
        assertEquals("rec_1", r.recommend().recommendationId());
        r.advance(Duration.ofHours(23));
        assertEquals("rec_1", r.recommend().recommendationId(), "the failing call itself falls back");
        assertEquals("rec_1", r.recommend().recommendationId(), "and so does a call while the breaker is open");
        assertEquals(2, r.sent());

        PlacementRecommendOptions other = PlacementRecommendOptions.builder().placement("pdp")
            .context(PlacementContext.builder().itemId("SKU-2").build()).build();
        assertThrows(CircuitOpenException.class, () -> r.client.placements().recommend(other), "another context has no answer of its own");

        r.advance(Duration.ofHours(1)); // 24 h old: too old, and the pause is over
        assertThrows(ApiException.class, r::recommend);
        assertEquals(3, r.sent());
    }

    @Test
    void c14_withNoLastGoodAnswerTheCallerShowsItsOwnFallback() {
        Rig r = new Rig(Likyly.builder().lastGoodAnswer(true), timeout());
        assertThrows(TimeoutException.class, r::recommend);
        assertThrows(CircuitOpenException.class, r::recommend);
        assertEquals(1, r.sent());
    }

    // ---- what the breaker leaves alone

    @Test
    void backOfficeCallsIgnoreTheBreaker() {
        Rig r = new Rig(Step.status(503, "{\"detail\":\"x\"}"), Step.ok(ITEM));
        assertThrows(ApiException.class, r::recommend);
        assertEquals("a", r.client.items().get("a").itemId());
        assertEquals(2, r.sent());
    }

    @Test
    void aStoreThatFailsNeverBlocksLikyly() {
        CircuitStore broken = new CircuitStore() {
            @Override
            public String get(String key) {
                throw new IllegalStateException("redis down");
            }

            @Override
            public void set(String key, String value, Duration ttl) {
                throw new IllegalStateException("redis down");
            }
        };
        Rig r = new Rig(Likyly.builder().circuitStore(broken), Step.status(503, "{\"detail\":\"x\"}"), Step.ok(PLACEMENT));
        assertThrows(ApiException.class, r::recommend);
        r.recommend();
        assertEquals(2, r.sent());
    }

    @Test
    void theBreakerCanBeTurnedOffForBackOfficeJobs() {
        Rig r = new Rig(Likyly.builder().circuitBreaker(false), Step.status(503, "{\"detail\":\"x\"}"), Step.ok(EVT));
        assertFalse(r.client.events().view(EventInput.builder().itemId("i").userId("u").eventId("e1").build()).skipped());
        assertEquals(2, r.sent(), "retried as before");
    }
}
