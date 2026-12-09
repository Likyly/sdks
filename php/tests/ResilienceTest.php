<?php

declare(strict_types=1);

namespace Likyly\Tests;

use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Psr7\Request;
use GuzzleHttp\Psr7\Response;
use Likyly\Exception\LikylyException;
use Likyly\Exception\NetworkException;
use Likyly\Exception\PausedException;
use Likyly\Exception\TimeoutException;
use Likyly\LikylyClient;
use Likyly\Resilience\CircuitBreaker;
use Likyly\Resilience\InMemoryStore;
use Likyly\Resilience\Psr16Store;
use Likyly\Resilience\Store;
use PHPUnit\Framework\Attributes\DataProvider;

/**
 * LIKYLY's resilience contract (docs/RESILIENCE.md): time limit, circuit breaker and fallback.
 * One test per shared case, named with its id.
 */
final class ResilienceTest extends TestCase
{
    private const ANSWER = ['recommendation_id' => 'rec_1', 'placement' => 'pdp', 'strategy_used' => 'content', 'items' => [['item_id' => 'B', 'score' => 0.9]]];
    private const EVT = ['message' => 'ok', 'event_id' => null, 'duplicate' => false];
    private const CONTEXT = ['itemId' => 'A', 'sessionId' => 's1'];

    private float $now = 1_800_000_000.0;

    /**
     * @param array<int, Response|\Throwable> $script
     * @param array<string, mixed> $options
     */
    private function resilient(array $script, array $options = []): LikylyClient
    {
        return $this->client($script, $options + ['clock' => fn (): float => $this->now, 'store' => new InMemoryStore(fn (): float => $this->now)]);
    }

    private function recommend(LikylyClient $client, array $context = self::CONTEXT): \Likyly\Model\PlacementRecommendation
    {
        return $client->placements()->recommend('pdp', $context, 4);
    }

    private function assertPaused(callable $call): void
    {
        try {
            $call();
            $this->fail('expected PausedException');
        } catch (PausedException) {
            $this->addToAssertionCount(1);
        }
    }

    /** @param class-string<\Throwable> $class */
    private function assertFails(callable $call, string $class = LikylyException::class): LikylyException
    {
        try {
            $call();
        } catch (PausedException $e) {
            $this->fail('expected a request, got PausedException');
        } catch (LikylyException $e) {
            $this->assertInstanceOf($class, $e);

            return $e;
        }
        $this->fail('expected an exception');
    }

    private static function timeout(): ConnectException
    {
        return new ConnectException('cURL error 28: Operation timed out', new Request('POST', '/'), null, ['errno' => 28]);
    }

    // ---- time limit --------------------------------------------------------------------------

    public function testDefaultTimeLimitsRecommendationsAndEvents2sOtherCalls10s(): void
    {
        $client = $this->resilient([self::json(200, self::ANSWER), self::json(200, self::EVT), self::json(200, ['item_id' => 'a', 'title' => 't'])]);
        $this->recommend($client);
        $client->events()->view(itemId: 'A', sessionId: 's1');
        $client->items()->get('a');
        $this->assertSame([2.0, 2.0, 10.0], array_map(static fn (array $h): float => $h['options']['timeout'], $this->history));
    }

    public function testATimeoutSetByTheCallerAppliesToRecommendationsAndEventsToo(): void
    {
        $client = $this->resilient([self::json(200, self::ANSWER), self::json(200, self::EVT)], ['timeout' => 4.0]);
        $this->recommend($client);
        $client->events()->view(itemId: 'A', sessionId: 's1');
        $this->assertSame([4.0, 4.0], array_map(static fn (array $h): float => $h['options']['timeout'], $this->history));

        $client = $this->resilient([self::json(200, self::ANSWER), self::json(200, self::EVT)], ['timeout' => 4.0, 'recommendTimeout' => 1.5, 'eventTimeout' => 0.8]);
        $this->recommend($client);
        $client->events()->view(itemId: 'A', sessionId: 's1');
        $this->assertSame([1.5, 0.8], array_map(static fn (array $h): float => $h['options']['timeout'], $this->history));
    }

    public function testRecommendationsAndEventsAreSentOnceAPageNeverWaitsOnARetry(): void
    {
        $client = $this->resilient([self::json(503, ['detail' => 'x']), self::json(503, ['detail' => 'x'])], ['pauseSeconds' => 0.0]);
        $this->assertFails(fn () => $this->recommend($client));
        $this->assertFails(fn () => $client->events()->view(itemId: 'A', sessionId: 's1', eventId: 'e1'));
        $this->assertCount(2, $this->history);
        $this->assertSame([], $this->sleeps);
    }

    public function testC11ABlockThatWaitsForAnotherBlockGetsItsWholeTimeLimitFromWhenItsCallIsSent(): void
    {
        // The limit is handed to the HTTP client with the request itself (Guzzle's timeout counts from the
        // moment the request starts), never computed from when the page or another block started.
        $client = $this->resilient([self::json(200, self::ANSWER), self::json(200, self::ANSWER)]);
        $this->recommend($client, ['itemId' => 'A']);
        $this->now += 1.9; // the first block took 1.9 s
        $this->recommend($client, ['itemId' => 'B']);
        $this->assertSame(2.0, $this->history[1]['options']['timeout']);
    }

    // ---- what trips the breaker --------------------------------------------------------------

    public function testC1NoAnswerWithinTheTimeLimitOpensTheBreaker(): void
    {
        $client = $this->resilient([self::timeout(), self::json(200, self::ANSWER)]);
        $this->assertFails(fn () => $this->recommend($client), TimeoutException::class);
        $this->now += 29;
        $this->assertPaused(fn () => $this->recommend($client));
        $this->assertCount(1, $this->history);
    }

    public function testC2ANetworkErrorOpensTheBreaker(): void
    {
        $client = $this->resilient([new ConnectException('Connection refused', new Request('POST', '/')), self::json(200, self::ANSWER)]);
        $this->assertFails(fn () => $this->recommend($client), NetworkException::class);
        $this->now += 29;
        $this->assertPaused(fn () => $this->recommend($client));
        $this->assertCount(1, $this->history);
    }

    /** @return array<string, array{0: int}> */
    public static function serverErrors(): array
    {
        return ['500' => [500], '502' => [502], '503' => [503]];
    }

    #[DataProvider('serverErrors')]
    public function testC3AServerErrorOpensTheBreaker(int $status): void
    {
        $client = $this->resilient([self::json($status, ['detail' => 'down']), self::json(200, self::ANSWER)]);
        $this->assertFails(fn () => $this->recommend($client));
        $this->now += 29;
        $this->assertPaused(fn () => $this->recommend($client));
        $this->assertCount(1, $this->history);
    }

    public function testC4A429WithoutRetryAfterOpensTheBreakerFor30s(): void
    {
        $client = $this->resilient([self::json(429, ['detail' => 'slow down']), self::json(200, self::ANSWER)]);
        $this->assertFails(fn () => $this->recommend($client));
        $this->now += 29.9;
        $this->assertPaused(fn () => $this->recommend($client));
        $this->now += 0.1;
        $this->recommend($client);
        $this->assertCount(2, $this->history);
    }

    /** @return array<string, array{0: int}> */
    public static function retryAfterStatuses(): array
    {
        return ['429' => [429], '503' => [503]];
    }

    #[DataProvider('retryAfterStatuses')]
    public function testC5RetryAfterSetsThePauseBetween1And300s(int $status): void
    {
        $client = $this->resilient([
            self::json($status, ['detail' => 'x'], ['Retry-After' => '120']),
            self::json($status, ['detail' => 'x'], ['Retry-After' => '3600']),
            self::json(200, self::ANSWER),
        ]);
        $this->assertFails(fn () => $this->recommend($client));
        $this->now += 119.9;
        $this->assertPaused(fn () => $this->recommend($client));
        $this->now += 0.1;
        $this->assertFails(fn () => $this->recommend($client)); // 120 s later: sent, and 3600 asked
        $this->now += 299.9;
        $this->assertPaused(fn () => $this->recommend($client));
        $this->now += 0.1;
        $this->recommend($client);
        $this->assertCount(3, $this->history);
    }

    public function testC5RetryAfterAsAnHttpDate(): void
    {
        $this->now = (float) time();
        $date = gmdate('D, d M Y H:i:s', time() + 120) . ' GMT';
        $client = $this->resilient([self::json(503, ['detail' => 'x'], ['Retry-After' => $date]), self::json(200, self::ANSWER)]);
        $this->assertFails(fn () => $this->recommend($client));
        $this->now += 100;
        $this->assertPaused(fn () => $this->recommend($client));
        $this->now += 21;
        $this->recommend($client);
        $this->assertCount(2, $this->history);
    }

    /** @return array<string, array{0: int}> */
    public static function setupErrors(): array
    {
        return ['400' => [400], '401' => [401], '403' => [403], '404' => [404], '422' => [422]];
    }

    #[DataProvider('setupErrors')]
    public function testC6ASetupErrorIsThrownAndNeverOpensTheBreaker(int $status): void
    {
        $client = $this->resilient([self::json($status, ['detail' => 'setup problem']), self::json(200, self::ANSWER)]);
        $error = $this->assertFails(fn () => $this->recommend($client));
        $this->assertSame($status, $error->statusCode);
        $this->assertSame('rec_1', $this->recommend($client)->recommendationId);
        $this->assertCount(2, $this->history);
    }

    public function testC7ADegradedAnswerIsLikylysAnswerAndClosesTheBreaker(): void
    {
        $client = $this->resilient([
            self::json(503, ['detail' => 'x']),
            self::json(200, self::ANSWER, ['X-Likyly-Cache' => 'DEGRADED']),
            self::json(200, self::ANSWER),
        ]);
        $this->assertFails(fn () => $this->recommend($client));
        $this->now += 30;
        $result = $this->recommend($client, ['itemId' => 'Z']);
        $this->assertSame('rec_1', $result->recommendationId);
        $this->assertFalse($result->stale);
        $this->recommend($client);
        $this->assertCount(3, $this->history, 'closed: the next call is sent at once');
    }

    // ---- after the pause ---------------------------------------------------------------------

    public function testC8ThePauseIsOverAndLikylyAnswersTheBreakerCloses(): void
    {
        $client = $this->resilient([self::json(500, ['detail' => 'x']), self::json(200, self::ANSWER), self::json(200, self::EVT)]);
        $this->assertFails(fn () => $this->recommend($client));
        $this->now += 30;
        $this->recommend($client);
        $this->assertCount(2, $this->history);
        $client->events()->view(itemId: 'A', sessionId: 's1');
        $this->assertCount(3, $this->history, 'closed for events too');
    }

    public function testC9ThePauseIsOverAndLikylyFailsAgainANewPause(): void
    {
        $client = $this->resilient([self::json(500, ['detail' => 'x']), self::json(500, ['detail' => 'x'])]);
        $this->assertFails(fn () => $this->recommend($client));
        $this->now += 30;
        $this->assertFails(fn () => $this->recommend($client));
        $this->now += 29;
        $this->assertPaused(fn () => $this->recommend($client));
        $this->assertCount(2, $this->history);
    }

    // ---- shared state ------------------------------------------------------------------------

    public function testC10AnotherWorkerSharingTheStoreSeesTheOpenBreakerAndSendsNothing(): void
    {
        $cache = new ArrayCache();
        $workerA = $this->resilient([self::json(503, ['detail' => 'x'])], ['store' => new Psr16Store($cache), 'baseUrl' => null]);
        $this->assertFails(fn () => $this->recommend($workerA));
        $this->assertSame((string) (int) round(($this->now + 30) * 1000), $cache->get(CircuitBreaker::KEY), 'the key every LIKYLY integration of the store reads');

        $workerB = $this->resilient([self::json(200, self::ANSWER)], ['store' => new Psr16Store($cache), 'baseUrl' => null]);
        $this->assertPaused(fn () => $this->recommend($workerB));
        $this->assertPaused(fn () => $workerB->events()->view(itemId: 'A', sessionId: 's1'));
        $this->assertCount(0, $this->history);
    }

    public function testC10OneBreakerPerApiAddress(): void
    {
        $store = new InMemoryStore(fn (): float => $this->now);
        $this->assertFails(fn () => $this->recommend($this->resilient([self::json(503, ['detail' => 'x'])], ['store' => $store])));
        $other = $this->resilient([self::json(200, self::ANSWER)], ['store' => $store, 'baseUrl' => 'https://eu.example.test']);
        $this->recommend($other);
        $this->assertCount(1, $this->history);
    }

    public function testC10WithoutASharedStoreEachClientKeepsItsOwnState(): void
    {
        $this->assertFails(fn () => $this->recommend($this->resilient([self::json(503, ['detail' => 'x'])])));
        $this->recommend($this->resilient([self::json(200, self::ANSWER)]));
        $this->assertCount(1, $this->history);
    }

    public function testACacheThatFailsIsNotAnOutage(): void
    {
        $client = $this->resilient([self::json(200, self::ANSWER)], ['store' => new Psr16Store(new ArrayCache(broken: true))]);
        $this->assertSame('rec_1', $this->recommend($client)->recommendationId);
    }

    // ---- events ------------------------------------------------------------------------------

    public function testC12AnEventWhileTheBreakerIsOpenSendsNoRequest(): void
    {
        $client = $this->resilient([self::json(503, ['detail' => 'x']), self::json(200, self::EVT)]);
        $this->assertFails(fn () => $client->events()->view(itemId: 'A', sessionId: 's1'));
        $this->assertPaused(fn () => $client->events()->addToCart(itemId: 'A', sessionId: 's1'));
        $this->assertPaused(fn () => $client->events()->trackMany([['type' => 'view', 'itemId' => 'A', 'sessionId' => 's1']]));
        $this->assertPaused(fn () => $client->events()->identify('u', 's1'));
        $this->assertPaused(fn () => $this->recommend($client)); // one breaker for recommendations and events
        $this->assertCount(1, $this->history);
    }

    // ---- fallback ----------------------------------------------------------------------------

    public function testC13TheLastGoodAnswerYoungerThan24hIsShown(): void
    {
        $client = $this->resilient([self::json(200, self::ANSWER), self::json(503, ['detail' => 'x'])]);
        $this->assertFalse($this->recommend($client)->stale);
        $this->now += 23 * 3600;
        $failed = $this->recommend($client, ['itemId' => 'A', 'sessionId' => 'another-visitor']);
        $this->assertTrue($failed->stale);
        $this->assertSame('rec_1', $failed->recommendationId);
        $this->assertSame('B', $failed->items[0]->itemId);
        $paused = $this->recommend($client); // the breaker is open: the same, without a request
        $this->assertTrue($paused->stale);
        $this->assertCount(2, $this->history);
    }

    public function testC13AnAnswerOlderThan24hIsNotShownAndASetupErrorIsNeverHidden(): void
    {
        $client = $this->resilient([self::json(200, self::ANSWER), self::json(503, ['detail' => 'x'])]);
        $this->recommend($client);
        $this->now += 24 * 3600;
        $this->assertSame(503, $this->assertFails(fn () => $this->recommend($client))->statusCode);

        $client = $this->resilient([self::json(200, self::ANSWER), self::json(404, ['detail' => 'No placement'])]);
        $this->recommend($client);
        $this->now += 60;
        $this->assertSame(404, $this->assertFails(fn () => $this->recommend($client))->statusCode);
    }

    public function testC14WithNoLastGoodAnswerTheExceptionReachesTheCaller(): void
    {
        $client = $this->resilient([self::json(503, ['detail' => 'x'])]);
        $this->assertSame(503, $this->assertFails(fn () => $this->recommend($client))->statusCode);
        $this->assertPaused(fn () => $this->recommend($client, ['itemId' => 'other']));
    }

    public function testTheFallbackIsKeptPerAccountInASharedStore(): void
    {
        $store = new InMemoryStore(fn (): float => $this->now);
        $this->recommend($this->resilient([self::json(200, self::ANSWER)], ['store' => $store]));
        $other = $this->resilient([self::json(503, ['detail' => 'x'])], ['store' => $store, 'apiKey' => 'pk_other_account', 'pauseSeconds' => 0.0]);
        $this->assertSame(503, $this->assertFails(fn () => $this->recommend($other))->statusCode);
    }

    public function testTurningTheBreakerAndTheFallbackOff(): void
    {
        $client = $this->resilient([self::json(200, self::ANSWER), self::json(503, ['detail' => 'x']), self::json(503, ['detail' => 'x'])], ['pauseSeconds' => 0.0, 'staleSeconds' => 0]);
        $this->recommend($client);
        $this->assertFails(fn () => $this->recommend($client));
        $this->assertFails(fn () => $this->recommend($client));
        $this->assertCount(3, $this->history);
    }

    public function testTheInMemoryStoreExpiresEntries(): void
    {
        $store = new InMemoryStore(fn (): float => $this->now);
        $store->set('k', 'v', 10);
        $this->now += 9.9;
        $this->assertSame('v', $store->get('k'));
        $this->now += 0.1;
        $this->assertNull($store->get('k'));
        $this->assertInstanceOf(Store::class, $store);
    }
}
