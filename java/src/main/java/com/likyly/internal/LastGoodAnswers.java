package com.likyly.internal;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.LongSupplier;

/** The last good recommendation answer per call (same placement and context), kept up to 24 hours, in memory. */
final class LastGoodAnswers {
    static final long MAX_AGE_MS = 24L * 60 * 60 * 1000;
    private static final int MAX_ENTRIES = 500;

    private record Saved(HttpCore.Result result, long savedAt) {
    }

    private final LongSupplier clock;
    private final Map<String, Saved> entries = new LinkedHashMap<>(16, 0.75f, true) {
        private static final long serialVersionUID = 1L;

        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Saved> eldest) {
            return size() > MAX_ENTRIES;
        }
    };

    LastGoodAnswers(LongSupplier clock) {
        this.clock = clock;
    }

    synchronized void put(String key, HttpCore.Result result) {
        if (result.data() != null) {
            entries.put(key, new Saved(result, clock.getAsLong()));
        }
    }

    synchronized HttpCore.Result get(String key) {
        Saved entry = entries.get(key);
        if (entry == null) {
            return null;
        }
        if (clock.getAsLong() - entry.savedAt() >= MAX_AGE_MS) {
            entries.remove(key);
            return null;
        }
        return entry.result();
    }
}
