package org.angenesis.eln.camera;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.angenesis.eln.intake.IntakeSink;
import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

public class CameraSinkOutputStreamTest {
    private static final String SECRET_DISPLAY_NAME = "secret-notebook-page-999.jpg";
    private static final String SECRET_LOCAL_FILE_ID = "11111111-2222-4333-8444-555555555555";
    private static final String SECRET_SHA256 =
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    @Test
    public void streamingSha256MatchesIndependentDigestForSmallChunkedAndMultiMiBPayloads()
            throws Exception {
        // Small payload exercising single-byte write, zero-length write, and slice write.
        byte[] small = new byte[257];
        for (int i = 0; i < small.length; i++) {
            small[i] = (byte) (i & 0xFF);
        }
        RecordingDelegate smallDelegate = new RecordingDelegate();
        AtomicBoolean cancelled = new AtomicBoolean(false);
        CameraSinkOutputStream smallStream =
                new CameraSinkOutputStream(smallDelegate, 1024L, cancelled);

        smallStream.write(small[0] & 0xFF);
        smallStream.write(small, 1, 0);
        smallStream.write(small, 1, 128);
        smallStream.write(small, 129, small.length - 129);
        smallStream.flush();

        assertEquals(small.length, smallStream.bytesWritten());
        assertNull(smallStream.sha256Hex());
        assertFalse(smallStream.isClosed());
        assertFalse(smallStream.isFailed());

        smallStream.close();
        assertTrue(smallStream.isClosed());
        assertFalse(smallStream.isFailed());
        assertNull(smallStream.firstFailure());
        assertEquals(1, smallDelegate.closeCount());
        assertEquals(1, smallDelegate.flushCount());
        assertArrayEquals(small, smallDelegate.toByteArray());
        assertEquals(sha256Hex(small), smallStream.sha256Hex());

        // Multi-MiB payload streamed in 32 KiB chunks without buffering the whole payload in stream.
        final int totalBytes = 3 * 1024 * 1024 + 137;
        final int chunkSize = 32 * 1024;
        MessageDigest expectedDigest = MessageDigest.getInstance("SHA-256");
        CountingSinkDelegate multiMiBDelegate = new CountingSinkDelegate();
        CameraSinkOutputStream multiStream =
                new CameraSinkOutputStream(
                        multiMiBDelegate, CameraCaptureConfig.DEFAULT_MAX_FILE_BYTES, cancelled);

        byte[] chunk = new byte[chunkSize];
        int offset = 0;
        while (offset < totalBytes) {
            int len = Math.min(chunkSize, totalBytes - offset);
            for (int i = 0; i < len; i++) {
                chunk[i] = (byte) ((offset + i) * 31 + 7);
            }
            multiStream.write(chunk, 0, len);
            expectedDigest.update(chunk, 0, len);
            offset += len;
        }
        assertNull(multiStream.sha256Hex());
        multiStream.close();

        assertEquals(totalBytes, multiStream.bytesWritten());
        assertEquals(totalBytes, multiMiBDelegate.bytesReceived());
        assertEquals(1, multiMiBDelegate.closeCount());
        assertFalse(multiStream.isFailed());
        assertEquals(toLowerHex(expectedDigest.digest()), multiStream.sha256Hex());
    }

    @Test
    public void exactMaxFileBytesSucceedsAndOneByteOverFailsWithoutForwardingOverflow()
            throws Exception {
        byte[] exactPayload = patternBytes(1024, 17);
        RecordingDelegate exactDelegate = new RecordingDelegate();
        CameraSinkOutputStream exactStream =
                new CameraSinkOutputStream(exactDelegate, 1024L, new AtomicBoolean(false));

        exactStream.write(exactPayload, 0, 500);
        exactStream.write(exactPayload, 500, 524);
        exactStream.close();

        assertEquals(1024L, exactStream.bytesWritten());
        assertFalse(exactStream.isFailed());
        assertEquals(sha256Hex(exactPayload), exactStream.sha256Hex());
        assertArrayEquals(exactPayload, exactDelegate.toByteArray());

        // Now exceed maxFileBytes by 1 byte on the second write.
        RecordingDelegate overflowDelegate = new RecordingDelegate();
        CameraSinkOutputStream overflowStream =
                new CameraSinkOutputStream(overflowDelegate, 1024L, new AtomicBoolean(false));
        byte[] prefix = patternBytes(1020, 3);
        byte[] overflowingChunk = patternBytes(5, 9);

        overflowStream.write(prefix);
        assertEquals(1, overflowDelegate.writeCalls());
        assertEquals(1020, overflowDelegate.toByteArray().length);

        IOException limitError =
                assertThrows(IOException.class, () -> overflowStream.write(overflowingChunk));
        assertEquals("FILE_TOO_LARGE", limitError.getMessage());
        assertTrue(overflowStream.isFailed());
        assertSame(limitError, overflowStream.firstFailure());
        assertEquals(1020L, overflowStream.bytesWritten());
        assertEquals(1, overflowDelegate.writeCalls());
        assertEquals(1020, overflowDelegate.toByteArray().length);

        // Subsequent writes (even 1 byte that would otherwise fit) are blocked and never forwarded.
        IOException blockedWrite =
                assertThrows(IOException.class, () -> overflowStream.write(new byte[] {1}));
        assertSame(limitError, blockedWrite);
        assertEquals(1, overflowDelegate.writeCalls());

        // Flush after failure is also blocked.
        IOException blockedFlush = assertThrows(IOException.class, overflowStream::flush);
        assertSame(limitError, blockedFlush);

        // Close still closes delegate once and leaves sha256Hex null.
        overflowStream.close();
        assertTrue(overflowStream.isClosed());
        assertNull(overflowStream.sha256Hex());
        assertSame(limitError, overflowStream.firstFailure());
        assertEquals(1, overflowDelegate.closeCount());
        assertEquals(
                CameraErrorCode.FILE_TOO_LARGE,
                CameraErrorMapper.classifyThrowable(
                        overflowStream.firstFailure(), CameraErrorCode.SINK_WRITE_FAILED));
    }

    @Test
    public void cancellationMidStreamThrowsCancelledExceptionLatchesFailureAndStopsWrites()
            throws Exception {
        RecordingDelegate delegate = new RecordingDelegate();
        AtomicBoolean cancelled = new AtomicBoolean(false);
        CameraSinkOutputStream stream = new CameraSinkOutputStream(delegate, 4096L, cancelled);

        byte[] firstChunk = patternBytes(128, 5);
        byte[] secondChunk = patternBytes(128, 11);

        stream.write(firstChunk);
        assertEquals(128L, stream.bytesWritten());
        assertEquals(1, delegate.writeCalls());

        cancelled.set(true);

        CameraCaptureCancelledIOException cancelError =
                assertThrows(
                        CameraCaptureCancelledIOException.class, () -> stream.write(secondChunk));
        assertEquals("CANCELLED", cancelError.getMessage());
        assertTrue(stream.isFailed());
        assertSame(cancelError, stream.firstFailure());
        assertEquals(128L, stream.bytesWritten());
        assertEquals(1, delegate.writeCalls());
        assertArrayEquals(firstChunk, delegate.toByteArray());

        // Even if the flag were cleared later, latched failure prevents any further writes.
        cancelled.set(false);
        IOException subsequent =
                assertThrows(IOException.class, () -> stream.write(new byte[] {42}));
        assertSame(cancelError, subsequent);
        assertEquals(1, delegate.writeCalls());

        stream.close();
        assertTrue(stream.isClosed());
        assertNull(stream.sha256Hex());
        assertEquals(1, delegate.closeCount());
        assertEquals(
                CameraErrorCode.CANCELLED,
                CameraErrorMapper.classifyThrowable(
                        stream.firstFailure(), CameraErrorCode.SINK_WRITE_FAILED));

        // Cancellation detected on flush() as well.
        RecordingDelegate flushDelegate = new RecordingDelegate();
        AtomicBoolean flushCancelled = new AtomicBoolean(false);
        CameraSinkOutputStream flushStream =
                new CameraSinkOutputStream(flushDelegate, 4096L, flushCancelled);
        flushStream.write(firstChunk);
        flushCancelled.set(true);
        CameraCaptureCancelledIOException flushError =
                assertThrows(CameraCaptureCancelledIOException.class, flushStream::flush);
        assertSame(flushError, flushStream.firstFailure());
        assertEquals(0, flushDelegate.flushCount());
        flushStream.close();
        assertNull(flushStream.sha256Hex());
        assertEquals(1, flushDelegate.closeCount());

        // P2-1: Cancellation flipped after last write() and before close() still rejects digest.
        RecordingDelegate closeCancelDelegate = new RecordingDelegate();
        AtomicBoolean closeCancelled = new AtomicBoolean(false);
        CameraSinkOutputStream closeCancelStream =
                new CameraSinkOutputStream(closeCancelDelegate, 4096L, closeCancelled);
        closeCancelStream.write(firstChunk);
        closeCancelled.set(true);
        CameraCaptureCancelledIOException closeCancelErr =
                assertThrows(CameraCaptureCancelledIOException.class, closeCancelStream::close);
        assertSame(closeCancelErr, closeCancelStream.firstFailure());
        assertTrue(closeCancelStream.isClosed());
        assertTrue(closeCancelStream.isFailed());
        assertNull(closeCancelStream.sha256Hex());
        assertEquals(1, closeCancelDelegate.closeCount());
    }

    @Test
    public void delegateFailuresOnWriteFlushAndCloseAreLatchedAndClassifiedByErrorMapper()
            throws Exception {
        // 1. STORAGE_FULL on delegate.write
        RecordingDelegate writeFailDelegate =
                new RecordingDelegate().failWriteWith(new IOException("STORAGE_FULL"));
        CameraSinkOutputStream writeFailStream =
                new CameraSinkOutputStream(writeFailDelegate, 4096L, new AtomicBoolean(false));

        IOException writeErr =
                assertThrows(IOException.class, () -> writeFailStream.write(patternBytes(64, 1)));
        assertSame(writeErr, writeFailStream.firstFailure());
        assertEquals(0L, writeFailStream.bytesWritten());
        assertEquals(1, writeFailDelegate.writeCalls());
        assertEquals(
                CameraErrorCode.STORAGE_FULL,
                CameraErrorMapper.classifyThrowable(
                        writeFailStream.firstFailure(), CameraErrorCode.SINK_WRITE_FAILED));

        // Secondary write does not touch delegate.
        IOException rethrown =
                assertThrows(IOException.class, () -> writeFailStream.write(patternBytes(8, 2)));
        assertSame(writeErr, rethrown);
        assertEquals(1, writeFailDelegate.writeCalls());

        // Even if delegate.close throws a secondary error, primary STORAGE_FULL failure is kept.
        writeFailDelegate.failCloseWith(new IOException("secondary close error"));
        writeFailStream.close();
        assertSame(writeErr, writeFailStream.firstFailure());
        assertNull(writeFailStream.sha256Hex());
        assertEquals(1, writeFailDelegate.closeCount());

        // 2. SESSION_EXPIRED on delegate.flush
        RecordingDelegate flushFailDelegate =
                new RecordingDelegate().failFlushWith(new IOException("SESSION_EXPIRED"));
        CameraSinkOutputStream flushFailStream =
                new CameraSinkOutputStream(flushFailDelegate, 4096L, new AtomicBoolean(false));
        flushFailStream.write(patternBytes(32, 3));
        IOException flushErr = assertThrows(IOException.class, flushFailStream::flush);
        assertSame(flushErr, flushFailStream.firstFailure());
        assertEquals(
                CameraErrorCode.SESSION_EXPIRED,
                CameraErrorMapper.classifyThrowable(
                        flushFailStream.firstFailure(), CameraErrorCode.SINK_WRITE_FAILED));
        assertTrue(CameraErrorMapper.isSessionFatal(CameraErrorCode.SESSION_EXPIRED));
        flushFailStream.close();
        assertNull(flushFailStream.sha256Hex());
        assertEquals(1, flushFailDelegate.closeCount());

        // 3. STALE_SESSION on delegate.close
        RecordingDelegate closeFailDelegate =
                new RecordingDelegate().failCloseWith(new IOException("STALE_SESSION"));
        CameraSinkOutputStream closeFailStream =
                new CameraSinkOutputStream(closeFailDelegate, 4096L, new AtomicBoolean(false));
        closeFailStream.write(patternBytes(32, 4));
        IOException closeErr = assertThrows(IOException.class, closeFailStream::close);
        assertSame(closeErr, closeFailStream.firstFailure());
        assertTrue(closeFailStream.isClosed());
        assertNull(closeFailStream.sha256Hex());
        assertEquals(
                CameraErrorCode.STALE_SESSION,
                CameraErrorMapper.classifyThrowable(
                        closeFailStream.firstFailure(), CameraErrorCode.SINK_WRITE_FAILED));
        assertTrue(CameraErrorMapper.isSessionFatal(CameraErrorCode.STALE_SESSION));

        // Second close after failed close is idempotent and does not re-throw or double-close.
        closeFailStream.close();
        assertEquals(1, closeFailDelegate.closeCount());

        // 4. RuntimeException from delegate is latched and subsequent write throws IOException.
        RecordingDelegate rtFailDelegate =
                new RecordingDelegate().failWriteWith(new IllegalStateException("STALE_SESSION"));
        CameraSinkOutputStream rtFailStream =
                new CameraSinkOutputStream(rtFailDelegate, 4096L, new AtomicBoolean(false));
        RuntimeException rtErr =
                assertThrows(
                        IllegalStateException.class,
                        () -> rtFailStream.write(patternBytes(16, 5)));
        assertSame(rtErr, rtFailStream.firstFailure());
        IOException wrapped =
                assertThrows(IOException.class, () -> rtFailStream.write(patternBytes(4, 6)));
        assertSame(rtErr, wrapped.getCause());
        assertEquals(
                CameraErrorCode.STALE_SESSION,
                CameraErrorMapper.classifyThrowable(wrapped, CameraErrorCode.SINK_WRITE_FAILED));
        rtFailStream.close();
        assertNull(rtFailStream.sha256Hex());
        assertEquals(1, rtFailDelegate.closeCount());
    }

    @Test
    public void idempotentCloseCallsDelegateCloseOnceAndBlocksPostCloseOperations()
            throws Exception {
        RecordingDelegate delegate = new RecordingDelegate();
        CameraSinkOutputStream stream =
                new CameraSinkOutputStream(delegate, 2048L, new AtomicBoolean(false));

        byte[] data = patternBytes(64, 9);
        stream.write(data);
        stream.close();
        String digestAfterFirstClose = stream.sha256Hex();
        assertEquals(sha256Hex(data), digestAfterFirstClose);
        assertEquals(1, delegate.closeCount());

        // Repeated close calls are no-ops.
        stream.close();
        stream.close();
        assertEquals(1, delegate.closeCount());
        assertEquals(digestAfterFirstClose, stream.sha256Hex());

        IOException writeAfterClose =
                assertThrows(IOException.class, () -> stream.write(new byte[] {1}));
        assertEquals("SINK_CLOSED", writeAfterClose.getMessage());

        IOException flushAfterClose = assertThrows(IOException.class, stream::flush);
        assertEquals("SINK_CLOSED", flushAfterClose.getMessage());
    }

    @Test
    public void streamConstructorAndWriteBoundsValidation() throws Exception {
        RecordingDelegate delegate = new RecordingDelegate();
        AtomicBoolean cancelled = new AtomicBoolean(false);

        assertThrows(
                NullPointerException.class, () -> new CameraSinkOutputStream(null, 1024L, cancelled));
        assertThrows(
                IllegalArgumentException.class,
                () -> new CameraSinkOutputStream(delegate, 0L, cancelled));
        assertThrows(
                IllegalArgumentException.class,
                () -> new CameraSinkOutputStream(delegate, -10L, cancelled));
        assertThrows(
                NullPointerException.class, () -> new CameraSinkOutputStream(delegate, 1024L, null));

        CameraSinkOutputStream stream = new CameraSinkOutputStream(delegate, 1024L, cancelled);
        assertThrows(NullPointerException.class, () -> stream.write((byte[]) null));
        assertThrows(NullPointerException.class, () -> stream.write(null, 0, 0));

        byte[] buf = new byte[10];
        assertThrows(IndexOutOfBoundsException.class, () -> stream.write(buf, -1, 1));
        assertThrows(IndexOutOfBoundsException.class, () -> stream.write(buf, 0, -1));
        assertThrows(IndexOutOfBoundsException.class, () -> stream.write(buf, 8, 5));
        assertThrows(IndexOutOfBoundsException.class, () -> stream.write(buf, Integer.MAX_VALUE, 1));
        assertFalse(stream.isFailed());
        stream.close();
    }

    @Test
    public void errorMapperHandlesExactCodesDiskFullTokensCycleSafeChainsAndNeverEchoesRawText() {
        assertEquals(
                CameraErrorCode.CANCELLED,
                CameraErrorMapper.classifyThrowable(
                        new CameraCaptureCancelledIOException(), CameraErrorCode.CAPTURE_FAILED));
        assertEquals(
                CameraErrorCode.PERMISSION_DENIED,
                CameraErrorMapper.classifyThrowable(
                        new SecurityException("denied /data/user/0/secret"),
                        CameraErrorCode.CAPTURE_FAILED));
        assertEquals(
                CameraErrorCode.STORAGE_FULL,
                CameraErrorMapper.classifyThrowable(
                        new IOException("STORAGE_FULL"), CameraErrorCode.SINK_WRITE_FAILED));
        assertEquals(
                CameraErrorCode.FILE_TOO_LARGE,
                CameraErrorMapper.classifyThrowable(
                        new IOException("FILE_TOO_LARGE"), CameraErrorCode.SINK_WRITE_FAILED));
        assertEquals(
                CameraErrorCode.SESSION_EXPIRED,
                CameraErrorMapper.classifyThrowable(
                        new IOException("SESSION_EXPIRED"), CameraErrorCode.SINK_WRITE_FAILED));
        assertEquals(
                CameraErrorCode.STALE_SESSION,
                CameraErrorMapper.classifyThrowable(
                        new RuntimeException("STALE_SESSION"), CameraErrorCode.SINK_WRITE_FAILED));
        assertEquals(
                CameraErrorCode.SINK_WRITE_FAILED,
                CameraErrorMapper.classifyThrowable(
                        new IOException("STORAGE_UNAVAILABLE"), CameraErrorCode.CAPTURE_FAILED));
        assertEquals(
                CameraErrorCode.SINK_WRITE_FAILED,
                CameraErrorMapper.classifyThrowable(
                        new IOException("INVALID_SLOT"), CameraErrorCode.CAPTURE_FAILED));
        assertEquals(
                CameraErrorCode.SINK_WRITE_FAILED,
                CameraErrorMapper.classifyThrowable(
                        new IOException("INVALID_DRAFT"), CameraErrorCode.CAPTURE_FAILED));

        // Disk-full token variations across nested causes.
        String[] diskFullMessages =
                new String[] {
                    "write failed: ENOSPC",
                    "quota exceeded (EDQUOT)",
                    "java.io.IOException: No space left on device",
                    "Disk full while committing",
                    "database error: SQLITE_FULL"
                };
        for (String msg : diskFullMessages) {
            IOException wrapped = new IOException("wrapper /private/path", new Exception(msg));
            assertEquals(
                    CameraErrorCode.STORAGE_FULL,
                    CameraErrorMapper.classifyThrowable(wrapped, CameraErrorCode.CAPTURE_FAILED));
        }

        // Cycle-safe cause chain must terminate and return defaultCode.
        IOException cycleA = new IOException("cycle-a /secret/uri");
        IOException cycleB = new IOException("cycle-b /secret/uri", cycleA);
        cycleA.initCause(cycleB);
        assertEquals(
                CameraErrorCode.SINK_WRITE_FAILED,
                CameraErrorMapper.classifyThrowable(cycleA, CameraErrorCode.SINK_WRITE_FAILED));
        assertEquals(
                CameraErrorCode.CAPTURE_FAILED, CameraErrorMapper.classifyThrowable(cycleA, null));
        assertEquals(
                CameraErrorCode.CAPTURE_FAILED, CameraErrorMapper.classifyThrowable(null, null));

        // Deep chain (> 64) stops safely without stack overflow or scanning past max depth.
        Throwable deep = new IOException("STORAGE_FULL");
        for (int i = 0; i < 70; i++) {
            deep = new IOException("layer-" + i, deep);
        }
        assertEquals(
                CameraErrorCode.CAPTURE_FAILED,
                CameraErrorMapper.classifyThrowable(deep, CameraErrorCode.CAPTURE_FAILED));

        // Suppressed exception fallback classification.
        IOException withSuppressed = new IOException("outer failure");
        withSuppressed.addSuppressed(new IOException("STORAGE_FULL"));
        assertEquals(
                CameraErrorCode.STORAGE_FULL,
                CameraErrorMapper.classifyThrowable(
                        withSuppressed, CameraErrorCode.SINK_WRITE_FAILED));

        // Every error code maps to a non-blank safe Chinese message and never echoes raw tokens.
        for (CameraErrorCode code : CameraErrorCode.values()) {
            String message = CameraErrorMapper.messageFor(code);
            assertNotNull(message);
            assertFalse(message.trim().isEmpty());
            assertFalse(message.contains("/data/"));
            assertFalse(message.contains("content://"));
            assertFalse(message.contains("Exception"));
            boolean expectedFatal =
                    code == CameraErrorCode.SESSION_EXPIRED
                            || code == CameraErrorCode.STALE_SESSION;
            assertEquals(expectedFatal, CameraErrorMapper.isSessionFatal(code));
        }
        assertFalse(CameraErrorMapper.messageFor(null).trim().isEmpty());

        assertTrue(CameraErrorMapper.isValidRotationDegrees(0));
        assertTrue(CameraErrorMapper.isValidRotationDegrees(90));
        assertTrue(CameraErrorMapper.isValidRotationDegrees(180));
        assertTrue(CameraErrorMapper.isValidRotationDegrees(270));
        assertFalse(CameraErrorMapper.isValidRotationDegrees(-90));
        assertFalse(CameraErrorMapper.isValidRotationDegrees(45));
        assertFalse(CameraErrorMapper.isValidRotationDegrees(360));
    }

    @Test
    public void permissionPolicyEvaluatesAllFourStatesAndMapsExactFallbackAndGuidance() {
        // No hardware -> always HARDWARE_UNAVAILABLE regardless of permission flags.
        assertEquals(
                CameraPermissionState.HARDWARE_UNAVAILABLE,
                CameraPermissionPolicy.evaluate(false, false, false, false));
        assertEquals(
                CameraPermissionState.HARDWARE_UNAVAILABLE,
                CameraPermissionPolicy.evaluate(false, true, false, true));

        // Hardware available + permission granted -> GRANTED.
        assertEquals(
                CameraPermissionState.GRANTED,
                CameraPermissionPolicy.evaluate(true, true, false, false));
        assertEquals(
                CameraPermissionState.GRANTED,
                CameraPermissionPolicy.evaluate(true, true, true, true));

        // First prompt (never requested yet) -> DENIED_RETRYABLE.
        assertEquals(
                CameraPermissionState.DENIED_RETRYABLE,
                CameraPermissionPolicy.evaluate(true, false, false, false));
        // Denied once with rationale shown -> DENIED_RETRYABLE.
        assertEquals(
                CameraPermissionState.DENIED_RETRYABLE,
                CameraPermissionPolicy.evaluate(true, false, true, true));
        assertEquals(
                CameraPermissionState.DENIED_RETRYABLE,
                CameraPermissionPolicy.evaluate(true, false, true, false));

        // Requested before and system no longer shows rationale -> DENIED_PERMANENTLY.
        assertEquals(
                CameraPermissionState.DENIED_PERMANENTLY,
                CameraPermissionPolicy.evaluate(true, false, false, true));

        assertEquals(
                CameraFallbackAction.NONE,
                CameraPermissionPolicy.fallbackFor(CameraPermissionState.GRANTED));
        assertEquals(
                CameraFallbackAction.REQUEST_PERMISSION,
                CameraPermissionPolicy.fallbackFor(CameraPermissionState.DENIED_RETRYABLE));
        assertEquals(
                CameraFallbackAction.OPEN_APP_SETTINGS_OR_PICKER,
                CameraPermissionPolicy.fallbackFor(CameraPermissionState.DENIED_PERMANENTLY));
        assertEquals(
                CameraFallbackAction.USE_PHOTO_PICKER_OR_FILE_IMPORT,
                CameraPermissionPolicy.fallbackFor(CameraPermissionState.HARDWARE_UNAVAILABLE));

        for (CameraPermissionState state : CameraPermissionState.values()) {
            String guidance = CameraPermissionPolicy.guidanceFor(state);
            assertNotNull(guidance);
            assertFalse(guidance.trim().isEmpty());
        }
        assertFalse(CameraPermissionPolicy.guidanceFor(null).trim().isEmpty());
    }

    @Test
    public void captureConfigValidationDisplayNameFormattingAndSafeToString() {
        CameraCaptureConfig defaults = CameraCaptureConfig.defaults();
        assertEquals(CameraCaptureConfig.DEFAULT_MAX_SHOTS, defaults.maxShots());
        assertEquals(
                CameraCaptureConfig.DEFAULT_PROMPT_THRESHOLD_BYTES,
                defaults.promptThresholdBytes());
        assertEquals(CameraCaptureConfig.DEFAULT_MAX_FILE_BYTES, defaults.maxFileBytes());
        assertEquals(CameraCaptureConfig.DEFAULT_MEDIA_TYPE, defaults.mediaType());
        assertEquals(CameraCaptureConfig.DEFAULT_FILENAME_PREFIX, defaults.filenamePrefix());
        assertEquals(CameraCaptureConfig.DEFAULT_JPEG_QUALITY, defaults.jpegQuality());

        assertEquals("camera-page-001.jpg", defaults.formatDisplayName(0, 1));
        assertEquals("camera-page-002-r2.jpg", defaults.formatDisplayName(1, 2));
        assertEquals("camera-page-010-r3.jpg", defaults.formatDisplayName(9, 3));

        assertThrows(IllegalArgumentException.class, () -> defaults.formatDisplayName(-1, 1));
        assertThrows(IllegalArgumentException.class, () -> defaults.formatDisplayName(0, 0));

        // Invalid maxShots
        assertThrows(
                IllegalArgumentException.class,
                () -> new CameraCaptureConfig(0, 1024L, 2048L, "image/jpeg", "page", 90));
        assertThrows(
                IllegalArgumentException.class,
                () ->
                        new CameraCaptureConfig(
                                CameraCaptureConfig.MAX_ALLOWED_SHOTS + 1,
                                1024L,
                                2048L,
                                "image/jpeg",
                                "page",
                                90));
        // Invalid byte thresholds
        assertThrows(
                IllegalArgumentException.class,
                () -> new CameraCaptureConfig(10, 0L, 2048L, "image/jpeg", "page", 90));
        assertThrows(
                IllegalArgumentException.class,
                () -> new CameraCaptureConfig(10, 2048L, 1024L, "image/jpeg", "page", 90));
        // Invalid jpegQuality
        assertThrows(
                IllegalArgumentException.class,
                () -> new CameraCaptureConfig(10, 1024L, 2048L, "image/jpeg", "page", 0));
        assertThrows(
                IllegalArgumentException.class,
                () -> new CameraCaptureConfig(10, 1024L, 2048L, "image/jpeg", "page", 101));

        // Invalid mediaType (including whitespace, NUL, lone surrogate, missing slash, >255 code points)
        String longMediaType = "image/" + repeatChar('a', 250);
        String[] invalidMediaTypes =
                new String[] {
                    null,
                    "",
                    "   ",
                    "image",
                    "/jpeg",
                    "image/",
                    "image/jpeg ",
                    "image/jpeg\n",
                    "image/jpeg\u0000",
                    "image/\uD800jpeg",
                    longMediaType
                };
        for (String badType : invalidMediaTypes) {
            IllegalArgumentException ex =
                    assertThrows(
                            IllegalArgumentException.class,
                            () -> new CameraCaptureConfig(10, 1024L, 2048L, badType, "page", 90));
            assertEquals("INVALID_MEDIA_TYPE", ex.getMessage());
        }

        // Invalid filenamePrefix
        String[] invalidPrefixes =
                new String[] {
                    null,
                    "",
                    "   ",
                    ".",
                    "..",
                    "bad/prefix",
                    "bad\\prefix",
                    "bad prefix",
                    repeatChar('x', 65)
                };
        for (String badPrefix : invalidPrefixes) {
            IllegalArgumentException ex =
                    assertThrows(
                            IllegalArgumentException.class,
                            () ->
                                    new CameraCaptureConfig(
                                            10, 1024L, 2048L, "image/jpeg", badPrefix, 90));
            assertEquals("INVALID_FILENAME_PREFIX", ex.getMessage());
        }

        CameraCaptureConfig custom =
                new CameraCaptureConfig(5, 1024L, 1024L, "image/jpeg", "secret-prefix-42", 85);
        assertFalse(custom.toString().contains("secret-prefix-42"));
    }

    @Test
    public void redactedToStringAndSummaryImmutabilityNeverLeakSensitiveFields() {
        IntakeSink.Receipt receipt =
                new IntakeSink.Receipt(
                        SECRET_LOCAL_FILE_ID,
                        SECRET_DISPLAY_NAME,
                        4096L,
                        SECRET_SHA256,
                        "image/jpeg");

        CameraSlotState slot = new CameraSlotState(0, SECRET_DISPLAY_NAME, 2, receipt, true, 90);
        String slotText = slot.toString();
        assertTrue(slotText.contains("position=0"));
        assertTrue(slotText.contains("attemptCount=2"));
        assertTrue(slotText.contains("overPromptThreshold=true"));
        assertTrue(slotText.contains("rotationDegrees=90"));
        assertTrue(slotText.contains("hasReceipt=true"));
        assertNoSecretLeaked(slotText);

        CameraShotResult committedResult =
                CameraShotResult.committed(7L, 0, true, receipt, true, 180);
        String committedText = committedResult.toString();
        assertTrue(committedText.contains("shotId=7"));
        assertTrue(committedText.contains("position=0"));
        assertTrue(committedText.contains("retake=true"));
        assertTrue(committedText.contains("committed=true"));
        assertTrue(committedText.contains("hasReceipt=true"));
        assertNoSecretLeaked(committedText);

        CameraShotResult failedResult =
                CameraShotResult.failed(
                        8L,
                        -1,
                        true,
                        CameraErrorCode.SLOT_NOT_FOUND,
                        CameraErrorMapper.messageFor(CameraErrorCode.SLOT_NOT_FOUND),
                        270);
        assertEquals(-1, failedResult.position());
        assertFalse(failedResult.committed());
        assertNull(failedResult.receipt());
        String failedText = failedResult.toString();
        assertTrue(failedText.contains("shotId=8"));
        assertTrue(failedText.contains("errorCode=SLOT_NOT_FOUND"));
        assertTrue(failedText.contains("hasReceipt=false"));
        assertNoSecretLeaked(failedText);

        // Summary defensively copies input list and exposes unmodifiable slots & receipts.
        List<CameraSlotState> mutableSlots = new ArrayList<>();
        mutableSlots.add(slot);
        CameraSessionSummary summary =
                new CameraSessionSummary(
                        CameraSessionPhase.READY,
                        CameraPermissionState.GRANTED,
                        CameraFallbackAction.NONE,
                        90,
                        mutableSlots,
                        1,
                        false);
        mutableSlots.clear();

        assertEquals(1, summary.committedCount());
        assertEquals(1, summary.slots().size());
        assertEquals(Collections.singletonList(receipt), summary.committedReceipts());
        assertThrows(UnsupportedOperationException.class, () -> summary.slots().add(slot));
        assertThrows(
                UnsupportedOperationException.class,
                () -> summary.committedReceipts().add(receipt));

        String summaryText = summary.toString();
        assertTrue(summaryText.contains("committedCount=1"));
        assertTrue(summaryText.contains("failedAttemptCount=1"));
        assertNoSecretLeaked(summaryText);

        // Null slot elements are rejected.
        List<CameraSlotState> withNull = Arrays.asList(slot, null);
        assertThrows(
                NullPointerException.class,
                () ->
                        new CameraSessionSummary(
                                CameraSessionPhase.READY,
                                CameraPermissionState.GRANTED,
                                CameraFallbackAction.NONE,
                                0,
                                withNull,
                                0,
                                false));
    }

    private static void assertNoSecretLeaked(String text) {
        assertFalse(text.contains(SECRET_DISPLAY_NAME));
        assertFalse(text.contains(SECRET_LOCAL_FILE_ID));
        assertFalse(text.contains(SECRET_SHA256));
    }

    private static byte[] patternBytes(int length, int seed) {
        byte[] data = new byte[length];
        for (int i = 0; i < length; i++) {
            data[i] = (byte) ((i * 37 + seed) & 0xFF);
        }
        return data;
    }

    private static String repeatChar(char ch, int count) {
        char[] chars = new char[count];
        Arrays.fill(chars, ch);
        return new String(chars);
    }

    private static String sha256Hex(byte[] data) throws NoSuchAlgorithmException {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        return toLowerHex(md.digest(data));
    }

    private static String toLowerHex(byte[] hash) {
        char[] hex = "0123456789abcdef".toCharArray();
        char[] out = new char[hash.length * 2];
        for (int i = 0; i < hash.length; i++) {
            int value = hash[i] & 0xFF;
            out[i * 2] = hex[value >>> 4];
            out[i * 2 + 1] = hex[value & 0x0F];
        }
        return new String(out);
    }

    private static final class RecordingDelegate extends OutputStream {
        private final ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        private final AtomicInteger writeCalls = new AtomicInteger();
        private final AtomicInteger flushCount = new AtomicInteger();
        private final AtomicInteger closeCount = new AtomicInteger();

        private Exception writeFailure;
        private Exception flushFailure;
        private Exception closeFailure;

        RecordingDelegate failWriteWith(Exception failure) {
            this.writeFailure = failure;
            return this;
        }

        RecordingDelegate failFlushWith(Exception failure) {
            this.flushFailure = failure;
            return this;
        }

        RecordingDelegate failCloseWith(Exception failure) {
            this.closeFailure = failure;
            return this;
        }

        int writeCalls() {
            return writeCalls.get();
        }

        int flushCount() {
            return flushCount.get();
        }

        int closeCount() {
            return closeCount.get();
        }

        byte[] toByteArray() {
            return buffer.toByteArray();
        }

        @Override
        public void write(int b) throws IOException {
            write(new byte[] {(byte) b}, 0, 1);
        }

        @Override
        public void write(byte[] b, int off, int len) throws IOException {
            writeCalls.incrementAndGet();
            if (writeFailure != null) {
                rethrow(writeFailure);
            }
            buffer.write(b, off, len);
        }

        @Override
        public void flush() throws IOException {
            flushCount.incrementAndGet();
            if (flushFailure != null) {
                rethrow(flushFailure);
            }
        }

        @Override
        public void close() throws IOException {
            closeCount.incrementAndGet();
            if (closeFailure != null) {
                rethrow(closeFailure);
            }
        }

        private static void rethrow(Exception error) throws IOException {
            if (error instanceof IOException) {
                throw (IOException) error;
            }
            if (error instanceof RuntimeException) {
                throw (RuntimeException) error;
            }
            throw new IOException(error);
        }
    }

    private static final class CountingSinkDelegate extends OutputStream {
        private long bytesReceived;
        private int closeCount;

        long bytesReceived() {
            return bytesReceived;
        }

        int closeCount() {
            return closeCount;
        }

        @Override
        public void write(int b) {
            bytesReceived++;
        }

        @Override
        public void write(byte[] b, int off, int len) {
            bytesReceived += len;
        }

        @Override
        public void close() {
            closeCount++;
        }
    }
}
