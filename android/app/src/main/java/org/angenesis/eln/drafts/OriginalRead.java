package org.angenesis.eln.drafts;

import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.angenesis.eln.session.SessionFence;

/** Verify the sealed original before opening the response. Bind each subsequent block
 * to that same content, even if a file changes between verification and delivery. */
final class OriginalRead extends InputStream {
    private final SessionFence fence;
    private final SessionFence.Lease lease;
    private final byte[] buffer = new byte[64 * 1024];
    private final List<byte[]> hashes = new ArrayList<>();
    private final MessageDigest block = sha256();
    private final InputStream source;
    private long remaining;
    private int nextBlock;
    private int cursor;
    private int limit;
    private boolean closed;

    static InputStream open(OriginalFiles files, String id, OriginalFiles.Digest expected,
                            SessionFence fence, SessionFence.Lease lease) throws IOException {
        try {
            return new OriginalRead(files, id, expected, fence, lease);
        } catch (IOException | RuntimeException unavailable) {
            fence.check(lease, System.currentTimeMillis());
            throw missing();
        }
    }

    private OriginalRead(OriginalFiles files, String id, OriginalFiles.Digest expected,
                         SessionFence fence, SessionFence.Lease lease) throws IOException {
        this.fence = fence;
        this.lease = lease;
        remaining = expected.bytes();
        if (remaining < 0 || remaining > 9_007_199_254_740_991L) throw missing();
        check();
        MessageDigest whole = sha256();
        // Only a 32-byte digest per block survives this pass, never a second file.
        try (InputStream scan = files.open(id)) {
            for (long left = remaining; left > 0; left -= buffer.length) {
                check();
                int size = fill(scan, left);
                whole.update(buffer, 0, size);
                block.update(buffer, 0, size);
                hashes.add(block.digest());
            }
            if (scan.read() != -1 || !OriginalFiles.hex(whole.digest()).equals(expected.sha256())) throw missing();
        }
        check();
        source = files.open(id);
        try {
            if (remaining == 0 && source.read() != -1) throw missing();
            check();
        } catch (IOException | RuntimeException error) {
            close();
            throw error;
        }
    }

    private static MessageDigest sha256() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private static IOException missing() { return new IOException("MISSING_ORIGINAL"); }

    private void check() throws IOException {
        fence.check(lease, System.currentTimeMillis());
        if (closed) throw missing();
    }

    private int fill(InputStream in, long left) throws IOException {
        int size = (int) Math.min(left, buffer.length);
        for (int offset = 0; offset < size;) {
            int count = in.read(buffer, offset, size - offset);
            if (count <= 0) throw missing();
            offset += count;
        }
        return size;
    }

    @Override public int read() throws IOException {
        byte[] one = new byte[1];
        return read(one, 0, 1) < 0 ? -1 : one[0] & 0xff;
    }

    @Override public synchronized int read(byte[] target, int offset, int length) throws IOException {
        if (offset < 0 || length < 0 || offset > target.length - length) throw new IndexOutOfBoundsException();
        try {
            check();
            if (length == 0) return 0;
            if (remaining == 0) return -1;
            if (cursor == limit) {
                limit = fill(source, remaining);
                block.update(buffer, 0, limit);
                if (!MessageDigest.isEqual(block.digest(), hashes.get(nextBlock++))) throw missing();
                if (remaining == limit && source.read() != -1) throw missing();
                cursor = 0;
            }
            // No disk work under the fence. A logout during read must leave the
            // caller's byte array untouched, including for partially consumed blocks.
            synchronized (fence) {
                check();
                int count = Math.min(length, limit - cursor);
                System.arraycopy(buffer, cursor, target, offset, count);
                cursor += count;
                remaining -= count;
                return count;
            }
        } catch (IOException | RuntimeException error) {
            try { close(); } catch (IOException ignored) { /* preserve revocation */ }
            fence.check(lease, System.currentTimeMillis());
            throw missing();
        }
    }

    @Override public synchronized int available() throws IOException {
        check();
        return (int) Math.min(Integer.MAX_VALUE, remaining);
    }

    @Override public synchronized void close() throws IOException {
        if (closed) return;
        closed = true;
        Arrays.fill(buffer, (byte) 0);
        hashes.clear();
        try { source.close(); }
        catch (IOException | RuntimeException failure) { throw missing(); }
    }
}
