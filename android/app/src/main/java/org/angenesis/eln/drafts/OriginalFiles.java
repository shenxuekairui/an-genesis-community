package org.angenesis.eln.drafts;

import android.os.ParcelFileDescriptor;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.regex.Pattern;

/** Files stay in the host's private, no-backup partition. Only the journal can authorize publication. */
final class OriginalFiles {
    private static final Pattern HASH = Pattern.compile("[0-9a-f]{64}");
    private static final Pattern ID = Pattern.compile("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}");
    private static final Object PUBLICATION = new Object();
    private final File directory;
    private final Disk disk;

    record Digest(long bytes, String sha256) {}

    OriginalFiles(File privateRoot, String partitionHash) throws IOException {
        this(privateRoot, partitionHash, new AndroidDisk());
    }

    OriginalFiles(File privateRoot, String partitionHash, Disk disk) throws IOException {
        if (partitionHash == null || !HASH.matcher(partitionHash).matches() || privateRoot == null
                || !privateRoot.isAbsolute() || privateRoot.getParentFile() == null) throw invalid();
        this.disk = disk;
        synchronized (PUBLICATION) {
            try {
                // Android may alias /data/user/0. Trust the platform parent, never a linked leaf.
                File root = new File(privateRoot.getParentFile().getCanonicalFile(), privateRoot.getName());
                requireDirectory(root);
                directory = new File(root, partitionHash);
                if (!directory.exists() && !directory.mkdir()) throw invalid();
                requireDirectory(directory);
                disk.syncDirectory(root);
            } catch (IOException e) {
                throw failure(e);
            }
        }
    }

    private static IOException invalid() {
        return new IOException("Original file unavailable");
    }

    private static IOException failure(Throwable error) {
        for (int i = 0; i < 8 && error != null; i++, error = error.getCause()) {
            if (error instanceof ErrnoException os &&
                    (os.errno == OsConstants.ENOSPC || os.errno == OsConstants.EDQUOT)) {
                return new IOException("STORAGE_FULL");
            }
            if (error instanceof IOException && "STORAGE_FULL".equals(error.getMessage())) {
                return new IOException("STORAGE_FULL");
            }
        }
        return invalid();
    }

    private static void requireDirectory(File dir) throws IOException {
        if (!dir.isDirectory() || !dir.equals(dir.getCanonicalFile())) throw invalid();
    }

    private File target(String id) throws IOException {
        if (id == null || !ID.matcher(id).matches()) throw invalid();
        requireDirectory(directory);
        return new File(directory, id);
    }

    Writer create(String id) throws IOException {
        return create(id, Long.MAX_VALUE);
    }

    Writer create(String id, long maxBytes) throws IOException {
        if (maxBytes <= 0) throw invalid();
        synchronized (PUBLICATION) {
            try {
                File file = target(id);
                if (disk.links(file) != 0 || disk.links(marker(id)) != 0) throw invalid();
                return new Writer(disk.create(new File(directory, id + ".part")), maxBytes);
            } catch (IOException e) {
                throw failure(e);
            }
        }
    }

    final class Writer extends OutputStream {
        private final FileOutputStream output;
        private final MessageDigest hash = sha256();
        private final long maxBytes;
        private long bytes;
        private boolean closed;
        private boolean failed;
        private Digest result;

        private Writer(FileOutputStream output, long maxBytes) {
            this.maxBytes = maxBytes;
            this.output = output;
        }

        @Override public void write(int value) throws IOException {
            write(new byte[]{(byte) value}, 0, 1);
        }

        @Override public synchronized void write(byte[] buffer, int offset, int length) throws IOException {
            if (closed || failed) throw invalid();
            if (length > maxBytes - bytes) {
                failed = true;
                throw new IOException("FILE_TOO_LARGE");
            }
            try {
                output.write(buffer, offset, length);
                hash.update(buffer, offset, length);
                bytes += length;
            } catch (IOException | RuntimeException error) {
                failed = true;
                throw failure(error);
            }
        }

        @Override public synchronized void close() throws IOException {
            if (result != null) return;
            if (closed) throw invalid();
            closed = true;
            try {
                try (FileOutputStream out = output) {
                    if (failed) throw invalid();
                    out.flush();
                    out.getFD().sync();
                }
                disk.syncDirectory(directory);
                result = new Digest(bytes, hex(hash.digest()));
            } catch (IOException error) {
                throw failure(error);
            }
        }

        synchronized Digest digest() throws IOException {
            if (result == null) throw invalid();
            return result;
        }
    }

    // Keep the sealed bytes in their exclusive slot on filesystems that cannot
    // create a hard link. The durable, empty marker is a name reservation only.
    // Room must still commit "ready" before any caller can expose this original.
    private File marker(String id) { return new File(directory, id + ".ready"); }

    private boolean marked(File marker) throws IOException {
        long links = disk.links(marker);
        if (links == 0) return false;
        if (links != 1) throw invalid();
        try (InputStream input = disk.read(marker)) {
            if (input.read() != -1) throw invalid();
        }
        return true;
    }

    private File published(String id) throws IOException {
        File file = target(id);
        long links = disk.links(file);
        File part = new File(directory, id + ".part");
        if (marked(marker(id))) {
            if (links != 0 || disk.links(part) != 1) throw invalid();
            return part;
        }
        if (links == 0) return null;
        if (links != 1) throw invalid();
        if (disk.links(part) != 0) return null;
        return file;
    }

    void publish(String id, Digest expected) throws IOException {
        synchronized (PUBLICATION) {
            try {
                File file = target(id);
                File staged = new File(directory, id + ".part");
                File seal = marker(id);
                long links = disk.links(file);
                if (marked(seal)) {
                    if (links != 0 || disk.links(staged) != 1 || !matches(staged, expected)) throw invalid();
                    disk.syncDirectory(directory);
                    return;
                }
                if (links == 1) {
                    if (disk.links(staged) != 0 || !matches(file, expected)) throw invalid();
                    disk.syncDirectory(directory);
                    return;
                }
                if (links == 0) {
                    if (disk.links(staged) != 1 || !matches(staged, expected)) throw invalid();
                    if (!disk.tryLink(staged, file)) {
                        // O_EXCL, never rename over another writer. A crash here
                        // leaves the original intact for the sealed-row retry.
                        try (FileOutputStream out = disk.create(seal)) {
                            out.getFD().sync();
                        }
                        disk.syncDirectory(directory);
                        if (!staged.equals(published(id))) throw invalid();
                        return;
                    }
                } else if (links != 2 || !disk.same(staged, file) || !matches(file, expected)) {
                    throw invalid();
                }
                // A legacy publication may have stopped with both names.
                disk.syncDirectory(directory);
                if (disk.links(file) != 2 || !disk.same(staged, file) || !staged.delete()) throw invalid();
                disk.syncDirectory(directory);
            } catch (IOException e) {
                throw failure(e);
            }
        }
    }

    boolean verified(String id, Digest expected) throws IOException {
        try {
            File file = published(id);
            return file != null && matches(file, expected);
        } catch (IOException e) {
            throw failure(e);
        }
    }

    InputStream open(String id) throws IOException {
        try {
            File file = published(id);
            if (file == null) throw invalid();
            return disk.read(file);
        } catch (IOException e) {
            throw failure(e);
        }
    }

    private boolean matches(File file, Digest expected) throws IOException {
        if (expected == null || expected.bytes() < 0 || expected.sha256() == null
                || !HASH.matcher(expected.sha256()).matches()) throw invalid();
        MessageDigest hash = sha256();
        long count = 0;
        try (InputStream in = disk.read(file)) {
            byte[] buffer = new byte[64 * 1024];
            for (int n; (n = in.read(buffer)) != -1;) {
                count += n;
                if (count > expected.bytes()) return false;
                hash.update(buffer, 0, n);
            }
        }
        return count == expected.bytes() && expected.sha256().equals(hex(hash.digest()));
    }

    private static MessageDigest sha256() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder(64);
        for (byte b : bytes) out.append(Character.forDigit((b & 255) >>> 4, 16)).append(Character.forDigit(b & 15, 16));
        return out.toString();
    }

    // API 24 has android.system.Os but no java.nio.file. JVM tests supply host equivalents.
    interface Disk {
        long links(File file) throws IOException;
        boolean same(File a, File b) throws IOException;
        // Android app domains may deny link(2) even for two private names.
        default boolean tryLink(File staged, File file) throws IOException { return false; }
        void syncDirectory(File dir) throws IOException;
        FileOutputStream create(File file) throws IOException;
        InputStream read(File file) throws IOException;
    }

    private static final class AndroidDisk implements Disk {
        private StructStat regular(File file) throws IOException, ErrnoException {
            StructStat stat = Os.lstat(file.getPath());
            if (!OsConstants.S_ISREG(stat.st_mode)) throw invalid();
            return stat;
        }

        @Override public long links(File file) throws IOException {
            try {
                return regular(file).st_nlink;
            } catch (ErrnoException e) {
                if (e.errno == OsConstants.ENOENT) return 0;
                throw failure(e);
            }
        }

        @Override public boolean same(File a, File b) throws IOException {
            try {
                StructStat left = regular(a);
                StructStat right = regular(b);
                return left.st_dev == right.st_dev && left.st_ino == right.st_ino;
            } catch (ErrnoException e) {
                throw failure(e);
            }
        }

        @Override public void syncDirectory(File dir) throws IOException {
            try {
                FileDescriptor fd = Os.open(dir.getPath(), OsConstants.O_RDONLY | OsConstants.O_NOFOLLOW, 0);
                try {
                    if (!OsConstants.S_ISDIR(Os.fstat(fd).st_mode)) throw invalid();
                    Os.fsync(fd);
                } finally {
                    Os.close(fd);
                }
            } catch (ErrnoException e) {
                throw failure(e);
            }
        }

        private ParcelFileDescriptor acquire(File file, int flags) throws IOException {
            try {
                FileDescriptor fd = Os.open(file.getPath(), flags | OsConstants.O_NOFOLLOW, 0600);
                try {
                    if (!OsConstants.S_ISREG(Os.fstat(fd).st_mode)) throw invalid();
                    return ParcelFileDescriptor.dup(fd);
                } finally {
                    Os.close(fd);
                }
            } catch (ErrnoException e) {
                throw failure(e);
            }
        }

        @Override public FileOutputStream create(File file) throws IOException {
            return new ParcelFileDescriptor.AutoCloseOutputStream(acquire(file,
                    OsConstants.O_CREAT | OsConstants.O_EXCL | OsConstants.O_WRONLY));
        }

        @Override public InputStream read(File file) throws IOException {
            return new ParcelFileDescriptor.AutoCloseInputStream(acquire(file, OsConstants.O_RDONLY));
        }
    }
}
