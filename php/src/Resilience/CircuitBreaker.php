<?php

declare(strict_types=1);

namespace Likyly\Resilience;

use Likyly\Exception\LikylyException;
use Likyly\Exception\NetworkException;
use Likyly\Exception\TimeoutException;

/**
 * The circuit breaker of LIKYLY's resilience contract (docs/RESILIENCE.md in the SDK repository): one
 * per LIKYLY API address, shared by recommendations and storefront events.
 *
 * - It opens on the first failure that means LIKYLY is down or overloaded: no answer within the time
 *   limit, a network error, a 5xx or a 429. Another 4xx (a setup problem) never opens it; any 2xx
 *   (including `X-Likyly-Cache: DEGRADED`) closes it.
 * - The pause is $pauseSeconds (30 by default), or the Retry-After of a 429 or 503 when it has one,
 *   kept between 1 and 300 seconds.
 * - While it is open no request is sent. After the pause the next call is sent: a success closes it,
 *   a failure opens it again.
 *
 * Its state is one key of the Store, `likyly_circuit_until` (epoch milliseconds), so a shared store
 * shares it with every worker.
 *
 * @internal
 */
final class CircuitBreaker
{
    public const KEY = 'likyly_circuit_until';
    private const MIN_PAUSE_S = 1.0;
    private const MAX_PAUSE_S = 300.0;

    /** @var callable(): float */
    private $clock;
    /** What the last read of the store found (epoch ms), so a success writes only when needed. */
    private ?int $seen = null;

    /** @param callable(): float|null $clock test hook: the time in seconds */
    public function __construct(
        private readonly Store $store,
        private readonly float $pauseSeconds = 30.0,
        private readonly string $key = self::KEY,
        ?callable $clock = null,
    ) {
        $this->clock = $clock ?? static fn (): float => microtime(true);
    }

    /** The store key for an API address: `likyly_circuit_until` for LIKYLY's own, a suffixed one for another. */
    public static function keyFor(string $baseUrl, string $defaultBaseUrl): string
    {
        return rtrim($baseUrl, '/') === rtrim($defaultBaseUrl, '/') ? self::KEY : self::KEY . '_' . substr(sha1($baseUrl), 0, 12);
    }

    /** LIKYLY down or overloaded (opens the breaker), as opposed to a mistake in the call (a 4xx). */
    public static function isOutage(\Throwable $error): bool
    {
        if ($error instanceof NetworkException || $error instanceof TimeoutException) {
            return true;
        }
        if (!$error instanceof LikylyException || $error->statusCode === null) {
            return false;
        }

        return $error->statusCode === 429 || $error->statusCode >= 500;
    }

    /** Seconds left in the pause; 0 when the breaker is closed. */
    public function remaining(): float
    {
        $until = $this->until();

        return $until === null ? 0.0 : max(0.0, $until / 1000 - ($this->clock)());
    }

    /**
     * LIKYLY answered (any 2xx): the breaker closes, for every worker sharing the store. Written only
     * when the last read saw a pause (after a pause the key has expired): no store write per call.
     */
    public function recordSuccess(): void
    {
        if ($this->seen !== null) {
            $this->store->set($this->key, '0', 1);
            $this->seen = null;
        }
    }

    /** A call failed: when it is an outage, the breaker opens. Returns true when it did. */
    public function recordFailure(\Throwable $error): bool
    {
        if (!self::isOutage($error) || $this->pauseSeconds <= 0) {
            return false;
        }
        $retryAfter = $error instanceof LikylyException && in_array($error->statusCode, [429, 503], true) ? $error->retryAfter : null;
        $pause = $retryAfter !== null ? min(self::MAX_PAUSE_S, max(self::MIN_PAUSE_S, $retryAfter)) : $this->pauseSeconds;
        $until = (int) round((($this->clock)() + $pause) * 1000);
        $this->store->set($this->key, (string) $until, (int) ceil($pause));

        return true;
    }

    /** The end of the pause in epoch milliseconds, while one was recorded and the store still keeps it. */
    private function until(): ?int
    {
        $value = $this->store->get($this->key);

        return $this->seen = $value === null || !is_numeric($value) || (int) $value <= 0 ? null : (int) $value;
    }
}
