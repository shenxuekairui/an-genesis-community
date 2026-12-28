package org.angenesis.eln.session;

import static org.junit.Assert.*;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import org.angenesis.eln.session.DeviceTransport.Reply;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DeviceChannelTest {
    private static final String INSTANCE = "a".repeat(40);
    private static final String TOKEN = "T".repeat(43);
    private static final UUID ID = UUID.randomUUID();
    private static final SessionFence.Partition ALPHA = owner();
    private static final SessionFence.Partition BETA = owner();

    private static SessionFence.Partition owner() {
        return new SessionFence.Partition(INSTANCE, UUID.randomUUID().toString(), UUID.randomUUID().toString());
    }

    private static String view(SessionFence.Partition p) {
        return "{\"userId\":\"" + p.userId() + "\",\"spaceId\":\"" + p.spaceId()
            + "\",\"aiEnabled\":false,\"canInvite\":true,\"maxFileBytes\":100,\"promptBytes\":10}";
    }

    private static final class Grant implements DeviceChannel.Credentials {
        final SessionFence fence = new SessionFence();
        SessionFence.Lease lease;
        String saved;
        int clears;
        boolean pending;
        boolean failClear;

        Grant() throws IOException { login(ALPHA); }

        void login(SessionFence.Partition p) throws IOException {
            long now = System.currentTimeMillis();
            lease = fence.activate(fence.lock(), p, now + 360_000, now, 100, 10);
            var format = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT);
            format.setTimeZone(TimeZone.getTimeZone("UTC"));
            saved = "{\"token\":\"" + TOKEN + "\",\"session\":" + view(p)
                + ",\"expiresAt\":\"" + format.format(new Date(lease.expiresAt())) + "\"}";
        }

        DeviceChannel open(DeviceChannel.Wire wire) throws IOException {
            return new DeviceChannel(INSTANCE, fence, lease, this, wire);
        }

        @Override public String load() { return saved; }
        @Override public boolean revoking() { return pending; }
        @Override public void clear() throws IOException {
            clears++;
            if (failClear) throw new IOException("synthetic");
            saved = null;
        }
    }

    private static final class Stream extends ByteArrayInputStream {
        int closes;
        Stream() { super(new byte[]{1, 2}); }
        @Override public void close() throws IOException { closes++; throw new IOException("close"); }
    }

    @Test public void switchingDuringRevocationCheckStopsBeforeReadingTheReplacementGrant() throws Exception {
        var grant = new Grant();
        var original = grant.lease;
        var credentials = new DeviceChannel.Credentials() {
            int reads;
            @Override public boolean revoking() throws IOException {
                grant.login(BETA);
                return false;
            }
            @Override public String load() { reads++; return grant.saved; }
            @Override public void clear() { fail("must not clear a new sign-in"); }
        };
        var error = assertThrows(IOException.class, () -> DeviceChannel.checkedChannel(
            INSTANCE, grant.fence, original, credentials, (request, token) -> { throw new AssertionError(); }));
        assertEquals("STALE_SESSION", error.getMessage());
        assertEquals(0, credentials.reads);
        grant.fence.check(grant.lease, System.currentTimeMillis());
        assertEquals(BETA, grant.lease.partition());
    }

    @Test public void rejectsPendingLogoutInvalidOrForeignGrantsBeforeAnyRequest() throws Exception {
        var grant = new Grant();
        DeviceChannel.Wire never = (request, token) -> { throw new AssertionError(); };
        grant.pending = true;
        assertEquals("REVOCATION_PENDING", assertThrows(IOException.class, () -> grant.open(never)).getMessage());
        grant.pending = false;
        var valid = grant.saved;
        for (String bad : new String[] {null, "{}", valid.replace(TOKEN, "bad"),
                valid.replace(ALPHA.userId(), BETA.userId()), valid.replace(ALPHA.spaceId(), BETA.spaceId()),
                valid.replace("\"expiresAt\":\"", "\"expiresAt\":\"0"), valid.replace(":10}", ":5}"),
                valid.replace(":100,", ":\"100\","), valid.replace(":100,", ":100,\"maxFileBytes\":100,")}) {
            grant.saved = bad;
            var failure = assertThrows(IOException.class, () -> grant.open(never));
            assertFalse(failure.toString().contains(TOKEN));
        }
        grant.saved = valid;
        assertThrows(IOException.class, () -> new DeviceChannel("b".repeat(40), grant.fence, grant.lease, grant, never));
        assertEquals(0, grant.clears);
    }

    @Test public void backgroundCredentialFailureClosesOnlyTheOwningLease() throws Exception {
        DeviceChannel.Wire never = (request, token) -> { throw new AssertionError(); };
        for (boolean revoking : new boolean[]{false, true}) {
            var grant = new Grant();
            var old = grant.lease;
            grant.pending = revoking;
            if (!revoking) grant.saved = "{}";
            assertEquals("SESSION_EXPIRED", assertThrows(IOException.class, () ->
                DeviceChannel.checkedChannel(INSTANCE, grant.fence, old, grant, never)).getMessage());
            assertThrows(IOException.class, () -> grant.fence.current(System.currentTimeMillis()));
            grant.pending = false;
            grant.login(BETA);
            assertEquals("STALE_SESSION", assertThrows(IOException.class, () ->
                DeviceChannel.checkedChannel(INSTANCE, grant.fence, old, grant, never)).getMessage());
            grant.fence.check(grant.lease, System.currentTimeMillis());
            assertEquals(0, grant.clears);
        }
    }

    @Test public void requiresOnlineProofAndPreservesBackoffWithoutLeakingCredential() throws Exception {
        var grant = new Grant();
        var throttle = new Reply(429, "busy", "60");
        var calls = new int[1];
        var channel = grant.open((request, token) -> {
            assertTrue(TOKEN.equals(token));
            assertFalse(Thread.holdsLock(grant.fence));
            return switch (++calls[0]) {
                case 1 -> new Reply(200, view(ALPHA), null);
                case 2 -> new Reply(201, "receipt", null);
                default -> throttle;
            };
        });
        assertThrows(IOException.class, () -> channel.createSource(ID, "{}"));
        assertEquals(new Reply(200, "", null), channel.preflight());
        assertEquals("receipt", channel.createSource(ID, "{}").body());
        assertEquals(throttle, channel.preflight());
        assertThrows(IOException.class, () -> channel.recordHistory(ID));
        assertEquals(3, calls[0]);
        assertEquals(0, grant.clears);
        assertFalse(channel.toString().contains(TOKEN));
    }

    @Test public void photoBridgeRequiresPreflightAndNeverReturnsAnEchoedGrantOrStaleResult() throws Exception {
        var grant = new Grant();
        var command = PhotoAiRequest.read(new org.json.JSONObject()
            .put("generation", grant.lease.generation().toString()).put("action", "models"));
        int[] calls = {0};
        var channel = grant.open((request, token) -> {
            return switch (++calls[0]) {
                case 1 -> new Reply(200, view(ALPHA), null);
                case 2 -> new Reply(200, "{\"items\":[]}", null);
                case 3 -> new Reply(500, "Bearer " + token, null);
                case 4 -> {
                    grant.login(BETA);
                    yield new Reply(200, "previous account", null);
                }
                default -> throw new AssertionError("unexpected retry");
            };
        });
        assertEquals("PREFLIGHT_REQUIRED", assertThrows(IOException.class,
            () -> channel.photo(command, null)).getMessage());
        channel.preflight();
        assertEquals(new Reply(200, "{\"items\":[]}", null), channel.photo(command, null));
        assertEquals("DEVICE_RESPONSE", assertThrows(IOException.class,
            () -> channel.photo(command, null)).getMessage());
        assertEquals("STALE_SESSION", assertThrows(IOException.class,
            () -> channel.photo(command, null)).getMessage());
        var replacement = grant.open((request, token) -> { throw new AssertionError(); });
        assertEquals("STALE_SESSION", assertThrows(IOException.class,
            () -> replacement.photo(command, null)).getMessage());
        assertEquals(4, calls[0]);
    }

    @Test public void searchNeedsOnlineProofAndRevokesOnDenial() throws Exception {
        String query = "{\"query\":\"合成图文\"}";
        var grant = new Grant();
        int[] calls = {0};
        var channel = grant.open((request, token) -> {
            assertTrue(TOKEN.equals(token));
            assertFalse(Thread.holdsLock(grant.fence));
            return switch (++calls[0]) {
                case 1 -> new Reply(200, view(ALPHA), null);
                case 2 -> new Reply(200, "page", null);
                case 3 -> new Reply(403, "private", null);
                default -> throw new AssertionError("unexpected request");
            };
        });
        assertEquals("PREFLIGHT_REQUIRED", assertThrows(IOException.class, () -> channel.search(query)).getMessage());
        assertEquals(0, calls[0]);
        channel.preflight();
        assertEquals(new Reply(200, "page", null), channel.search(query));
        assertEquals(new Reply(403, "", null), channel.search(query));
        assertNull(grant.saved);
        assertEquals(1, grant.clears);
        assertThrows(IOException.class, () -> channel.search(query));
        assertEquals(3, calls[0]);
    }

    @Test public void staleSearchCannotExposeHitsOrRevokeTheReplacementAccount() throws Exception {
        for (int status : new int[]{200, 401}) {
            var grant = new Grant();
            int[] calls = {0};
            var channel = grant.open((request, token) -> {
                if (++calls[0] == 1) return new Reply(200, view(ALPHA), null);
                grant.login(BETA);
                return new Reply(status, "private results", null);
            });
            channel.preflight();
            assertEquals("STALE_SESSION", assertThrows(IOException.class,
                () -> channel.search("{\"query\":\"合成图文\"}")).getMessage());
            grant.fence.check(grant.lease, System.currentTimeMillis());
            assertEquals(BETA, grant.lease.partition());
            assertNotNull(grant.saved);
            assertEquals(0, grant.clears);
            assertEquals(2, calls[0]);
        }
    }

    @Test public void changedPolicyStopsTransferButPermitsFreshLoginCheck() throws Exception {
        for (String policy : new String[] {view(ALPHA).replace(":100,", ":99,"), view(ALPHA).replace(":10}", ":9}")}) {
            var grant = new Grant();
            var channel = grant.open((req, token) -> new Reply(200, policy, null));
            assertEquals("POLICY_CHANGED", assertThrows(IOException.class, channel::preflight).getMessage());
            assertThrows(IOException.class, () -> grant.fence.require(grant.lease.generation()));
            assertThrows(IOException.class, () -> channel.createRecord(ID, "{}"));
            assertEquals(0, grant.clears);
        }
    }

    @Test public void wrongOrAmbiguousOnlineIdentityClearsOnlyTheCurrentGrant() throws Exception {
        for (String bad : new String[] {view(BETA), view(ALPHA).replace(ALPHA.spaceId(), BETA.spaceId()),
                view(ALPHA).replace(":100,", ":\"100\","), view(ALPHA).replace(":10}", ":-1}"),
                view(ALPHA).replace(":10}", ":10,\"promptBytes\":10}"), "{"}) {
            var grant = new Grant();
            var channel = grant.open((req, token) -> new Reply(200, bad, null));
            assertEquals("SESSION_EXPIRED", assertThrows(IOException.class, channel::preflight).getMessage());
            assertEquals(1, grant.clears);
            assertNull(grant.saved);
            assertThrows(IOException.class, () -> grant.fence.require(grant.lease.generation()));
        }
    }

    @Test public void denialDuringLookupOrDeliveryRevokesEvenIfCleanupFails() throws Exception {
        for (int status : new int[]{401, 403}) {
            for (boolean lookup : new boolean[]{true, false}) {
                var grant = new Grant();
                int[] calls = {0};
                var channel = grant.open((req, token) -> !lookup && calls[0]++ == 0
                    ? new Reply(200, view(ALPHA), null) : new Reply(status, "private", "1"));
                if (!lookup) channel.preflight();
                Reply denial = lookup ? channel.preflight() : channel.sourceReceipt(ID);
                assertEquals(new Reply(status, "", null), denial);
                assertNull(grant.saved);
                assertThrows(IOException.class, channel::preflight);
                assertEquals(1, grant.clears);
            }
        }
        var grant = new Grant();
        grant.failClear = true;
        var channel = grant.open((req, token) -> new Reply(401, "", null));
        assertEquals("SESSION_EXPIRED", assertThrows(IOException.class, channel::preflight).getMessage());
        assertThrows(IOException.class, () -> grant.fence.require(grant.lease.generation()));
    }

    @Test public void cleanupFailureBlocksQueuedAndLaterOfflineResumesUntilFreshLogin() throws Exception {
        for (int status : new int[]{401, 403, 200}) {
            var grant = new Grant();
            grant.failClear = true;
            UUID[] ticket = {null};
            var channel = grant.open((request, token) -> {
                ticket[0] = grant.fence.lock();
                return new Reply(status, view(BETA), null);
            });
            assertEquals("SESSION_EXPIRED", assertThrows(IOException.class, channel::preflight).getMessage());
            assertNotNull(grant.saved);
            grant.fence.require(ticket[0]);
            for (int attempt = 0; attempt < 2; attempt++) {
                assertEquals("SESSION_EXPIRED", assertThrows(IOException.class, () ->
                    grant.fence.resume(ticket[0], ALPHA, grant.lease.expiresAt(), System.currentTimeMillis(), 100, 10)).getMessage());
                ticket[0] = grant.fence.lock();
            }
            grant.login(BETA);
            grant.fence.requireResumable();
            grant.fence.check(grant.lease, System.currentTimeMillis());
        }
    }

    @Test public void lateIdentityMismatchCannotReopenOrEraseAReplacementLogin() throws Exception {
        for (boolean fresh : new boolean[]{true, false}) {
            var grant = new Grant();
            var channel = grant.open((request, token) -> {
                if (fresh) grant.login(BETA);
                else grant.lease = grant.fence.resume(grant.fence.lock(), ALPHA, grant.lease.expiresAt(),
                    System.currentTimeMillis(), 100, 10);
                return new Reply(200, view(BETA), null);
            });
            assertThrows(IOException.class, channel::preflight);
            if (fresh) {
                grant.fence.check(grant.lease, System.currentTimeMillis());
                assertEquals(0, grant.clears);
            } else {
                assertThrows(IOException.class, () -> grant.fence.current(System.currentTimeMillis()));
                assertNull(grant.saved);
            }
        }
    }

    @Test public void lateDenialLocksAnOfflineResumeOfTheSameGrant() throws Exception {
        for (int status : new int[]{401, 403}) {
            var grant = new Grant();
            var channel = grant.open((request, token) -> {
                grant.lease = grant.fence.resume(grant.fence.lock(), ALPHA, grant.lease.expiresAt(),
                    System.currentTimeMillis(), 100, 10);
                return new Reply(status, "", null);
            });
            assertEquals("STALE_SESSION", assertThrows(IOException.class, channel::preflight).getMessage());
            assertThrows(IOException.class, () -> grant.fence.current(System.currentTimeMillis()));
            assertEquals(1, grant.clears);
            assertNull(grant.saved);
        }
    }

    @Test public void lateDenialWhileLockedDropsOnlyTheRejectedCredentialAndKeepsTheTicket() throws Exception {
        var grant = new Grant();
        var next = new UUID[1];
        var channel = grant.open((request, token) -> {
            next[0] = grant.fence.lock();
            return new Reply(401, "", null);
        });
        assertEquals("STALE_SESSION", assertThrows(IOException.class, channel::preflight).getMessage());
        assertNull(grant.saved);
        grant.fence.require(next[0]);
    }

    @Test public void staleSuccessFailureAndDenialCannotAffectReplacementOrRelogin() throws Exception {
        for (var next : new SessionFence.Partition[]{ALPHA, BETA}) {
            for (int status : new int[]{0, 200, 401, 403}) {
                var grant = new Grant();
                int[] calls = {0};
                var channel = grant.open((request, token) -> {
                    if (++calls[0] == 1) return new Reply(200, view(ALPHA), null);
                    grant.login(next);
                    if (status == 0) throw new IOException("interrupted");
                    return new Reply(status, "stale", null);
                });
                channel.preflight();
                assertEquals("STALE_SESSION", assertThrows(IOException.class, () -> channel.sourceDetail(ID)).getMessage());
                grant.fence.check(grant.lease, System.currentTimeMillis());
                assertEquals(next, grant.lease.partition());
                assertNotNull(grant.saved);
                assertEquals(0, grant.clears);
                assertEquals(2, calls[0]);
            }
        }
    }

    @Test public void rejectedUploadAlwaysClosesAndCannotCancelNewLoginTicket() throws Exception {
        var grant = new Grant();
        int[] calls = {0};
        var channel = grant.open((request, token) -> {
            calls[0]++;
            return new Reply(200, view(ALPHA), null);
        });
        var unverified = new Stream();
        assertThrows(IOException.class, () -> channel.uploadOriginal(ID, ID, ID, unverified, 2));
        assertEquals(1, unverified.closes);
        channel.preflight();
        var oversized = new Stream();
        assertEquals("FILE_TOO_LARGE", assertThrows(IOException.class,
            () -> channel.uploadOriginal(ID, ID, ID, oversized, 101)).getMessage());
        assertEquals(1, oversized.closes);
        UUID ticket = grant.fence.lock();
        var stale = new Stream();
        assertEquals("STALE_SESSION", assertThrows(IOException.class,
            () -> channel.uploadOriginal(ID, ID, ID, stale, 2)).getMessage());
        grant.fence.require(ticket);
        assertEquals(1, stale.closes);
        assertEquals(1, calls[0]);
    }
}
