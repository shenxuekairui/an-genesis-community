package org.angenesis.eln.picker;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.SocketTimeoutException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.angenesis.eln.intake.IntakeSink;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class PickerStreamImporterTest {
    private static final String EMPTY_SHA256 =
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    private PickerStreamImporter importer;
    private FakeIntakeSink sink;
    private FakeUriSourceResolver resolver;

    @Before
    public void setUp() {
        importer = new PickerStreamImporter();
        sink = new FakeIntakeSink();
        resolver = new FakeUriSourceResolver();
    }

    @After
    public void verifyNoResourceLeaks() {
        sink.assertAllClosed();
        resolver.assertAllStreamsClosed();
    }

    // --- 1. Same-name different-content files in exact order ---

    @Test
    public void sameNameDifferentContent_committedInExactOrderWithOriginalBytesAndSha256() {
        byte[] firstBytes = new byte[300];
        for (int i = 0; i < firstBytes.length; i++) {
            firstBytes[i] = (byte) (i & 0xFF); // includes every byte 0x00..0xFF
        }
        byte[] secondBytes = new byte[277];
        for (int i = 0; i < secondBytes.length; i++) {
            secondBytes[i] = (byte) ((255 - i) & 0xFF);
        }

        resolver.register("h0", FakeUriSource.content("page.jpg", "image/jpeg", firstBytes));
        resolver.register("h1", FakeUriSource.content("page.jpg", "image/jpeg", secondBytes));

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("h0", "h1"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.SUCCEEDED, batch.status());
        assertEquals(2, batch.committedCount());
        assertEquals(0, batch.failedCount());
        assertEquals(0, batch.cancelledCount());
        assertEquals(firstBytes.length + secondBytes.length, batch.totalCommittedBytes());
        assertFalse(batch.hasOverPromptThreshold());
        assertEquals(2, batch.committedReceipts().size());

        PickerItemResult item0 = batch.items().get(0);
        PickerItemResult item1 = batch.items().get(1);
        assertTrue(item0.committed());
        assertTrue(item1.committed());
        assertEquals(0, item0.selectionIndex());
        assertEquals(1, item1.selectionIndex());
        assertEquals(0, item0.slotPosition());
        assertEquals(1, item1.slotPosition());
        assertEquals("page.jpg", item0.displayName());
        assertEquals("page.jpg", item1.displayName());
        assertEquals("page.jpg", item0.receipt().name());
        assertEquals("page.jpg", item1.receipt().name());
        assertEquals(sha256Hex(firstBytes), item0.receipt().sha256());
        assertEquals(sha256Hex(secondBytes), item1.receipt().sha256());

        assertEquals(2, sink.slots().size());
        assertArrayEquals(firstBytes, sink.slotAt(0).writtenBytes());
        assertArrayEquals(secondBytes, sink.slotAt(1).writtenBytes());
        assertEquals(
                List.of(
                        "begin:0", "openOutput:0", "write:0", "outClose:0", "commit:0", "slotClose:0",
                        "begin:1", "openOutput:1", "write:1", "outClose:1", "commit:1", "slotClose:1"),
                sink.events());
    }

    // --- 2. Zero-byte file & exact prompt / hard limits ---

    @Test
    public void zeroByteFile_succeedsWithEmptySha256() {
        resolver.register("declaredZero", FakeUriSource.content("empty.txt", "text/plain", new byte[0]));
        resolver.register(
                "unknownZero",
                FakeUriSource.content("empty2.txt", "text/plain", new byte[0])
                        .withDeclaredBytes(UriSourceMetadata.UNKNOWN_BYTES));

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("declaredZero", "unknownZero"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.SUCCEEDED, batch.status());
        assertEquals(2, batch.committedCount());
        assertEquals(0L, batch.totalCommittedBytes());
        for (int i = 0; i < 2; i++) {
            PickerItemResult item = batch.items().get(i);
            assertTrue(item.committed());
            assertFalse(item.overPromptThreshold());
            assertEquals(0L, item.receipt().bytes());
            assertEquals(EMPTY_SHA256, item.receipt().sha256());
            assertArrayEquals(new byte[0], sink.slotAt(i).writtenBytes());
        }
    }

    @Test
    public void exactPromptAndHardLimits_behaveAccuratelyWhenAllowedAndBlocked() {
        byte[] exactPrompt = patternBytes(1024, 1);
        byte[] overPromptByOne = patternBytes(1025, 2);
        byte[] exactMax = patternBytes(4096, 3);

        resolver.register("exactPrompt", FakeUriSource.content("p.bin", "application/octet-stream", exactPrompt));
        resolver.register("overPrompt", FakeUriSource.content("p1.bin", "application/octet-stream", overPromptByOne));
        resolver.register("exactMax", FakeUriSource.content("max.bin", "application/octet-stream", exactMax));

        // When allowOverPromptThreshold = true, all three commit; only > promptBytes is flagged.
        var allowConfig = new PickerImportConfig(1024L, 4096L, 10, 0L, 1024, true);
        PickerImportBatchResult allowed =
                importer.importBatch(
                        List.of("exactPrompt", "overPrompt", "exactMax"),
                        resolver,
                        sink,
                        allowConfig,
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.SUCCEEDED, allowed.status());
        assertEquals(3, allowed.committedCount());
        assertTrue(allowed.hasOverPromptThreshold());
        assertFalse(allowed.items().get(0).overPromptThreshold());
        assertTrue(allowed.items().get(1).overPromptThreshold());
        assertTrue(allowed.items().get(2).overPromptThreshold());
        assertEquals(sha256Hex(exactMax), allowed.items().get(2).receipt().sha256());
        assertArrayEquals(exactMax, sink.slotAt(2).writtenBytes());

        // Fresh sink for blocked over-prompt check (both pre-flight and unknown-size streaming).
        sink.assertAllClosed();
        sink = new FakeIntakeSink();
        FakeUriSource declaredOver =
                FakeUriSource.content("declared_over.bin", "application/octet-stream", overPromptByOne);
        FakeUriSource unknownOver =
                FakeUriSource.content("unknown_over.bin", "application/octet-stream", overPromptByOne)
                        .withDeclaredBytes(UriSourceMetadata.UNKNOWN_BYTES);
        resolver.register("declaredOver", declaredOver);
        resolver.register("unknownOver", unknownOver);

        var blockConfig = new PickerImportConfig(1024L, 4096L, 10, 0L, 1024, false);
        PickerImportBatchResult blocked =
                importer.importBatch(
                        List.of("exactPrompt", "declaredOver", "unknownOver"),
                        resolver,
                        sink,
                        blockConfig,
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, blocked.status());
        assertEquals(1, blocked.committedCount());
        assertEquals(2, blocked.failedCount());
        assertTrue(blocked.hasOverPromptThreshold());

        // Exact promptBytes succeeds
        assertTrue(blocked.items().get(0).committed());
        assertFalse(blocked.items().get(0).overPromptThreshold());
        assertEquals(0, blocked.items().get(0).slotPosition());

        // Declared promptBytes + 1 blocked pre-flight without opening stream or sink
        PickerItemResult preflightBlocked = blocked.items().get(1);
        assertFalse(preflightBlocked.committed());
        assertEquals(PickerErrorCode.OVER_PROMPT_THRESHOLD, preflightBlocked.errorCode());
        assertTrue(preflightBlocked.overPromptThreshold());
        assertEquals(-1, preflightBlocked.slotPosition());
        assertEquals(0, declaredOver.openInputStreamCalls());

        // Unknown-size promptBytes + 1 blocked mid-stream without committing slot
        PickerItemResult streamBlocked = blocked.items().get(2);
        assertFalse(streamBlocked.committed());
        assertEquals(PickerErrorCode.OVER_PROMPT_THRESHOLD, streamBlocked.errorCode());
        assertTrue(streamBlocked.overPromptThreshold());
        assertEquals(1, streamBlocked.slotPosition());
        assertFalse(sink.slotAt(1).committed());
    }

    // --- 3. No permission & unsupported scheme ---

    @Test
    public void noPermissionAndUnsupportedSchemes_skipSinkAndSubsequentValidStartsAtSlotZero() {
        FakeUriSource deniedMeta =
                FakeUriSource.content("denied.jpg", "image/jpeg", patternBytes(16, 1))
                        .withInspectMetadataError(new SecurityException("Permission denial"));
        FakeUriSource fileScheme =
                FakeUriSource.withScheme("file", "local.jpg", "image/jpeg", patternBytes(16, 2));
        FakeUriSource httpScheme =
                FakeUriSource.withScheme("http", "remote.jpg", "image/jpeg", patternBytes(16, 3));
        byte[] validBytes = patternBytes(64, 4);
        FakeUriSource valid = FakeUriSource.content("valid.png", "image/png", validBytes);

        resolver.register("denied", deniedMeta);
        resolver.register("file", fileScheme);
        resolver.register("http", httpScheme);
        resolver.register("valid", valid);

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("denied", "file", "http", "valid"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(1, batch.committedCount());
        assertEquals(3, batch.failedCount());
        assertEquals(0, batch.cancelledCount());

        // SecurityException on inspectMetadata -> PERMISSION_DENIED, no openInputStream or sink.begin
        assertEquals(PickerErrorCode.PERMISSION_DENIED, batch.items().get(0).errorCode());
        assertEquals(-1, batch.items().get(0).slotPosition());
        assertEquals(0, deniedMeta.openInputStreamCalls());

        // file:// and http:// -> UNSUPPORTED_URI_SCHEME, no inspectMetadata/openInputStream/sink.begin
        assertEquals(PickerErrorCode.UNSUPPORTED_URI_SCHEME, batch.items().get(1).errorCode());
        assertEquals(-1, batch.items().get(1).slotPosition());
        assertEquals(0, fileScheme.inspectMetadataCalls());
        assertEquals(0, fileScheme.openInputStreamCalls());

        assertEquals(PickerErrorCode.UNSUPPORTED_URI_SCHEME, batch.items().get(2).errorCode());
        assertEquals(-1, batch.items().get(2).slotPosition());
        assertEquals(0, httpScheme.inspectMetadataCalls());
        assertEquals(0, httpScheme.openInputStreamCalls());

        // Subsequent valid item STILL begins at slotPosition == 0!
        PickerItemResult ok = batch.items().get(3);
        assertTrue(ok.committed());
        assertEquals(3, ok.selectionIndex());
        assertEquals(0, ok.slotPosition());
        assertEquals(1, sink.slots().size());
        assertArrayEquals(validBytes, sink.slotAt(0).writtenBytes());
    }

    // --- 4. Revoked URI mid-batch & mid-stream ---

    @Test
    public void revokedUriMidBatchAndMidStream_isolatesFailuresAndAdvancesMonotonicSlots() {
        byte[] firstBytes = patternBytes(120, 10);
        byte[] revokedMidPayload = patternBytes(200, 11);
        byte[] lastBytes = patternBytes(90, 12);

        FakeUriSource item0 = FakeUriSource.content("first.jpg", "image/jpeg", firstBytes);
        FakeUriSource revokedOnOpen =
                FakeUriSource.content("revoked_open.jpg", "image/jpeg", patternBytes(50, 13))
                        .withOpenInputError(new SecurityException("URI grant revoked"));
        FakeUriSource revokedMidStream =
                FakeUriSource.content("revoked_mid.jpg", "image/jpeg", revokedMidPayload)
                        .withMaxChunkSize(40)
                        .withReadErrorAfterBytes(80, new SecurityException("Grant expired mid-read"));
        FakeUriSource item3 = FakeUriSource.content("last.jpg", "image/jpeg", lastBytes);

        resolver.register("i0", item0);
        resolver.register("i1", revokedOnOpen);
        resolver.register("i2", revokedMidStream);
        resolver.register("i3", item3);

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("i0", "i1", "i2", "i3"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(2, batch.committedCount());
        assertEquals(2, batch.failedCount());
        assertEquals(firstBytes.length + lastBytes.length, batch.totalCommittedBytes());

        // Item 0 committed at slot 0
        assertTrue(batch.items().get(0).committed());
        assertEquals(0, batch.items().get(0).slotPosition());

        // Item 1 failed on openInputStream -> URI_REVOKED, no slot begun
        assertFalse(batch.items().get(1).committed());
        assertEquals(PickerErrorCode.URI_REVOKED, batch.items().get(1).errorCode());
        assertEquals(-1, batch.items().get(1).slotPosition());

        // Item 2 failed mid-stream -> URI_REVOKED, slot 1 opened and closed without commit
        assertFalse(batch.items().get(2).committed());
        assertEquals(PickerErrorCode.URI_REVOKED, batch.items().get(2).errorCode());
        assertEquals(1, batch.items().get(2).slotPosition());
        assertEquals(80L, batch.items().get(2).bytesObserved());
        assertFalse(sink.slotAt(1).committed());
        assertTrue(sink.slotAt(1).slotClosed());
        assertTrue(sink.slotAt(1).outputClosed());

        // Item 3 gets next monotonic slot 2 and commits cleanly
        assertTrue(batch.items().get(3).committed());
        assertEquals(2, batch.items().get(3).slotPosition());
        assertArrayEquals(lastBytes, sink.slotAt(2).writtenBytes());
    }

    // --- 5. Truncated stream & read IOException ---

    @Test
    public void truncatedStreamEofAndReadIoException_neverCommitAndCloseResources() {
        FakeUriSource truncatedShort =
                FakeUriSource.content("short.bin", "application/octet-stream", patternBytes(60, 1))
                        .withDeclaredBytes(100L);
        FakeUriSource eofMidRead =
                FakeUriSource.content("eof.bin", "application/octet-stream", patternBytes(100, 2))
                        .withMaxChunkSize(20)
                        .withReadErrorAfterBytes(40, new EOFException("Unexpected EOF"));
        FakeUriSource ioErrorMidRead =
                FakeUriSource.content("ioerr.bin", "application/octet-stream", patternBytes(100, 3))
                        .withMaxChunkSize(25)
                        .withReadErrorAfterBytes(25, new IOException("Binder transport died"));

        resolver.register("short", truncatedShort);
        resolver.register("eof", eofMidRead);
        resolver.register("ioerr", ioErrorMidRead);

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("short", "eof", "ioerr"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.FAILED, batch.status());
        assertEquals(0, batch.committedCount());
        assertEquals(3, batch.failedCount());
        assertEquals(0L, batch.totalCommittedBytes());

        assertEquals(PickerErrorCode.STREAM_TRUNCATED, batch.items().get(0).errorCode());
        assertEquals(60L, batch.items().get(0).bytesObserved());
        assertFalse(sink.slotAt(0).committed());

        assertEquals(PickerErrorCode.STREAM_TRUNCATED, batch.items().get(1).errorCode());
        assertEquals(40L, batch.items().get(1).bytesObserved());
        assertFalse(sink.slotAt(1).committed());

        assertEquals(PickerErrorCode.READ_FAILED, batch.items().get(2).errorCode());
        assertEquals(25L, batch.items().get(2).bytesObserved());
        assertFalse(sink.slotAt(2).committed());
    }

    // --- 6. Cancel & empty selection ---

    @Test
    public void emptyAndPreCancelled_makeZeroSinkCalls() {
        PickerImportBatchResult empty =
                importer.importBatch(
                        Collections.emptyList(),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());
        assertEquals(PickerBatchStatus.EMPTY, empty.status());
        assertTrue(empty.items().isEmpty());
        assertEquals(0, sink.slots().size());

        PickerImportBatchResult nullList =
                importer.importBatch(
                        null, resolver, sink, PickerImportConfig.defaults(), PickerCancellation.none());
        assertEquals(PickerBatchStatus.EMPTY, nullList.status());

        FakeUriSource item = FakeUriSource.content("a.jpg", "image/jpeg", patternBytes(50, 1));
        resolver.register("a", item);
        AtomicBoolean cancelled = new AtomicBoolean(true);

        PickerImportBatchResult preCancelled =
                importer.importBatch(
                        List.of("a"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.fromFlag(cancelled));

        assertEquals(PickerBatchStatus.CANCELLED, preCancelled.status());
        assertEquals(0, preCancelled.committedCount());
        assertEquals(0, preCancelled.failedCount());
        assertEquals(1, preCancelled.cancelledCount());
        assertEquals(PickerErrorCode.CANCELLED, preCancelled.items().get(0).errorCode());
        assertEquals(-1, preCancelled.items().get(0).slotPosition());
        assertEquals(0, item.inspectMetadataCalls());
        assertEquals(0, item.openInputStreamCalls());
        assertEquals(0, sink.slots().size());
    }

    @Test
    public void midStreamCancel_closesUncommittedSlotAndCancelsRemainingItems() {
        AtomicBoolean cancelled = new AtomicBoolean(false);
        byte[] firstBytes = patternBytes(64, 1);

        FakeUriSource first = FakeUriSource.content("first.jpg", "image/jpeg", firstBytes);
        FakeUriSource second =
                FakeUriSource.content("second.jpg", "image/jpeg", patternBytes(300, 2))
                        .withMaxChunkSize(50)
                        .withOnReadHookAfterBytes(50, () -> cancelled.set(true));
        FakeUriSource third = FakeUriSource.content("third.jpg", "image/jpeg", patternBytes(64, 3));

        resolver.register("f0", first);
        resolver.register("f1", second);
        resolver.register("f2", third);

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("f0", "f1", "f2"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.fromFlag(cancelled));

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(1, batch.committedCount());
        assertEquals(0, batch.failedCount());
        assertEquals(2, batch.cancelledCount());

        assertTrue(batch.items().get(0).committed());
        assertEquals(0, batch.items().get(0).slotPosition());

        assertEquals(PickerErrorCode.CANCELLED, batch.items().get(1).errorCode());
        assertEquals(1, batch.items().get(1).slotPosition());
        assertFalse(sink.slotAt(1).committed());

        assertEquals(PickerErrorCode.CANCELLED, batch.items().get(2).errorCode());
        assertEquals(-1, batch.items().get(2).slotPosition());
        assertEquals(0, third.inspectMetadataCalls());
        assertEquals(0, third.openInputStreamCalls());
        assertEquals(2, sink.slots().size());
    }

    @Test
    public void cancelRightAfterOutputCloseBeforeCommit_neverCommits() {
        AtomicBoolean cancelled = new AtomicBoolean(false);
        resolver.register("a", FakeUriSource.content("a.jpg", "image/jpeg", patternBytes(128, 7)));
        sink.onOutputClose(0, () -> cancelled.set(true));

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("a"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.fromFlag(cancelled));

        assertEquals(PickerBatchStatus.CANCELLED, batch.status());
        assertEquals(0, batch.committedCount());
        assertEquals(1, batch.cancelledCount());
        assertEquals(PickerErrorCode.CANCELLED, batch.items().get(0).errorCode());
        assertEquals(128L, batch.items().get(0).bytesObserved());
        assertTrue(sink.slotAt(0).outputClosed());
        assertFalse(sink.slotAt(0).committed());
        assertTrue(sink.slotAt(0).slotClosed());
    }

    @Test
    public void threadInterrupt_cancelsWithoutClearingInterruptFlag() {
        FakeUriSource midInterrupt =
                FakeUriSource.content("int.bin", "application/octet-stream", patternBytes(200, 9))
                        .withMaxChunkSize(40)
                        .withOnReadHookAfterBytes(40, () -> Thread.currentThread().interrupt());
        FakeUriSource second = FakeUriSource.content("after.bin", "application/octet-stream", patternBytes(32, 8));
        resolver.register("i0", midInterrupt);
        resolver.register("i1", second);

        try {
            PickerImportBatchResult batch =
                    importer.importBatch(
                            List.of("i0", "i1"),
                            resolver,
                            sink,
                            PickerImportConfig.defaults(),
                            PickerCancellation.none());

            assertTrue(
                    "Thread interrupt flag must remain preserved",
                    Thread.currentThread().isInterrupted());
            assertEquals(PickerBatchStatus.CANCELLED, batch.status());
            assertEquals(0, batch.committedCount());
            assertEquals(2, batch.cancelledCount());
            assertFalse(sink.slotAt(0).committed());
            assertEquals(0, second.inspectMetadataCalls());
        } finally {
            Thread.interrupted(); // clear interrupt flag for subsequent tests
        }
    }

    // --- 7. Over-limit (pre-flight & unknown/lying mid-stream), maxItems, maxBatchBytes ---

    @Test
    public void overMaxFileBytes_preflightAndUnknownAndLyingMidStream_neverCommit() {
        var config = new PickerImportConfig(512L, 1024L, 10, 0L, 1024, true);

        FakeUriSource declaredTooBig =
                FakeUriSource.content("big.bin", "application/octet-stream", patternBytes(2000, 1))
                        .withDeclaredBytes(2000L);
        FakeUriSource unknownTooBig =
                FakeUriSource.content("unknown_big.bin", "application/octet-stream", patternBytes(1500, 2))
                        .withDeclaredBytes(UriSourceMetadata.UNKNOWN_BYTES)
                        .withMaxChunkSize(400);
        FakeUriSource lyingTooBig =
                FakeUriSource.content("lying_big.bin", "application/octet-stream", patternBytes(1400, 3))
                        .withDeclaredBytes(500L)
                        .withMaxChunkSize(400);

        resolver.register("d", declaredTooBig);
        resolver.register("u", unknownTooBig);
        resolver.register("l", lyingTooBig);

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("d", "u", "l"), resolver, sink, config, PickerCancellation.none());

        assertEquals(PickerBatchStatus.FAILED, batch.status());
        assertEquals(0, batch.committedCount());
        assertEquals(3, batch.failedCount());

        // Pre-flight rejection: 0 bytes read, no openInputStream, no slot begun
        PickerItemResult preflight = batch.items().get(0);
        assertEquals(PickerErrorCode.FILE_TOO_LARGE, preflight.errorCode());
        assertEquals(-1, preflight.slotPosition());
        assertEquals(2000L, preflight.bytesObserved());
        assertEquals(0, declaredTooBig.openInputStreamCalls());
        assertEquals(0L, declaredTooBig.bytesReadFromStream());

        // Unknown-size mid-stream overflow: aborts on 3rd chunk (800 + 400 > 1024) without writing it
        PickerItemResult unknownRes = batch.items().get(1);
        assertEquals(PickerErrorCode.FILE_TOO_LARGE, unknownRes.errorCode());
        assertEquals(0, unknownRes.slotPosition());
        assertEquals(1200L, unknownRes.bytesObserved());
        assertEquals(800, sink.slotAt(0).writtenBytes().length);
        assertFalse(sink.slotAt(0).committed());

        // Lying declaredBytes mid-stream overflow: aborts on overflow chunk without committing
        PickerItemResult lyingRes = batch.items().get(2);
        assertEquals(PickerErrorCode.FILE_TOO_LARGE, lyingRes.errorCode());
        assertEquals(1, lyingRes.slotPosition());
        assertEquals(1200L, lyingRes.bytesObserved());
        assertEquals(800, sink.slotAt(1).writtenBytes().length);
        assertFalse(sink.slotAt(1).committed());
    }

    @Test
    public void maxItemsAndMaxBatchBytes_enforcePreflightAndStreamingBounds() {
        // Test maxItems = 2 with 4 items
        var maxItemsConfig = new PickerImportConfig(1024L, 4096L, 2, 0L, 1024, true);
        FakeUriSource s0 = FakeUriSource.content("0.bin", "application/octet-stream", patternBytes(32, 0));
        FakeUriSource s1 = FakeUriSource.content("1.bin", "application/octet-stream", patternBytes(32, 1));
        FakeUriSource s2 = FakeUriSource.content("2.bin", "application/octet-stream", patternBytes(32, 2));
        FakeUriSource s3 = FakeUriSource.content("3.bin", "application/octet-stream", patternBytes(32, 3));
        resolver.register("s0", s0);
        resolver.register("s1", s1);
        resolver.register("s2", s2);
        resolver.register("s3", s3);

        PickerImportBatchResult itemLimited =
                importer.importBatch(
                        List.of("s0", "s1", "s2", "s3"),
                        resolver,
                        sink,
                        maxItemsConfig,
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, itemLimited.status());
        assertEquals(2, itemLimited.committedCount());
        assertEquals(2, itemLimited.failedCount());
        assertEquals(PickerErrorCode.MAX_ITEMS_EXCEEDED, itemLimited.items().get(2).errorCode());
        assertEquals(-1, itemLimited.items().get(2).slotPosition());
        assertEquals(PickerErrorCode.MAX_ITEMS_EXCEEDED, itemLimited.items().get(3).errorCode());
        assertEquals(0, s2.inspectMetadataCalls());
        assertEquals(0, s3.inspectMetadataCalls());

        // Test maxBatchBytes = 2000 across pre-flight, streaming overflow, and exact remaining fit
        sink.assertAllClosed();
        sink = new FakeIntakeSink();
        var batchBytesConfig = new PickerImportConfig(2000L, 2000L, 10, 2000L, 1024, true);

        FakeUriSource b0 = FakeUriSource.content("b0.bin", "application/octet-stream", patternBytes(1200, 10));
        FakeUriSource b1Preflight =
                FakeUriSource.content("b1.bin", "application/octet-stream", patternBytes(900, 11));
        FakeUriSource b2StreamOverflow =
                FakeUriSource.content("b2.bin", "application/octet-stream", patternBytes(900, 12))
                        .withDeclaredBytes(UriSourceMetadata.UNKNOWN_BYTES)
                        .withMaxChunkSize(300);
        FakeUriSource b3ExactRemaining =
                FakeUriSource.content("b3.bin", "application/octet-stream", patternBytes(800, 13));

        resolver.register("b0", b0);
        resolver.register("b1", b1Preflight);
        resolver.register("b2", b2StreamOverflow);
        resolver.register("b3", b3ExactRemaining);

        PickerImportBatchResult batchLimited =
                importer.importBatch(
                        List.of("b0", "b1", "b2", "b3"),
                        resolver,
                        sink,
                        batchBytesConfig,
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batchLimited.status());
        assertEquals(2, batchLimited.committedCount());
        assertEquals(2, batchLimited.failedCount());
        assertEquals(2000L, batchLimited.totalCommittedBytes());

        assertTrue(batchLimited.items().get(0).committed());
        assertEquals(0, batchLimited.items().get(0).slotPosition());

        assertEquals(PickerErrorCode.BATCH_BYTES_EXCEEDED, batchLimited.items().get(1).errorCode());
        assertEquals(-1, batchLimited.items().get(1).slotPosition());
        assertEquals(0, b1Preflight.openInputStreamCalls());

        assertEquals(PickerErrorCode.BATCH_BYTES_EXCEEDED, batchLimited.items().get(2).errorCode());
        assertEquals(1, batchLimited.items().get(2).slotPosition());
        assertFalse(sink.slotAt(1).committed());

        assertTrue(batchLimited.items().get(3).committed());
        assertEquals(2, batchLimited.items().get(3).slotPosition());
    }

    // --- 8. Sink disk-full (ENOSPC / EDQUOT), write/close/commit failures, receipt mismatch ---

    @Test
    public void sinkStorageFullAtBeginWriteCloseCommit_mapsToStorageFullAndPreservesPriorCommits() {
        byte[] okBytes = patternBytes(100, 1);
        resolver.register("ok", FakeUriSource.content("ok.jpg", "image/jpeg", okBytes));
        resolver.register("fBegin", FakeUriSource.content("b.jpg", "image/jpeg", patternBytes(100, 2)));
        resolver.register(
                "fWrite",
                FakeUriSource.content("w.jpg", "image/jpeg", patternBytes(200, 3)).withMaxChunkSize(50));
        resolver.register("fClose", FakeUriSource.content("c.jpg", "image/jpeg", patternBytes(100, 4)));
        resolver.register("fCommit", FakeUriSource.content("m.jpg", "image/jpeg", patternBytes(100, 5)));

        // Slot 0 commits normally.
        // Slot 1 fails on begin with ENOSPC.
        sink.failBegin(1, new IOException("ENOSPC: No space left on device"));
        // Slot 2 fails on write with wrapped EDQUOT cause.
        sink.failWriteAfterBytes(
                2, 50, new IOException("write failed", new IOException("EDQUOT: Disk quota exceeded")));
        // Slot 3 fails on output.close() with ENOSPC.
        sink.failOutputClose(3, new IOException("flush failed: No space left on device"));
        // Slot 4 fails on commit() with ENOSPC.
        sink.failCommit(4, new IOException("ENOSPC during atomic rename"));

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("ok", "fBegin", "fWrite", "fClose", "fCommit"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(1, batch.committedCount());
        assertEquals(4, batch.failedCount());
        assertEquals(okBytes.length, batch.totalCommittedBytes());

        assertTrue(batch.items().get(0).committed());
        assertEquals(0, batch.items().get(0).slotPosition());
        assertArrayEquals(okBytes, sink.slotAt(0).writtenBytes());

        for (int i = 1; i <= 4; i++) {
            PickerItemResult failed = batch.items().get(i);
            assertFalse("Item " + i + " must not commit", failed.committed());
            assertEquals("Item " + i + " should be STORAGE_FULL", PickerErrorCode.STORAGE_FULL, failed.errorCode());
            assertEquals(i, failed.slotPosition());
            assertNull(failed.receipt());
        }
    }

    @Test
    public void sinkGenericWriteFailureAndReceiptByteMismatch_mapToSinkWriteFailed() {
        resolver.register("writeErr", FakeUriSource.content("a.bin", "application/octet-stream", patternBytes(80, 1)));
        resolver.register("mismatch", FakeUriSource.content("b.bin", "application/octet-stream", patternBytes(500, 2)));
        resolver.register("nullReceipt", FakeUriSource.content("c.bin", "application/octet-stream", patternBytes(60, 3)));

        sink.failWriteAfterBytes(0, 0, new IOException("I/O sink failure"));
        sink.overrideReceiptBytes(1, 499L);
        sink.returnNullReceipt(2);

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("writeErr", "mismatch", "nullReceipt"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.FAILED, batch.status());
        assertEquals(0, batch.committedCount());
        assertEquals(3, batch.failedCount());
        assertEquals(0L, batch.totalCommittedBytes());

        assertEquals(PickerErrorCode.SINK_WRITE_FAILED, batch.items().get(0).errorCode());
        assertEquals(PickerErrorCode.SINK_WRITE_FAILED, batch.items().get(1).errorCode());
        assertEquals(500L, batch.items().get(1).bytesObserved());
        assertNull(batch.items().get(1).receipt());
        assertEquals(PickerErrorCode.SINK_WRITE_FAILED, batch.items().get(2).errorCode());
    }

    @Test
    public void nullHandleResolverSecurityExceptionAndNullSourceOrStream_areIsolatedProperly() {
        resolver.failResolve("secHandle", new SecurityException("Resolver denied"));
        resolver.register(
                "nullStream",
                FakeUriSource.content("empty.jpg", "image/jpeg", new byte[0]).withNullInputStream());
        byte[] okBytes = patternBytes(48, 5);
        resolver.register("ok", FakeUriSource.content("ok.png", "image/png", okBytes));

        List<String> handles = new ArrayList<>();
        handles.add(null);
        handles.add("missingHandle");
        handles.add("secHandle");
        handles.add("nullStream");
        handles.add("ok");

        PickerImportBatchResult batch =
                importer.importBatch(
                        handles,
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(1, batch.committedCount());
        assertEquals(4, batch.failedCount());
        assertEquals(PickerErrorCode.SOURCE_UNAVAILABLE, batch.items().get(0).errorCode());
        assertEquals(PickerErrorCode.SOURCE_UNAVAILABLE, batch.items().get(1).errorCode());
        assertEquals(PickerErrorCode.PERMISSION_DENIED, batch.items().get(2).errorCode());
        assertEquals(PickerErrorCode.SOURCE_UNAVAILABLE, batch.items().get(3).errorCode());
        assertTrue(batch.items().get(4).committed());
        assertEquals(0, batch.items().get(4).slotPosition());
        assertArrayEquals(okBytes, sink.slotAt(0).writtenBytes());
    }

    // --- 9. Multi-chunk streaming & zero raw-URI/path leakage ---

    @Test
    public void multiChunkStreamingOverThreeBufferSizes_preservesExactBytesAndSha256() {
        int bufferSize = 1024;
        byte[] payload = patternBytes(bufferSize * 3 + 377, 42);
        var config = new PickerImportConfig(10_000L, 20_000L, 10, 0L, bufferSize, true);

        resolver.register(
                "multi",
                FakeUriSource.content("spectrum.raw", "application/octet-stream", payload)
                        .withMaxChunkSize(333));

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("multi"), resolver, sink, config, PickerCancellation.none());

        assertEquals(PickerBatchStatus.SUCCEEDED, batch.status());
        assertEquals(1, batch.committedCount());
        PickerItemResult item = batch.items().get(0);
        assertTrue(item.committed());
        assertEquals(payload.length, item.receipt().bytes());
        assertEquals(sha256Hex(payload), item.receipt().sha256());
        assertArrayEquals(payload, sink.slotAt(0).writtenBytes());
    }

    @Test
    public void failureResults_neverLeakRawUriOrLocalFilesystemPaths() {
        String secretUri = "content://secret-authority/document/primary:lab/token=xyz";
        String secretPath = "/data/user/0/org.angenesis.eln/files/private.db";

        var config = new PickerImportConfig(100L, 200L, 11, 50L, 1024, false);

        resolver.register(
                "badScheme",
                FakeUriSource.withScheme("file", secretPath, "application/pdf", patternBytes(10, 1)));
        resolver.register(
                "denied",
                FakeUriSource.content(secretUri, "application/pdf", patternBytes(10, 2))
                        .withInspectMetadataError(new SecurityException("Denied for " + secretUri)));
        resolver.register(
                "revoked",
                FakeUriSource.content(secretUri, "application/pdf", patternBytes(10, 3))
                        .withOpenInputError(
                                new SecurityException("Revoked " + secretUri + " at " + secretPath)));
        resolver.register(
                "missing",
                FakeUriSource.content(secretPath, "application/pdf", patternBytes(10, 4))
                        .withOpenInputError(new FileNotFoundException(secretPath)));
        resolver.register(
                "overPrompt",
                FakeUriSource.content(secretUri, "application/pdf", patternBytes(120, 5)));
        resolver.register(
                "tooBig",
                FakeUriSource.content(secretUri, "application/pdf", patternBytes(300, 6)));
        resolver.register(
                "batchOver",
                FakeUriSource.content(secretUri, "application/pdf", patternBytes(60, 7)));
        resolver.register(
                "truncated",
                FakeUriSource.content(secretUri, "application/pdf", patternBytes(20, 8))
                        .withDeclaredBytes(40L));
        resolver.register(
                "readFail",
                FakeUriSource.content(secretPath, "application/pdf", patternBytes(40, 9))
                        .withReadErrorAfterBytes(10, new IOException("Read failed for " + secretUri)));
        resolver.register(
                "diskFull",
                FakeUriSource.content(secretUri, "application/pdf", patternBytes(40, 10)));
        resolver.register(
                "sinkFail",
                FakeUriSource.content(secretPath, "application/pdf", patternBytes(40, 11)));
        resolver.register(
                "maxItemsOverflow",
                FakeUriSource.content(secretUri, "application/pdf", patternBytes(10, 12)));

        // Slot 0 = truncated, slot 1 = readFail, slot 2 = diskFull, slot 3 = sinkFail
        sink.failWriteAfterBytes(2, 0, new IOException("ENOSPC writing " + secretPath));
        sink.failCommit(3, new IOException("Commit failed for " + secretUri));

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of(
                                "badScheme",
                                "denied",
                                "revoked",
                                "missing",
                                "overPrompt",
                                "tooBig",
                                "batchOver",
                                "truncated",
                                "readFail",
                                "diskFull",
                                "sinkFail",
                                "maxItemsOverflow"),
                        resolver,
                        sink,
                        config,
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.FAILED, batch.status());
        assertEquals(12, batch.items().size());
        assertEquals(PickerErrorCode.UNSUPPORTED_URI_SCHEME, batch.items().get(0).errorCode());
        assertEquals(PickerErrorCode.PERMISSION_DENIED, batch.items().get(1).errorCode());
        assertEquals(PickerErrorCode.URI_REVOKED, batch.items().get(2).errorCode());
        assertEquals(PickerErrorCode.SOURCE_UNAVAILABLE, batch.items().get(3).errorCode());
        assertEquals(PickerErrorCode.OVER_PROMPT_THRESHOLD, batch.items().get(4).errorCode());
        assertEquals(PickerErrorCode.FILE_TOO_LARGE, batch.items().get(5).errorCode());
        assertEquals(PickerErrorCode.BATCH_BYTES_EXCEEDED, batch.items().get(6).errorCode());
        assertEquals(PickerErrorCode.STREAM_TRUNCATED, batch.items().get(7).errorCode());
        assertEquals(PickerErrorCode.READ_FAILED, batch.items().get(8).errorCode());
        assertEquals(PickerErrorCode.STORAGE_FULL, batch.items().get(9).errorCode());
        assertEquals(PickerErrorCode.SINK_WRITE_FAILED, batch.items().get(10).errorCode());
        assertEquals(PickerErrorCode.MAX_ITEMS_EXCEEDED, batch.items().get(11).errorCode());

        for (PickerItemResult item : batch.items()) {
            assertFalse(item.committed());
            assertNotNull(item.errorMessage());
            assertNoErrorMessageLeak(item.errorMessage());
            if (item.displayName() != null) {
                assertNoDisplayNameLeak(item.displayName());
            }
            assertNoRawUriOrPathLeak(item.toString());
        }
        assertNoRawUriOrPathLeak(batch.toString());

        // UriSourceMetadata.toString() must never leak raw provider URI or local filesystem path
        assertNoErrorMessageLeak(new UriSourceMetadata(secretUri, "application/pdf", 10L).toString());
        assertNoErrorMessageLeak(new UriSourceMetadata(secretPath, "application/pdf", 10L).toString());

        // Also check CANCELLED item carries no raw URI or path leakage
        PickerImportBatchResult cancelledBatch =
                importer.importBatch(
                        List.of("diskFull"),
                        resolver,
                        sink,
                        config,
                        PickerCancellation.fromFlag(new AtomicBoolean(true)));
        PickerItemResult cancelledItem = cancelledBatch.items().get(0);
        assertEquals(PickerErrorCode.CANCELLED, cancelledItem.errorCode());
        assertNoErrorMessageLeak(cancelledItem.errorMessage());
        if (cancelledItem.displayName() != null) {
            assertNoDisplayNameLeak(cancelledItem.displayName());
        }
    }

    @Test
    public void configValidation_rejectsInvalidBounds() {
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerImportConfig(-1L, 1024L, 1, 0L, 1024, true));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerImportConfig(0L, 0L, 1, 0L, 1024, true));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerImportConfig(2048L, 1024L, 1, 0L, 1024, true));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerImportConfig(512L, 1024L, 0, 0L, 1024, true));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerImportConfig(512L, 1024L, 1, -1L, 1024, true));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerImportConfig(512L, 1024L, 1, 0L, 512, true));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerImportConfig(512L, 1024L, 1, 0L, 2_000_000, true));
    }

    // --- 10. Adversarial hardening regression tests (P0 / P1 / P2) ---

    @Test
    public void brokenProviderRuntimeExceptions_isolatedPerItemPreservingCommittedReceipts() {
        byte[] firstBytes = patternBytes(128, 21);
        byte[] lastBytes = patternBytes(96, 22);

        resolver.register("ok0", FakeUriSource.content("first.jpg", "image/jpeg", firstBytes));
        resolver.failResolve("badResolve", new IllegalArgumentException("Broken OEM URI resolve"));
        resolver.register(
                "badScheme",
                FakeUriSource.content("scheme.jpg", "image/jpeg", patternBytes(32, 1))
                        .withSchemeError(new IllegalStateException("Malformed URI scheme")));
        resolver.register(
                "badMeta",
                FakeUriSource.content("meta.jpg", "image/jpeg", patternBytes(32, 2))
                        .withInspectMetadataError(
                                new IllegalArgumentException("SQLiteException: no such column _size")));
        resolver.register(
                "badOpen",
                FakeUriSource.content("open.jpg", "image/jpeg", patternBytes(32, 3))
                        .withOpenInputError(new IllegalStateException("Provider binder died")));
        resolver.register(
                "badRead",
                FakeUriSource.content("read.jpg", "image/jpeg", patternBytes(120, 4))
                        .withMaxChunkSize(40)
                        .withReadErrorAfterBytes(
                                40, new IllegalStateException("SQLiteException: cursor window closed")));
        resolver.register("okLast", FakeUriSource.content("last.png", "image/png", lastBytes));

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("ok0", "badResolve", "badScheme", "badMeta", "badOpen", "badRead", "okLast"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(2, batch.committedCount());
        assertEquals(5, batch.failedCount());
        assertEquals(0, batch.cancelledCount());
        assertTrue(batch.hasFailedItems());
        assertFalse(batch.hasCancelledItems());
        assertEquals(firstBytes.length + lastBytes.length, batch.totalCommittedBytes());
        assertEquals(2, batch.committedReceipts().size());

        // Item 0 receipt preserved!
        assertTrue(batch.items().get(0).committed());
        assertEquals(0, batch.items().get(0).slotPosition());
        assertEquals(sha256Hex(firstBytes), batch.items().get(0).receipt().sha256());

        // Broken provider RuntimeExceptions mapped cleanly without aborting batch
        assertEquals(PickerErrorCode.SOURCE_UNAVAILABLE, batch.items().get(1).errorCode());
        assertEquals(PickerErrorCode.SOURCE_UNAVAILABLE, batch.items().get(2).errorCode());
        assertEquals(PickerErrorCode.READ_FAILED, batch.items().get(3).errorCode());
        assertEquals(PickerErrorCode.READ_FAILED, batch.items().get(4).errorCode());
        assertEquals(PickerErrorCode.READ_FAILED, batch.items().get(5).errorCode());
        assertEquals(40L, batch.items().get(5).bytesObserved());
        assertFalse(sink.slotAt(1).committed());

        // Last item still imported and committed cleanly!
        assertTrue(batch.items().get(6).committed());
        assertEquals(2, batch.items().get(6).slotPosition());
        assertEquals(sha256Hex(lastBytes), batch.items().get(6).receipt().sha256());
        assertArrayEquals(firstBytes, sink.slotAt(0).writtenBytes());
        assertArrayEquals(lastBytes, sink.slotAt(2).writtenBytes());
    }

    @Test
    public void sinkSqliteFullAndRuntimeExceptions_mapProperlyAndPreservePriorReceipts() {
        byte[] okBytes = patternBytes(111, 31);
        byte[] tailBytes = patternBytes(77, 32);

        resolver.register("ok0", FakeUriSource.content("ok0.jpg", "image/jpeg", okBytes));
        resolver.register("fullBegin", FakeUriSource.content("fb.jpg", "image/jpeg", patternBytes(64, 1)));
        resolver.register("fullOpen", FakeUriSource.content("fo.jpg", "image/jpeg", patternBytes(64, 2)));
        resolver.register("fullCommit", FakeUriSource.content("fc.jpg", "image/jpeg", patternBytes(64, 3)));
        resolver.register("suppressedFull", FakeUriSource.content("fs.jpg", "image/jpeg", patternBytes(64, 4)));
        resolver.register("sinkSec", FakeUriSource.content("sec.jpg", "image/jpeg", patternBytes(64, 5)));
        resolver.register("sinkOtherRt", FakeUriSource.content("rt.jpg", "image/jpeg", patternBytes(64, 6)));
        resolver.register("okTail", FakeUriSource.content("tail.png", "image/png", tailBytes));

        // Slot 0 commits cleanly.
        // Slot 1: Room/SQLiteFullException-style RuntimeException message on begin
        sink.failBegin(
                1,
                new RuntimeException("database or disk is full (code 13 SQLITE_FULL)"));
        // Slot 2: Class simple name SQLiteFullException (even with null message!) on openOutput
        sink.failOpenOutput(2, new SQLiteFullException(null));
        // Slot 3: "not enough space" RuntimeException on commit
        sink.failCommit(3, new IllegalStateException("Write aborted: Not enough space"));
        // Slot 4: Suppressed storage-full error (with cycle) on write
        IOException outer = new IOException("generic flush error");
        RuntimeException suppressed = new RuntimeException("disk full on /data");
        outer.addSuppressed(suppressed);
        sink.failWriteAfterBytes(4, 0, outer);
        // Slot 5: SecurityException from sink -> SINK_WRITE_FAILED (even if message mentions full)
        sink.failBegin(5, new SecurityException("denied: disk full"));
        // Slot 6: Generic RuntimeException from sink -> SINK_WRITE_FAILED
        sink.failOutputClose(6, new IllegalStateException("internal sink invariant broken"));

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of(
                                "ok0",
                                "fullBegin",
                                "fullOpen",
                                "fullCommit",
                                "suppressedFull",
                                "sinkSec",
                                "sinkOtherRt",
                                "okTail"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(2, batch.committedCount());
        assertEquals(6, batch.failedCount());
        assertEquals(okBytes.length + tailBytes.length, batch.totalCommittedBytes());
        assertEquals(2, batch.committedReceipts().size());

        assertTrue(batch.items().get(0).committed());
        assertEquals(PickerErrorCode.STORAGE_FULL, batch.items().get(1).errorCode());
        assertEquals(PickerErrorCode.STORAGE_FULL, batch.items().get(2).errorCode());
        assertEquals(PickerErrorCode.STORAGE_FULL, batch.items().get(3).errorCode());
        assertEquals(PickerErrorCode.STORAGE_FULL, batch.items().get(4).errorCode());
        assertEquals(PickerErrorCode.SINK_WRITE_FAILED, batch.items().get(5).errorCode());
        assertEquals(PickerErrorCode.SINK_WRITE_FAILED, batch.items().get(6).errorCode());
        assertTrue(batch.items().get(7).committed());

        // Verify isStorageFull handles cyclic suppressed/cause graphs without infinite loop
        RuntimeException a = new RuntimeException("cycle a");
        RuntimeException b = new RuntimeException("cycle b", a);
        a.addSuppressed(b);
        assertFalse(PickerStreamImporter.isStorageFull(a));
        assertTrue(PickerStreamImporter.isStorageFull(new SQLiteFullException(null)));
        assertTrue(
                PickerStreamImporter.isStorageFull(
                        new RuntimeException("database or disk is full (code 13 SQLITE_FULL)")));
    }

    @Test
    public void sinkReqN03FixedErrorCodes_mapToStorageFullAndFileTooLargeWithoutLeaks() {
        String secretUri = "content://secret-authority/document/primary:lab/token=xyz";
        String secretPath = "/data/user/0/org.angenesis.eln/files/private.db";
        byte[] okBytes = patternBytes(104, 61);
        byte[] tailBytes = patternBytes(72, 62);

        resolver.register("ok0", FakeUriSource.content("ok0.jpg", "image/jpeg", okBytes));
        resolver.register("sfBegin", FakeUriSource.content(secretUri, "image/jpeg", patternBytes(80, 1)));
        resolver.register(
                "sfWrite",
                FakeUriSource.content(secretPath, "image/jpeg", patternBytes(160, 2)).withMaxChunkSize(40));
        resolver.register("ftlBegin", FakeUriSource.content(secretUri, "image/jpeg", patternBytes(80, 3)));
        resolver.register("ftlOpen", FakeUriSource.content(secretPath, "image/jpeg", patternBytes(80, 4)));
        resolver.register(
                "ftlWrite",
                FakeUriSource.content(secretUri, "image/jpeg", patternBytes(150, 5)).withMaxChunkSize(50));
        resolver.register("ftlClose", FakeUriSource.content(secretPath, "image/jpeg", patternBytes(80, 6)));
        resolver.register("ftlCommit", FakeUriSource.content(secretUri, "image/jpeg", patternBytes(80, 7)));
        resolver.register("bothCodes", FakeUriSource.content(secretPath, "image/jpeg", patternBytes(80, 8)));
        resolver.register("okTail", FakeUriSource.content("tail.png", "image/png", tailBytes));

        // Slot 0 commits cleanly before sink failures.
        // Slots 1..2: REQ-N03-01 STORAGE_FULL (direct & wrapped cause with sensitive path)
        sink.failBegin(1, new IOException("STORAGE_FULL"));
        sink.failWriteAfterBytes(
                2,
                40,
                new IOException("write failed at " + secretPath, new IOException("STORAGE_FULL")));
        // Slots 3..7: REQ-N03-01 FILE_TOO_LARGE across begin, openOutput, write, close, commit
        sink.failBegin(3, new IOException("FILE_TOO_LARGE"));
        sink.failOpenOutput(4, new IOException("FILE_TOO_LARGE"));
        sink.failWriteAfterBytes(
                5, 50, new IOException("FILE_TOO_LARGE: " + secretUri));
        sink.failOutputClose(
                6,
                new IOException("flush failed for " + secretPath, new IOException("file_too_large")));
        sink.failCommit(7, new IOException("FILE_TOO_LARGE"));
        // Slot 8: STORAGE_FULL takes precedence over FILE_TOO_LARGE if both appear in chain
        sink.failCommit(8, new IOException("STORAGE_FULL", new IOException("FILE_TOO_LARGE")));
        // Slot 9 commits cleanly after failures.

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of(
                                "ok0",
                                "sfBegin",
                                "sfWrite",
                                "ftlBegin",
                                "ftlOpen",
                                "ftlWrite",
                                "ftlClose",
                                "ftlCommit",
                                "bothCodes",
                                "okTail"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(2, batch.committedCount());
        assertEquals(8, batch.failedCount());
        assertEquals(0, batch.cancelledCount());
        assertEquals(okBytes.length + tailBytes.length, batch.totalCommittedBytes());
        assertEquals(2, batch.committedReceipts().size());

        // Prior and subsequent committed receipts are preserved with exact bytes and SHA-256
        PickerItemResult first = batch.items().get(0);
        assertTrue(first.committed());
        assertEquals(0, first.slotPosition());
        assertEquals(sha256Hex(okBytes), first.receipt().sha256());
        assertArrayEquals(okBytes, sink.slotAt(0).writtenBytes());

        PickerItemResult last = batch.items().get(9);
        assertTrue(last.committed());
        assertEquals(9, last.slotPosition());
        assertEquals(sha256Hex(tailBytes), last.receipt().sha256());
        assertArrayEquals(tailBytes, sink.slotAt(9).writtenBytes());

        // Error classification & slot/stream cleanup assertions
        assertEquals(PickerErrorCode.STORAGE_FULL, batch.items().get(1).errorCode());
        assertEquals(PickerErrorCode.STORAGE_FULL, batch.items().get(2).errorCode());
        assertEquals(40L, batch.items().get(2).bytesObserved());
        assertEquals(PickerErrorCode.FILE_TOO_LARGE, batch.items().get(3).errorCode());
        assertEquals(PickerErrorCode.FILE_TOO_LARGE, batch.items().get(4).errorCode());
        assertEquals(PickerErrorCode.FILE_TOO_LARGE, batch.items().get(5).errorCode());
        assertEquals(50L, batch.items().get(5).bytesObserved());
        assertEquals(PickerErrorCode.FILE_TOO_LARGE, batch.items().get(6).errorCode());
        assertEquals(80L, batch.items().get(6).bytesObserved());
        assertEquals(PickerErrorCode.FILE_TOO_LARGE, batch.items().get(7).errorCode());
        assertEquals(80L, batch.items().get(7).bytesObserved());
        assertEquals(PickerErrorCode.STORAGE_FULL, batch.items().get(8).errorCode());

        for (int i = 1; i <= 8; i++) {
            PickerItemResult failed = batch.items().get(i);
            assertFalse("Item " + i + " must not commit", failed.committed());
            assertEquals(i, failed.slotPosition());
            assertNull(failed.receipt());
            assertNotNull(failed.errorMessage());
            assertNoErrorMessageLeak(failed.errorMessage());
            assertFalse("Must not echo raw STORAGE_FULL", failed.errorMessage().contains("STORAGE_FULL"));
            assertFalse("Must not echo raw FILE_TOO_LARGE", failed.errorMessage().contains("FILE_TOO_LARGE"));
            if (failed.displayName() != null) {
                assertNoDisplayNameLeak(failed.displayName());
            }
        }

        // Every opened failing slot must be closed without committing
        for (int slotPos : new int[] {2, 4, 5, 6, 7, 8}) {
            assertFalse("Slot " + slotPos + " must not commit", sink.slotAt(slotPos).committed());
            assertTrue("Slot " + slotPos + " must be closed", sink.slotAt(slotPos).slotClosed());
        }
        for (int slotPos : new int[] {2, 5, 6, 7, 8}) {
            assertTrue("OutputStream for slot " + slotPos + " must be closed", sink.slotAt(slotPos).outputClosed());
        }

        // Direct checks for bounded traversal on isStorageFull & isFileTooLarge (incl. suppressed & cycles)
        assertFalse(PickerStreamImporter.isFileTooLarge(null));
        assertTrue(PickerStreamImporter.isStorageFull(new IOException("STORAGE_FULL")));
        assertTrue(PickerStreamImporter.isFileTooLarge(new IOException("FILE_TOO_LARGE")));
        IOException suppressedHolder = new IOException("generic sink error");
        suppressedHolder.addSuppressed(new IOException("FILE_TOO_LARGE"));
        assertTrue(PickerStreamImporter.isFileTooLarge(suppressedHolder));
        RuntimeException cycleA = new RuntimeException("cycle a");
        RuntimeException cycleB = new RuntimeException("cycle b", cycleA);
        cycleA.addSuppressed(cycleB);
        assertFalse(PickerStreamImporter.isFileTooLarge(cycleA));
    }

    @Test
    public void incompleteReceiptFields_rejectedAsSinkWriteFailed() {
        byte[] payload = patternBytes(80, 41);
        byte[] validPayload = patternBytes(64, 42);
        String validSha = sha256Hex(payload);

        resolver.register("blankId", FakeUriSource.content("a.bin", "application/octet-stream", payload));
        resolver.register("nbspId", FakeUriSource.content("b.bin", "application/octet-stream", payload));
        resolver.register("blankSha", FakeUriSource.content("c.bin", "application/octet-stream", payload));
        resolver.register("nullSha", FakeUriSource.content("d.bin", "application/octet-stream", payload));
        resolver.register("blankName", FakeUriSource.content("e.bin", "application/octet-stream", payload));
        resolver.register("blankMedia", FakeUriSource.content("f.bin", "application/octet-stream", payload));
        resolver.register("ok", FakeUriSource.content("ok.bin", "application/octet-stream", validPayload));

        sink.overrideReceipt(0, new IntakeSink.Receipt("   ", "a.bin", 80L, validSha, "application/octet-stream"));
        sink.overrideReceipt(1, new IntakeSink.Receipt("\u00A0", "b.bin", 80L, validSha, "application/octet-stream"));
        sink.overrideReceipt(2, new IntakeSink.Receipt("id-2", "c.bin", 80L, "  ", "application/octet-stream"));
        sink.overrideReceipt(3, new IntakeSink.Receipt("id-3", "d.bin", 80L, null, "application/octet-stream"));
        sink.overrideReceipt(4, new IntakeSink.Receipt("id-4", "", 80L, validSha, "application/octet-stream"));
        sink.overrideReceipt(5, new IntakeSink.Receipt("id-5", "f.bin", 80L, validSha, " \t "));

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("blankId", "nbspId", "blankSha", "nullSha", "blankName", "blankMedia", "ok"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(1, batch.committedCount());
        assertEquals(6, batch.failedCount());
        assertEquals(validPayload.length, batch.totalCommittedBytes());
        for (int i = 0; i < 6; i++) {
            PickerItemResult item = batch.items().get(i);
            assertFalse("Incomplete receipt at index " + i + " must be rejected", item.committed());
            assertEquals(PickerErrorCode.SINK_WRITE_FAILED, item.errorCode());
            assertNull(item.receipt());
        }
        assertTrue(batch.items().get(6).committed());
        assertEquals(1, batch.committedReceipts().size());
    }

    @Test
    public void interruptedIoDuringReadAndWrite_latchesCancellationAndPreventsLaterImports() {
        byte[] okBytes = patternBytes(90, 51);
        FakeUriSource item0 = FakeUriSource.content("ok.jpg", "image/jpeg", okBytes);
        FakeUriSource readInterrupted =
                FakeUriSource.content("interrupted_read.jpg", "image/jpeg", patternBytes(200, 52))
                        .withMaxChunkSize(50)
                        .withReadErrorAfterBytes(50, new InterruptedIOException("Operation cancelled"));
        FakeUriSource afterRead = FakeUriSource.content("after_read.jpg", "image/jpeg", patternBytes(60, 53));

        resolver.register("i0", item0);
        resolver.register("i1", readInterrupted);
        resolver.register("i2", afterRead);

        try {
            PickerImportBatchResult readBatch =
                    importer.importBatch(
                            List.of("i0", "i1", "i2"),
                            resolver,
                            sink,
                            PickerImportConfig.defaults(),
                            PickerCancellation.none());

            assertTrue(
                    "InterruptedIOException must re-interrupt current thread",
                    Thread.currentThread().isInterrupted());
            assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, readBatch.status());
            assertEquals(1, readBatch.committedCount());
            assertEquals(0, readBatch.failedCount());
            assertEquals(2, readBatch.cancelledCount());
            assertTrue(readBatch.hasCancelledItems());
            assertFalse(readBatch.hasFailedItems());
            assertEquals(1, readBatch.committedReceipts().size());

            assertTrue(readBatch.items().get(0).committed());
            assertEquals(PickerErrorCode.CANCELLED, readBatch.items().get(1).errorCode());
            assertEquals(50L, readBatch.items().get(1).bytesObserved());
            assertFalse(sink.slotAt(1).committed());
            assertEquals(PickerErrorCode.CANCELLED, readBatch.items().get(2).errorCode());
            assertEquals(-1, readBatch.items().get(2).slotPosition());
            assertEquals(0, afterRead.inspectMetadataCalls());
            assertEquals(0, afterRead.openInputStreamCalls());
        } finally {
            Thread.interrupted();
        }

        // Now test InterruptedIOException during sink write!
        sink.assertAllClosed();
        sink = new FakeIntakeSink();
        FakeUriSource w0 = FakeUriSource.content("w0.jpg", "image/jpeg", okBytes);
        FakeUriSource w1 =
                FakeUriSource.content("w1.jpg", "image/jpeg", patternBytes(160, 54))
                        .withMaxChunkSize(40);
        FakeUriSource w2 = FakeUriSource.content("w2.jpg", "image/jpeg", patternBytes(60, 55));
        resolver.register("w0", w0);
        resolver.register("w1", w1);
        resolver.register("w2", w2);
        sink.failWriteAfterBytes(1, 40, new InterruptedIOException("Write interrupted"));

        try {
            PickerImportBatchResult writeBatch =
                    importer.importBatch(
                            List.of("w0", "w1", "w2"),
                            resolver,
                            sink,
                            PickerImportConfig.defaults(),
                            PickerCancellation.none());

            assertTrue(
                    "Write InterruptedIOException must re-interrupt current thread",
                    Thread.currentThread().isInterrupted());
            assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, writeBatch.status());
            assertEquals(1, writeBatch.committedCount());
            assertEquals(0, writeBatch.failedCount());
            assertEquals(2, writeBatch.cancelledCount());
            assertTrue(writeBatch.items().get(0).committed());
            assertEquals(PickerErrorCode.CANCELLED, writeBatch.items().get(1).errorCode());
            assertEquals(40L, writeBatch.items().get(1).bytesObserved());
            assertFalse(sink.slotAt(1).committed());
            assertEquals(PickerErrorCode.CANCELLED, writeBatch.items().get(2).errorCode());
            assertEquals(0, w2.inspectMetadataCalls());
        } finally {
            Thread.interrupted();
        }

        // Flaky cancellation probe returning true once and then false must stay latched for rest of batch
        sink.assertAllClosed();
        sink = new FakeIntakeSink();
        AtomicBoolean oneShotCancel = new AtomicBoolean(true);
        PickerCancellation flakyCancel = () -> oneShotCancel.getAndSet(false);
        FakeUriSource c0 = FakeUriSource.content("c0.jpg", "image/jpeg", patternBytes(32, 56));
        FakeUriSource c1 = FakeUriSource.content("c1.jpg", "image/jpeg", patternBytes(32, 57));
        resolver.register("c0", c0);
        resolver.register("c1", c1);

        PickerImportBatchResult latchedBatch =
                importer.importBatch(
                        List.of("c0", "c1"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        flakyCancel);

        assertEquals(PickerBatchStatus.CANCELLED, latchedBatch.status());
        assertEquals(0, latchedBatch.committedCount());
        assertEquals(2, latchedBatch.cancelledCount());
        assertEquals(0, c0.inspectMetadataCalls());
        assertEquals(0, c1.inspectMetadataCalls());
    }

    @Test
    public void resultRecordInvariantsAndSaturatingSafeAddLong() {
        var validReceipt =
                new IntakeSink.Receipt("id-0", "a.jpg", 10L, EMPTY_SHA256, "image/jpeg");

        // PickerItemResult cross-field invariants
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerItemResult(0, -2, null, null, false, false, null, PickerErrorCode.READ_FAILED, "err", 0L));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerItemResult(0, -1, null, null, false, false, null, PickerErrorCode.READ_FAILED, "err", -1L));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerItemResult(0, 0, "a.jpg", "image/jpeg", true, false, validReceipt, null, "unexpected error", 10L));

        // PickerImportBatchResult cross-field invariants
        PickerItemResult item = PickerItemResult.succeeded(0, 0, validReceipt, false);
        assertThrows(
                NullPointerException.class,
                () -> new PickerImportBatchResult(
                        PickerBatchStatus.SUCCEEDED,
                        java.util.Arrays.asList(item, null),
                        1,
                        1,
                        0,
                        10L,
                        false));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerImportBatchResult(
                        PickerBatchStatus.SUCCEEDED,
                        Collections.singletonList(item),
                        2,
                        0,
                        0,
                        10L,
                        false));

        // Saturating addition never overflows negative
        assertEquals(Long.MAX_VALUE, PickerStreamImporter.safeAddLong(Long.MAX_VALUE - 10L, 50L));
        assertEquals(Long.MAX_VALUE, PickerStreamImporter.safeAddLong(Long.MAX_VALUE, 1L));
        assertEquals(150L, PickerStreamImporter.safeAddLong(100L, 50L));
    }

    // --- 11. REQ-N07-01 regression tests ---

    @Test
    public void socketTimeoutException_doesNotCancelBatchOrInterruptThreadAndContinuesNextItem() {
        // Exact Codex repro: item 0 (90 B) throws SocketTimeoutException after 50 B, item 1 is valid,
        // PickerCancellation.none(). Must NOT cancel batch, MUST commit item 1, MUST NOT interrupt thread!
        byte[] validBytes = patternBytes(120, 71);
        FakeUriSource timedOutItem =
                FakeUriSource.content("slow.jpg", "image/jpeg", patternBytes(90, 70))
                        .withMaxChunkSize(50)
                        .withReadErrorAfterBytes(50, new SocketTimeoutException("timeout"));
        FakeUriSource validItem = FakeUriSource.content("next.png", "image/png", validBytes);

        resolver.register("t0", timedOutItem);
        resolver.register("t1", validItem);

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("t0", "t1"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertFalse(
                "SocketTimeoutException must NOT set thread interrupt flag",
                Thread.currentThread().isInterrupted());
        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(1, batch.committedCount());
        assertEquals(1, batch.failedCount());
        assertEquals(0, batch.cancelledCount());
        assertEquals(validBytes.length, batch.totalCommittedBytes());

        PickerItemResult item0 = batch.items().get(0);
        assertFalse(item0.committed());
        assertEquals(0, item0.selectionIndex());
        assertEquals(0, item0.slotPosition());
        assertEquals(PickerErrorCode.READ_FAILED, item0.errorCode());
        assertEquals(50L, item0.bytesObserved());
        assertFalse(sink.slotAt(0).committed());
        assertTrue(sink.slotAt(0).outputClosed());
        assertTrue(sink.slotAt(0).slotClosed());

        PickerItemResult item1 = batch.items().get(1);
        assertTrue(item1.committed());
        assertEquals(1, item1.selectionIndex());
        assertEquals(1, item1.slotPosition());
        assertEquals(sha256Hex(validBytes), item1.receipt().sha256());
        assertArrayEquals(validBytes, sink.slotAt(1).writtenBytes());

        // SocketTimeoutException during inspectMetadata, openInputStream, and sink write also isolates per-item
        sink.assertAllClosed();
        sink = new FakeIntakeSink();
        byte[] tailBytes = patternBytes(64, 75);
        resolver.register(
                "metaTimeout",
                FakeUriSource.content("m.jpg", "image/jpeg", patternBytes(32, 72))
                        .withInspectMetadataError(new SocketTimeoutException("metadata timeout")));
        resolver.register(
                "openTimeout",
                FakeUriSource.content("o.jpg", "image/jpeg", patternBytes(32, 73))
                        .withOpenInputError(new SocketTimeoutException("open timeout")));
        resolver.register(
                "sinkTimeout",
                FakeUriSource.content("w.jpg", "image/jpeg", patternBytes(80, 74)).withMaxChunkSize(40));
        resolver.register("tailOk", FakeUriSource.content("tail.png", "image/png", tailBytes));
        sink.failWriteAfterBytes(0, 40, new SocketTimeoutException("sink write timeout"));

        PickerImportBatchResult stageBatch =
                importer.importBatch(
                        List.of("metaTimeout", "openTimeout", "sinkTimeout", "tailOk"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertFalse(Thread.currentThread().isInterrupted());
        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, stageBatch.status());
        assertEquals(1, stageBatch.committedCount());
        assertEquals(3, stageBatch.failedCount());
        assertEquals(0, stageBatch.cancelledCount());
        assertEquals(PickerErrorCode.READ_FAILED, stageBatch.items().get(0).errorCode());
        assertEquals(PickerErrorCode.READ_FAILED, stageBatch.items().get(1).errorCode());
        assertEquals(PickerErrorCode.SINK_WRITE_FAILED, stageBatch.items().get(2).errorCode());
        assertTrue(stageBatch.items().get(3).committed());
        assertArrayEquals(tailBytes, sink.slotAt(1).writtenBytes());

        // When cancellation IS already active, SocketTimeoutException maps to CANCELLED without interrupting thread
        sink.assertAllClosed();
        sink = new FakeIntakeSink();
        AtomicBoolean cancelled = new AtomicBoolean(false);
        FakeUriSource cancelledTimeout =
                FakeUriSource.content("ct.jpg", "image/jpeg", patternBytes(90, 76))
                        .withMaxChunkSize(50)
                        .withOnReadHookAfterBytes(50, () -> cancelled.set(true))
                        .withReadErrorAfterBytes(50, new SocketTimeoutException("timeout after cancel"));
        resolver.register("ct", cancelledTimeout);

        PickerImportBatchResult cancelledBatch =
                importer.importBatch(
                        List.of("ct"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.fromFlag(cancelled));
        assertFalse(Thread.currentThread().isInterrupted());
        assertEquals(PickerBatchStatus.CANCELLED, cancelledBatch.status());
        assertEquals(PickerErrorCode.CANCELLED, cancelledBatch.items().get(0).errorCode());
    }

    @Test
    public void zeroByteReadSpinLoop_abortsBoundedAndContinuesNextItem() {
        AtomicInteger spinReadCalls = new AtomicInteger();
        AtomicBoolean spinClosed = new AtomicBoolean();
        InputStream infiniteZeroStream =
                new InputStream() {
                    @Override
                    public int read() {
                        return 0;
                    }

                    @Override
                    public int read(byte[] b, int off, int len) {
                        spinReadCalls.incrementAndGet();
                        return 0;
                    }

                    @Override
                    public void close() {
                        spinClosed.set(true);
                    }
                };

        // Transient zero-byte reads interspersed with real data reset the consecutive counter and succeed
        byte[] flakyBytes = patternBytes(60, 81);
        AtomicBoolean flakyClosed = new AtomicBoolean();
        InputStream flakyZeroStream =
                new InputStream() {
                    private int offset;
                    private int zeroBurst;

                    @Override
                    public int read() throws IOException {
                        byte[] one = new byte[1];
                        int n = read(one, 0, 1);
                        return n == -1 ? -1 : (one[0] & 0xFF);
                    }

                    @Override
                    public int read(byte[] b, int off, int len) {
                        if (offset >= flakyBytes.length) {
                            return -1;
                        }
                        if (zeroBurst < 5) {
                            zeroBurst++;
                            return 0;
                        }
                        zeroBurst = 0;
                        int n = Math.min(20, Math.min(len, flakyBytes.length - offset));
                        System.arraycopy(flakyBytes, offset, b, off, n);
                        offset += n;
                        return n;
                    }

                    @Override
                    public void close() {
                        flakyClosed.set(true);
                    }
                };

        byte[] okBytes = patternBytes(88, 82);
        resolver.register(
                "spin",
                FakeUriSource.content("spin.bin", "application/octet-stream", new byte[0])
                        .withDeclaredBytes(UriSourceMetadata.UNKNOWN_BYTES)
                        .withCustomInputStream(infiniteZeroStream));
        resolver.register(
                "flakyOk",
                FakeUriSource.content("flaky.bin", "application/octet-stream", flakyBytes)
                        .withCustomInputStream(flakyZeroStream));
        resolver.register("ok", FakeUriSource.content("ok.jpg", "image/jpeg", okBytes));

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("spin", "flakyOk", "ok"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertFalse(Thread.currentThread().isInterrupted());
        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(2, batch.committedCount());
        assertEquals(1, batch.failedCount());
        assertEquals(0, batch.cancelledCount());

        PickerItemResult spinResult = batch.items().get(0);
        assertFalse(spinResult.committed());
        assertEquals(PickerErrorCode.READ_FAILED, spinResult.errorCode());
        assertEquals(0L, spinResult.bytesObserved());
        assertTrue("Zero-byte spin-loop must terminate in bounded reads", spinReadCalls.get() <= 17);
        assertTrue("Zero-byte stream must be closed", spinClosed.get());
        assertFalse(sink.slotAt(0).committed());
        assertTrue(sink.slotAt(0).outputClosed());
        assertTrue(sink.slotAt(0).slotClosed());

        assertTrue(flakyClosed.get());
        assertTrue(batch.items().get(1).committed());
        assertEquals(sha256Hex(flakyBytes), batch.items().get(1).receipt().sha256());
        assertArrayEquals(flakyBytes, sink.slotAt(1).writtenBytes());

        assertTrue(batch.items().get(2).committed());
        assertEquals(sha256Hex(okBytes), batch.items().get(2).receipt().sha256());
        assertArrayEquals(okBytes, sink.slotAt(2).writtenBytes());
    }

    @Test
    public void operationCanceledIoException_latchesCancelledWithoutSettingThreadInterruptFlag() {
        byte[] okBytes = patternBytes(64, 90);
        FakeUriSource item0 = FakeUriSource.content("ok.jpg", "image/jpeg", okBytes);
        FakeUriSource opCanceledMeta =
                FakeUriSource.content("canceled_meta.jpg", "image/jpeg", patternBytes(64, 91))
                        .withInspectMetadataError(
                                new PickerOperationCanceledIOException("Metadata query cancelled"));
        FakeUriSource afterCanceled =
                FakeUriSource.content("after.jpg", "image/jpeg", patternBytes(64, 92));

        resolver.register("oc0", item0);
        resolver.register("oc1", opCanceledMeta);
        resolver.register("oc2", afterCanceled);

        PickerImportBatchResult batch =
                importer.importBatch(
                        List.of("oc0", "oc1", "oc2"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertFalse(
                "PickerOperationCanceledIOException must NOT set thread interrupt flag",
                Thread.currentThread().isInterrupted());
        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, batch.status());
        assertEquals(1, batch.committedCount());
        assertEquals(0, batch.failedCount());
        assertEquals(2, batch.cancelledCount());
        assertTrue(batch.items().get(0).committed());
        assertEquals(PickerErrorCode.CANCELLED, batch.items().get(1).errorCode());
        assertEquals(-1, batch.items().get(1).slotPosition());
        assertEquals(PickerErrorCode.CANCELLED, batch.items().get(2).errorCode());
        assertEquals(0, afterCanceled.inspectMetadataCalls());

        // Also verify PickerOperationCanceledIOException on openInputStream latches without interrupt
        sink.assertAllClosed();
        sink = new FakeIntakeSink();
        FakeUriSource opCanceledOpen =
                FakeUriSource.content("canceled_open.jpg", "image/jpeg", patternBytes(64, 93))
                        .withOpenInputError(
                                new PickerOperationCanceledIOException("Opening input stream cancelled"));
        FakeUriSource afterOpen =
                FakeUriSource.content("after_open.jpg", "image/jpeg", patternBytes(64, 94));
        resolver.register("oo0", opCanceledOpen);
        resolver.register("oo1", afterOpen);

        PickerImportBatchResult openBatch =
                importer.importBatch(
                        List.of("oo0", "oo1"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());
        assertFalse(Thread.currentThread().isInterrupted());
        assertEquals(PickerBatchStatus.CANCELLED, openBatch.status());
        assertEquals(2, openBatch.cancelledCount());
        assertEquals(0, afterOpen.inspectMetadataCalls());
    }

    @Test
    public void nullSelectionPlaceholders_preserveExactSelectionIndicesAndNeverReturnEmptyOrCancelled() {
        byte[] bytesA = patternBytes(75, 95);
        byte[] bytesB = patternBytes(95, 96);
        resolver.register("handleA", FakeUriSource.content("a.jpg", "image/jpeg", bytesA));
        resolver.register("handleB", FakeUriSource.content("b.png", "image/png", bytesB));

        // Mirrors [URI A, plainText (null), URI B] -> indices 0, 1, 2 preserved!
        PickerImportBatchResult mixed =
                importer.importBatch(
                        Arrays.asList("handleA", null, "handleB"),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.PARTIAL_SUCCESS, mixed.status());
        assertEquals(2, mixed.committedCount());
        assertEquals(1, mixed.failedCount());
        assertEquals(0, mixed.cancelledCount());
        assertEquals(3, mixed.items().size());

        PickerItemResult item0 = mixed.items().get(0);
        assertTrue(item0.committed());
        assertEquals(0, item0.selectionIndex());
        assertEquals(0, item0.slotPosition());
        assertEquals(sha256Hex(bytesA), item0.receipt().sha256());

        PickerItemResult item1 = mixed.items().get(1);
        assertFalse(item1.committed());
        assertEquals(1, item1.selectionIndex());
        assertEquals(-1, item1.slotPosition());
        assertEquals(PickerErrorCode.SOURCE_UNAVAILABLE, item1.errorCode());

        PickerItemResult item2 = mixed.items().get(2);
        assertTrue(item2.committed());
        assertEquals(2, item2.selectionIndex());
        assertEquals(1, item2.slotPosition());
        assertEquals(sha256Hex(bytesB), item2.receipt().sha256());
        assertArrayEquals(bytesA, sink.slotAt(0).writtenBytes());
        assertArrayEquals(bytesB, sink.slotAt(1).writtenBytes());

        // Mirrors plain-text-only RESULT_OK ([null]) -> FAILED (NEVER EMPTY or CANCELLED!)
        sink.assertAllClosed();
        sink = new FakeIntakeSink();
        PickerImportBatchResult onlyNull =
                importer.importBatch(
                        Collections.singletonList(null),
                        resolver,
                        sink,
                        PickerImportConfig.defaults(),
                        PickerCancellation.none());

        assertEquals(PickerBatchStatus.FAILED, onlyNull.status());
        assertEquals(0, onlyNull.committedCount());
        assertEquals(1, onlyNull.failedCount());
        assertEquals(0, onlyNull.cancelledCount());
        assertEquals(1, onlyNull.items().size());
        assertEquals(0, onlyNull.items().get(0).selectionIndex());
        assertEquals(-1, onlyNull.items().get(0).slotPosition());
        assertEquals(PickerErrorCode.SOURCE_UNAVAILABLE, onlyNull.items().get(0).errorCode());
        assertEquals(0, sink.slots().size());
    }

    private static final class SQLiteFullException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        SQLiteFullException(String message) {
            super(message);
        }
    }

    // --- Helpers & strict contract-verifying fakes ---

    private static void assertNoRawUriOrPathLeak(String text) {
        assertFalse("Leaked content://secret-authority in: " + text, text.contains("content://secret-authority"));
        assertFalse("Leaked secret-authority in: " + text, text.contains("secret-authority"));
        assertFalse("Leaked primary:lab in: " + text, text.contains("primary:lab"));
        assertFalse("Leaked /data/user/0 in: " + text, text.contains("/data/user/0"));
        assertFalse("Leaked file:// in: " + text, text.contains("file://"));
        assertFalse("Leaked token=xyz in: " + text, text.contains("token=xyz"));
    }

    private static void assertNoErrorMessageLeak(String text) {
        assertNoRawUriOrPathLeak(text);
        assertFalse("Leaked private.db in: " + text, text.contains("private.db"));
    }

    private static void assertNoDisplayNameLeak(String text) {
        assertFalse("Leaked content:// in displayName: " + text, text.contains("content://"));
        assertFalse("Leaked secret-authority in displayName: " + text, text.contains("secret-authority"));
        assertFalse("Leaked primary:lab in displayName: " + text, text.contains("primary:lab"));
        assertFalse("Leaked /data/user/0 in displayName: " + text, text.contains("/data/user/0"));
        assertFalse("Leaked file:// in displayName: " + text, text.contains("file://"));
        assertFalse("Leaked token=xyz in displayName: " + text, text.contains("token=xyz"));
    }

    private static byte[] patternBytes(int length, int seed) {
        byte[] data = new byte[length];
        for (int i = 0; i < length; i++) {
            data[i] = (byte) ((i * 31 + seed * 17) & 0xFF);
        }
        return data;
    }

    private static String sha256Hex(byte[] data) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(data);
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(String.format("%02x", b & 0xFF));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError("SHA-256 unavailable", e);
        }
    }

    private static final class FakeUriSourceResolver implements UriSourceResolver<String> {
        private final Map<String, FakeUriSource> sources = new LinkedHashMap<>();
        private final Map<String, RuntimeException> resolveErrors = new HashMap<>();
        private final List<TrackingInputStream> openedStreams = new ArrayList<>();

        void register(String handle, FakeUriSource source) {
            source.attachTracker(openedStreams);
            sources.put(handle, source);
        }

        void failResolve(String handle, RuntimeException error) {
            resolveErrors.put(handle, error);
        }

        @Override
        public UriSource resolve(String handle) {
            RuntimeException err = resolveErrors.get(handle);
            if (err != null) {
                throw err;
            }
            return sources.get(handle);
        }

        void assertAllStreamsClosed() {
            for (int i = 0; i < openedStreams.size(); i++) {
                assertTrue(
                        "InputStream #" + i + " was not closed (resource leak)",
                        openedStreams.get(i).closed);
            }
        }
    }

    private static final class FakeUriSource implements UriSource {
        private final String scheme;
        private final String displayName;
        private final String mediaType;
        private final byte[] payload;

        private long declaredBytes;
        private int maxChunkSize = Integer.MAX_VALUE;
        private RuntimeException schemeError;
        private Exception inspectMetadataError;
        private Exception openInputError;
        private boolean nullInputStream;
        private InputStream customInputStream;
        private int readErrorAfterBytes = -1;
        private Exception readError;
        private int readHookAfterBytes = -1;
        private Runnable readHook;
        private List<TrackingInputStream> streamTracker;

        private int inspectMetadataCalls;
        private int openInputStreamCalls;
        private long bytesReadFromStream;

        private FakeUriSource(String scheme, String displayName, String mediaType, byte[] payload) {
            this.scheme = scheme;
            this.displayName = displayName;
            this.mediaType = mediaType;
            this.payload = payload;
            this.declaredBytes = payload.length;
        }

        static FakeUriSource content(String displayName, String mediaType, byte[] payload) {
            return new FakeUriSource("content", displayName, mediaType, payload);
        }

        static FakeUriSource withScheme(
                String scheme, String displayName, String mediaType, byte[] payload) {
            return new FakeUriSource(scheme, displayName, mediaType, payload);
        }

        FakeUriSource withDeclaredBytes(long bytes) {
            this.declaredBytes = bytes;
            return this;
        }

        FakeUriSource withMaxChunkSize(int maxChunkSize) {
            this.maxChunkSize = maxChunkSize;
            return this;
        }

        FakeUriSource withSchemeError(RuntimeException error) {
            this.schemeError = error;
            return this;
        }

        FakeUriSource withInspectMetadataError(Exception error) {
            this.inspectMetadataError = error;
            return this;
        }

        FakeUriSource withOpenInputError(Exception error) {
            this.openInputError = error;
            return this;
        }

        FakeUriSource withNullInputStream() {
            this.nullInputStream = true;
            return this;
        }

        FakeUriSource withCustomInputStream(InputStream customInputStream) {
            this.customInputStream = customInputStream;
            return this;
        }

        FakeUriSource withReadErrorAfterBytes(int afterBytes, Exception error) {
            this.readErrorAfterBytes = afterBytes;
            this.readError = error;
            return this;
        }

        FakeUriSource withOnReadHookAfterBytes(int afterBytes, Runnable hook) {
            this.readHookAfterBytes = afterBytes;
            this.readHook = hook;
            return this;
        }

        void attachTracker(List<TrackingInputStream> tracker) {
            this.streamTracker = tracker;
        }

        int inspectMetadataCalls() {
            return inspectMetadataCalls;
        }

        int openInputStreamCalls() {
            return openInputStreamCalls;
        }

        long bytesReadFromStream() {
            return bytesReadFromStream;
        }

        @Override
        public String scheme() {
            if (schemeError != null) {
                throw schemeError;
            }
            return scheme;
        }

        @Override
        public UriSourceMetadata inspectMetadata() throws IOException {
            inspectMetadataCalls++;
            throwIfConfigured(inspectMetadataError);
            return new UriSourceMetadata(displayName, mediaType, declaredBytes);
        }

        @Override
        public InputStream openInputStream() throws IOException {
            openInputStreamCalls++;
            throwIfConfigured(openInputError);
            if (nullInputStream) {
                return null;
            }
            if (customInputStream != null) {
                return customInputStream;
            }
            TrackingInputStream stream = new TrackingInputStream(this);
            if (streamTracker != null) {
                streamTracker.add(stream);
            }
            return stream;
        }

        private static void throwIfConfigured(Exception error) throws IOException {
            if (error == null) {
                return;
            }
            if (error instanceof IOException io) {
                throw io;
            }
            if (error instanceof RuntimeException rt) {
                throw rt;
            }
            throw new IOException(error);
        }
    }

    private static final class TrackingInputStream extends InputStream {
        private final FakeUriSource source;
        private int offset;
        private boolean hookFired;
        private boolean closed;

        TrackingInputStream(FakeUriSource source) {
            this.source = source;
        }

        @Override
        public int read() throws IOException {
            byte[] single = new byte[1];
            int n = read(single, 0, 1);
            return n == -1 ? -1 : (single[0] & 0xFF);
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (closed) {
                throw new IOException("Stream already closed");
            }
            if (source.readError != null && offset >= source.readErrorAfterBytes) {
                FakeUriSource.throwIfConfigured(source.readError);
            }
            if (offset >= source.payload.length) {
                return -1;
            }
            int remaining = source.payload.length - offset;
            int toRead = Math.min(Math.min(len, remaining), source.maxChunkSize);
            if (source.readError != null && offset < source.readErrorAfterBytes) {
                toRead = Math.min(toRead, source.readErrorAfterBytes - offset);
            }
            if (source.readHook != null && !hookFired && offset < source.readHookAfterBytes) {
                toRead = Math.min(toRead, source.readHookAfterBytes - offset);
            }
            System.arraycopy(source.payload, offset, b, off, toRead);
            offset += toRead;
            source.bytesReadFromStream += toRead;
            if (source.readHook != null && !hookFired && offset >= source.readHookAfterBytes) {
                hookFired = true;
                source.readHook.run();
            }
            return toRead;
        }

        @Override
        public void close() {
            closed = true;
        }
    }

    /**
     * Strict contract-verifying fake {@link IntakeSink}:
     * - Enforces strictly monotonic slot positions starting at 0 without reuse.
     * - Enforces openOutput() <= 1 per slot, out.close() strictly before commit(), commit() <= 1.
     * - Computes real SHA-256 over written bytes and detects any unclosed Slot or OutputStream.
     */
    private static final class FakeIntakeSink implements IntakeSink {
        private final List<FakeSlot> slots = new ArrayList<>();
        private final List<String> events = new ArrayList<>();
        private final Set<Integer> seenPositions = new HashSet<>();
        private int expectedNextPosition;

        private final Map<Integer, Exception> beginFailures = new HashMap<>();
        private final Map<Integer, Exception> openOutputFailures = new HashMap<>();
        private final Map<Integer, WriteFailure> writeFailures = new HashMap<>();
        private final Map<Integer, Exception> outputCloseFailures = new HashMap<>();
        private final Map<Integer, Runnable> outputCloseHooks = new HashMap<>();
        private final Map<Integer, Exception> commitFailures = new HashMap<>();
        private final Map<Integer, Long> receiptByteOverrides = new HashMap<>();
        private final Map<Integer, IntakeSink.Receipt> receiptOverrides = new HashMap<>();
        private final Set<Integer> nullReceiptSlots = new HashSet<>();

        void failBegin(int slotPos, Exception error) {
            beginFailures.put(slotPos, error);
        }

        void failOpenOutput(int slotPos, Exception error) {
            openOutputFailures.put(slotPos, error);
        }

        void failWriteAfterBytes(int slotPos, int afterBytes, Exception error) {
            writeFailures.put(slotPos, new WriteFailure(afterBytes, error));
        }

        void failOutputClose(int slotPos, Exception error) {
            outputCloseFailures.put(slotPos, error);
        }

        void onOutputClose(int slotPos, Runnable hook) {
            outputCloseHooks.put(slotPos, hook);
        }

        void failCommit(int slotPos, Exception error) {
            commitFailures.put(slotPos, error);
        }

        void overrideReceiptBytes(int slotPos, long overrideBytes) {
            receiptByteOverrides.put(slotPos, overrideBytes);
        }

        void overrideReceipt(int slotPos, IntakeSink.Receipt receipt) {
            receiptOverrides.put(slotPos, receipt);
        }

        void returnNullReceipt(int slotPos) {
            nullReceiptSlots.add(slotPos);
        }

        List<FakeSlot> slots() {
            return Collections.unmodifiableList(slots);
        }

        List<String> events() {
            return Collections.unmodifiableList(events);
        }

        FakeSlot slotAt(int slotPos) {
            for (FakeSlot slot : slots) {
                if (slot.position == slotPos) {
                    return slot;
                }
            }
            throw new AssertionError("No slot recorded for position " + slotPos);
        }

        void assertAllClosed() {
            for (FakeSlot slot : slots) {
                assertTrue(
                        "Slot " + slot.position + " was not closed (resource leak)",
                        slot.slotClosed);
                if (slot.outputOpened) {
                    assertTrue(
                            "OutputStream for slot " + slot.position + " was not closed (resource leak)",
                            slot.outputClosed);
                }
            }
        }

        @Override
        public Slot begin(int position, String displayName, String mediaType) throws IOException {
            assertEquals(
                    "Slot positions must be strictly monotonic starting from 0",
                    expectedNextPosition,
                    position);
            assertTrue("Slot position reused: " + position, seenPositions.add(position));
            expectedNextPosition++;
            events.add("begin:" + position);

            Exception beginErr = beginFailures.get(position);
            if (beginErr != null) {
                throwConfigured(beginErr);
            }
            FakeSlot slot = new FakeSlot(this, position, displayName, mediaType);
            slots.add(slot);
            return slot;
        }

        private static void throwConfigured(Exception error) throws IOException {
            if (error instanceof IOException io) {
                throw io;
            }
            if (error instanceof RuntimeException rt) {
                throw rt;
            }
            throw new IOException(error);
        }

        private record WriteFailure(int afterBytes, Exception error) {}

        private static final class FakeSlot implements Slot {
            private final FakeIntakeSink parent;
            private final int position;
            private final String displayName;
            private final String mediaType;
            private final ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            private final MessageDigest digest;

            private boolean outputOpened;
            private boolean outputClosed;
            private boolean committed;
            private boolean slotClosed;

            FakeSlot(FakeIntakeSink parent, int position, String displayName, String mediaType) {
                this.parent = parent;
                this.position = position;
                this.displayName = displayName;
                this.mediaType = mediaType;
                try {
                    this.digest = MessageDigest.getInstance("SHA-256");
                } catch (NoSuchAlgorithmException e) {
                    throw new AssertionError("SHA-256 unavailable", e);
                }
            }

            byte[] writtenBytes() {
                return buffer.toByteArray();
            }

            boolean outputClosed() {
                return outputClosed;
            }

            boolean committed() {
                return committed;
            }

            boolean slotClosed() {
                return slotClosed;
            }

            @Override
            public OutputStream openOutput() throws IOException {
                assertFalse("Slot " + position + " already closed before openOutput()", slotClosed);
                assertFalse("openOutput() called more than once on slot " + position, outputOpened);
                Exception openErr = parent.openOutputFailures.get(position);
                if (openErr != null) {
                    throwConfigured(openErr);
                }
                outputOpened = true;
                parent.events.add("openOutput:" + position);
                return new OutputStream() {
                    @Override
                    public void write(int b) throws IOException {
                        write(new byte[] {(byte) b}, 0, 1);
                    }

                    @Override
                    public void write(byte[] b, int off, int len) throws IOException {
                        assertFalse(
                                "write() called after out.close() on slot " + position,
                                outputClosed);
                        parent.events.add("write:" + position);
                        WriteFailure wf = parent.writeFailures.get(position);
                        if (wf != null && buffer.size() >= wf.afterBytes) {
                            throwConfigured(wf.error);
                        }
                        buffer.write(b, off, len);
                        digest.update(b, off, len);
                    }

                    @Override
                    public void close() throws IOException {
                        if (outputClosed) {
                            return;
                        }
                        outputClosed = true;
                        parent.events.add("outClose:" + position);
                        Runnable hook = parent.outputCloseHooks.get(position);
                        if (hook != null) {
                            hook.run();
                        }
                        Exception closeErr = parent.outputCloseFailures.get(position);
                        if (closeErr != null) {
                            throwConfigured(closeErr);
                        }
                    }
                };
            }

            @Override
            public Receipt commit() throws IOException {
                assertFalse("commit() called after slot.close() on slot " + position, slotClosed);
                assertTrue("openOutput() must be called before commit() on slot " + position, outputOpened);
                assertTrue("out.close() MUST be called before commit() on slot " + position, outputClosed);
                assertFalse("commit() called more than once on slot " + position, committed);
                parent.events.add("commit:" + position);

                Exception commitErr = parent.commitFailures.get(position);
                if (commitErr != null) {
                    throwConfigured(commitErr);
                }
                committed = true;
                if (parent.nullReceiptSlots.contains(position)) {
                    return null;
                }
                Receipt customReceipt = parent.receiptOverrides.get(position);
                if (customReceipt != null) {
                    return customReceipt;
                }
                long reportedBytes =
                        parent.receiptByteOverrides.getOrDefault(position, (long) buffer.size());
                byte[] hash = digest.digest();
                StringBuilder hex = new StringBuilder(hash.length * 2);
                for (byte b : hash) {
                    hex.append(String.format("%02x", b & 0xFF));
                }
                return new Receipt(
                        "local-file-" + position, displayName, reportedBytes, hex.toString(), mediaType);
            }

            @Override
            public void close() {
                if (!slotClosed) {
                    slotClosed = true;
                    parent.events.add("slotClose:" + position);
                }
            }
        }
    }
}
