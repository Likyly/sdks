package com.likyly.resilience;

import java.time.Duration;

/**
 * Where the circuit breaker keeps its state (see docs/RESILIENCE.md in the repository). The default,
 * {@link InMemoryCircuitStore}, lives in one client's memory. Plug your own to share the state across processes or
 * servers - Redis, Memcached, your framework's cache - so that one failure protects every process:
 *
 * <pre>{@code
 * CircuitStore redis = new CircuitStore() {
 *     public String get(String key) { return jedis.get(key); }
 *     public void set(String key, String value, Duration ttl) { jedis.psetex(key, ttl.toMillis(), value); }
 * };
 * Likyly likyly = Likyly.builder().apiKey(key).circuitStore(redis).build();
 * }</pre>
 *
 * <p>Implementations must be thread-safe. A store that throws is treated as empty: LIKYLY is called as usual.
 */
public interface CircuitStore {
    /** The value stored under {@code key}, or null when there is none (or it has expired). */
    String get(String key);

    /** Stores {@code value} under {@code key}; it may be dropped once {@code ttl} has passed. */
    void set(String key, String value, Duration ttl);
}
