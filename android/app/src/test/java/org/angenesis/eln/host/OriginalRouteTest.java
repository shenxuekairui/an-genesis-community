package org.angenesis.eln.host;

import static org.junit.Assert.*;
import java.util.Map;
import java.util.UUID;
import org.junit.Test;

public class OriginalRouteTest {
    private final String generation = UUID.randomUUID().toString();
    private final String id = UUID.randomUUID().toString();
    private final String url = "https://localhost/_eln/original/" + generation + "/" + id;
    private final Map<String, String> marked = Map.of("x-eln-original", "1");

    @Test public void onlyExactLocalFetchCanOpenAnOriginal() {
        var route = OriginalRoute.parse(url, false, "GET", marked);
        assertNotNull(route);
        assertEquals(generation, route.generation());
        assertEquals(id, route.original());
        assertFalse(route.toString().contains(id));
        assertNull(OriginalRoute.parse(url, true, "GET", marked));
        assertNull(OriginalRoute.parse(url, false, "POST", marked));
        assertNull(OriginalRoute.parse(url, false, "GET", Map.of()));
        assertNull(OriginalRoute.parse(url, false, "GET", Map.of("X-ELN-Original", "1", "range", "bytes=0-1")));
    }

    @Test public void onlyAnExplicitRevocationCanLockTheHost() {
        assertEquals(401, OriginalRoute.failureStatus(new java.io.IOException("STALE_SESSION")));
        assertEquals(401, OriginalRoute.failureStatus(new java.io.IOException("SESSION_EXPIRED")));
        assertEquals(404, OriginalRoute.failureStatus(new java.io.IOException("MISSING_ORIGINAL")));
        assertEquals(404, OriginalRoute.failureStatus(new IllegalStateException("STALE_SESSION")));
    }

    @Test public void foreignAndAmbiguousPathsNeverResolve() {
        for (var value : new String[] {url + "?x", url + "#x", url.replace("https:", "http:"),
            url.replace("localhost", "localhost.invalid"), url.replace("localhost", "other@localhost"),
            url.replace(id, "file"), url.replace(generation, ".."), url.replace(id, "%2e%2e%2f" + id)}) {
            assertNull(OriginalRoute.parse(value, false, "GET", marked));
        }
    }
}
