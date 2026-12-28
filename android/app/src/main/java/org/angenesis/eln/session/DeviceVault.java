package org.angenesis.eln.session;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.util.AtomicFile;
import android.util.Base64;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

/** Single-process, worker-thread credential store. No draft or attachment keys live here. */
public final class DeviceVault {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final Object IO_LOCK = new Object();
    private final String instanceId;
    private final String alias;
    private final File root;
    private final File locked;
    private final AtomicFile credential;
    private final Platform platform;

    public DeviceVault(Context context, String instanceId) {
        this(context, instanceId, new Platform());
    }

    DeviceVault(Context context, String instanceId, Platform platform) {
        if (instanceId == null || instanceId.isEmpty()) {
            throw new IllegalArgumentException("Missing instance");
        }
        this.instanceId = instanceId;
        this.platform = platform;
        try {
            byte[] id = MessageDigest.getInstance("SHA-256").digest(instanceId.getBytes(StandardCharsets.UTF_8));
            alias = "eln.session.v1." + Base64.encodeToString(id, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
        root = context.getNoBackupFilesDir();
        if (root == null) throw new IllegalStateException("Credential directory unavailable");
        locked = new File(root, alias + ".locked");
        credential = new AtomicFile(new File(root, alias + ".bin"));
    }

    public synchronized String load() throws IOException {
        synchronized (IO_LOCK) {
            try {
                if (locked.exists()) return null;
                byte[] sealed = readEnvelope();
                return sealed == null ? null : VaultCipher.open(platform.key(alias, false), instanceId, sealed);
            } catch (GeneralSecurityException | RuntimeException error) {
                throw new IOException("Credential unavailable", error);
            }
        }
    }

    public synchronized void save(String json) throws IOException {
        synchronized (IO_LOCK) {
            try {
                // A durable tombstone invalidates every copy, including a legacy
                // backup or an empty file left by an interrupted first write.
                // Never infer permission to replace a live key from a read error.
                boolean create = locked.exists() || readEnvelope() == null;
                if (create) {
                    markLocked();
                    discardLocked();
                }
                byte[] sealed = VaultCipher.seal(platform.key(alias, create), instanceId, json);
                FileOutputStream out = credential.startWrite();
                try {
                    out.write(sealed);
                    out.getFD().sync();
                    credential.finishWrite(out);
                } catch (IOException | RuntimeException error) {
                    credential.failWrite(out);
                    throw error;
                }
                // AtomicFile.finishWrite may log a rename failure instead of throwing.
                platform.syncDirectory(root);
                if (!Arrays.equals(sealed, readEnvelope())) throw new IOException("Credential commit failed");
                if (locked.exists()) {
                    if (!locked.delete()) throw new IOException("Credential remains locked");
                    platform.syncDirectory(root);
                }
            } catch (GeneralSecurityException | RuntimeException error) {
                throw new IOException("Credential save failed", error);
            }
        }
    }

    public synchronized void clear() throws IOException {
        synchronized (IO_LOCK) {
            try {
                // This marker wins over a leftover AtomicFile backup, even if the
                // process dies or the keystore is unavailable during cleanup.
                try {
                    markLocked();
                } catch (IOException | RuntimeException noMarker) {
                    // Without a durable marker, persist the unlink before destroying
                    // the key. Otherwise a crash can strand an unreadable revocation.
                    // Still attempt each barrier and key invalidation on failure.
                    IOException failed = new IOException("Credential lock failed", noMarker);
                    try { credential.delete(); }
                    catch (RuntimeException failure) { failed.addSuppressed(failure); }
                    try { platform.syncDirectory(root); }
                    catch (IOException | RuntimeException failure) { failed.addSuppressed(failure); }
                    try { verifyRemoved(); }
                    catch (IOException | RuntimeException failure) { failed.addSuppressed(failure); }
                    try { platform.deleteKey(alias); }
                    catch (GeneralSecurityException | IOException | RuntimeException failure) {
                        failed.addSuppressed(failure);
                    }
                    throw failed;
                }
                discardLocked();
            } catch (GeneralSecurityException | RuntimeException error) {
                throw new IOException("Credential clear failed", error);
            }
        }
    }

    private void markLocked() throws IOException {
        platform.createMarker(locked);
        platform.syncDirectory(root);
    }

    private void discardLocked() throws GeneralSecurityException, IOException {
        // AtomicFile.delete() returns no status. A leftover backup can otherwise
        // overwrite the replacement on openRead(). Keep the marker on failure.
        credential.delete();
        platform.syncDirectory(root);
        platform.deleteKey(alias);
        verifyRemoved();
    }

    private void verifyRemoved() throws IOException {
        File base = credential.getBaseFile();
        if (base.exists() || new File(base + ".bak").exists() || new File(base + ".new").exists()) {
            throw new IOException("Credential removal failed");
        }
    }

    private byte[] readEnvelope() throws IOException {
        try (var in = credential.openRead()) {
            long size = in.getChannel().size();
            if (size < 1 || size > VaultCipher.MAX_ENVELOPE_BYTES) throw new IOException("Credential size invalid");
            byte[] data = new byte[(int) size];
            new DataInputStream(in).readFully(data);
            return data;
        } catch (FileNotFoundException missing) {
            File base = credential.getBaseFile();
            if (base.exists() || new File(base + ".bak").exists()) throw missing;
            return null;
        }
    }

    // The JVM test exercises real AtomicFile and VaultCipher with host keys and
    // fault-injected directory barriers. App callers always use AndroidKeyStore.
    static class Platform {
        void createMarker(File marker) throws IOException {
            if (!marker.createNewFile() && !marker.isFile()) throw new IOException("Cannot lock credential");
        }

        private KeyStore store() throws GeneralSecurityException, IOException {
            KeyStore store = KeyStore.getInstance(KEYSTORE);
            store.load(null);
            return store;
        }

        void deleteKey(String alias) throws GeneralSecurityException, IOException {
            KeyStore store = store();
            if (store.containsAlias(alias)) store.deleteEntry(alias);
        }

        SecretKey key(String alias, boolean create) throws GeneralSecurityException, IOException {
            Key key = store().getKey(alias, null);
            if (key instanceof SecretKey secret) return secret;
            if (!create || key != null) throw new GeneralSecurityException("Credential key unavailable");
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
            generator.init(new KeyGenParameterSpec.Builder(alias,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setKeySize(256)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setRandomizedEncryptionRequired(true)
                    .build());
            return generator.generateKey();
        }

        void syncDirectory(File root) throws IOException {
            try {
                FileDescriptor fd = Os.open(root.getPath(), OsConstants.O_RDONLY, 0);
                try {
                    if (!OsConstants.S_ISDIR(Os.fstat(fd).st_mode)) throw new IOException("Not a directory");
                    Os.fsync(fd);
                } finally {
                    Os.close(fd);
                }
            } catch (ErrnoException error) {
                throw new IOException("Credential directory sync failed", error);
            }
        }
    }
}
