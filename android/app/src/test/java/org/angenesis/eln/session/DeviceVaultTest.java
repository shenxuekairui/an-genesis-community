package org.angenesis.eln.session;

import static org.junit.Assert.*;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.security.GeneralSecurityException;
import java.util.HashMap;
import java.util.Map;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DeviceVaultTest {
    private static final String ACTIVE = "synthetic";
    private static final String PENDING = ACTIVE + ":revoke";
    private final HostPlatform host = new HostPlatform();

    private static class HostPlatform extends DeviceVault.Platform {
        final Map<String, SecretKey> keys = new HashMap<>();
        String lastAlias;
        boolean failDeletion;
        File failSyncWhenPresent;
        IOException markerFailure;
        Runnable onSync;

        @Override void createMarker(File marker) throws IOException {
            if (markerFailure != null) throw markerFailure;
            super.createMarker(marker);
        }

        @Override SecretKey key(String alias, boolean create) throws GeneralSecurityException {
            lastAlias = alias;
            if (!keys.containsKey(alias)) {
                if (!create) throw new GeneralSecurityException("Missing key");
                KeyGenerator generator = KeyGenerator.getInstance("AES");
                generator.init(256);
                keys.put(alias, generator.generateKey());
            }
            return keys.get(alias);
        }

        @Override void deleteKey(String alias) throws IOException {
            if (failDeletion) throw new IOException("Keystore unavailable");
            keys.remove(alias);
        }

        @Override void syncDirectory(File root) throws IOException {
            if (onSync != null) onSync.run();
            if (failSyncWhenPresent != null && failSyncWhenPresent.exists()) {
                throw new IOException("Sync interrupted");
            }
        }
    }

    private DeviceVault open(String instance) {
        return new DeviceVault(RuntimeEnvironment.getApplication(), instance, host);
    }

    private File file(String alias, String suffix) {
        return new File(RuntimeEnvironment.getApplication().getNoBackupFilesDir(), alias + suffix);
    }

    @Test
    public void interruptedActiveClearPreservesPendingRevocation() throws Exception {
        interruptedLegacyClear(ACTIVE);
    }

    @Test
    public void interruptedRevocationClearPreservesActiveSession() throws Exception {
        interruptedLegacyClear(PENDING);
    }

    private void interruptedLegacyClear(String instance) throws Exception {
        String other = instance.equals(ACTIVE) ? PENDING : ACTIVE;
        open(other).save("unrelated");
        open(instance).save("old");
        String alias = host.lastAlias;
        File base = file(alias, ".bin");
        File backup = file(alias, ".bin.bak");
        File staged = file(alias, ".bin.new");
        File marker = file(alias, ".locked");
        Files.copy(base.toPath(), backup.toPath());
        Files.copy(base.toPath(), staged.toPath());
        assertTrue(marker.createNewFile());
        host.keys.remove(alias); // Old clear died before deleting the files.

        assertNull(open(instance).load());
        open(instance).save("replacement");
        assertFalse(marker.exists());
        assertFalse(backup.exists());
        assertFalse(staged.exists());
        assertEquals("replacement", open(instance).load());
        assertEquals("unrelated", open(other).load());
    }

    @Test
    public void replacingAnUnlockedVaultIsAtomicOrFailsClosed() throws Exception {
        open(ACTIVE).save("before");
        String alias = host.lastAlias;
        File base = file(alias, ".bin");
        File staged = file(alias, ".bin.new");
        byte[] before = Files.readAllBytes(base.toPath());
        // Android AtomicFile uses File.renameTo. A Windows JVM cannot replace
        // an existing destination this way. Verify the refusal and prior state
        // on that host as well as a successful overwrite on POSIX hosts.
        File from = new File(base.getParentFile(), "rename-source");
        File to = new File(base.getParentFile(), "rename-destination");
        assertTrue(from.createNewFile());
        assertTrue(to.createNewFile());
        if (from.renameTo(to)) {
            open(ACTIVE).save("after");
            assertEquals("after", open(ACTIVE).load());
        } else {
            IOException error = assertThrows(IOException.class, () -> open(ACTIVE).save("after"));
            assertEquals("Credential commit failed", error.getMessage());
            assertArrayEquals(before, Files.readAllBytes(base.toPath()));
            assertEquals("before", open(ACTIVE).load());
        }
        assertFalse(staged.exists());
        assertFalse(file(alias, ".locked").exists());
    }

    @Test
    public void emptyLegacyFileRequiresExplicitInvalidationBeforeReuse() throws Exception {
        open(ACTIVE).save("old");
        String alias = host.lastAlias;
        SecretKey oldKey = host.keys.get(alias);
        Files.write(file(alias, ".bin").toPath(), new byte[0]);
        assertThrows(IOException.class, () -> open(ACTIVE).load());
        assertThrows(IOException.class, () -> open(ACTIVE).save("unsafe"));
        assertTrue(file(alias, ".locked").createNewFile());
        assertNull(open(ACTIVE).load());
        open(ACTIVE).save("new");
        assertNotEquals(oldKey, host.keys.get(alias));
        assertEquals("new", open(ACTIVE).load());
    }

    @Test
    public void missingKeyAloneDoesNotAuthorizeReplacingPendingRevocation() throws Exception {
        open(PENDING).save("pending");
        String alias = host.lastAlias;
        File base = file(alias, ".bin");
        byte[] original = Files.readAllBytes(base.toPath());
        host.keys.remove(alias);
        assertThrows(IOException.class, () -> open(PENDING).load());
        assertThrows(IOException.class, () -> open(PENDING).save("unsafe"));
        assertArrayEquals(original, Files.readAllBytes(base.toPath()));
        assertFalse(file(alias, ".locked").exists());
        open(PENDING).clear();
        open(PENDING).save("new");
        assertEquals("new", open(PENDING).load());
    }

    @Test
    public void fullStorageFlushesEveryCopyBeforeRemovingRevocationKey() throws Exception {
        open(ACTIVE).save("unrelated");
        open(PENDING).save("old");
        String alias = host.lastAlias;
        File base = file(alias, ".bin");
        File backup = file(alias, ".bin.bak");
        File staged = file(alias, ".bin.new");
        Files.copy(base.toPath(), backup.toPath());
        Files.copy(base.toPath(), staged.toPath());
        host.markerFailure = new IOException("ENOSPC");
        int[] barriers = {0};
        host.onSync = () -> {
            assertTrue(host.keys.containsKey(alias));
            assertFalse(base.exists());
            assertFalse(backup.exists());
            assertFalse(staged.exists());
            assertFalse(file(alias, ".locked").exists());
            barriers[0]++;
        };
        IOException error = assertThrows(IOException.class, () -> open(PENDING).clear());
        assertSame(host.markerFailure, error.getCause());
        assertEquals(0, error.getSuppressed().length);
        assertEquals(1, barriers[0]);
        assertFalse(host.keys.containsKey(alias));
        host.onSync = null;
        host.markerFailure = null;
        assertNull(open(PENDING).load());
        open(PENDING).save("next");
        assertEquals("next", open(PENDING).load());
        assertEquals("unrelated", open(ACTIVE).load());
    }

    @Test
    public void failedMarkerAndDirectorySyncStillInvalidateTheKey() throws Exception {
        open(ACTIVE).save("old");
        String alias = host.lastAlias;
        host.markerFailure = new IOException("ENOSPC");
        host.failSyncWhenPresent = file(alias, ".bin").getParentFile();
        IOException error = assertThrows(IOException.class, () -> open(ACTIVE).clear());
        assertSame(host.markerFailure, error.getCause());
        assertEquals(1, error.getSuppressed().length);
        assertEquals("Sync interrupted", error.getSuppressed()[0].getMessage());
        assertFalse(host.keys.containsKey(alias));
        assertFalse(file(alias, ".bin").exists());
        assertNull(open(ACTIVE).load());
    }

    @Test
    public void failedMarkerReportsSilentUnlinkFailureAndKeystoreFailureTogether() throws Exception {
        open(PENDING).save("old");
        String alias = host.lastAlias;
        File staged = file(alias, ".bin.new");
        assertTrue(staged.mkdir());
        File blocker = new File(staged, "synthetic");
        assertTrue(blocker.createNewFile());
        host.markerFailure = new IOException("ENOSPC");
        host.failDeletion = true;
        IOException error = assertThrows(IOException.class, () -> open(PENDING).clear());
        assertSame(host.markerFailure, error.getCause());
        assertEquals(2, error.getSuppressed().length);
        assertEquals("Credential removal failed", error.getSuppressed()[0].getMessage());
        assertEquals("Keystore unavailable", error.getSuppressed()[1].getMessage());
        assertFalse(file(alias, ".bin").exists());
        assertTrue(blocker.exists());
        assertTrue(host.keys.containsKey(alias));
        Files.delete(blocker.toPath());
        Files.delete(staged.toPath());
        host.failDeletion = false;
        host.markerFailure = null;
        open(PENDING).clear();
        assertFalse(host.keys.containsKey(alias));
        assertNull(open(PENDING).load());
    }

    @Test
    public void failedKeyDeletionLeavesNoCiphertextAndKeepsMarkerUntilRetry() throws Exception {
        open(ACTIVE).save("old");
        String alias = host.lastAlias;
        host.failDeletion = true;
        assertThrows(IOException.class, () -> open(ACTIVE).clear());
        assertFalse(file(alias, ".bin").exists());
        assertTrue(file(alias, ".locked").exists());
        assertNull(open(ACTIVE).load());
        host.failDeletion = false;
        open(ACTIVE).save("new");
        assertEquals("new", open(ACTIVE).load());
    }

    @Test
    public void writeInterruptedBeforeCommitBarrierRemainsInvisibleAcrossReopen() throws Exception {
        open(PENDING).save("old");
        String alias = host.lastAlias;
        open(PENDING).clear();
        host.failSyncWhenPresent = file(alias, ".bin");
        assertThrows(IOException.class, () -> open(PENDING).save("uncommitted"));
        assertTrue(host.failSyncWhenPresent.exists());
        assertTrue(file(alias, ".locked").exists());
        assertNull(open(PENDING).load());
        host.failSyncWhenPresent = null;
        open(PENDING).save("new");
        assertEquals("new", open(PENDING).load());
    }
}
