package com.likyly.error;

/**
 * LIKYLY failed moments ago (a timeout, a network error, a 5xx or a 429), so the circuit breaker is open: no request
 * was sent and the recommendation call failed at once. Show your own fallback (your platform's related products, or
 * nothing). {@link #retryAfter()} is the number of seconds left in the pause; the first call after it is sent.
 */
public class CircuitOpenException extends LikylyException {
    private static final long serialVersionUID = 1L;

    public CircuitOpenException(double retryAfterSeconds) {
        super("LIKYLY is paused after a failure: no request sent, calls resume in " + (long) Math.ceil(retryAfterSeconds)
            + " s - show your own fallback", null, null, retryAfterSeconds, null, null);
    }
}
