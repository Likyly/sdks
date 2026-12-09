# frozen_string_literal: true

require_relative "test_helper"

# The shared resilience cases C1-C14 of docs/RESILIENCE.md (time limit, circuit breaker, fallback).
class ResilienceTest < Minitest::Test
  include Helpers

  PLACEMENT = { "recommendation_id" => "rec_p", "placement" => "pdp-related", "strategy_used" => "content",
                "items" => [{ "item_id" => "SKU-1", "score" => 0.9 }] }.freeze
  OK = { body: PLACEMENT }.freeze
  TIMEOUT = { fail: Net::ReadTimeout.new }.freeze

  def setup
    @now = 1_800_000_000.0
  end

  def clock = -> { @now }

  def client(steps, **options)
    harness(steps, clock: clock, **options)
  end

  def recommend(h, item_id: "SKU-456")
    h.client.placements.recommend(placement: "pdp-related", context: { item_id: item_id })
  end

  def view(h)
    h.client.events.view(user_id: "u", item_id: "i")
  end

  # The breaker is open: a recommend call raises CircuitOpenError without sending anything.
  def assert_open(h, retry_after: nil)
    before = h.calls.size
    error = assert_raises(Likyly::CircuitOpenError) { recommend(h) }
    assert_equal before, h.calls.size, "no request while the breaker is open"
    assert_equal retry_after, error.retry_after if retry_after
    error
  end

  def test_c1_a_timeout_opens_the_breaker_and_a_second_call_sends_nothing
    h = client([TIMEOUT, OK])
    assert_raises(Likyly::TimeoutError) { recommend(h) }
    assert_equal 1, h.calls.size, "not retried: the first failure opens the breaker"
    assert_equal 2, h.calls[0].timeout, "2 s time limit by default"
    @now += 29
    assert_open(h, retry_after: 1)
  end

  def test_c1_the_time_limit_is_two_seconds_unless_the_caller_sets_one
    h = client([OK, { body: EVT }, { body: [] }])
    recommend(h)
    view(h)
    h.client.items.list
    assert_equal [2, 2, 10], h.calls.map(&:timeout)

    h = client([OK], timeout: 5)
    recommend(h)
    h.client.placements.recommend(placement: "p", timeout: 0.5)
    assert_equal [5, 0.5], h.calls.map(&:timeout)
  end

  def test_c2_a_network_error_opens_the_breaker
    [SocketError.new("getaddrinfo"), Errno::ECONNREFUSED.new, Errno::ECONNRESET.new, OpenSSL::SSL::SSLError.new("tls")].each do |cause|
      h = client([{ fail: cause }, OK])
      assert_raises(Likyly::NetworkError) { recommend(h) }
      assert_open(h)
      assert_equal 1, h.calls.size
    end
  end

  def test_c3_a_500_502_or_503_opens_the_breaker
    [500, 502, 503].each do |status|
      h = client([{ status: status, body: { "detail" => "down" } }, OK])
      error = assert_raises(Likyly::ApiError) { recommend(h) }
      assert_equal status, error.status_code
      assert_open(h, retry_after: 30)
      assert_equal 1, h.calls.size, "status #{status}"
    end
  end

  def test_c4_a_429_without_retry_after_opens_the_breaker_for_30_seconds
    h = client([{ status: 429, body: { "detail" => "slow down" } }, OK])
    assert_raises(Likyly::RateLimitError) { recommend(h) }
    @now += 29.9
    assert_open(h, retry_after: 1)
    @now += 0.1
    recommend(h)
    assert_equal 2, h.calls.size
  end

  def test_c5_retry_after_sets_the_pause_between_1_and_300_seconds
    h = client([{ status: 429, headers: { "Retry-After" => "120" }, body: { "detail" => "x" } }, OK])
    assert_raises(Likyly::RateLimitError) { recommend(h) }
    assert_open(h, retry_after: 120)
    @now += 119.9
    assert_open(h)
    @now += 0.1
    recommend(h)

    h = client([{ status: 503, headers: { "Retry-After" => "3600" }, body: { "detail" => "x" } }, OK])
    assert_raises(Likyly::ApiError) { recommend(h) }
    assert_open(h, retry_after: 300)
    @now += 300
    recommend(h)
    assert_equal 2, h.calls.size

    h = client([{ status: 503, headers: { "Retry-After" => "0" }, body: { "detail" => "x" } }, OK])
    assert_raises(Likyly::ApiError) { recommend(h) }
    assert_open(h, retry_after: 1)
  end

  def test_c5_retry_after_as_an_http_date
    h = client([{ status: 503, headers: { "Retry-After" => (Time.now + 120).httpdate }, body: { "detail" => "x" } }, OK])
    assert_raises(Likyly::ApiError) { recommend(h) }
    error = assert_open(h)
    assert_in_delta 120, error.retry_after, 2
  end

  def test_c6_other_4xx_are_raised_and_never_open_the_breaker
    { 400 => Likyly::ApiError, 401 => Likyly::AuthenticationError, 403 => Likyly::PermissionDeniedError,
      404 => Likyly::NotFoundError, 422 => Likyly::ValidationError }.each do |status, klass|
      h = client([{ status: status, body: { "detail" => "x" } }, OK], last_good_fallback: true)
      assert_raises(klass) { recommend(h) }
      result = recommend(h)
      assert_equal 2, h.calls.size, "status #{status}: the next call sends a request"
      assert_equal "rec_p", result.recommendation_id
    end
  end

  def test_c7_a_degraded_answer_is_a_success
    h = client([{ body: PLACEMENT, headers: { "X-Likyly-Cache" => "DEGRADED" } }, OK])
    assert_equal "rec_p", recommend(h).recommendation_id
    recommend(h)
    assert_equal 2, h.calls.size, "the breaker stays closed"
  end

  def test_c8_after_the_pause_one_request_is_sent_and_a_success_closes_the_breaker
    store = Likyly::MemoryStore.new(clock: clock)
    h = client([DOWN, OK], circuit_store: store)
    assert_raises(Likyly::ApiError) { recommend(h) }
    @now += 30
    assert_equal "rec_p", recommend(h).recommendation_id
    assert_equal 2, h.calls.size
    assert_includes [nil, "0"], store.get("likyly:circuit:https://api.example.test"), "the breaker is closed"
    recommend(h)
    assert_equal 3, h.calls.size
  end

  def test_c8_a_success_clears_a_record_the_store_still_holds
    store = Class.new do # a store that ignores TTLs: the SDK compares the time itself
      attr_reader :data

      def initialize
        @data = {}
      end

      def get(key) = @data[key]

      def set(key, value, _ttl)
        @data[key] = value
      end
    end.new
    h = client([DOWN, OK], circuit_store: store)
    assert_raises(Likyly::ApiError) { recommend(h) }
    assert_open(h)
    @now += 30
    recommend(h)
    assert_equal "0", store.data["likyly:circuit:https://api.example.test"]
    recommend(h)
    assert_equal 3, h.calls.size
  end

  def test_c9_after_the_pause_a_new_failure_opens_the_breaker_again
    h = client([DOWN, TIMEOUT, OK])
    assert_raises(Likyly::ApiError) { recommend(h) }
    @now += 30
    assert_raises(Likyly::TimeoutError) { recommend(h) }
    assert_equal 2, h.calls.size
    @now += 29
    assert_open(h, retry_after: 1)
    @now += 1
    recommend(h)
    assert_equal 3, h.calls.size
  end

  def test_c10_clients_sharing_a_store_share_the_breaker
    store = Likyly::MemoryStore.new(clock: clock)
    first = client([DOWN], circuit_store: store)
    second = client([OK], circuit_store: store)
    assert_raises(Likyly::ApiError) { recommend(first) }
    assert_open(second, retry_after: 30)
    assert_predicate view(second), :skipped?
    assert_empty second.calls
  end

  def test_c10_one_breaker_per_api_address
    store = Likyly::MemoryStore.new(clock: clock)
    first = client([DOWN], circuit_store: store)
    other = client([OK], circuit_store: store, base_url: "https://eu.example.test")
    assert_raises(Likyly::ApiError) { recommend(first) }
    recommend(other)
    assert_equal 1, other.calls.size
  end

  def test_c11_each_call_gets_its_own_full_time_limit
    slow = Class.new(FakeTransport) do
      attr_accessor :tick

      def call(*args)
        tick&.call
        super
      end
    end
    transport = slow.new([OK])
    transport.tick = -> { @now += 1.5 } # each answer takes 1.5 s
    likyly = Likyly::Client.new(**DEFAULTS, transport: transport, clock: clock)
    likyly.placements.recommend(placement: "home") # the page waits for this block first...
    likyly.placements.recommend(placement: "pdp-related") # ...then sends this one
    assert_equal [2, 2], transport.calls.map(&:timeout), "the second block's limit starts when its own call is sent"
  end

  def test_c12_an_event_while_the_breaker_is_open_is_skipped
    h = client([DOWN, { body: EVT }])
    assert_raises(Likyly::ApiError) { recommend(h) }

    result = view(h)
    assert_predicate result, :skipped?
    refute_predicate result, :duplicate?
    batch = h.client.events.track_many([{ type: "view", user_id: "u", item_id: "1" }, { type: "click", user_id: "u", item_id: "2" }])
    assert_predicate batch, :skipped?
    assert_equal [2, 0], [batch.received, batch.accepted]
    assert_predicate h.client.events.identify(user_id: "u", session_id: "s"), :skipped?
    assert_equal 1, h.calls.size, "no request"
    assert_empty h.sleeps, "the page is not delayed"
  end

  def test_c12_a_failing_event_opens_the_breaker_and_raises
    h = client([TIMEOUT, OK])
    assert_raises(Likyly::TimeoutError) { view(h) }
    assert_open(h)
    sent = client([{ body: EVT }])
    refute_predicate view(sent), :skipped?
  end

  def test_c13_the_last_good_answer_younger_than_24_hours_is_returned
    h = client([OK, DOWN], last_good_fallback: true)
    assert_equal "rec_p", recommend(h).recommendation_id
    @now += 23 * 3600
    stale = recommend(h) # LIKYLY fails: the last good answer instead
    assert_equal ["rec_p", ["SKU-1"]], [stale.recommendation_id, stale.items.map(&:item_id)]
    stale = recommend(h) # the breaker is open: the last good answer, no request
    assert_equal "rec_p", stale.recommendation_id
    assert_equal 2, h.calls.size

    other = recommend_other(h)
    assert_kind_of Likyly::CircuitOpenError, other, "another context has no last good answer"
  end

  def test_c13_an_answer_older_than_24_hours_is_not_used
    h = client([OK, DOWN], last_good_fallback: true)
    recommend(h)
    @now += 24 * 3600 + 1
    assert_raises(Likyly::ApiError) { recommend(h) }
    assert_open(h)
  end

  def test_c13_the_last_good_answer_is_off_by_default
    h = client([OK, DOWN])
    recommend(h)
    assert_raises(Likyly::ApiError) { recommend(h) }
    assert_open(h)
  end

  def test_c13_works_for_recommendations_get_too
    rec = { "recommendation_id" => "rec_g", "strategy" => "popular", "items" => [] }
    h = client([{ body: rec }, DOWN], last_good_fallback: true)
    h.client.recommendations.get(user_id: "u")
    assert_equal "rec_g", h.client.recommendations.get(user_id: "u").recommendation_id
    assert_raises(Likyly::CircuitOpenError) { h.client.recommendations.popular }
  end

  def test_c14_without_a_last_good_answer_the_caller_shows_its_own_fallback
    h = client([TIMEOUT], last_good_fallback: true)
    assert_raises(Likyly::TimeoutError) { recommend(h) }
    error = assert_open(h, retry_after: 30)
    assert_kind_of Likyly::Error, error
    assert_match(/fallback/, error.message)
  end

  def test_other_calls_keep_their_behaviour_while_the_breaker_is_open
    h = client([DOWN, { body: ITEM }])
    assert_raises(Likyly::ApiError) { recommend(h) }
    assert_equal "a", h.client.items.get("a").item_id
  end

  def test_a_failing_store_never_fails_a_call
    broken = Object.new
    def broken.get(_key) = raise("store down")
    def broken.set(_key, _value, _ttl) = raise("store down")
    h = client([OK], circuit_store: broken, last_good_fallback: true)
    assert_equal "rec_p", recommend(h).recommendation_id
  end

  def test_the_breaker_can_be_turned_off
    h = client([DOWN, OK], circuit_breaker: false)
    assert_equal "rec_p", recommend(h).recommendation_id
    assert_equal 2, h.calls.size, "plain retries, as before"
  end

  def test_the_memory_store_is_bounded
    store = Likyly::MemoryStore.new(clock: clock)
    (Likyly::MemoryStore::MAX_ENTRIES + 5).times { |i| store.set("k#{i}", "v", 60) }
    assert_nil store.get("k0")
    assert_equal "v", store.get("k#{Likyly::MemoryStore::MAX_ENTRIES + 4}")
    @now += 60
    assert_nil store.get("k#{Likyly::MemoryStore::MAX_ENTRIES + 4}")
  end

  private

  def recommend_other(h)
    recommend(h, item_id: "SKU-999")
  rescue Likyly::Error => e
    e
  end
end
