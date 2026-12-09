"""The resilience contract (docs/RESILIENCE.md): time limit, circuit breaker and last good answer for the calls made
while a page is built - recommendations and events. One test per shared case, named with its id (C1-C14)."""
import asyncio
import time
from datetime import datetime, timezone
from email.utils import format_datetime
from typing import Dict, Optional

import httpx
import pytest
from conftest import DEFAULTS, make_async_client, make_client

import likyly
from likyly import AsyncLikyly, CircuitOpenError, Likyly, MemoryCircuitStore, RequestOptions

PLACEMENT = {"recommendation_id": "rec_1", "placement": "pdp", "strategy_used": "popular", "items": [{"item_id": "A", "score": 1.0}]}
EVT = {"message": "ok", "event_id": None, "duplicate": False}
TIMEOUT = {"fail": httpx.ReadTimeout("slow")}
CIRCUIT_KEY = "likyly:circuit:" + DEFAULTS["baseUrl"]


class Clock:
    def __init__(self) -> None:
        self.now = time.time()

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def client_with(steps, clock: Optional[Clock] = None, **kw):
    clock = clock or Clock()
    client, script, _ = make_client(steps, _clock=clock, **kw)
    return client, script, clock


def recommend(client: Likyly):
    return client.placements.recommend("pdp", context={"item_id": "SKU-1"})


def assert_open(client: Likyly, script, calls: int) -> CircuitOpenError:
    with pytest.raises(CircuitOpenError) as info:
        recommend(client)
    assert len(script.calls) == calls, "no request while the breaker is open"
    return info.value


# ---- what trips the breaker -------------------------------------------------------------------------------------

def test_c1_no_answer_within_the_time_limit_opens_the_breaker():
    client, script, clock = client_with([TIMEOUT, {"body": PLACEMENT}])
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(client)
    clock.advance(29)
    error = assert_open(client, script, 1)
    assert isinstance(error, likyly.LikylyError) and error.retry_after == pytest.approx(1, abs=0.01)


def test_c1_the_default_time_limit_is_two_seconds_for_page_calls_only():
    client, script, _ = client_with([{"body": PLACEMENT}, {"body": EVT}, {"body": {"item_id": "a", "title": "t"}}])
    recommend(client)
    client.events.view(user_id="u", item_id="i")
    client.items.get("a")
    assert [c.extensions["timeout"]["read"] for c in script.calls] == [2.0, 2.0, 10.0]


def test_c1_a_timeout_set_by_the_caller_wins():
    client, script, _ = client_with([{"body": PLACEMENT}], timeout=5.0)
    recommend(client)
    client.placements.recommend("pdp", options=RequestOptions(timeout=0.8))
    assert [c.extensions["timeout"]["read"] for c in script.calls] == [5.0, 0.8]


async def test_c1_async_the_limit_covers_the_whole_call():
    async def slow(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0.5)
        return httpx.Response(200, json=PLACEMENT)

    calls = []

    async def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return await slow(request)

    client = AsyncLikyly("k", base_url=DEFAULTS["baseUrl"], timeout=0.1, http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    with pytest.raises(likyly.RequestTimeoutError):
        await client.placements.recommend("pdp")
    with pytest.raises(CircuitOpenError):
        await client.placements.recommend("pdp")
    assert len(calls) == 1


def test_c2_a_network_error_opens_the_breaker():
    client, script, clock = client_with([{"fail": httpx.ConnectError("refused")}, {"body": PLACEMENT}])
    with pytest.raises(likyly.NetworkError):
        recommend(client)
    clock.advance(10)
    assert_open(client, script, 1)


@pytest.mark.parametrize("status", [500, 502, 503])
def test_c3_a_5xx_opens_the_breaker(status):
    client, script, clock = client_with([{"status": status, "body": {"detail": "down"}}, {"body": PLACEMENT}])
    with pytest.raises(likyly.ApiError):
        recommend(client)
    clock.advance(10)
    assert_open(client, script, 1)


def test_c4_a_429_without_retry_after_opens_it_30_seconds():
    client, script, clock = client_with([{"status": 429, "body": {"detail": "slow down"}}, {"body": PLACEMENT}])
    with pytest.raises(likyly.RateLimitError):
        recommend(client)
    clock.advance(29.9)
    assert_open(client, script, 1)
    clock.advance(0.2)
    assert recommend(client).recommendation_id == "rec_1"
    assert len(script.calls) == 2


def test_c5_retry_after_sets_the_pause_between_1_and_300_seconds():
    client, script, clock = client_with([
        {"status": 429, "headers": {"retry-after": "120"}, "body": {"detail": "x"}},
        {"status": 503, "headers": {"retry-after": "3600"}, "body": {"detail": "x"}},
        {"status": 503, "headers": {"retry-after": "0"}, "body": {"detail": "x"}},
        {"body": PLACEMENT},
    ])
    with pytest.raises(likyly.RateLimitError):
        recommend(client)
    clock.advance(119)
    assert_open(client, script, 1)
    clock.advance(2)
    with pytest.raises(likyly.ApiError):  # sent after 120 s: 503, Retry-After 3600 -> 300 s
        recommend(client)
    assert len(script.calls) == 2
    clock.advance(299)
    assert_open(client, script, 2)
    clock.advance(2)
    with pytest.raises(likyly.ApiError):  # Retry-After 0 -> at least 1 s
        recommend(client)
    clock.advance(0.5)
    assert_open(client, script, 3)
    clock.advance(1)
    recommend(client)
    assert len(script.calls) == 4


def test_c5_retry_after_as_an_http_date():
    clock = Clock()
    date = format_datetime(datetime.fromtimestamp(time.time() + 120, tz=timezone.utc), usegmt=True)
    client, script, clock = client_with([{"status": 503, "headers": {"retry-after": date}, "body": {"detail": "x"}}, {"body": PLACEMENT}], clock)
    with pytest.raises(likyly.ApiError):
        recommend(client)
    clock.advance(100)
    assert_open(client, script, 1)
    clock.advance(25)
    recommend(client)
    assert len(script.calls) == 2


@pytest.mark.parametrize("status", [400, 401, 403, 404, 409, 422])
def test_c6_other_4xx_are_raised_and_never_open_the_breaker(status):
    client, script, _ = client_with([{"status": status, "body": {"detail": "setup problem"}}, {"body": PLACEMENT}], last_good_fallback=True)
    with pytest.raises(likyly.LikylyError) as info:
        recommend(client)
    assert not isinstance(info.value, CircuitOpenError) and info.value.status_code == status
    assert recommend(client).recommendation_id == "rec_1"
    assert len(script.calls) == 2


def test_c7_a_degraded_answer_is_a_success():
    client, script, _ = client_with([{"body": PLACEMENT, "headers": {"x-likyly-cache": "DEGRADED"}}, {"body": PLACEMENT}])
    assert recommend(client).items[0].item_id == "A"
    recommend(client)
    assert len(script.calls) == 2


# ---- after the pause ----------------------------------------------------------------------------------------------

def test_c8_after_the_pause_one_request_is_sent_and_a_success_closes_the_breaker():
    store = MemoryCircuitStore()
    client, script, clock = client_with([TIMEOUT, {"body": PLACEMENT}], circuit_store=store)
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(client)
    clock.advance(31)
    assert recommend(client).recommendation_id == "rec_1"
    assert len(script.calls) == 2
    assert store.get(CIRCUIT_KEY) in (None, "0")
    recommend(client)
    assert len(script.calls) == 3


def test_c9_after_the_pause_a_new_failure_opens_it_again():
    client, script, clock = client_with([TIMEOUT, {"status": 502, "body": None}, {"body": PLACEMENT}])
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(client)
    clock.advance(31)
    with pytest.raises(likyly.ApiError):
        recommend(client)
    clock.advance(29)
    assert_open(client, script, 2)
    clock.advance(2)
    recommend(client)
    assert len(script.calls) == 3


# ---- shared state -------------------------------------------------------------------------------------------------

class DictStore:
    """A store as an app would write one (Redis, Django's cache...): plain get/set with a TTL."""

    def __init__(self, clock: Clock) -> None:
        self.clock = clock
        self.data: Dict[str, tuple] = {}

    def get(self, key: str) -> Optional[str]:
        value = self.data.get(key)
        return value[1] if value and value[0] > self.clock() else None

    def set(self, key: str, value: str, ttl: float) -> None:
        self.data[key] = (self.clock() + ttl, value)


@pytest.mark.parametrize("make_store", [lambda clock: MemoryCircuitStore(clock=clock), DictStore])
def test_c10_another_client_sharing_the_store_sees_the_open_breaker(make_store):
    clock = Clock()
    store = make_store(clock)
    assert isinstance(store, likyly.CircuitStore)
    first, first_script, _ = client_with([TIMEOUT], clock, circuit_store=store)
    second, second_script, _ = client_with([{"body": PLACEMENT}, {"body": EVT}], clock, circuit_store=store)
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(first)
    assert_open(second, second_script, 0)
    assert second.events.view(user_id="u", item_id="i").skipped is True
    assert second_script.calls == []


def test_c10_a_client_with_its_own_store_is_not_affected():
    clock = Clock()
    first, _, _ = client_with([TIMEOUT], clock)
    second, second_script, _ = client_with([{"body": PLACEMENT}], clock)
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(first)
    recommend(second)
    assert len(second_script.calls) == 1


async def test_c11_the_time_limit_starts_when_the_call_is_sent():
    async def handler(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0.3)
        return httpx.Response(200, json=PLACEMENT)

    client = AsyncLikyly("k", base_url=DEFAULTS["baseUrl"], timeout=0.5, http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    # The second block waits for the first (0.3 s), then gets its own 0.5 s: 0.6 s in all, and no timeout.
    await client.placements.recommend("first")
    assert (await client.placements.recommend("second")).recommendation_id == "rec_1"


def test_c11_each_call_gets_the_full_limit():
    client, script, clock = client_with([{"body": PLACEMENT}])
    recommend(client)
    clock.advance(1.5)
    recommend(client)
    assert [c.extensions["timeout"]["read"] for c in script.calls] == [2.0, 2.0]


# ---- events -------------------------------------------------------------------------------------------------------

def test_c12_events_are_skipped_while_the_breaker_is_open():
    client, script, clock = client_with([{"fail": httpx.ConnectError("reset")}, {"body": EVT}])
    with pytest.raises(likyly.NetworkError):  # the failing event call reports its error, as before
        client.events.view(user_id="u", item_id="i")
    start = time.monotonic()
    view = client.events.view(user_id="u", item_id="i", event_id="e1")
    batch = client.events.track_many([{"type": "view", "user_id": "u", "item_id": "1"}, {"type": "click", "user_id": "u", "item_id": "2"}])
    identify = client.events.identify(user_id="u", session_id="s")
    assert time.monotonic() - start < 0.5
    assert (view.skipped, view.event_id, view.duplicate) == (True, "e1", False)
    assert (batch.skipped, batch.received, batch.accepted) == (True, 2, 0)
    assert (identify.skipped, identify.linked_interactions) == (True, 0)
    assert len(script.calls) == 1
    assert_open(client, script, 1)  # events and recommendations share the breaker


def test_c12_an_event_is_not_retried_while_the_breaker_is_on():
    client, script, _ = client_with([{"status": 503, "body": {"detail": "x"}}, {"body": EVT}], max_retries=5)
    with pytest.raises(likyly.ApiError):
        client.events.purchase(event_id="e1", user_id="u", item_id="i")
    assert len(script.calls) == 1


# ---- fallback -----------------------------------------------------------------------------------------------------

def test_c13_the_last_good_answer_younger_than_24_hours_is_returned():
    client, script, clock = client_with([{"body": PLACEMENT}, TIMEOUT], last_good_fallback=True)
    assert recommend(client).recommendation_id == "rec_1"
    clock.advance(23 * 3600)
    assert recommend(client).items[0].item_id == "A"  # the call that times out
    assert recommend(client).recommendation_id == "rec_1"  # breaker open: no request
    assert len(script.calls) == 2
    with pytest.raises(CircuitOpenError):  # another context has no last good answer
        client.placements.recommend("pdp", context={"item_id": "SKU-2"})


def test_c13_an_answer_older_than_24_hours_is_not_used():
    client, _, clock = client_with([{"body": PLACEMENT}, TIMEOUT], last_good_fallback=True)
    recommend(client)
    clock.advance(24 * 3600 + 1)
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(client)
    with pytest.raises(CircuitOpenError):
        recommend(client)


def test_c13_recommendations_get_has_a_last_good_answer_too():
    rec = {"recommendation_id": "rec_9", "strategy": "popular", "items": []}
    client, _, _ = client_with([{"body": rec}, {"status": 500, "body": {"detail": "x"}}], last_good_fallback=True)
    client.recommendations.get(user_id="u")
    assert client.recommendations.get(user_id="u").recommendation_id == "rec_9"


def test_c13_the_fallback_is_off_by_default():
    client, _, _ = client_with([{"body": PLACEMENT}, TIMEOUT])
    recommend(client)
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(client)


def test_c14_without_a_last_good_answer_the_caller_shows_its_own_fallback():
    client, script, _ = client_with([TIMEOUT], last_good_fallback=True)
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(client)
    error = assert_open(client, script, 1)
    assert error.retry_after == pytest.approx(30, abs=0.01)
    assert "fallback" in str(error)


# ---- everything else ----------------------------------------------------------------------------------------------

def test_other_calls_are_not_paused():
    client, script, _ = client_with([TIMEOUT, {"body": {"item_id": "a", "title": "t"}}])
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(client)
    assert client.items.get("a").item_id == "a"
    assert len(script.calls) == 2


def test_without_the_breaker_every_call_is_sent_and_retried():
    client, script, _ = client_with([TIMEOUT, {"body": PLACEMENT}], circuit_breaker=False, max_retries=0)
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(client)
    recommend(client)
    client2, script2, _ = client_with([{"status": 503, "body": {"detail": "x"}}, {"body": PLACEMENT}], circuit_breaker=False)
    recommend(client2)
    assert (len(script.calls), len(script2.calls)) == (2, 2)
    assert script.calls[0].extensions["timeout"]["read"] == 2.0


def test_a_failing_store_never_fails_a_call():
    class Broken:
        def get(self, key: str) -> Optional[str]:
            raise RuntimeError("cache down")

        def set(self, key: str, value: str, ttl: float) -> None:
            raise RuntimeError("cache down")

    client, script, _ = client_with([TIMEOUT, {"body": PLACEMENT}], circuit_store=Broken(), last_good_fallback=True)
    with pytest.raises(likyly.RequestTimeoutError):
        recommend(client)
    assert recommend(client).recommendation_id == "rec_1"


def test_the_memory_store_is_bounded():
    clock = Clock()
    store = MemoryCircuitStore(max_entries=3, clock=clock)
    for i in range(5):
        store.set(f"k{i}", str(i), 60)
    assert [store.get(f"k{i}") for i in range(5)] == [None, None, "2", "3", "4"]
    clock.advance(61)
    assert store.get("k4") is None


async def test_async_client_follows_the_same_contract():
    clock = Clock()
    client, script, _ = make_async_client([{"body": PLACEMENT}, TIMEOUT], _clock=clock, last_good_fallback=True)
    await client.placements.recommend("pdp")
    assert (await client.placements.recommend("pdp")).recommendation_id == "rec_1"
    assert (await client.events.view(user_id="u", item_id="i")).skipped is True
    with pytest.raises(CircuitOpenError):
        await client.placements.recommend("other")
    assert len(script.calls) == 2
