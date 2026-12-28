package org.angenesis.eln.drafts;

/** K2 and pinned K3 share one retry budget per operation and the Web outbox's time bounds. */
public final class RetryPolicy {
    private static final long MAX_TIMESTAMP = 9_007_199_254_740_991L;

    private RetryPolicy() {}

    /** Both manual and automatic retries must observe this absolute UTC deadline in milliseconds. */
    public record Decision(boolean automatic, long notBefore) {}

    /** retries counts earlier failures. Supply jitter in the range 0 to 999 ms. */
    public static Decision decide(int status, String code, boolean retryable, String retryAfter,
                                  int retries, int jitterMs, long now) {
        timestamp(now);
        long minimum = status == 429 || status == 503 ? SourceRetry.minimumMs(retryAfter, now) : 0;
        long automatic = SourceRetry.delayMs(status, code, retryable, minimum, retries, jitterMs);
        if (automatic >= 0) return new Decision(true, timestamp(now + automatic));

        // Keep a valid minimum even after the last automatic attempt. An unrepresentable
        // hint stops automation without locking manual recovery or wrapping the timer.
        long manual = minimum > Integer.MAX_VALUE ? 0 : minimum;
        return new Decision(false, timestamp(now + manual));
    }

    /** Only legacy overlong timers can be cleared. Corrupt timestamps cannot grant a lease. */
    public static long recoverRetryDeadline(long notBefore, long now) {
        return timestamp(notBefore) - timestamp(now) > Integer.MAX_VALUE ? 0 : notBefore;
    }

    private static long timestamp(long value) {
        if (value < 0 || value > MAX_TIMESTAMP) throw new IllegalArgumentException("INVALID_TIMESTAMP");
        return value;
    }
}
