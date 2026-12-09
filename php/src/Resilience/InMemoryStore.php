<?php

declare(strict_types=1);

namespace Likyly\Resilience;

/** The default Store: an array, for the life of the client. */
final class InMemoryStore implements Store
{
    private const MAX_ENTRIES = 500;

    /** @var array<string, array{0: string, 1: float}> value and expiry (epoch seconds) */
    private array $entries = [];

    /** @var callable(): float */
    private $clock;

    /** @param callable(): float|null $clock test hook: the time in seconds */
    public function __construct(?callable $clock = null)
    {
        $this->clock = $clock ?? static fn (): float => microtime(true);
    }

    public function get(string $key): ?string
    {
        $entry = $this->entries[$key] ?? null;
        if ($entry === null) {
            return null;
        }
        if ($entry[1] <= ($this->clock)()) {
            unset($this->entries[$key]);

            return null;
        }

        return $entry[0];
    }

    public function set(string $key, string $value, int $ttl): void
    {
        unset($this->entries[$key]); // re-inserted last: the oldest entry is the one dropped below
        $this->entries[$key] = [$value, ($this->clock)() + max(1, $ttl)];
        if (count($this->entries) > self::MAX_ENTRIES) {
            unset($this->entries[array_key_first($this->entries)]);
        }
    }
}
