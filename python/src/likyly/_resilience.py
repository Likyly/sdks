"""LIKYLY's resilience contract (docs/RESILIENCE.md) for the calls made while a page is built:
recommendations and storefront events. A store is never blocked by LIKYLY.

- A time limit: 2 s per call unless the caller set a timeout, counted from when that call is sent.
- A circuit breaker, one per LIKYLY API address: the first timeout, network error, 5xx or 429 opens
  it for 30 s (or the ``Retry-After`` of a 429/503, between 1 and 300 s). While it is open no request
  is sent: recommendations raise :class:`~likyly.CircuitOpenError` at once (show your own fallback),
  events are skipped. After the pause the next call is sent; a success closes it, a failure opens it
  again. Other 4xx never open it; every 2xx (``X-Likyly-Cache: DEGRADED`` included) is a success.
- Its state lives in a :class:`CircuitStore` - in memory per client by default; give several clients
  or processes the same store (Redis, Django's cache...) so one failure protects all of them.
- Optionally, the last good answer of each recommendation call (same placement and context), kept
  24 hours, is returned instead of an error while LIKYLY is unavailable.
"""
from __future__ import annotations

import hashlib
import json
import threading
import time
from collections import OrderedDict
from typing import Any, Callable, Optional, Protocol, Tuple, runtime_checkable

from ._ops import Response, Spec
from .errors import LikylyError, NetworkError, RequestTimeoutError

#: Time limit of recommendation and event calls when the caller did not set a timeout, in seconds.
PAGE_CALL_TIMEOUT_S = 2.0
#: Time limit of every other call when the caller did not set a timeout, in seconds.
DEFAULT_TIMEOUT_S = 10.0
#: Pause after a failure without (usable) ``Retry-After``, in seconds.
DEFAULT_PAUSE_S = 30.0
MIN_PAUSE_S = 1.0
MAX_PAUSE_S = 300.0
#: How long the last good answer of a recommendation call can be used as a fallback, in seconds.
LAST_GOOD_TTL_S = 24 * 3600.0

CIRCUIT_KEY_PREFIX = "likyly:circuit:"
LAST_GOOD_KEY_PREFIX = "likyly:last:"


@runtime_checkable
class CircuitStore(Protocol):
    """Where the breaker's state (and the last good answers) are kept. Two methods, string values.

    A store shared by several clients or processes shares the breaker: e.g. with Redis::

        class RedisStore:
            def __init__(self, redis): self.redis = redis
            def get(self, key): v = self.redis.get(key); return v.decode() if v is not None else None
            def set(self, key, value, ttl): self.redis.set(key, value, ex=max(1, math.ceil(ttl)))

    A store that raises never fails a call: the breaker then counts as closed.
    """

    def get(self, key: str) -> Optional[str]:
        """The value set for ``key``, or None when there is none or its TTL is over."""
        ...

    def set(self, key: str, value: str, ttl: float) -> None:
        """Keep ``value`` for ``ttl`` seconds."""
        ...


class MemoryCircuitStore:
    """The default store: in memory, thread-safe, honours TTLs, keeps at most ``max_entries`` values
    (expired ones dropped first, then the oldest). One instance given to several clients of a process
    shares the breaker between them."""

    def __init__(self, max_entries: int = 1000, *, clock: Callable[[], float] = time.time) -> None:
        self._max = max(1, max_entries)
        self._clock = clock
        self._lock = threading.Lock()
        self._data: "OrderedDict[str, Tuple[float, str]]" = OrderedDict()

    def get(self, key: str) -> Optional[str]:
        with self._lock:
            entry = self._data.get(key)
            if entry is None:
                return None
            if entry[0] <= self._clock():
                del self._data[key]
                return None
            return entry[1]

    def set(self, key: str, value: str, ttl: float) -> None:
        with self._lock:
            now = self._clock()
            self._data.pop(key, None)
            self._data[key] = (now + max(0.0, ttl), value)
            if len(self._data) > self._max:
                for k in [k for k, (expires, _) in self._data.items() if expires <= now]:
                    del self._data[k]
                while len(self._data) > self._max:
                    self._data.popitem(last=False)


def trips(error: LikylyError) -> bool:
    """Does this failure open the breaker? Timeouts, network errors, 5xx and 429 do; other 4xx don't."""
    if isinstance(error, (NetworkError, RequestTimeoutError)):
        return True
    status = error.status_code
    return status is not None and (status == 429 or status >= 500)


def pause_for(error: LikylyError) -> float:
    if error.status_code in (429, 503) and error.retry_after is not None:
        return float(min(MAX_PAUSE_S, max(MIN_PAUSE_S, error.retry_after)))
    return DEFAULT_PAUSE_S


class Breaker:
    """One client's breaker and last-good answers, kept in its store."""

    def __init__(
        self, base_url: str, catalog: Optional[str], store: CircuitStore, last_good_fallback: bool, clock: Callable[[], float],
    ) -> None:
        self.base_url = base_url
        self.catalog = catalog
        self.store = store
        self.last_good_fallback = last_good_fallback
        self.clock = clock
        self.key = CIRCUIT_KEY_PREFIX + base_url

    # ---- state ----

    def check(self) -> Tuple[float, bool]:
        """(seconds left in the pause - 0 when closed, whether the store held a record)."""
        try:
            raw = self.store.get(self.key)
        except Exception:
            return 0.0, False
        if raw is None or raw == "0":
            return 0.0, False
        try:
            until_ms = float(raw)
        except ValueError:
            return 0.0, True
        return max(0.0, until_ms / 1000.0 - self.clock()), True

    def open(self, error: LikylyError) -> None:
        pause = pause_for(error)
        until_ms = int((self.clock() + pause) * 1000)
        try:
            self.store.set(self.key, str(until_ms), pause)
        except Exception:
            pass

    def close(self) -> None:
        try:
            self.store.set(self.key, "0", 1.0)
        except Exception:
            pass

    # ---- last good answer ----

    def _last_key(self, spec: Spec[Any]) -> str:
        identity = json.dumps(
            [self.base_url, self.catalog, spec.method, spec.path, sorted((k, str(v)) for k, v in spec.query.items()), spec.body],
            sort_keys=True, separators=(",", ":"), default=str,
        )
        return LAST_GOOD_KEY_PREFIX + hashlib.sha256(identity.encode()).hexdigest()

    def save_last(self, spec: Spec[Any], response: Response) -> None:
        if not self.last_good_fallback:
            return
        try:
            self.store.set(self._last_key(spec), json.dumps({"status": response.status, "data": response.data}), LAST_GOOD_TTL_S)
        except Exception:
            pass

    def load_last(self, spec: Spec[Any]) -> Optional[Response]:
        if not self.last_good_fallback:
            return None
        try:
            raw = self.store.get(self._last_key(spec))
            if raw is None:
                return None
            saved = json.loads(raw)
            return Response(status=int(saved["status"]), headers={}, data=saved["data"])
        except Exception:
            return None
