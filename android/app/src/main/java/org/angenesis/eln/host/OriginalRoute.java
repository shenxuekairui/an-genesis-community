package org.angenesis.eln.host;

import java.util.Map;
import java.util.regex.Pattern;

record OriginalRoute(String generation, String original) {
    static final String PREFIX = "/_eln/original/";
    private static final String ID = "([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})";
    private static final Pattern ROUTE = Pattern.compile("https://localhost" + PREFIX + ID + "/" + ID);

    static OriginalRoute parse(String url, boolean mainFrame, String method, Map<String, String> headers) {
        if (mainFrame || !"GET".equals(method)) return null;
        var match = ROUTE.matcher(url);
        if (!match.matches()) return null;
        boolean marked = false;
        for (var header : headers.entrySet()) {
            if ("Range".equalsIgnoreCase(header.getKey())) return null;
            if ("X-ELN-Original".equalsIgnoreCase(header.getKey())) {
                if (marked || !"1".equals(header.getValue())) return null;
                marked = true;
            }
        }
        return marked ? new OriginalRoute(match.group(1), match.group(2)) : null;
    }

    static int failureStatus(Exception error) {
        return error instanceof java.io.IOException && ("STALE_SESSION".equals(error.getMessage()) ||
            "SESSION_EXPIRED".equals(error.getMessage())) ? 401 : 404;
    }

    @Override public String toString() { return "OriginalRoute[redacted]"; }
}
