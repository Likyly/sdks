<?php

declare(strict_types=1);

namespace Likyly;

use GuzzleHttp\Client as GuzzleClient;
use GuzzleHttp\ClientInterface;
use Likyly\Exception\ValidationException;
use Likyly\Http\HttpClient;
use Likyly\Resilience\CircuitBreaker;
use Likyly\Resilience\InMemoryStore;
use Likyly\Resilience\Store;
use Likyly\Resource\Events;
use Likyly\Resource\Items;
use Likyly\Resource\Placements;
use Likyly\Resource\Recommendations;
use Likyly\Resource\Users;

/**
 * The LIKYLY client. Four things to know:
 *
 *   $likyly->items()            your catalog
 *   $likyly->users()            your users (optional)
 *   $likyly->events()           what visitors do
 *   $likyly->recommendations()  what to show them
 *
 * Two API keys: the **secret** key (server-side only: items, users, everything) and the **public** key
 * (recommendations and event tracking only). Never expose the secret key to a browser.
 */
final class LikylyClient
{
    private readonly Items $items;
    private readonly Users $users;
    private readonly Events $events;
    private readonly Recommendations $recommendations;
    private readonly Placements $placements;

    /**
     * @param string|null $baseUrl defaults to https://api.likyly.com
     * @param string|null $catalog which of your catalogs to use, if your account has several (omit it if you have one)
     * @param float|null $timeout per-request timeout in seconds: 10 by default, 2 for recommendations and events
     *                           (see $recommendTimeout, $eventTimeout); when set, it applies to those too
     * @param int $maxRetries automatic retries on transient failures - 429, 502, 503, 504, dropped connections (0 disables).
     *                        Recommendations and events are only retried when the call's own $options['maxRetries'] asks for it
     * @param string|null $userAgent appended to the SDK's User-Agent, e.g. `my-shop/1.4`
     * @param ClientInterface|null $httpClient your own Guzzle client (proxy, custom handler, tests)
     * @param callable(float): void|null $sleep test hook
     * @param callable(): float|null $random test hook
     * @param float|null $recommendTimeout time limit of a recommendation call, in seconds (default $timeout, else 2)
     * @param float|null $eventTimeout time limit of an event call, in seconds (default $timeout, else 2)
     * @param Store|null $store where the circuit breaker's state and the last good answers live: in memory for the life
     *                          of this client by default; give a shared one (Psr16Store on your framework's cache) so
     *                          every worker sees it
     * @param float $pauseSeconds how long recommendations and events are not sent after LIKYLY fails (30; 0 turns the
     *                            circuit breaker off); a Retry-After of a 429 or 503 sets it instead, between 1 and 300
     * @param int $staleSeconds how old the last good answer of a placement may be to be served when LIKYLY fails or is
     *                          paused (24 hours; 0 turns the fallback off)
     * @param callable(): float|null $clock test hook: the time in seconds
     */
    public function __construct(
        string $apiKey,
        ?string $baseUrl = null,
        ?string $catalog = null,
        ?float $timeout = null,
        int $maxRetries = 2,
        ?string $userAgent = null,
        ?ClientInterface $httpClient = null,
        ?callable $sleep = null,
        ?callable $random = null,
        ?float $recommendTimeout = null,
        ?float $eventTimeout = null,
        ?Store $store = null,
        float $pauseSeconds = 30.0,
        int $staleSeconds = 86400,
        ?callable $clock = null,
    ) {
        if (trim($apiKey) === '') {
            throw new ValidationException('apiKey is required (create one in your LIKYLY account)');
        }
        $baseUrl = rtrim($baseUrl ?? Version::DEFAULT_BASE_URL, '/');
        $store ??= new InMemoryStore($clock);
        $http = new HttpClient(
            $httpClient ?? new GuzzleClient(),
            $apiKey,
            $baseUrl,
            $catalog,
            $timeout ?? 10.0,
            $maxRetries,
            $userAgent !== null ? Version::USER_AGENT . ' ' . $userAgent : Version::USER_AGENT,
            $sleep,
            $random,
            $recommendTimeout ?? $timeout ?? 2.0,
            $eventTimeout ?? $timeout ?? 2.0,
            // One breaker per API address, shared by recommendations and events.
            $pauseSeconds > 0 ? new CircuitBreaker($store, $pauseSeconds, CircuitBreaker::keyFor($baseUrl, Version::DEFAULT_BASE_URL), $clock) : null,
        );
        $this->items = new Items($http);
        $this->users = new Users($http);
        $this->events = new Events($http);
        $this->recommendations = new Recommendations($http);
        // The last good answers of one account and catalog: a shared store may serve several.
        $this->placements = new Placements($http, $store, $staleSeconds, sha1($baseUrl . '|' . $apiKey . '|' . $catalog), $clock);
    }

    public function items(): Items
    {
        return $this->items;
    }

    public function users(): Users
    {
        return $this->users;
    }

    public function events(): Events
    {
        return $this->events;
    }

    public function recommendations(): Recommendations
    {
        return $this->recommendations;
    }

    /** What to show them, the recommended way: a named placement configured in LIKYLY. */
    public function placements(): Placements
    {
        return $this->placements;
    }
}
