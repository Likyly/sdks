<?php

declare(strict_types=1);

namespace Likyly\Resilience;

/**
 * Where the client keeps what must outlive one call: the circuit breaker's state
 * (`likyly_circuit_until`) and the last good answer of each placement (the fallback).
 *
 * The default, InMemoryStore, lasts as long as the client (one PHP request under PHP-FPM). Give the
 * client a shared store - your framework's cache (Psr16Store wraps any PSR-16 cache; the Laravel
 * package binds Laravel's) - so that one failure protects every worker and the fallback survives
 * from one request to the next.
 *
 * Keys are made of letters, digits and "_" only, so any cache accepts them.
 */
interface Store
{
    /** The value, or null when it is missing or expired. */
    public function get(string $key): ?string;

    /** Keep the value for $ttl seconds (at least 1). */
    public function set(string $key, string $value, int $ttl): void;
}
