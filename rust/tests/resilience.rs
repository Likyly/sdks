//! The resilience contract's shared test cases (docs/RESILIENCE.md): one test per case, named with its id.
mod common;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::*;
use likyly::*;
use serde_json::{json, Value};

const START: u64 = 1_800_000_000_000;

/// A clock the test moves by hand (epoch milliseconds).
#[derive(Clone)]
struct Clock(Arc<AtomicU64>);

impl Clock {
    fn new() -> Self {
        Clock(Arc::new(AtomicU64::new(START)))
    }
    fn advance(&self, d: Duration) {
        self.0.fetch_add(d.as_millis() as u64, Ordering::SeqCst);
    }
    fn hook(&self) -> Arc<dyn Fn() -> u64 + Send + Sync> {
        let now = self.0.clone();
        Arc::new(move || now.load(Ordering::SeqCst))
    }
}

fn placement_answer(id: &str) -> Value {
    json!({ "recommendation_id": id, "placement": "pdp-related", "strategy_used": "content", "items": [{ "item_id": "SKU-1" }] })
}

fn pdp(item: &str) -> PlacementRecommendOptions {
    PlacementRecommendOptions {
        context: Some(PlacementContext { item_id: Some(item.into()), ..Default::default() }),
        ..PlacementRecommendOptions::new("pdp-related")
    }
}

fn client(steps: Vec<Step>, clock: &Clock) -> Harness {
    let hook = clock.hook();
    harness_with(steps, move |b| b.testing_clock(hook))
}

fn client_with_fallback(steps: Vec<Step>, clock: &Clock) -> Harness {
    let hook = clock.hook();
    harness_with(steps, move |b| b.testing_clock(hook).last_good_fallback(true))
}

async fn recommend(h: &Harness) -> Result<PlacementRecommendResponse, Error> {
    h.client.placements().recommend(pdp("SKU-456")).await
}

/// After a first failure: still paused just before `pause`, a request again right after it.
async fn assert_paused_for(h: &Harness, clock: &Clock, pause: Duration) {
    let sent = h.transport.count();
    clock.advance(pause - Duration::from_millis(1));
    let err = recommend(h).await.unwrap_err();
    assert!(matches!(err, Error::CircuitOpen(_)), "{err:?}");
    assert_eq!(err.retry_after(), Some(Duration::from_millis(1)));
    assert_eq!(h.transport.count(), sent, "no request while the breaker is open");
    clock.advance(Duration::from_millis(1));
    let _ = recommend(h).await;
    assert_eq!(h.transport.count(), sent + 1, "the pause is over: the next call is sent");
}

#[tokio::test]
async fn c1_no_answer_within_the_time_limit_opens_the_breaker() {
    let clock = Clock::new();
    let h = client(vec![Step::timeout(), Step::ok(placement_answer("r"))], &clock);
    let err = recommend(&h).await.unwrap_err();
    assert!(matches!(err, Error::Timeout(TimeoutError { timeout }) if timeout == Duration::from_secs(2)), "{err:?}");
    assert_eq!(h.transport.count(), 1, "no retry");
    assert_eq!(h.call(0).timeout, Duration::from_secs(2));

    let err = recommend(&h).await.unwrap_err();
    assert!(matches!(&err, Error::CircuitOpen(CircuitOpenError { retry_after }) if *retry_after == Duration::from_secs(30)));
    assert_eq!(h.transport.count(), 1, "a second call within 30 s sends no request");
    assert_paused_for(&h, &clock, Duration::from_secs(30)).await;
}

#[tokio::test]
async fn c2_a_network_error_opens_the_breaker() {
    let clock = Clock::new();
    let h = client(vec![Step::fail(TransportError::Network("connection refused".into())), Step::ok(placement_answer("r"))], &clock);
    assert!(matches!(recommend(&h).await, Err(Error::Network(_))));
    assert_eq!(h.transport.count(), 1);
    assert!(matches!(recommend(&h).await, Err(Error::CircuitOpen(_))));
    assert_eq!(h.transport.count(), 1);
    assert_paused_for(&h, &clock, Duration::from_secs(30)).await;
}

#[tokio::test]
async fn c3_a_500_502_or_503_opens_the_breaker() {
    for status in [500u16, 502, 503] {
        let clock = Clock::new();
        let h = client(vec![Step::status(status, json!({ "detail": "down" })), Step::ok(placement_answer("r"))], &clock);
        let err = recommend(&h).await.unwrap_err();
        assert_eq!(err.status_code(), Some(status));
        assert_eq!(h.transport.count(), 1, "status {status}: no retry");
        assert!(matches!(recommend(&h).await, Err(Error::CircuitOpen(_))), "status {status}");
        assert_eq!(h.transport.count(), 1);
        assert_paused_for(&h, &clock, Duration::from_secs(30)).await;
    }
}

#[tokio::test]
async fn c4_a_429_without_retry_after_opens_the_breaker_for_30_s() {
    let clock = Clock::new();
    let h = client(vec![Step::status(429, json!({ "detail": "slow down" })), Step::ok(placement_answer("r"))], &clock);
    assert!(matches!(recommend(&h).await, Err(Error::RateLimit(_))));
    assert_eq!(h.transport.count(), 1);
    assert!(h.sleeps().is_empty(), "no retry, no wait");
    assert_paused_for(&h, &clock, Duration::from_secs(30)).await;
}

#[tokio::test]
async fn c5_retry_after_sets_the_pause_capped_at_300_s() {
    for status in [429u16, 503] {
        let clock = Clock::new();
        let h = client(
            vec![
                Step::status(status, json!({ "detail": "x" })).header("Retry-After", "120"),
                Step::status(status, json!({ "detail": "x" })).header("Retry-After", "3600"),
                Step::ok(placement_answer("r")),
            ],
            &clock,
        );
        assert!(recommend(&h).await.is_err());
        assert!(
            matches!(recommend(&h).await, Err(Error::CircuitOpen(CircuitOpenError { retry_after })) if retry_after == Duration::from_secs(120))
        );
        // 120 s later the second failure (Retry-After: 3600) opens it for 300 s, the longest pause.
        clock.advance(Duration::from_secs(120));
        assert_eq!(recommend(&h).await.unwrap_err().status_code(), Some(status));
        assert_eq!(h.transport.count(), 2);
        assert_paused_for(&h, &clock, Duration::from_secs(300)).await;
    }
}

#[tokio::test]
async fn c5_retry_after_as_an_http_date_and_below_one_second() {
    // Retry-After: 0 -> at least 1 s.
    let clock = Clock::new();
    let h = client(vec![Step::status(503, json!({ "detail": "x" })).header("Retry-After", "0"), Step::ok(placement_answer("r"))], &clock);
    assert!(recommend(&h).await.is_err());
    assert_paused_for(&h, &clock, Duration::from_secs(1)).await;

    // An HTTP date in the past is a 0 s Retry-After too.
    let clock = Clock::new();
    let h = client(
        vec![
            Step::status(429, json!({ "detail": "x" })).header("Retry-After", "Wed, 21 Oct 2015 07:28:00 GMT"),
            Step::ok(placement_answer("r")),
        ],
        &clock,
    );
    assert!(recommend(&h).await.is_err());
    assert_paused_for(&h, &clock, Duration::from_secs(1)).await;
}

#[tokio::test]
async fn c6_a_setup_error_is_returned_and_never_trips_the_breaker() {
    for status in [400u16, 401, 403, 404, 422] {
        let clock = Clock::new();
        let h = client_with_fallback(
            vec![Step::ok(placement_answer("good")), Step::status(status, json!({ "detail": "x" })), Step::ok(placement_answer("r2"))],
            &clock,
        );
        recommend(&h).await.unwrap();
        let err = recommend(&h).await.unwrap_err();
        assert_eq!(err.status_code(), Some(status), "the error reaches the caller, not the last good answer");
        assert_eq!(recommend(&h).await.unwrap().recommendation_id, "r2", "status {status}: the breaker stays closed");
        assert_eq!(h.transport.count(), 3);
    }
}

#[tokio::test]
async fn c7_a_degraded_answer_is_a_success() {
    let clock = Clock::new();
    let h =
        client(vec![Step::ok(placement_answer("degraded")).header("X-Likyly-Cache", "DEGRADED"), Step::ok(placement_answer("r2"))], &clock);
    assert_eq!(recommend(&h).await.unwrap().recommendation_id, "degraded");
    assert_eq!(recommend(&h).await.unwrap().recommendation_id, "r2", "breaker closed");
    assert_eq!(h.transport.count(), 2);
}

#[tokio::test]
async fn c8_after_the_pause_one_request_is_sent_and_a_success_closes_the_breaker() {
    let clock = Clock::new();
    let store = Arc::new(MemoryCircuitStore::with_clock(clock.hook()));
    let hook = clock.hook();
    let shared = store.clone();
    let h = harness_with(vec![Step::down(), Step::ok(placement_answer("back"))], move |b| b.testing_clock(hook).circuit_store(shared));
    assert!(recommend(&h).await.is_err());
    clock.advance(Duration::from_secs(30));
    assert_eq!(recommend(&h).await.unwrap().recommendation_id, "back");
    assert_eq!(h.transport.count(), 2, "one request");
    assert_eq!(recommend(&h).await.unwrap().recommendation_id, "back");
    assert_eq!(h.transport.count(), 3, "closed: every call is sent");
}

#[tokio::test]
async fn c8_a_success_clears_a_record_the_store_still_holds() {
    // A store that keeps entries past their TTL: the success must close the breaker explicitly.
    let clock = Clock::new();
    let store = Arc::new(MapStore::default());
    let hook = clock.hook();
    let shared: Arc<dyn CircuitStore> = store.clone();
    let h = harness_with(vec![Step::down(), Step::ok(placement_answer("back"))], move |b| b.testing_clock(hook).circuit_store(shared));
    assert!(recommend(&h).await.is_err());
    clock.advance(Duration::from_secs(31));
    recommend(&h).await.unwrap();
    assert_eq!(store.get(&format!("likyly:circuit:{BASE_URL}")).as_deref(), Some("0"));
}

#[tokio::test]
async fn c9_after_the_pause_a_new_failure_opens_a_new_pause() {
    let clock = Clock::new();
    let h = client(vec![Step::down(), Step::timeout(), Step::ok(placement_answer("r"))], &clock);
    assert!(recommend(&h).await.is_err());
    clock.advance(Duration::from_secs(30));
    assert!(matches!(recommend(&h).await, Err(Error::Timeout(_))));
    assert_eq!(h.transport.count(), 2);
    assert!(
        matches!(recommend(&h).await, Err(Error::CircuitOpen(CircuitOpenError { retry_after })) if retry_after == Duration::from_secs(30))
    );
    assert_eq!(h.transport.count(), 2);
}

/// A plain shared map, standing in for Redis or a framework cache (ignores TTLs).
#[derive(Default)]
struct MapStore(Mutex<HashMap<String, String>>);

impl CircuitStore for MapStore {
    fn get(&self, key: &str) -> Option<String> {
        self.0.lock().unwrap().get(key).cloned()
    }
    fn set(&self, key: &str, value: String, _ttl: Duration) {
        self.0.lock().unwrap().insert(key.to_string(), value);
    }
}

#[tokio::test]
async fn c10_a_second_client_sharing_the_store_sees_the_open_breaker() {
    let clock = Clock::new();
    let store: Arc<dyn CircuitStore> = Arc::new(MapStore::default());
    let (hook_a, store_a) = (clock.hook(), store.clone());
    let a = harness_with(vec![Step::timeout()], move |b| b.testing_clock(hook_a).circuit_store(store_a));
    let (hook_b, store_b) = (clock.hook(), store.clone());
    let b = harness_with(vec![Step::ok(placement_answer("r"))], move |b| b.testing_clock(hook_b).circuit_store(store_b));

    assert!(recommend(&a).await.is_err());
    assert!(matches!(recommend(&b).await, Err(Error::CircuitOpen(_))));
    let skipped = b.client.events().view(EventInput::for_user("u", "i")).await.unwrap();
    assert!(skipped.skipped);
    assert_eq!(b.transport.count(), 0, "the other process sends nothing");

    // A client of another API address has its own breaker.
    let (hook_c, store_c) = (clock.hook(), store.clone());
    let c = harness_with(vec![Step::ok(placement_answer("r"))], move |b| {
        b.testing_clock(hook_c).circuit_store(store_c).base_url("https://other.example.test")
    });
    recommend(&c).await.unwrap();
}

#[tokio::test]
async fn c11_each_call_gets_its_own_full_time_limit() {
    let clock = Clock::new();
    let h = client(vec![Step::ok(placement_answer("a")), Step::ok(evt())], &clock);
    recommend(&h).await.unwrap();
    // This block waited for another one before sending its own call.
    tokio::time::sleep(Duration::from_millis(30)).await;
    clock.advance(Duration::from_millis(1500));
    h.client.events().view(EventInput::for_user("u", "i")).await.unwrap();
    assert_eq!(h.call(0).timeout, Duration::from_secs(2));
    assert_eq!(h.call(1).timeout, Duration::from_secs(2), "the limit starts when this call is sent");

    // A timeout the caller set applies instead; other calls keep the 10 s default.
    let h = harness_with(vec![Step::ok(placement_answer("a")), Step::ok(item())], |b| b.timeout(Duration::from_millis(800)));
    recommend(&h).await.unwrap();
    assert_eq!(h.call(0).timeout, Duration::from_millis(800));
    let h = harness(vec![Step::ok(item())]);
    h.client.items().get("a").await.unwrap();
    assert_eq!(h.call(0).timeout, Duration::from_secs(10));
    let quick = h.client.with_options(RequestOptions { timeout: Some(Duration::from_millis(500)), max_retries: None });
    let _ = quick.placements().recommend(pdp("x")).await;
    assert_eq!(h.call(1).timeout, Duration::from_millis(500));
}

#[tokio::test]
async fn c12_an_event_while_the_breaker_is_open_sends_nothing_and_does_not_wait() {
    let clock = Clock::new();
    // Any request after the first would hang forever: the test would time out if one were sent.
    let h = client(vec![Step::down(), Step { hang: true, ..Step::ok(evt()) }], &clock);
    assert!(recommend(&h).await.is_err());

    let quick = |f| tokio::time::timeout(Duration::from_millis(200), f);
    let view = quick(h.client.events().view(EventInput { event_id: Some("e1".into()), ..EventInput::for_user("u", "i") }))
        .await
        .expect("not delayed")
        .unwrap();
    assert!(view.skipped && !view.duplicate);
    assert_eq!(view.event_id.as_deref(), Some("e1"));
    let batch = tokio::time::timeout(
        Duration::from_millis(200),
        h.client.events().track_many(&[
            TypedEvent::new("view", EventInput::for_user("u", "1")),
            TypedEvent::new("click", EventInput::for_user("u", "2")),
        ]),
    )
    .await
    .expect("not delayed")
    .unwrap();
    assert_eq!((batch.received, batch.accepted, batch.skipped), (2, 0, true));
    let identify = tokio::time::timeout(Duration::from_millis(200), h.client.events().identify(IdentifyInput::new("u", "s")))
        .await
        .expect("not delayed")
        .unwrap();
    assert!(identify.skipped);
    assert_eq!(h.transport.count(), 1, "no request");
}

#[tokio::test]
async fn c12_an_event_failure_opens_the_breaker_for_recommendations_too() {
    let clock = Clock::new();
    let h = client(vec![Step::timeout(), Step::ok(placement_answer("r"))], &clock);
    assert!(matches!(h.client.events().view(EventInput::for_user("u", "i")).await, Err(Error::Timeout(_))));
    assert!(matches!(recommend(&h).await, Err(Error::CircuitOpen(_))));
    assert_eq!(h.transport.count(), 1);
}

#[tokio::test]
async fn c13_the_last_good_answer_younger_than_24_h_is_returned() {
    let clock = Clock::new();
    let h = client_with_fallback(vec![Step::ok(placement_answer("good")), Step::down(), Step::ok(placement_answer("fresh"))], &clock);
    assert_eq!(recommend(&h).await.unwrap().recommendation_id, "good");

    clock.advance(Duration::from_secs(3600));
    // The failing call itself, then a call while the breaker is open: both get the last good answer.
    assert_eq!(recommend(&h).await.unwrap().recommendation_id, "good");
    assert_eq!(recommend(&h).await.unwrap().recommendation_id, "good");
    assert_eq!(h.transport.count(), 2);

    // Another context has no last good answer: the dedicated error.
    assert!(matches!(h.client.placements().recommend(pdp("SKU-999")).await, Err(Error::CircuitOpen(_))));

    // The legacy calls keep theirs too.
    let clock = Clock::new();
    let h = client_with_fallback(vec![Step::ok(rec()), Step::timeout()], &clock);
    let request = RecommendationRequest { user_id: Some("u".into()), ..Default::default() };
    h.client.recommendations().get(request.clone()).await.unwrap();
    assert_eq!(h.client.recommendations().get(request).await.unwrap().recommendation_id, "rec_1");
}

#[tokio::test]
async fn c13_an_answer_older_than_24_h_is_not_used() {
    let clock = Clock::new();
    let h = client_with_fallback(vec![Step::ok(placement_answer("old")), Step::down()], &clock);
    recommend(&h).await.unwrap();
    clock.advance(Duration::from_secs(24 * 3600 + 1));
    assert_eq!(recommend(&h).await.unwrap_err().status_code(), Some(503));
}

#[tokio::test]
async fn c13_without_the_option_no_last_good_answer_is_returned() {
    let clock = Clock::new();
    let h = client(vec![Step::ok(placement_answer("good")), Step::down()], &clock);
    recommend(&h).await.unwrap();
    assert!(recommend(&h).await.is_err());
    assert!(matches!(recommend(&h).await, Err(Error::CircuitOpen(_))));
}

#[tokio::test]
async fn c14_no_last_good_answer_returns_the_dedicated_error() {
    let clock = Clock::new();
    let h = client_with_fallback(vec![Step::down()], &clock);
    assert_eq!(recommend(&h).await.unwrap_err().status_code(), Some(503), "the failure itself");
    let err = recommend(&h).await.unwrap_err();
    assert!(matches!(err, Error::CircuitOpen(_)), "then the dedicated error: the caller shows its own products or nothing");
    assert!(err.to_string().contains("circuit breaker open"));
    assert_eq!(h.transport.count(), 1);
}

#[tokio::test]
async fn other_calls_keep_their_behaviour_while_the_breaker_is_open() {
    let clock = Clock::new();
    let h = client(vec![Step::down(), Step::ok(item())], &clock);
    assert!(recommend(&h).await.is_err());
    h.client.items().get("a").await.unwrap();
    assert_eq!(h.transport.count(), 2, "back-office calls are never paused");
}

#[tokio::test]
async fn with_the_breaker_off_recommendations_are_retried_as_before() {
    let h = harness_with(vec![Step::down(), Step::ok(placement_answer("r"))], |b| b.circuit_breaker(false));
    assert_eq!(recommend(&h).await.unwrap().recommendation_id, "r");
    assert_eq!(h.transport.count(), 2);
    assert_eq!(h.call(0).timeout, Duration::from_secs(2), "the time limit still applies");
}
