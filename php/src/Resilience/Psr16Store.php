<?php

declare(strict_types=1);

namespace Likyly\Resilience;

use Psr\SimpleCache\CacheInterface;

/**
 * A Store on any PSR-16 cache (Symfony Cache's Psr16Cache, Laravel's cache repository, ...), so every
 * PHP worker shares the circuit breaker and the last good answers. Needs `psr/simple-cache`, which
 * your framework's cache already brings.
 *
 *     $likyly = new LikylyClient($key, store: new Psr16Store($cache));
 *
 * A cache that fails is not LIKYLY's outage: its errors are swallowed and the call goes on as if
 * nothing was stored.
 */
final class Psr16Store implements Store
{
    public function __construct(private readonly CacheInterface $cache)
    {
    }

    public function get(string $key): ?string
    {
        try {
            $value = $this->cache->get($key);
        } catch (\Throwable) {
            return null;
        }

        return is_string($value) ? $value : null;
    }

    public function set(string $key, string $value, int $ttl): void
    {
        try {
            $this->cache->set($key, $value, max(1, $ttl));
        } catch (\Throwable) {
            // the cache is down: this worker goes on without it
        }
    }
}
