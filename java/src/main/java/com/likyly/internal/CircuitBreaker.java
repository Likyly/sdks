package com.likyly.internal;

import com.likyly.error.LikylyException;
import com.likyly.error.NetworkException;
import com.likyly.error.TimeoutException;
import com.likyly.resilience.CircuitStore;
import java.time.Duration;
import java.util.function.LongSupplier;

/**
 * One breaker per LIKYLY API address, shared by recommendations and events (docs/RESILIENCE.md). It opens on the
 * first timeout, network error, 5xx or 429, for 30 s - or for the {@code Retry-After} of a 429 / 503, between 1 s and
 * 300 s. While it is open no request is sent; after the pause the next call is sent. Its state is one value in the
 * {@link CircuitStore}: the epoch milliseconds until which it is open.
 */
public final class CircuitBreaker {
    static final long PAUSE_MS = 30_000;
    static final long MIN_PAUSE_MS = 1_000;
    static final long MAX_PAUSE_MS = 300_000;

    private final CircuitStore store;
    private final String key;
    private final LongSupplier clock;

    public CircuitBreaker(CircuitStore store, String baseUrl, LongSupplier clock) {
        this.store = store;
        this.key = "likyly:circuit:" + baseUrl;
        this.clock = clock;
    }

    /** Milliseconds left in the pause, 0 when the breaker is closed. */
    public long remainingMillis() {
        String value;
        try {
            value = store.get(key);
        } catch (RuntimeException e) {
            return 0; // an unreachable store must never block LIKYLY
        }
        if (value == null) {
            return 0;
        }
        try {
            return Math.max(0, Long.parseLong(value.trim()) - clock.getAsLong());
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    /** Opens the breaker for the pause this failure calls for. */
    public void open(LikylyException failure) {
        long pause = pauseMillis(failure);
        try {
            store.set(key, Long.toString(clock.getAsLong() + pause), Duration.ofMillis(pause));
        } catch (RuntimeException ignored) {
            // the store is down: this call still failed, the next one is sent
        }
    }

    /** A timeout, a network error, a 5xx or a 429: LIKYLY down or overloaded, not a mistake in the call. */
    public static boolean trips(LikylyException e) {
        if (e instanceof TimeoutException || e instanceof NetworkException) {
            return true;
        }
        Integer status = e.statusCode();
        return status != null && (status == 429 || status >= 500);
    }

    static long pauseMillis(LikylyException e) {
        Integer status = e.statusCode();
        if (status != null && (status == 429 || status == 503) && e.retryAfter() != null) {
            long ms = (long) Math.ceil(e.retryAfter() * 1000);
            return Math.min(MAX_PAUSE_MS, Math.max(MIN_PAUSE_MS, ms));
        }
        return PAUSE_MS;
    }
}
