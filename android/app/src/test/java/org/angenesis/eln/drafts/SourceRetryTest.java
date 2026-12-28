package org.angenesis.eln.drafts;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class SourceRetryTest {
    private static final long LEAP_DAY = 1_709_164_800_000L; // 2024-02-29 00:00:00 UTC
    private static final String HTTP_DATE = "Thu, 29 Feb 2024 00:00:30 GMT";

    @Test public void delaySecondsAreIndependentOfClockAndSaturateBeforeOverflow() {
        assertEquals(0L, SourceRetry.minimumMs("0", LEAP_DAY));
        assertEquals(12_000L, SourceRetry.minimumMs(" \t0012 ", LEAP_DAY));
        assertEquals(12_000L, SourceRetry.minimumMs("12", Long.MAX_VALUE));
        assertEquals(9_223_372_036_854_775_000L, SourceRetry.minimumMs("9223372036854775", 0));
        assertEquals(Long.MAX_VALUE, SourceRetry.minimumMs("9223372036854776", 0));
        assertEquals(Long.MAX_VALUE, SourceRetry.minimumMs("9223372036854775808", 0));
        String huge = "9".repeat(350);
        assertEquals(Long.MAX_VALUE, SourceRetry.minimumMs(huge, LEAP_DAY));
        assertEquals(0L, SourceRetry.minimumMs(huge + "s", LEAP_DAY));
    }

    @Test public void httpDateIsAbsoluteGmtWithMillisecondPrecisionAndNoNegativeWait() {
        assertEquals(30_000L, SourceRetry.minimumMs(HTTP_DATE, LEAP_DAY));
        assertEquals(1L, SourceRetry.minimumMs(HTTP_DATE, LEAP_DAY + 29_999));
        assertEquals(0L, SourceRetry.minimumMs(HTTP_DATE, LEAP_DAY + 30_000));
        assertEquals(0L, SourceRetry.minimumMs(HTTP_DATE, LEAP_DAY + 30_001));
        assertEquals(1_000L, SourceRetry.minimumMs("Thu, 01 Jan 1970 00:00:01 GMT", 0));
    }

    @Test public void malformedDelaysAndNonCanonicalDatesDoNotSetAServerMinimum() {
        for (String header : new String[] {
            null, "", " ", "-1", "+12", "0.1", "1e3", "NaN", "12s", "１２", "12, 30",
            "Fri, 29 Feb 2024 00:00:30 GMT", "Wed, 29 Feb 2023 00:00:30 GMT",
            "Thu, 29 Feb 2024 24:00:00 GMT", "Thu, 29 Feb 2024 00:00:60 GMT",
            "Thu, 29 Feb 2024 00:00:30 UTC", "Thu, 29 Feb 2024 00:00:30 +0000",
            "Thu, 1 Jan 1970 00:00:01 GMT", "thu, 29 feb 2024 00:00:30 gmt",
            "Thursday, 29-Feb-24 00:00:30 GMT", "2024-02-29T00:00:30Z", HTTP_DATE + " extra",
        }) {
            assertEquals(header, 0L, SourceRetry.minimumMs(header, 0));
        }
    }

    @Test public void onlyTheThreeMatchingRetryableOutcomesUseTheThreeAttemptBudget() {
        int[] statuses = {0, 429, 503};
        String[] codes = {"NETWORK_INTERRUPTED", "RATE_LIMITED", "TEMPORARY_FAILURE"};
        for (int i = 0; i < statuses.length; i++) {
            int status = statuses[i];
            String code = codes[i];
            assertEquals(1_000L, SourceRetry.delayMs(status, code, true, 0, 0, 0));
            assertEquals(2_017L, SourceRetry.delayMs(status, code, true, 0, 1, 17));
            assertEquals(4_999L, SourceRetry.delayMs(status, code, true, 0, 2, 999));
            assertEquals(-1L, SourceRetry.delayMs(status, code, true, 0, 3, 0));
            assertEquals(-1L, SourceRetry.delayMs(status, code, false, 0, 0, 0));
            for (int j = 0; j < codes.length; j++) {
                if (i != j) assertEquals(-1L, SourceRetry.delayMs(status, codes[j], true, 0, 0, 0));
            }
        }
        assertEquals(-1L, SourceRetry.delayMs(401, "SESSION_EXPIRED", true, 0, 0, 0));
        assertEquals(-1L, SourceRetry.delayMs(409, "VERSION_CONFLICT", true, 0, 0, 0));
        assertEquals(-1L, SourceRetry.delayMs(507, "QUOTA_EXCEEDED", true, 0, 0, 0));
        assertEquals(-1L, SourceRetry.delayMs(503, "MODEL_UNAVAILABLE", true, 0, 0, 0));
        assertEquals(-1L, SourceRetry.delayMs(503, null, true, 0, 0, 0));
    }

    @Test public void jitterAppliesOnlyToBackoffAndCannotShortenTheServerWait() {
        assertEquals(12_000L, SourceRetry.delayMs(429, "RATE_LIMITED", true, 12_000, 2, 999));
        assertEquals(4_999L, SourceRetry.delayMs(429, "RATE_LIMITED", true, 4_500, 2, 999));
        assertEquals(Integer.MAX_VALUE, SourceRetry.delayMs(429, "RATE_LIMITED", true, Integer.MAX_VALUE, 0, 999));
    }

    @Test public void invalidInputsAndUnrepresentableTimerValuesRequireManualRecovery() {
        for (long minimum : new long[] {-1, Integer.MAX_VALUE + 1L, Long.MAX_VALUE}) {
            assertEquals(-1L, SourceRetry.delayMs(429, "RATE_LIMITED", true, minimum, 0, 0));
        }
        for (int retries : new int[] {-1, 3, 64, Integer.MAX_VALUE}) {
            assertEquals(-1L, SourceRetry.delayMs(503, "TEMPORARY_FAILURE", true, 12_000, retries, 0));
        }
        for (int jitter : new int[] {-1, 1_000, Integer.MAX_VALUE}) {
            assertEquals(-1L, SourceRetry.delayMs(0, "NETWORK_INTERRUPTED", true, 0, 0, jitter));
        }
    }
}
