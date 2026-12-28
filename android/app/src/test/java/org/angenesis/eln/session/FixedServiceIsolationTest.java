package org.angenesis.eln.session;

import static org.junit.Assert.*;

import java.io.File;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.angenesis.eln.session.DeviceTransport.Reply;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class FixedServiceIsolationTest {
    private static final String ORIGIN = "https://eln.lab.test:9443";
    private static final String INSTANCE = "843dc464-5852-4c93-8e4b-711171c3512f";
    private static final String USER = "7768ef46-622b-4a11-b4ca-2f13d42239f0";
    private static final String SPACE = "5791d002-40dd-4cc7-9ed1-2537c80eb361";
    private static final String SESSION = "{\"userId\":\"" + USER + "\",\"spaceId\":\"" + SPACE
        + "\",\"aiEnabled\":false,\"canInvite\":true,\"maxFileBytes\":100,\"promptBytes\":10}";
    private static final String FIRST = "A".repeat(43);
    private static final String OTHER = "B".repeat(43);
    private final long expires = System.currentTimeMillis() + 360_000;

    // All configurations share the same application files and host key store.
    private final DeviceVault.Platform platform = new DeviceVault.Platform() {
        private final Map<String, SecretKey> keys = new HashMap<>();

        @Override SecretKey key(String alias, boolean create) throws GeneralSecurityException {
            if (!keys.containsKey(alias)) {
                if (!create) throw new GeneralSecurityException("Missing test key");
                var generator = KeyGenerator.getInstance("AES");
                generator.init(256);
                keys.put(alias, generator.generateKey());
            }
            return keys.get(alias);
        }

        @Override void deleteKey(String alias) { keys.remove(alias); }
        @Override void syncDirectory(File root) {}
    };

    private static String partition(String origin, String instance) throws IOException {
        String key = FixedServiceOrigin.fromBuildConfig(false, origin, instance).partitionId();
        assertNotEquals(instance, key);
        assertFalse(key.startsWith("dev-"));
        return key;
    }

    private static String[] alternatives() throws IOException {
        return new String[] {
            partition("https://other.lab.test:9443", INSTANCE),
            partition("https://eln.lab.test:9444", INSTANCE),
            partition("https://eln.lab.test", INSTANCE),
            partition(ORIGIN, "82fec88e-30bc-4788-b389-4110e4821060"),
        };
    }

    private String grant(String token) {
        var format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        return "{\"token\":\"" + token + "\",\"session\":" + SESSION
            + ",\"expiresAt\":\"" + format.format(new Date(expires)) + "\"}";
    }

    private final class Slots implements DeviceChannel.Credentials, DeviceChannel.Wire {
        final String key;
        final DeviceVault active;
        final DeviceVault pending;
        int checks, reads, clears, sends;
        String sent;

        Slots(String key) {
            this.key = key;
            var app = RuntimeEnvironment.getApplication();
            active = new DeviceVault(app, key, platform);
            pending = new DeviceVault(app, key + ":revoke", platform);
        }

        @Override public boolean revoking() throws IOException { checks++; return pending.load() != null; }
        @Override public String load() throws IOException { reads++; return active.load(); }
        @Override public void clear() throws IOException { clears++; active.clear(); }
        @Override public Reply send(DeviceChannel.Request request, String token) {
            sends++;
            sent = token;
            return new Reply(200, SESSION, null);
        }

        DeviceChannel open(String owner) throws IOException {
            var fence = new SessionFence();
            var partition = new SessionFence.Partition(owner, USER, SPACE);
            var lease = fence.activate(fence.lock(), partition, expires, System.currentTimeMillis(), 100, 10);
            return DeviceChannel.checkedChannel(key, fence, lease, this, this);
        }

        void verify(String token) throws IOException {
            assertEquals(200, open(key).preflight().status());
            assertTrue(checks > 0);
            assertTrue(reads > 0);
            assertEquals(1, sends);
            assertTrue(token.equals(sent));
            assertEquals(0, clears);
        }

        void assertEmpty() throws IOException {
            assertTrue("Unexpected active credential", active.load() == null);
            assertTrue("Unexpected pending logout", pending.load() == null);
        }
    }

    @Test public void sameAccountCannotOpenAnotherOriginPortOrInstanceWithItsOldOwner() throws Exception {
        String first = partition(ORIGIN, INSTANCE);
        new Slots(first).active.save(grant(FIRST));
        new Slots(partition(ORIGIN, INSTANCE)).verify(FIRST);
        for (String key : alternatives()) {
            var next = new Slots(key);
            next.assertEmpty();
            next.active.save(grant(OTHER));

            // The lease is current. Only its owner differs, even the expiry and policy match.
            var foreign = new Slots(key);
            assertThrows(IOException.class, () -> foreign.open(first));
            assertEquals(0, foreign.checks);
            assertEquals(0, foreign.reads);
            assertEquals(0, foreign.clears);
            assertEquals(0, foreign.sends);
            new Slots(key).verify(OTHER);
        }
        new Slots(partition(ORIGIN, INSTANCE)).verify(FIRST);
    }

    @Test public void pendingLogoutBlocksOnlyItsOwnerEvenAcrossReopenAndCleanup() throws Exception {
        String first = partition(ORIGIN, INSTANCE);
        var original = new Slots(first);
        original.active.save(grant(FIRST));
        // Interrupt logout after saving the tombstone, before clearing the active slot.
        original.pending.save(original.active.load());
        new Slots(INSTANCE).assertEmpty();
        new Slots("dev-" + INSTANCE).assertEmpty();
        for (String key : alternatives()) {
            var next = new Slots(key);
            next.assertEmpty();
            next.active.save(grant(OTHER));
            new Slots(key).verify(OTHER);
            next.pending.save(next.active.load());
            next.active.clear();
            assertTrue(grant(OTHER).equals(new Slots(key).pending.load()));
            next.pending.clear();
            new Slots(key).assertEmpty();
        }
        var reopened = new Slots(partition(ORIGIN, INSTANCE));
        assertTrue(grant(FIRST).equals(reopened.pending.load()));
        assertTrue(grant(FIRST).equals(reopened.active.load()));
        assertThrows(IOException.class, () -> reopened.open(reopened.key));
        assertEquals(1, reopened.checks);
        assertEquals(0, reopened.reads);
        assertEquals(0, reopened.clears);
        assertEquals(0, reopened.sends);
    }
}
