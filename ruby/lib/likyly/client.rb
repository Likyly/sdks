# frozen_string_literal: true

module Likyly
  # The LIKYLY client. Five things to know:
  #
  #   client.items            your catalog
  #   client.users            your users (optional)
  #   client.events           what visitors do
  #   client.placements       what to show them, where (the recommended way)
  #   client.recommendations  what to show them, one call or one strategy at a time
  #
  # A client holds no connection state: it is safe to share between threads.
  class Client
    attr_reader :items, :users, :events, :recommendations, :placements

    # @param api_key [String] Two kinds: the **secret** key (backend only: items, users, everything) and the
    #   **public** key (safe in a web page: recommendations and event tracking only). Never put the secret key
    #   in code that ships to a browser.
    # @param base_url [String] defaults to https://api.likyly.com
    # @param catalog [String, nil] which of your catalogs to use, if your account has several. Omit it if you have
    #   one: LIKYLY uses your only catalog.
    # @param timeout [Numeric, nil] per-request timeout in seconds (applied to connecting, writing and each read).
    #   Default: 2 for recommendations and events (the calls made while a page is built), 10 for everything else.
    #   When set, it applies to every call.
    # @param max_retries [Integer] automatic retries on transient failures (429, 502, 503, 504, dropped
    #   connections). Default 2. Use 0 to disable. Recommendations and events are not retried while the circuit
    #   breaker is on: their first failure opens it.
    # @param user_agent [String, nil] appended to the SDK's User-Agent, e.g. "my-shop/1.4"
    # @param transport [#call, nil] replaces Net::HTTP: +call(method, url, headers, body, timeout)+ returning
    #   +[status, headers, body]+ with lower-cased header names
    # @param circuit_breaker [Boolean] default true. After a timeout, a network error, a 5xx or a 429 on a
    #   recommendation or event call, those calls send nothing for a pause (30 s, or the API's Retry-After between
    #   1 and 300 s): recommendations raise Likyly::CircuitOpenError at once, events are skipped. The next call
    #   after the pause is sent. Other calls are never affected. +false+ restores the plain retries.
    # @param circuit_store [#get, #set, nil] where the breaker (and the last good answers) are kept: +get(key)+ ->
    #   String or nil, +set(key, value, ttl_seconds)+. Default: in memory, for this client (Likyly::MemoryStore).
    #   Pass a shared store (Rails.cache, Redis...) so every process sees the same breaker.
    # @param last_good_fallback [Boolean] default false. Keep each recommendation answer up to 24 h and return it
    #   when LIKYLY fails or the breaker is open, instead of raising.
    def initialize(api_key:, base_url: DEFAULT_BASE_URL, catalog: nil, timeout: nil, max_retries: 2, user_agent: nil,
                   transport: nil, sleeper: nil, random: nil, circuit_breaker: true, circuit_store: nil,
                   last_good_fallback: false, clock: nil)
      unless api_key.is_a?(String) && !api_key.strip.empty?
        raise ValidationError, "api_key is required (create one in your LIKYLY account)"
      end

      agent = "likyly-ruby/#{VERSION} ruby/#{RUBY_VERSION}"
      agent = "#{agent} #{user_agent}" if user_agent
      http = HttpCore.new(
        api_key: api_key, base_url: base_url, catalog: catalog, timeout: timeout, max_retries: max_retries,
        user_agent: agent, transport: transport || NetHttpTransport.new,
        sleeper: sleeper || ->(seconds) { sleep(seconds) }, random: random || -> { rand },
        circuit_breaker: circuit_breaker, circuit_store: circuit_store, last_good_fallback: last_good_fallback, clock: clock
      )
      @items = Items.new(http)
      @users = Users.new(http)
      @events = Events.new(http)
      @recommendations = Recommendations.new(http)
      @placements = Placements.new(http)
    end
  end
end
