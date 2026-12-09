from __future__ import annotations

import time
from typing import Any, Callable, Optional

import httpx

from ._http import AsyncHttpClient, HttpClient, HttpConfig
from ._resilience import Breaker, CircuitStore, MemoryCircuitStore
from ._version import DEFAULT_BASE_URL, USER_AGENT
from .aresources import Events as AsyncEvents
from .aresources import Items as AsyncItems
from .aresources import Placements as AsyncPlacements
from .aresources import Recommendations as AsyncRecommendations
from .aresources import Users as AsyncUsers
from .errors import ValidationError
from .resources import Events, Items, Placements, Recommendations, Users


def _config(
    api_key: str, base_url: Optional[str], catalog: Optional[str], timeout: Optional[float], max_retries: int, user_agent: Optional[str],
    rand: Optional[Callable[[], float]],
) -> HttpConfig:
    if not isinstance(api_key, str) or not api_key.strip():
        raise ValidationError("api_key is required (create one in your LIKYLY account)")
    config = HttpConfig(
        api_key=api_key, base_url=(base_url or DEFAULT_BASE_URL).rstrip("/"), catalog=catalog, timeout=timeout,
        max_retries=max_retries, user_agent=f"{USER_AGENT} {user_agent}" if user_agent else USER_AGENT,
    )
    if rand is not None:
        config.random = rand
    return config


def _breaker(
    config: HttpConfig, enabled: bool, store: Optional[CircuitStore], last_good_fallback: bool, clock: Optional[Callable[[], float]],
) -> Optional[Breaker]:
    if not enabled:
        return None
    now = clock or time.time
    return Breaker(config.base_url, config.catalog, store if store is not None else MemoryCircuitStore(clock=now), last_good_fallback, now)


class Likyly:
    """The LIKYLY client. Five things to know::

        likyly.items            your catalog
        likyly.users            your users (optional)
        likyly.events           what visitors do
        likyly.placements       what to show them (recommended - a named, persistent config)
        likyly.recommendations  what to show them (advanced, per-call)

    Two API keys: the **secret** key (backend only: items, users, everything) and the **public** key
    (recommendations and event tracking only). Never put the secret key in code that ships to a browser.

    :param api_key: your API key.
    :param base_url: defaults to ``https://api.likyly.com``.
    :param catalog: which of your catalogs to use, if your account has several (omit it if you have one).
    :param timeout: per-request timeout in **seconds**. Default: 2 for recommendations and events (the calls made while
        a page is built), 10 for everything else. A value set here applies to every call.
    :param max_retries: automatic retries on transient failures - 429, 502, 503, 504, dropped connections (default 2; 0 disables).
        Recommendation and event calls are not retried while the circuit breaker is on: the first failure opens it.
    :param user_agent: appended to the SDK's User-Agent, e.g. ``my-shop/1.4``.
    :param http_client: your own ``httpx.Client`` (proxies, custom transport, tests).
    :param circuit_breaker: on by default. After a timeout, a network error, a 5xx or a 429 on a recommendation or event
        call, no request is sent for 30 s (or the 429/503's ``Retry-After``, 1 to 300 s): recommendations raise
        :class:`~likyly.CircuitOpenError` at once - show your own fallback - and events are skipped (``skipped=True``).
        ``False`` sends every call, with the retries above.
    :param circuit_store: where the breaker's state is kept (a :class:`~likyly.CircuitStore`: ``get(key)`` /
        ``set(key, value, ttl)``). Default: in memory, for this client. Share one store (Redis, your framework's cache)
        between processes so one failure protects all of them.
    :param last_good_fallback: while LIKYLY is unavailable, return the last good answer of the same recommendation call
        (same placement and context, up to 24 hours old) instead of raising. Off by default; the answers are kept in the
        ``circuit_store``.
    """

    def __init__(
        self, api_key: str, *, base_url: Optional[str] = None, catalog: Optional[str] = None, timeout: Optional[float] = None,
        max_retries: int = 2, user_agent: Optional[str] = None, http_client: Optional[httpx.Client] = None,
        circuit_breaker: bool = True, circuit_store: Optional[CircuitStore] = None, last_good_fallback: bool = False,
        _sleep: Optional[Callable[[float], None]] = None, _random: Optional[Callable[[], float]] = None,
        _clock: Optional[Callable[[], float]] = None,
    ) -> None:
        config = _config(api_key, base_url, catalog, timeout, max_retries, user_agent, _random)
        self._owns_client = http_client is None
        self._client = http_client or httpx.Client()
        kwargs: Any = {"sleep": _sleep} if _sleep else {}
        breaker = _breaker(config, circuit_breaker, circuit_store, last_good_fallback, _clock)
        http = HttpClient(config, self._client, breaker=breaker, **kwargs)
        self.items = Items(http)
        self.users = Users(http)
        self.events = Events(http)
        self.recommendations = Recommendations(http)
        self.placements = Placements(http)

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def __enter__(self) -> "Likyly":
        return self

    def __exit__(self, *exc_info: Any) -> None:
        self.close()


class AsyncLikyly:
    """Same as :class:`Likyly`, for ``asyncio`` code: every call is a coroutine. Use ``async with AsyncLikyly(...)``.
    Same options, the circuit breaker included."""

    def __init__(
        self, api_key: str, *, base_url: Optional[str] = None, catalog: Optional[str] = None, timeout: Optional[float] = None,
        max_retries: int = 2, user_agent: Optional[str] = None, http_client: Optional[httpx.AsyncClient] = None,
        circuit_breaker: bool = True, circuit_store: Optional[CircuitStore] = None, last_good_fallback: bool = False,
        _sleep: Optional[Callable[[float], Any]] = None, _random: Optional[Callable[[], float]] = None,
        _clock: Optional[Callable[[], float]] = None,
    ) -> None:
        config = _config(api_key, base_url, catalog, timeout, max_retries, user_agent, _random)
        self._owns_client = http_client is None
        self._client = http_client or httpx.AsyncClient()
        kwargs: Any = {"sleep": _sleep} if _sleep else {}
        breaker = _breaker(config, circuit_breaker, circuit_store, last_good_fallback, _clock)
        http = AsyncHttpClient(config, self._client, breaker=breaker, **kwargs)
        self.items = AsyncItems(http)
        self.users = AsyncUsers(http)
        self.events = AsyncEvents(http)
        self.recommendations = AsyncRecommendations(http)
        self.placements = AsyncPlacements(http)

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def __aenter__(self) -> "AsyncLikyly":
        return self

    async def __aexit__(self, *exc_info: Any) -> None:
        await self.aclose()
