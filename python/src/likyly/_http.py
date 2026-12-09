"""The only place that talks HTTP (sync and async twins): auth header, catalog parameter, timeout,
retries with exponential backoff + jitter, error mapping, and the resilience contract (time limit,
circuit breaker, last good answer) for recommendation and event calls. Every resource goes through ``send``."""
from __future__ import annotations

import asyncio
import random
import time
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from typing import Any, Awaitable, Callable, Dict, Optional, TypeVar

import httpx

from ._ops import RequestOptions, Response, Spec
from ._resilience import DEFAULT_TIMEOUT_S, PAGE_CALL_TIMEOUT_S, Breaker, trips
from .errors import CircuitOpenError, LikylyError, NetworkError, RequestTimeoutError, error_from_response

T = TypeVar("T")

RETRY_BASE_S = 0.5
RETRY_CAP_S = 8.0
#: A Retry-After longer than this is not waited for: the RateLimitError is raised instead.
MAX_RETRY_AFTER_S = 60.0


@dataclass
class HttpConfig:
    api_key: str
    base_url: str
    catalog: Optional[str]
    #: None: the caller did not set one (2 s for recommendation and event calls, 10 s for the rest).
    timeout: Optional[float]
    max_retries: int
    user_agent: str
    random: Callable[[], float] = random.random


def parse_retry_after(value: Optional[str]) -> Optional[float]:
    if not value:
        return None
    try:
        seconds = float(value)
        return seconds if seconds >= 0 else None
    except ValueError:
        pass
    try:
        return max(0.0, parsedate_to_datetime(value).timestamp() - time.time())
    except (TypeError, ValueError):
        return None


def retry_delay(config: HttpConfig, error: LikylyError, attempt: int, idempotent: bool) -> Optional[float]:
    """Seconds to wait before the next attempt, or None if this failure must not be retried."""
    backoff = float(config.random() * min(RETRY_CAP_S, RETRY_BASE_S * 2**attempt))  # full jitter
    if error.status_code == 429:
        # Rejected by the rate limiter before reaching the application: nothing was processed, so
        # retrying is safe for every request.
        if error.retry_after is not None:
            return float(error.retry_after) if error.retry_after <= MAX_RETRY_AFTER_S else None
        return backoff
    if not idempotent:
        return None  # the outcome is unknown - never risk a duplicate
    if error.status_code in (502, 503, 504):
        if error.retry_after is not None:
            return float(error.retry_after) if error.retry_after <= MAX_RETRY_AFTER_S else None
        return backoff
    if isinstance(error, (NetworkError, RequestTimeoutError)):
        return backoff
    return None


def _prepare(config: HttpConfig, spec: Spec[Any]) -> Dict[str, Any]:
    query = dict(spec.query)
    if config.catalog:
        query["data_product_type"] = config.catalog
    headers = {"X-API-Key": config.api_key, "Accept": "application/json", "User-Agent": config.user_agent}
    return {"method": spec.method, "url": config.base_url + spec.path, "params": query or None, "headers": headers, "json": spec.body}


def _to_response(resp: httpx.Response) -> Response:
    text = resp.text
    data: Any = None
    if text:
        try:
            data = resp.json()
        except ValueError:
            data = text  # e.g. an HTML 502 page from a proxy
    return Response(status=resp.status_code, headers={k.lower(): v for k, v in resp.headers.items()}, data=data)


def _timeout(config: HttpConfig, spec: Spec[Any], options: Optional[RequestOptions]) -> float:
    if options and options.timeout is not None:
        return options.timeout
    if config.timeout is not None:
        return config.timeout
    return PAGE_CALL_TIMEOUT_S if spec.guard else DEFAULT_TIMEOUT_S


def _while_open(breaker: Breaker, spec: Spec[T], seconds_left: float) -> T:
    """No request while the breaker is open: an event is skipped, a recommendation gets its last good answer or fails."""
    if spec.skipped is not None:
        return spec.skipped()
    last = breaker.load_last(spec)
    if last is not None:
        return spec.parse(last)
    raise CircuitOpenError(
        f"LIKYLY is paused for {seconds_left:.0f} s after a failure - nothing was sent; show your own fallback",
        retry_after=seconds_left,
    )


def _failed(breaker: Breaker, spec: Spec[T], error: LikylyError) -> T:
    """A guarded call failed. Re-raises, unless the failure opens the breaker and a last good answer is kept."""
    if not trips(error):
        raise error
    breaker.open(error)
    if spec.guard == "recommend":
        last = breaker.load_last(spec)
        if last is not None:
            return spec.parse(last)
    raise error


def _succeeded(breaker: Breaker, spec: Spec[T], resp: Response, had_record: bool) -> T:
    result = spec.parse(resp)
    if had_record:
        breaker.close()
    if spec.guard == "recommend":
        breaker.save_last(spec, resp)
    return result


def _check(resp: Response) -> Response:
    if resp.status >= 400:
        request_id = resp.headers.get("x-request-id") or (resp.data.get("request_id") if isinstance(resp.data, dict) else None)
        raise error_from_response(resp.status, resp.data, request_id, parse_retry_after(resp.headers.get("retry-after")))
    return resp


def _timed_out(timeout: float, cause: BaseException) -> RequestTimeoutError:
    error = RequestTimeoutError(f"LIKYLY request timed out after {timeout} s")
    error.__cause__ = cause
    return error


class HttpClient:
    def __init__(
        self, config: HttpConfig, client: httpx.Client, sleep: Callable[[float], None] = time.sleep, breaker: Optional[Breaker] = None,
    ) -> None:
        self.config = config
        self._client = client
        self._sleep = sleep
        self.breaker = breaker

    def send(self, spec: Spec[T], options: Optional[RequestOptions] = None) -> T:
        timeout = _timeout(self.config, spec, options)
        if spec.guard and self.breaker is not None:
            return self._guarded(self.breaker, spec, timeout)
        max_retries = options.max_retries if options and options.max_retries is not None else self.config.max_retries
        attempt = 0
        while True:
            try:
                return spec.parse(_check(self._once(spec, timeout)))
            except LikylyError as error:
                delay = retry_delay(self.config, error, attempt, spec.idempotent)
                if delay is None or attempt >= max_retries:
                    raise
                attempt += 1
                self._sleep(delay)

    def _guarded(self, breaker: Breaker, spec: Spec[T], timeout: float) -> T:
        # Never retried: the first failure opens the breaker, and a retry would make the page wait longer.
        seconds_left, had_record = breaker.check()
        if seconds_left > 0:
            return _while_open(breaker, spec, seconds_left)
        try:
            resp = _check(self._once(spec, timeout))
        except LikylyError as error:
            return _failed(breaker, spec, error)
        return _succeeded(breaker, spec, resp, had_record)

    def _once(self, spec: Spec[Any], timeout: float) -> Response:
        try:
            return _to_response(self._client.request(timeout=timeout, **_prepare(self.config, spec)))
        except httpx.TimeoutException as e:
            raise RequestTimeoutError(f"LIKYLY request timed out after {timeout} s") from e
        except httpx.TransportError as e:
            raise NetworkError(f"Could not reach the LIKYLY API: {e}") from e


class AsyncHttpClient:
    def __init__(
        self, config: HttpConfig, client: httpx.AsyncClient, sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        breaker: Optional[Breaker] = None,
    ) -> None:
        self.config = config
        self._client = client
        self._sleep = sleep
        self.breaker = breaker

    async def send(self, spec: Spec[T], options: Optional[RequestOptions] = None) -> T:
        timeout = _timeout(self.config, spec, options)
        if spec.guard and self.breaker is not None:
            return await self._guarded(self.breaker, spec, timeout)
        max_retries = options.max_retries if options and options.max_retries is not None else self.config.max_retries
        attempt = 0
        while True:
            try:
                return spec.parse(_check(await self._once(spec, timeout)))
            except LikylyError as error:
                delay = retry_delay(self.config, error, attempt, spec.idempotent)
                if delay is None or attempt >= max_retries:
                    raise
                attempt += 1
                await self._sleep(delay)

    async def _guarded(self, breaker: Breaker, spec: Spec[T], timeout: float) -> T:
        seconds_left, had_record = breaker.check()
        if seconds_left > 0:
            return _while_open(breaker, spec, seconds_left)
        try:
            # httpx applies the timeout to each phase (connect, write, every read): wait_for makes it one limit for the call.
            resp = _check(await asyncio.wait_for(self._once(spec, timeout), timeout))
        except asyncio.TimeoutError as e:
            return _failed(breaker, spec, _timed_out(timeout, e))
        except LikylyError as error:
            return _failed(breaker, spec, error)
        return _succeeded(breaker, spec, resp, had_record)

    async def _once(self, spec: Spec[Any], timeout: float) -> Response:
        try:
            return _to_response(await self._client.request(timeout=timeout, **_prepare(self.config, spec)))
        except httpx.TimeoutException as e:
            raise RequestTimeoutError(f"LIKYLY request timed out after {timeout} s") from e
        except httpx.TransportError as e:
            raise NetworkError(f"Could not reach the LIKYLY API: {e}") from e
