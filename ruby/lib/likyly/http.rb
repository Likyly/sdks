# frozen_string_literal: true

require "digest"
require "json"
require "net/http"
require "openssl"
require "time"
require "uri"

module Likyly
  # The default transport: one Net::HTTP connection per request (thread-safe, no shared state). Anything that
  # responds to +call(method, url, headers, body, timeout)+ and returns +[status, headers, body]+ (header names
  # lower-cased) can replace it - see the +transport:+ client option.
  class NetHttpTransport
    def call(method, url, headers, body, timeout)
      uri = URI.parse(url)
      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = uri.scheme == "https"
      http.open_timeout = http.read_timeout = http.write_timeout = timeout
      request = Net::HTTPGenericRequest.new(method, !body.nil?, true, uri.request_uri, headers)
      request.body = body if body
      response = http.request(request)
      [response.code.to_i, response.each_header.to_h { |k, v| [k.downcase, v] }, response.body.to_s.dup.force_encoding(Encoding::UTF_8)]
    end
  end

  # The only place that talks HTTP. Every resource goes through #request: auth header, catalog parameter,
  # timeout, retries with exponential backoff + jitter, the error mapping, and - for the calls made while a page is
  # built (recommendations and events) - the time limit, the circuit breaker and the last good answer
  # (docs/RESILIENCE.md in the SDK repository).
  # @api private
  class HttpCore
    RETRY_BASE = 0.5
    RETRY_CAP = 8.0
    # A Retry-After longer than this is not waited for: the RateLimitError is raised instead.
    MAX_RETRY_AFTER = 60
    # Timeout of the calls that are not recommendations or events, when the client sets none.
    DEFAULT_TIMEOUT = 10
    # Time limit of recommendation and event calls, when neither the client nor the call sets a timeout.
    GUARDED_TIMEOUT = 2
    # Pause of the circuit breaker after a failure, and the bounds of a Retry-After used instead.
    CIRCUIT_PAUSE = 30
    CIRCUIT_PAUSE_MIN = 1
    CIRCUIT_PAUSE_MAX = 300
    # How long a last good recommendation answer may be used as a fallback.
    LAST_GOOD_TTL = 24 * 3600

    Response = Struct.new(:status, :headers, :body) do
      def json
        JSON.parse(body)
      rescue JSON::ParserError => e
        raise ApiError.new("the API answered with a body that is not the expected JSON: #{e.message}", status_code: status)
      end
    end

    def initialize(api_key:, base_url:, catalog:, timeout:, max_retries:, user_agent:, transport:, sleeper:, random:,
                   circuit_breaker: true, circuit_store: nil, last_good_fallback: false, clock: nil)
      @api_key = api_key
      @base_url = base_url.sub(%r{/+\z}, "")
      @catalog = catalog
      @timeout = timeout
      @max_retries = max_retries
      @user_agent = user_agent
      @transport = transport
      @sleeper = sleeper
      @random = random
      @circuit_breaker = circuit_breaker
      @clock = clock || -> { Time.now.to_f }
      @store = circuit_store || MemoryStore.new(clock: @clock)
      @last_good_fallback = last_good_fallback
      @circuit_key = "likyly:circuit:#{@base_url}"
    end

    # +idempotent+ says whether the call is safe to send again if its outcome is unknown (a timeout, a 5xx, a
    # dropped connection): false for events without an event_id, where a blind retry could record the event twice.
    #
    # +guard+ is :recommend or :event for the calls made while a page is built: they get the 2 s time limit and go
    # through the circuit breaker. While it is open, a :recommend call answers with the last good answer (when the
    # client keeps them) or raises CircuitOpenError, and an :event call sends nothing and returns nil.
    def request(method, path, idempotent:, query: {}, body: nil, timeout: nil, max_retries: nil, guard: nil)
      timeout ||= @timeout || (guard ? GUARDED_TIMEOUT : DEFAULT_TIMEOUT)
      max_retries ||= @max_retries
      url = build_url(path, query)
      payload = body.nil? ? nil : JSON.generate(body)
      return send_with_retries(method, url, payload, timeout, max_retries, idempotent) if guard.nil?

      guarded(guard, method, url, payload, timeout, max_retries, idempotent)
    end

    private

    def guarded(guard, method, url, payload, timeout, max_retries, idempotent)
      last_key = guard == :recommend && @last_good_fallback ? last_good_key(method, url, payload) : nil
      state = nil
      if @circuit_breaker
        state = store_get(@circuit_key)
        left_ms = state.to_i - now_ms
        if left_ms.positive?
          return nil if guard == :event

          stale = last_good(last_key)
          return stale if stale

          raise CircuitOpenError.new(
            "LIKYLY is paused after a failure: no request sent, show your own fallback (#{(left_ms / 1000.0).ceil} s left)",
            retry_after: (left_ms / 1000.0).ceil
          )
        end
        max_retries = 0 # the first failure opens the breaker: a retry would only make the page wait longer
      end

      begin
        response = send_with_retries(method, url, payload, timeout, max_retries, idempotent)
      rescue Error => e
        raise unless trips_breaker?(e)

        open_circuit(e) if @circuit_breaker
        stale = last_good(last_key)
        return stale if stale

        raise
      end
      store_set(@circuit_key, "0", 1) if state && state != "0" # the pause was over: this success closes the breaker
      store_set(last_key, response.body, LAST_GOOD_TTL) if last_key
      response
    end

    def send_with_retries(method, url, payload, timeout, max_retries, idempotent)
      attempt = 0
      begin
        perform(method, url, payload, timeout)
      rescue Error => e
        delay = retry_delay(e, attempt, idempotent)
        raise if delay.nil? || attempt >= max_retries

        @sleeper.call(delay)
        attempt += 1
        retry
      end
    end

    # Timeouts, network errors, 5xx and 429 open the breaker; other 4xx are a setup problem a pause would not fix.
    def trips_breaker?(error)
      case error
      when TimeoutError, NetworkError then true
      when ApiError, ValidationError
        status = error.status_code
        !status.nil? && (status == 429 || status >= 500)
      else false
      end
    end

    def open_circuit(error)
      pause = CIRCUIT_PAUSE
      if [429, 503].include?(error.status_code) && !error.retry_after.nil?
        pause = error.retry_after.to_f.clamp(CIRCUIT_PAUSE_MIN, CIRCUIT_PAUSE_MAX)
      end
      store_set(@circuit_key, (now_ms + (pause * 1000).round).to_s, pause.ceil)
    end

    def last_good_key(method, url, payload)
      path, query = url.delete_prefix(@base_url).split("?", 2)
      query = query.to_s.split("&").sort.join("&") # the catalog is part of the query
      "likyly:last:#{Digest::SHA256.hexdigest(JSON.generate([@base_url, @catalog, method, path, query, payload]))}"
    end

    def last_good(key)
      return nil if key.nil?

      text = store_get(key)
      text.is_a?(String) && !text.empty? ? Response.new(200, {}, text) : nil
    end

    def now_ms
      (@clock.call * 1000).round
    end

    # A store that fails never fails the call: the breaker is then seen as closed, the answer not kept.
    def store_get(key)
      value = @store.get(key)
      value&.to_s
    rescue StandardError
      nil
    end

    def store_set(key, value, ttl)
      @store.set(key, value, ttl)
    rescue StandardError
      nil
    end

    def build_url(path, query)
      params = query.compact.map { |k, v| "#{Support.encode(k)}=#{Support.encode(v)}" }
      params << "data_product_type=#{Support.encode(@catalog)}" if @catalog
      "#{@base_url}#{path}#{params.empty? ? "" : "?#{params.join("&")}"}"
    end

    def perform(method, url, payload, timeout)
      headers = { "X-API-Key" => @api_key, "Accept" => "application/json", "User-Agent" => @user_agent }
      headers["Content-Type"] = "application/json" if payload
      begin
        status, response_headers, text = @transport.call(method, url, headers, payload, timeout)
      rescue ::Timeout::Error => e
        raise TimeoutError.new("request timed out after #{timeout}s", cause: e)
      rescue SocketError, SystemCallError, IOError, OpenSSL::SSL::SSLError => e
        raise NetworkError.new("could not reach the API: #{e.message}", cause: e)
      end

      return Response.new(status, response_headers, text) if status < 400

      body = begin
        text.to_s.empty? ? nil : JSON.parse(text)
      rescue JSON::ParserError
        text # e.g. an HTML 502 page from a proxy
      end
      request_id = response_headers["x-request-id"] || (body.is_a?(Hash) ? body["request_id"]&.to_s : nil)
      raise Errors.from_response(status, body, request_id, parse_retry_after(response_headers["retry-after"]))
    end

    def retry_delay(error, attempt, idempotent)
      backoff = @random.call * [RETRY_CAP, RETRY_BASE * (2**attempt)].min # full jitter
      case error
      when ApiError, ValidationError
        status = error.status_code
        return nil if status.nil?

        if status == 429
          # Rejected by the rate limiter before reaching the application: nothing was processed, so retrying is safe for every request.
          return after_header(error, backoff)
        end
        return nil unless idempotent # the outcome is unknown - never risk a duplicate

        [502, 503, 504].include?(status) ? after_header(error, backoff) : nil
      when NetworkError, TimeoutError
        idempotent ? backoff : nil
      end
    end

    def after_header(error, backoff)
      return backoff if error.retry_after.nil?

      error.retry_after <= MAX_RETRY_AFTER ? error.retry_after : nil
    end

    def parse_retry_after(value)
      return nil if value.nil? || value.strip.empty?
      return Float(value) if value.match?(/\A\s*\d+(\.\d+)?\s*\z/)

      [Time.httpdate(value) - Time.now, 0].max
    rescue ArgumentError
      nil
    end
  end
end
