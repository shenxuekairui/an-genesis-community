package org.angenesis.eln.camera;

import java.io.IOException;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Thread-safe streaming bridge between a camera capture backend and an {@code IntakeSink.Slot}
 * output stream. Enforces hard byte limits, cooperative mid-stream cancellation, first-failure
 * latching, streaming SHA-256 computation, and idempotent close semantics.
 */
public final class CameraSinkOutputStream extends OutputStream {
    private static final char[] HEX_DIGITS = "0123456789abcdef".toCharArray();

    private final OutputStream delegate;
    private final long maxFileBytes;
    private final AtomicBoolean cancelled;
    private final MessageDigest digest;

    private long bytesWritten;
    private boolean closed;
    private Throwable firstFailure;
    private String sha256Hex;

    public CameraSinkOutputStream(
            OutputStream delegate, long maxFileBytes, AtomicBoolean cancelled) {
        this.delegate = Objects.requireNonNull(delegate, "delegate");
        if (maxFileBytes <= 0L) {
            throw new IllegalArgumentException("INVALID_MAX_FILE_BYTES");
        }
        this.maxFileBytes = maxFileBytes;
        this.cancelled = Objects.requireNonNull(cancelled, "cancelled");
        this.digest = newSha256Digest();
    }

    @Override
    public void write(int b) throws IOException {
        write(new byte[] {(byte) b}, 0, 1);
    }

    @Override
    public void write(byte[] b) throws IOException {
        if (b == null) {
            throw new NullPointerException("b");
        }
        write(b, 0, b.length);
    }

    @Override
    public synchronized void write(byte[] b, int off, int len) throws IOException {
        if (b == null) {
            throw new NullPointerException("b");
        }
        if (off < 0 || len < 0 || off > b.length - len) {
            throw new IndexOutOfBoundsException("INVALID_WRITE_RANGE");
        }
        if (closed) {
            throw new IOException("SINK_CLOSED");
        }
        if (firstFailure != null) {
            throw asIOException(firstFailure);
        }
        if (cancelled.get()) {
            CameraCaptureCancelledIOException ex = new CameraCaptureCancelledIOException();
            firstFailure = ex;
            throw ex;
        }
        if (len == 0) {
            return;
        }
        if (len > maxFileBytes - bytesWritten) {
            IOException ex = new IOException("FILE_TOO_LARGE");
            firstFailure = ex;
            throw ex;
        }
        try {
            delegate.write(b, off, len);
            digest.update(b, off, len);
            bytesWritten += len;
        } catch (IOException error) {
            if (firstFailure == null) {
                firstFailure = error;
            }
            throw error;
        } catch (RuntimeException error) {
            if (firstFailure == null) {
                firstFailure = error;
            }
            throw error;
        }
    }

    @Override
    public synchronized void flush() throws IOException {
        if (closed) {
            throw new IOException("SINK_CLOSED");
        }
        if (firstFailure != null) {
            throw asIOException(firstFailure);
        }
        if (cancelled.get()) {
            CameraCaptureCancelledIOException ex = new CameraCaptureCancelledIOException();
            firstFailure = ex;
            throw ex;
        }
        try {
            delegate.flush();
        } catch (IOException error) {
            if (firstFailure == null) {
                firstFailure = error;
            }
            throw error;
        } catch (RuntimeException error) {
            if (firstFailure == null) {
                firstFailure = error;
            }
            throw error;
        }
    }

    @Override
    public synchronized void close() throws IOException {
        if (closed) {
            return;
        }
        closed = true;
        boolean alreadyFailed = firstFailure != null;
        try {
            delegate.close();
        } catch (IOException error) {
            if (!alreadyFailed) {
                firstFailure = error;
                throw error;
            }
        } catch (RuntimeException error) {
            if (!alreadyFailed) {
                firstFailure = error;
                throw error;
            }
        }
        if (firstFailure == null && cancelled.get()) {
            CameraCaptureCancelledIOException ex = new CameraCaptureCancelledIOException();
            firstFailure = ex;
            throw ex;
        }
        if (firstFailure == null) {
            sha256Hex = toLowerHex(digest.digest());
        }
    }

    public synchronized long bytesWritten() {
        return bytesWritten;
    }

    public synchronized String sha256Hex() {
        return sha256Hex;
    }

    public synchronized Throwable firstFailure() {
        return firstFailure;
    }

    public synchronized boolean isClosed() {
        return closed;
    }

    public synchronized boolean isFailed() {
        return firstFailure != null;
    }

    private static IOException asIOException(Throwable failure) {
        if (failure instanceof IOException) {
            return (IOException) failure;
        }
        return new IOException("SINK_WRITE_FAILED", failure);
    }

    private static MessageDigest newSha256Digest() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA_256_UNAVAILABLE", impossible);
        }
    }

    private static String toLowerHex(byte[] hash) {
        char[] out = new char[hash.length * 2];
        for (int i = 0; i < hash.length; i++) {
            int value = hash[i] & 0xFF;
            out[i * 2] = HEX_DIGITS[value >>> 4];
            out[i * 2 + 1] = HEX_DIGITS[value & 0x0F];
        }
        return new String(out);
    }
}
