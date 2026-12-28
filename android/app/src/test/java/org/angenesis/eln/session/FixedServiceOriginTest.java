package org.angenesis.eln.session;

import static org.junit.Assert.*;
import java.io.IOException;
import org.junit.Test;

public class FixedServiceOriginTest {
    private static final String ORIGIN = "https://eln.lab.test";
    private static final String INSTANCE = "4c118352-5499-4745-9f01-e5cb5697c502";

    @Test public void fixedServiceKeepsTheDeclaredOriginAndPublicInstance() throws IOException {
        for (var origin : new String[] {ORIGIN, "https://lab-2.internal:9443", "https://xn--bcher-kva.test:65535"}) {
            var service = FixedServiceOrigin.fromBuildConfig(false, origin, INSTANCE);
            assertEquals(origin, service.origin());
            assertEquals(origin + "/api/v1", service.apiBase());
            assertEquals(INSTANCE, service.instanceId());
        }
    }

    private static void unavailable(boolean debug, String origin, String instance) {
        var error = assertThrows(IOException.class,
            () -> FixedServiceOrigin.fromBuildConfig(debug, origin, instance));
        assertEquals("DEVICE_UNCONFIGURED", error.getMessage());
        assertNull(error.getCause());
    }

    @Test public void debugAndMissingOrInvalidInstancesCannotSelectTheFixedService() {
        unavailable(true, ORIGIN, INSTANCE);
        unavailable(false, "", "");
        for (var instance : new String[] {null, "", "dev-" + INSTANCE, " " + INSTANCE,
            INSTANCE.toUpperCase(java.util.Locale.ROOT), INSTANCE.substring(1),
            INSTANCE.replace("-4745-", "-1745-"), INSTANCE.replace("-9f01-", "-7f01-")}) {
            unavailable(false, ORIGIN, instance);
        }
    }

    @Test public void onlyExactHttpsOriginsAreAcceptedWithoutNormalizingAnAddress() {
        for (var origin : new String[] {null, "", "http://eln.lab.test", "https://ELN.lab.test",
            "https://localhost:18443", "https://lab.localhost", "https://localhost4.localdomain4:18443",
            "https://127.1", "https://0x7f.0x1", "https://[::1]", "https://10.0.2.2", "https://eln",
            "https://a..test", "https://xn--a.test", "https://lab.local", "https://lab.test.",
            "https://" + "x".repeat(64) + ".test", ORIGIN + ":65536", ORIGIN + ":0443", ORIGIN + "\n",
            "https://synthetic@eln.lab.test", "https://*.lab.test", ORIGIN + ":443", ORIGIN + ":0",
            ORIGIN + "/", ORIGIN + "/api/v1", ORIGIN + "/a/..", ORIGIN + "?test=1", ORIGIN + "#entry"}) {
            unavailable(false, origin, INSTANCE);
        }
    }
}
