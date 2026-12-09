<?php

declare(strict_types=1);

namespace Likyly\Resource;

use Likyly\Exception\LikylyException;
use Likyly\Exception\PausedException;
use Likyly\Exception\ValidationException;
use Likyly\Http\HttpClient;
use Likyly\Internal\Support;
use Likyly\Model\PlacementRecommendation;
use Likyly\Resilience\CircuitBreaker;
use Likyly\Resilience\Store;

/**
 * `$likyly->placements()`. The recommended way to show recommendations: a placement (`pdp-related`,
 * `home-for-you`...) is configured once in LIKYLY - strategy, fallback, filters - and called by its slug.
 * Works with the public key.
 */
final class Placements
{
    /** Context keys as this SDK names them => as the API names them. */
    private const CONTEXT = [
        'itemId' => 'current_item_id',
        'categoryId' => 'category_id',
        'collectionId' => 'collection_id',
        'userId' => 'user_id',
        'anonymousId' => 'anonymous_id',
        'sessionId' => 'session_id',
        'cartItemIds' => 'cart_item_ids',
        // Products already shown on the page (other blocks): left out of this answer.
        'excludeItemIds' => 'exclude_item_ids',
        'locale' => 'locale',
        'customContext' => 'custom_context',
    ];

    /** @var callable(): float */
    private $clock;

    /**
     * @param Store|null $store where the last good answers are kept (null: no fallback)
     * @param int $staleSeconds how old a last good answer may be to be served as the fallback
     * @param string $namespace separates the answers of different accounts and catalogs in a shared store
     * @param callable(): float|null $clock test hook: the time in seconds
     */
    public function __construct(
        private readonly HttpClient $http,
        private readonly ?Store $store = null,
        private readonly int $staleSeconds = 0,
        private readonly string $namespace = '',
        ?callable $clock = null,
    ) {
        $this->clock = $clock ?? static fn (): float => microtime(true);
    }

    /**
     * Recommendations for one placement. `$context` is what you know about the moment: `itemId` (the item
     * being viewed), `userId`, `sessionId`, `anonymousId`, `categoryId`, `collectionId`, `cartItemIds`,
     * `excludeItemIds` (products other blocks of the page already show - left out of this answer), `locale`,
     * `customContext` - the placement decides what it uses. Send `recommendationId` back on the events that follow.
     *
     * Never holds a page up (docs/RESILIENCE.md): a 2 s time limit by default, no automatic retry unless
     * `$options['maxRetries']` asks for one, and no request while the circuit breaker is open. When LIKYLY
     * fails or is paused, the last good answer for the same placement and context (up to 24 hours old) is
     * returned, with `$stale` true; with none, the exception is thrown (PausedException while paused):
     * show your own products, or nothing. A 4xx (a setup problem) is always thrown.
     *
     * @param array<string, mixed>|null $context
     * @param array{timeout?: float, maxRetries?: int} $options
     */
    public function recommend(string $placement, ?array $context = null, ?int $limit = null, array $options = []): PlacementRecommendation
    {
        $wire = [];
        foreach ($context ?? [] as $key => $value) {
            if (!isset(self::CONTEXT[$key])) {
                throw new ValidationException("unknown placement context key: {$key}");
            }
            if ($value !== null) {
                $wire[self::CONTEXT[$key]] = $value;
            }
        }
        $body = Support::compact(['context' => $wire === [] ? null : $wire, 'limit' => $limit]);
        $path = '/placements/' . Support::encodeSegment(Support::requireId($placement, 'placement')) . '/recommend';
        $lastKey = $this->lastKey($placement, $wire, $limit);
        try {
            $r = $this->http->request('POST', $path, body: $body === [] ? new \stdClass() : $body, options: $options, guard: 'recommend');
        } catch (LikylyException $error) {
            if ($error instanceof PausedException || CircuitBreaker::isOutage($error)) {
                $stale = $this->lastGood($lastKey);
                if ($stale !== null) {
                    return PlacementRecommendation::fromWire($stale, stale: true);
                }
            }
            throw $error;
        }
        $result = PlacementRecommendation::fromWire($r->data);
        if ($lastKey !== null && $this->store !== null) {
            $this->store->set($lastKey, (string) json_encode(['at' => ($this->clock)(), 'data' => $r->data], JSON_PRESERVE_ZERO_FRACTION), $this->staleSeconds);
        }

        return $result;
    }

    /**
     * The fallback's key: same placement, limit and context, whoever the anonymous visitor is.
     *
     * @param array<string, mixed> $wire
     */
    private function lastKey(string $placement, array $wire, ?int $limit): ?string
    {
        if ($this->store === null || $this->staleSeconds <= 0) {
            return null;
        }
        unset($wire['session_id'], $wire['anonymous_id']);
        ksort($wire);

        return 'likyly_last_' . sha1($this->namespace . '|' . $placement . '|' . $limit . '|' . json_encode($wire));
    }

    /** @return array<string, mixed>|null the last good answer, younger than $staleSeconds */
    private function lastGood(?string $key): ?array
    {
        $raw = $key === null || $this->store === null ? null : $this->store->get($key);
        $entry = $raw === null ? null : json_decode($raw, true);
        if (!is_array($entry) || !is_array($entry['data'] ?? null) || !is_numeric($entry['at'] ?? null)) {
            return null;
        }

        return ($this->clock)() - (float) $entry['at'] < $this->staleSeconds ? $entry['data'] : null;
    }
}
