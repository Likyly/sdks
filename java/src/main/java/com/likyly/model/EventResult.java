package com.likyly.model;

/**
 * Result of one tracked event.
 *
 * @param message 
 * @param eventId null unless you sent one
 * @param duplicate true if this eventId was already recorded - nothing was written
 * @param skipped true if nothing was sent: LIKYLY is paused after a failure (the circuit breaker is open)
 */
public record EventResult(
    String message,
    String eventId,
    boolean duplicate,
    boolean skipped) {

    /** The constructor before {@code skipped} - kept so existing code still compiles. */
    public EventResult(String message, String eventId, boolean duplicate) {
        this(message, eventId, duplicate, false);
    }
}
