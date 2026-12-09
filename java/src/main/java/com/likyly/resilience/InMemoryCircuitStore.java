package com.likyly.resilience;

import java.time.Duration;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * The default {@link CircuitStore}: in this process's memory. Each client gets its own; pass the same instance to
 * several clients to share the state between them.
 */
public final class InMemoryCircuitStore implements CircuitStore {
    private record Entry(String value, long expiresAt) {
    }

    private final Map<String, Entry> entries = new ConcurrentHashMap<>();

    @Override
    public String get(String key) {
        Entry entry = entries.get(key);
        if (entry == null) {
            return null;
        }
        if (entry.expiresAt() <= System.currentTimeMillis()) {
            entries.remove(key, entry);
            return null;
        }
        return entry.value();
    }

    @Override
    public void set(String key, String value, Duration ttl) {
        entries.put(key, new Entry(value, System.currentTimeMillis() + Math.max(0, ttl.toMillis())));
    }
}
