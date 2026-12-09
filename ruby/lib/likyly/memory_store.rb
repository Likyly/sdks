# frozen_string_literal: true

module Likyly
  # The default store of the circuit breaker and of the last good answers: in memory, for one client.
  #
  # Any object answering the same two methods can replace it (+circuit_store:+), so that every process of an app
  # sees the same breaker - one failure then protects every worker:
  #
  #   get(key)              -> String or nil (nil when missing or expired)
  #   set(key, value, ttl)  -> anything; +value+ is a String, +ttl+ a number of seconds
  #
  # For example, over Rails.cache:
  #
  #   class LikylyRailsStore
  #     def get(key) = Rails.cache.read(key)
  #     def set(key, value, ttl) = Rails.cache.write(key, value, expires_in: ttl)
  #   end
  #
  # An error raised by a store never fails a call: the SDK then acts as if nothing was stored.
  class MemoryStore
    # Entries kept at most; the oldest are dropped first.
    MAX_ENTRIES = 1000

    # @param clock [#call, nil] returns the time in seconds (Float); defaults to the wall clock
    def initialize(clock: nil)
      @clock = clock || -> { Time.now.to_f }
      @entries = {}
      @mutex = Mutex.new
    end

    # @return [String, nil]
    def get(key)
      @mutex.synchronize do
        entry = @entries[key]
        return nil if entry.nil?

        if entry[1] <= @clock.call
          @entries.delete(key)
          return nil
        end
        entry[0]
      end
    end

    # @param key [String]
    # @param value [String]
    # @param ttl [Numeric] seconds
    def set(key, value, ttl)
      @mutex.synchronize do
        @entries.delete(key)
        @entries[key] = [value, @clock.call + ttl.to_f]
        prune if @entries.size > MAX_ENTRIES
      end
      nil
    end

    private

    def prune
      now = @clock.call
      @entries.delete_if { |_, entry| entry[1] <= now }
      @entries.shift while @entries.size > MAX_ENTRIES
    end
  end
end
