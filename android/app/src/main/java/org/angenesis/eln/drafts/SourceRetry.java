package org.angenesis.eln.drafts;

import java.text.ParsePosition;
import java.text.SimpleDateFormat;
import java.util.Locale;
import java.util.TimeZone;

/** K2 only. A negative delay leaves the original operation for manual recovery. */
final class SourceRetry {
    private SourceRetry() {}

    static long minimumMs(String header, long now) {
        if (header == null || now < 0) return 0;
        String text = header.trim();
        if (text.isEmpty()) return 0;
        if (text.matches("[0-9]+")) {
            long seconds = 0;
            for (int i = 0; i < text.length(); i++) {
                int digit = text.charAt(i) - '0';
                if (seconds > (Long.MAX_VALUE / 1000 - digit) / 10) return Long.MAX_VALUE;
                seconds = seconds * 10 + digit;
            }
            return seconds * 1000;
        }
        if (text.length() != 29 || !text.endsWith(" GMT")) return 0;
        var format = new SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US);
        format.setTimeZone(TimeZone.getTimeZone("GMT"));
        format.setLenient(false);
        var date = format.parse(text, new ParsePosition(0));
        if (date == null || !format.format(date).equals(text) || date.getTime() <= now) return 0;
        return date.getTime() - now;
    }

    static long delayMs(int status, String code, boolean retryable, long minimumMs, int retries, int jitterMs) {
        if (!retryable || retries < 0 || retries >= 3 || jitterMs < 0 || jitterMs >= 1000 ||
            minimumMs < 0 || minimumMs > Integer.MAX_VALUE) return -1;
        boolean transientFailure = (status == 0 && "NETWORK_INTERRUPTED".equals(code)) ||
            (status == 429 && "RATE_LIMITED".equals(code)) ||
            (status == 503 && "TEMPORARY_FAILURE".equals(code));
        return transientFailure ? Math.max(minimumMs, (1000L << retries) + jitterMs) : -1;
    }
}
