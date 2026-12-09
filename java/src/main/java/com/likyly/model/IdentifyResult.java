package com.likyly.model;

/**
 * Result of {@code events().identify}.
 *
 * @param linkedInteractions how many of the session's past interactions now belong to the user
 * @param skipped true if nothing was sent: LIKYLY is paused after a failure (the circuit breaker is open)
 */
public record IdentifyResult(
    int linkedInteractions,
    boolean skipped) {

    /** The constructor before {@code skipped} - kept so existing code still compiles. */
    public IdentifyResult(int linkedInteractions) {
        this(linkedInteractions, false);
    }
}
