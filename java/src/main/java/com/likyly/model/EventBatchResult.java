package com.likyly.model;

/**
 * Result of {@code events().trackMany}.
 *
 * @param received 
 * @param accepted 
 * @param duplicates events skipped because their eventId was already recorded
 * @param skipped true if nothing was sent: LIKYLY is paused after a failure (the circuit breaker is open)
 */
public record EventBatchResult(
    int received,
    int accepted,
    int duplicates,
    boolean skipped) {

    /** The constructor before {@code skipped} - kept so existing code still compiles. */
    public EventBatchResult(int received, int accepted, int duplicates) {
        this(received, accepted, duplicates, false);
    }
}
