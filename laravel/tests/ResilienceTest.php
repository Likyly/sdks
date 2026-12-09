<?php

namespace Likyly\Laravel\Tests;

use GuzzleHttp\Exception\ConnectException;
use GuzzleHttp\Psr7\Request;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Log;
use Likyly\Laravel\Likyly;

/**
 * LIKYLY's resilience contract (docs/RESILIENCE.md) in Laravel: the time limit, and Laravel's cache
 * as the shared store of the circuit breaker and of the last good answers. One test per case that
 * applies, named with its id.
 */
class ResilienceTest extends TestCase
{
    private function shoes(): void
    {
        config(['likyly.secret' => null]); // no catalog sync while seeding
        foreach (['RUN-001' => 'Swift', 'RUN-002' => 'Glide', 'RUN-003' => 'Tempo'] as $id => $name) {
            Shoe::create(['id' => $id, 'name' => $name, 'image' => "/img/{$id}.jpg"]);
        }
        $this->app->forgetInstance(Likyly::class);
        config(['likyly.secret' => 'sk_test']);
    }

    private function home(): string
    {
        return $this->get('/')->assertOk()->getContent();
    }

    public function test_recommendations_and_events_get_the_configured_time_limit_the_catalog_keeps_its_own(): void
    {
        config(['likyly.timeout' => 1.5]);
        $this->app->forgetInstance(Likyly::class);
        $this->reply(200, $this->recommendation(['RUN-002']));
        $this->reply(200, ['received' => 1, 'accepted' => 1, 'duplicates' => 0]);
        $this->reply(200, ['received' => 1, 'succeeded' => 1, 'failed' => 0]);
        $likyly = app(Likyly::class);
        $likyly->recommend('pdp-similar', 'RUN-001');
        $likyly->view('RUN-001');
        $likyly->syncModels([new Shoe(['id' => 'RUN-009', 'name' => 'Pace'])]);
        $this->assertSame([1.5, 1.5, 10.0], array_map(fn ($t) => $t['options']['timeout'], $this->requests));
    }

    public function test_c1_a_timeout_hides_the_block_and_pauses_every_worker(): void
    {
        $this->shoes();
        $this->api->append(new ConnectException('cURL error 28: Operation timed out', new Request('POST', '/'), null, ['errno' => 28]));
        $this->assertStringNotContainsString('likyly-block', $this->home());
        $this->assertNotNull(Cache::get('likyly_circuit_until'));

        $this->app->forgetInstance(Likyly::class); // the next request, on another worker
        $this->reply(200, $this->recommendation(['RUN-002'], 'home-trending'));
        $this->assertStringNotContainsString('likyly-block', $this->home());
        $this->assertCount(1, $this->requests, 'no request while the breaker is open');
    }

    public function test_c3_a_server_error_opens_the_breaker_in_laravels_cache(): void
    {
        $this->shoes();
        $this->reply(503, ['detail' => 'down']);
        $this->home();
        $until = (int) Cache::get('likyly_circuit_until');
        $this->assertEqualsWithDelta((microtime(true) + 30) * 1000, $until, 2000);
    }

    public function test_c5_retry_after_sets_the_pause(): void
    {
        $this->shoes();
        $this->reply(429, ['detail' => 'slow down'], ['Retry-After' => '3600']);
        $this->home();
        $this->assertEqualsWithDelta((microtime(true) + 300) * 1000, (int) Cache::get('likyly_circuit_until'), 2000);
    }

    public function test_c6_a_setup_error_hides_the_block_and_never_opens_the_breaker(): void
    {
        $this->shoes();
        $this->reply(404, ['detail' => 'No placement home-trending']);
        $this->assertStringNotContainsString('likyly-block', $this->home());
        $this->assertNull(Cache::get('likyly_circuit_until'));
        $this->app->forgetInstance(Likyly::class);
        $this->reply(200, $this->recommendation(['RUN-002'], 'home-trending'));
        $this->reply(200, ['received' => 1, 'accepted' => 1, 'duplicates' => 0]);
        $this->assertStringContainsString('data-likyly-item-id="RUN-002"', $this->home());
    }

    public function test_c7_a_degraded_answer_is_shown(): void
    {
        $this->shoes();
        $this->reply(200, $this->recommendation(['RUN-002'], 'home-trending'), ['X-Likyly-Cache' => 'DEGRADED']);
        $this->reply(200, ['received' => 1, 'accepted' => 1, 'duplicates' => 0]);
        $this->assertStringContainsString('data-likyly-item-id="RUN-002"', $this->home());
        $this->assertNull(Cache::get('likyly_circuit_until'));
    }

    public function test_c10_two_workers_share_the_breaker_through_laravels_cache(): void
    {
        $this->reply(503, ['detail' => 'down']);
        $workerA = $this->likyly();
        $workerB = $this->likyly();
        $this->assertNull($workerA->recommend('pdp-similar', 'RUN-001'));
        $this->assertNull($workerB->recommend('pdp-similar', 'RUN-001'));
        $workerB->view('RUN-001');
        $this->assertCount(1, $this->requests);
    }

    public function test_c10_cache_store_false_keeps_the_breaker_per_request(): void
    {
        config(['likyly.cache_store' => false]);
        $this->reply(503, ['detail' => 'down']);
        $this->reply(200, $this->recommendation(['RUN-002']));
        $this->assertNull($this->likyly()->recommend('pdp-similar', 'RUN-001'));
        $this->assertNotNull($this->likyly()->recommend('pdp-similar', 'RUN-001'));
        $this->assertCount(2, $this->requests);
    }

    public function test_c12_an_event_while_the_breaker_is_open_sends_nothing_and_logs_nothing(): void
    {
        $this->reply(503, ['detail' => 'down']);
        $likyly = $this->likyly();
        $likyly->view('RUN-001');
        Log::spy();
        $likyly->addToCart('RUN-001');
        $likyly->click('RUN-001', 'rec_1', 'pdp-similar');
        $this->assertCount(1, $this->requests);
        Log::shouldNotHaveReceived('warning');
    }

    public function test_c13_the_last_good_answer_is_shown_when_likyly_fails(): void
    {
        $this->shoes();
        $this->reply(200, $this->recommendation(['RUN-002', 'RUN-003'], 'home-trending'));
        $this->reply(200, ['received' => 2, 'accepted' => 2, 'duplicates' => 0]);
        $this->home();

        $this->app->forgetInstance(Likyly::class); // another visitor, on another worker
        $this->reply(503, ['detail' => 'down']);
        $html = $this->withUnencryptedCookie('likyly_sid', 'sess_another_visitor')->get('/')->assertOk()->getContent();
        $this->assertStringContainsString('data-likyly-item-id="RUN-002"', $html);
        $this->assertStringContainsString('data-likyly-item-id="RUN-003"', $html);

        $this->app->forgetInstance(Likyly::class); // paused: the same answer, without a request
        $count = count($this->requests);
        $this->assertStringContainsString('data-likyly-item-id="RUN-002"', $this->home());
        $this->assertCount($count, $this->requests);
    }

    public function test_c14_with_no_last_good_answer_the_block_is_hidden(): void
    {
        $this->shoes();
        $this->reply(503, ['detail' => 'down']);
        $html = $this->home();
        $this->assertStringContainsString('<h1>Home</h1>', $html);
        $this->assertStringNotContainsString('likyly-block', $html);
    }
}
