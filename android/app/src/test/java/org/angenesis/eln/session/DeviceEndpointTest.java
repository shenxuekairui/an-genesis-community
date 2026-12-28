package org.angenesis.eln.session;

import static org.junit.Assert.*;
import java.io.IOException;
import org.angenesis.eln.BuildConfig;
import org.junit.Test;

public class DeviceEndpointTest {
    private static final String ID = "4c118352-5499-4745-9f01-e5cb5697c502";
    private static final String ORIGIN = "https://eln.lab.test";
    private static final String LOCAL = "https://localhost:18443";

    private static DeviceEndpoint fixed(String origin, String instance) throws IOException {
        return DeviceEndpoint.fromBuildConfig(false, instance, origin, "", "", "");
    }

    @Test public void debugKeepsItsExistingOwnershipAndCannotSelectADifferentService() throws Exception {
        assertTrue(BuildConfig.DEBUG);
        assertEquals("", BuildConfig.FIXED_API_ORIGIN);
        var dev = DeviceEndpoint.fromBuildConfig(true, "dev-" + ID, "", LOCAL, "anchor", "");
        assertEquals("dev-" + ID, dev.partitionId());
        assertNull(dev.fixed());
        var withProbe = DeviceEndpoint.fromBuildConfig(true, "dev-" + ID, "", LOCAL, "anchor",
            "http://localhost:13100/healthz");
        assertEquals(dev.partitionId(), withProbe.partitionId());
        assertNull(withProbe.fixed());
        for (String[] args : new String[][] {
            {"dev-" + ID, ORIGIN, LOCAL, "anchor"}, {"dev-" + ID, "", LOCAL, ""},
            {"dev-" + ID, "", ORIGIN, "anchor"}, {ID, "", LOCAL, "anchor"},
            {"dev-" + "a".repeat(36), "", LOCAL, "anchor"}, {ID, ORIGIN, "", ""},
        }) {
            var denied = assertThrows(IOException.class, () ->
                DeviceEndpoint.fromBuildConfig(true, args[0], args[1], args[2], args[3], ""));
            assertEquals("DEVICE_UNCONFIGURED", denied.getMessage());
        }
    }

    @Test public void aFixedServiceNeedsBothFieldsAndCannotInheritAnyDevelopmentOverride() {
        for (String[] args : new String[][] {
            {"", "", "", "", ""}, {ID, "", "", "", ""}, {"", ORIGIN, "", "", ""},
            {ID, ORIGIN, LOCAL, "", ""}, {ID, ORIGIN, "", "anchor", ""},
            {ID, ORIGIN, "", "", "http://localhost:13100/healthz"}, {"dev-" + ID, ORIGIN, "", "", ""},
        }) {
            var denied = assertThrows(IOException.class, () ->
                DeviceEndpoint.fromBuildConfig(false, args[0], args[1], args[2], args[3], args[4]));
            assertEquals("DEVICE_UNCONFIGURED", denied.getMessage());
        }
    }

    @Test public void partitionFollowsTheEffectiveOriginAndInstanceButNeverExposesThem() throws Exception {
        var selected = fixed(ORIGIN, ID);
        var key = selected.partitionId();
        assertEquals(ORIGIN + "/api/v1", selected.fixed().apiBase());
        assertEquals(ID, selected.fixed().instanceId());
        assertEquals(key, fixed(ORIGIN, ID).partitionId());
        assertFalse(key.contains(ID));
        assertFalse(key.contains("eln.lab.test"));
        assertNotEquals(key, fixed(ORIGIN + ":9443", ID).partitionId());
        assertNotEquals(key, fixed("https://other.lab.test", ID).partitionId());
        assertNotEquals(key, fixed(ORIGIN, ID.replace("4c11", "4c12")).partitionId());
    }
}
