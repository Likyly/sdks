<?php

declare(strict_types=1);

namespace Likyly\Tests;

use Psr\SimpleCache\CacheInterface;

/** A PSR-16 cache in an array, standing for Redis, Memcached or a framework's cache. */
final class ArrayCache implements CacheInterface
{
    /** @var array<string, mixed> */
    private array $data = [];

    public function __construct(private readonly bool $broken = false)
    {
    }

    public function get(string $key, mixed $default = null): mixed
    {
        if ($this->broken) {
            throw new \RuntimeException('cache down');
        }

        return $this->data[$key] ?? $default;
    }

    public function set(string $key, mixed $value, null|int|\DateInterval $ttl = null): bool
    {
        if ($this->broken) {
            throw new \RuntimeException('cache down');
        }
        $this->data[$key] = $value;

        return true;
    }

    public function delete(string $key): bool
    {
        unset($this->data[$key]);

        return true;
    }

    public function clear(): bool
    {
        $this->data = [];

        return true;
    }

    public function getMultiple(iterable $keys, mixed $default = null): iterable
    {
        foreach ($keys as $key) {
            yield $key => $this->get($key, $default);
        }
    }

    public function setMultiple(iterable $values, null|int|\DateInterval $ttl = null): bool
    {
        foreach ($values as $key => $value) {
            $this->set((string) $key, $value, $ttl);
        }

        return true;
    }

    public function deleteMultiple(iterable $keys): bool
    {
        foreach ($keys as $key) {
            $this->delete($key);
        }

        return true;
    }

    public function has(string $key): bool
    {
        return isset($this->data[$key]);
    }
}
