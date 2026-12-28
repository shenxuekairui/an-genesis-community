package org.angenesis.eln.drafts;

import static org.angenesis.eln.drafts.RetryPolicy.decide;
import static org.angenesis.eln.drafts.RetryPolicy.recoverRetryDeadline;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import org.angenesis.eln.drafts.RetryPolicy.Decision;
import org.junit.Test;

public final class RetryPolicyTest {
    private static final long NOW = 1_772_236_800_000L; // Sat, 28 Feb 2026 00:00:00 GMT
    private static final long MAX_TIME = 9_007_199_254_740_991L;
    private static final long LIMIT = Integer.MAX_VALUE;

    @Test public void persistsTheLongerOfJitteredBackoffAndServerDelay() {
        assertEquals(new Decision(true, NOW + 1017), decide(0, "NETWORK_INTERRUPTED", true, "600", 0, 17, NOW));
        assertEquals(new Decision(true, NOW + 2000), decide(503, "TEMPORARY_FAILURE", true, null, 1, 0, NOW));
        assertEquals(new Decision(true, NOW + 4999), decide(429, "RATE_LIMITED", true, "4", 2, 999, NOW));
        assertEquals(new Decision(true, NOW + 5000), decide(429, "RATE_LIMITED", true, "5", 2, 999, NOW));
    }

    @Test public void keepsApplicableMinimumForManualOnlyErrorsAndExhaustedBudgets() {
        Decision blocked = new Decision(false, NOW + 30000);
        assertEquals(blocked, decide(429, "RATE_LIMITED", true, "30", 3, 0, NOW));
        assertEquals(blocked, decide(429, "RATE_LIMITED", false, "30", 0, 0, NOW));
        assertEquals(blocked, decide(503, "MODEL_UNAVAILABLE", true, "30", 0, 0, NOW));
        assertEquals(blocked, decide(503, null, false, "30", 0, 0, NOW));
        assertEquals(blocked, decide(503, "TEMPORARY_FAILURE", true, "30", 0, 1000, NOW));
        assertEquals(blocked, decide(503, "TEMPORARY_FAILURE", true, "30", 3, 17, NOW));
        for (int status : new int[] {0, 401, 403, 409, 500, 507}) {
            assertEquals(new Decision(false, NOW), decide(status, "RATE_LIMITED", true, "30", 0, 0, NOW));
        }
    }

    @Test public void oversizedHintsStopAutomaticAttemptsWithoutWrappingOrLockingManualRecovery() {
        for (String header : new String[] {"9".repeat(350), "2147484", "Tue, 24 Mar 2026 20:31:24 GMT"}) {
            Decision stopped = new Decision(false, NOW);
            assertEquals(stopped, decide(429, "RATE_LIMITED", true, header, 0, 0, NOW));
            assertEquals(stopped, decide(503, "TEMPORARY_FAILURE", true, header, 3, 999, NOW));
        }
    }

    @Test public void honorsExactMillisecondBoundAndRejectsNoncanonicalDate() {
        String far = "Tue, 24 Mar 2026 20:31:24 GMT";
        long base = NOW + 353;
        assertEquals(new Decision(true, base + LIMIT), decide(429, "RATE_LIMITED", true, far, 0, 999, base));
        assertEquals(new Decision(false, base + LIMIT), decide(429, "RATE_LIMITED", true, far, 3, 999, base));
        assertEquals(new Decision(false, base - 1), decide(429, "RATE_LIMITED", true, far, 0, 0, base - 1));
        for (String bad : new String[] {"2147484x", "Mon, 24 Mar 2026 20:31:24 GMT"}) {
            assertEquals(new Decision(true, NOW + 1000), decide(429, "RATE_LIMITED", true, bad, 0, 0, NOW));
            assertEquals(new Decision(false, NOW), decide(429, "RATE_LIMITED", true, bad, 3, 0, NOW));
        }
    }

    @Test public void recoversOnlyLegacyOverlongDeadlines() {
        assertEquals(NOW - 1, recoverRetryDeadline(NOW - 1, NOW));
        assertEquals(NOW + LIMIT, recoverRetryDeadline(NOW + LIMIT, NOW));
        assertEquals(0, recoverRetryDeadline(NOW + LIMIT + 1, NOW));
        assertEquals(0, recoverRetryDeadline(MAX_TIME, NOW));
    }

    @Test public void unsafeTimestampsCannotGrantRetryOrWrapOnAddition() {
        for (long broken : new long[] {-1, Long.MIN_VALUE, MAX_TIME + 1, Long.MAX_VALUE}) {
            assertThrows(IllegalArgumentException.class, () -> recoverRetryDeadline(broken, NOW));
            assertThrows(IllegalArgumentException.class, () -> recoverRetryDeadline(NOW, broken));
            assertThrows(IllegalArgumentException.class, () -> decide(429, "RATE_LIMITED", true, null, 0, 0, broken));
        }
        assertThrows(IllegalArgumentException.class, () -> decide(429, "RATE_LIMITED", true, "30", 0, 0, MAX_TIME));
        assertThrows(IllegalArgumentException.class, () -> decide(429, "RATE_LIMITED", true, "30", 3, 0, MAX_TIME));
    }
}
