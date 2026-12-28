package org.angenesis.eln.picker;

import org.angenesis.eln.intake.IntakeSink;

import java.io.EOFException;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.SocketTimeoutException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;

/**
 * Pure-Java streaming importer that reads selected {@code content://} sources sequentially
 * and commits each item into {@link IntakeSink} with bounded memory and per-item error isolation.
 */
public final class PickerStreamImporter {
    private static final String MSG_UNSUPPORTED_URI_SCHEME = "仅支持受控 content:// 选择结果";
    private static final String MSG_PERMISSION_DENIED = "缺少读取该项目的授权";
    private static final String MSG_URI_REVOKED = "临时读取授权已失效或被撤回";
    private static final String MSG_SOURCE_UNAVAILABLE = "所选内容不可用或已被移除";
    private static final String MSG_OVER_PROMPT_THRESHOLD = "文件超过单文件提示阈值，需确认后再导入";
    private static final String MSG_FILE_TOO_LARGE = "文件超过单文件大小上限";
    private static final String MSG_MAX_ITEMS_EXCEEDED = "超出单批允许导入的数量上限";
    private static final String MSG_BATCH_BYTES_EXCEEDED = "超出单批允许导入的总大小上限";
    private static final String MSG_STREAM_TRUNCATED = "源文件流被截断，未完整读取";
    private static final String MSG_READ_FAILED = "读取源文件失败";
    private static final String MSG_STORAGE_FULL = "设备存储空间不足，无法写入";
    private static final String MSG_SINK_WRITE_FAILED = "写入本地采集槽失败";
    private static final String MSG_SINK_RECEIPT_MISMATCH = "写入校验失败，本地回执不完整或字节数不一致";
    private static final String MSG_CANCELLED = "导入已取消";
    private static final int MAX_THROWABLE_TRAVERSAL = 64;
    private static final int MAX_CONSECUTIVE_ZERO_READS = 8;

    public <T> PickerImportBatchResult importBatch(
            List<T> handles,
            UriSourceResolver<T> resolver,
            IntakeSink sink,
            PickerImportConfig config,
            PickerCancellation cancellation) {
        Objects.requireNonNull(resolver, "resolver");
        Objects.requireNonNull(sink, "sink");
        Objects.requireNonNull(config, "config");

        if (handles == null || handles.isEmpty()) {
            return new PickerImportBatchResult(
                    PickerBatchStatus.EMPTY, Collections.emptyList(), 0, 0, 0, 0L, false);
        }

        PickerCancellation effectiveCancellation =
                cancellation != null ? cancellation : PickerCancellation.none();
        List<T> snapshot = new ArrayList<>(handles);
        int itemCount = snapshot.size();
        List<PickerItemResult> items = new ArrayList<>(itemCount);
        byte[] buffer = new byte[config.bufferSizeBytes()];

        BatchState state = new BatchState();
        int committedCount = 0;
        int failedCount = 0;
        int cancelledCount = 0;
        boolean hasOverPromptThreshold = false;

        for (int selectionIndex = 0; selectionIndex < itemCount; selectionIndex++) {
            PickerItemResult item =
                    importSingleItem(
                            selectionIndex,
                            snapshot.get(selectionIndex),
                            resolver,
                            sink,
                            config,
                            effectiveCancellation,
                            buffer,
                            state);
            items.add(item);
            if (item.committed()) {
                committedCount++;
            } else if (item.errorCode() == PickerErrorCode.CANCELLED) {
                cancelledCount++;
            } else {
                failedCount++;
            }
            if (item.overPromptThreshold()) {
                hasOverPromptThreshold = true;
            }
        }

        PickerBatchStatus status;
        if (committedCount == items.size()) {
            status = PickerBatchStatus.SUCCEEDED;
        } else if (committedCount > 0) {
            status = PickerBatchStatus.PARTIAL_SUCCESS;
        } else if (cancelledCount == items.size()) {
            status = PickerBatchStatus.CANCELLED;
        } else {
            status = PickerBatchStatus.FAILED;
        }

        return new PickerImportBatchResult(
                status,
                items,
                committedCount,
                failedCount,
                cancelledCount,
                state.committedBatchBytes,
                hasOverPromptThreshold);
    }

    private <T> PickerItemResult importSingleItem(
            int selectionIndex,
            T handle,
            UriSourceResolver<T> resolver,
            IntakeSink sink,
            PickerImportConfig config,
            PickerCancellation cancellation,
            byte[] buffer,
            BatchState state) {
        if (isCancelled(cancellation, state)) {
            return PickerItemResult.failed(
                    selectionIndex, -1, null, null, PickerErrorCode.CANCELLED, MSG_CANCELLED, 0L);
        }

        if (selectionIndex >= config.maxItems()) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    null,
                    null,
                    PickerErrorCode.MAX_ITEMS_EXCEEDED,
                    MSG_MAX_ITEMS_EXCEEDED,
                    0L);
        }

        UriSource source;
        if (handle == null) {
            source = null;
        } else {
            try {
                source = resolver.resolve(handle);
            } catch (SecurityException e) {
                return PickerItemResult.failed(
                        selectionIndex,
                        -1,
                        null,
                        null,
                        PickerErrorCode.PERMISSION_DENIED,
                        MSG_PERMISSION_DENIED,
                        0L);
            } catch (RuntimeException e) {
                return PickerItemResult.failed(
                        selectionIndex,
                        -1,
                        null,
                        null,
                        PickerErrorCode.SOURCE_UNAVAILABLE,
                        MSG_SOURCE_UNAVAILABLE,
                        0L);
            }
        }
        if (source == null) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    null,
                    null,
                    PickerErrorCode.SOURCE_UNAVAILABLE,
                    MSG_SOURCE_UNAVAILABLE,
                    0L);
        }

        String scheme;
        try {
            scheme = source.scheme();
        } catch (SecurityException e) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    null,
                    null,
                    PickerErrorCode.PERMISSION_DENIED,
                    MSG_PERMISSION_DENIED,
                    0L);
        } catch (RuntimeException e) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    null,
                    null,
                    PickerErrorCode.SOURCE_UNAVAILABLE,
                    MSG_SOURCE_UNAVAILABLE,
                    0L);
        }
        if (!"content".equalsIgnoreCase(scheme)) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    null,
                    null,
                    PickerErrorCode.UNSUPPORTED_URI_SCHEME,
                    MSG_UNSUPPORTED_URI_SCHEME,
                    0L);
        }

        UriSourceMetadata metadata;
        try {
            metadata = source.inspectMetadata();
        } catch (SecurityException e) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    null,
                    null,
                    PickerErrorCode.PERMISSION_DENIED,
                    MSG_PERMISSION_DENIED,
                    0L);
        } catch (FileNotFoundException e) {
            if (isCancelled(cancellation, state)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        -1,
                        null,
                        null,
                        PickerErrorCode.CANCELLED,
                        MSG_CANCELLED,
                        0L);
            }
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    null,
                    null,
                    PickerErrorCode.SOURCE_UNAVAILABLE,
                    MSG_SOURCE_UNAVAILABLE,
                    0L);
        } catch (IOException e) {
            if (isCancellationException(e, cancellation, state)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        -1,
                        null,
                        null,
                        PickerErrorCode.CANCELLED,
                        MSG_CANCELLED,
                        0L);
            }
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    null,
                    null,
                    PickerErrorCode.READ_FAILED,
                    MSG_READ_FAILED,
                    0L);
        } catch (RuntimeException e) {
            if (isCancelled(cancellation, state)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        -1,
                        null,
                        null,
                        PickerErrorCode.CANCELLED,
                        MSG_CANCELLED,
                        0L);
            }
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    null,
                    null,
                    PickerErrorCode.READ_FAILED,
                    MSG_READ_FAILED,
                    0L);
        }

        String rawName = metadata != null ? metadata.displayName() : null;
        String rawMediaType = metadata != null ? metadata.mediaType() : null;
        long declaredBytes = metadata != null ? metadata.declaredBytes() : -1L;

        String mediaType = UriSourceResolver.normalizeMediaType(rawMediaType, rawName);
        String displayName =
                UriSourceResolver.normalizeDisplayName(rawName, selectionIndex, mediaType);

        if (declaredBytes > config.maxFileBytes()) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    displayName,
                    mediaType,
                    PickerErrorCode.FILE_TOO_LARGE,
                    MSG_FILE_TOO_LARGE,
                    declaredBytes);
        }
        if (!config.allowOverPromptThreshold() && declaredBytes > config.promptBytes()) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    displayName,
                    mediaType,
                    PickerErrorCode.OVER_PROMPT_THRESHOLD,
                    MSG_OVER_PROMPT_THRESHOLD,
                    declaredBytes);
        }
        if (config.maxBatchBytes() > 0L && declaredBytes >= 0L) {
            long remainingBatch = config.maxBatchBytes() - state.committedBatchBytes;
            if (remainingBatch < 0L || declaredBytes > remainingBatch) {
                return PickerItemResult.failed(
                        selectionIndex,
                        -1,
                        displayName,
                        mediaType,
                        PickerErrorCode.BATCH_BYTES_EXCEEDED,
                        MSG_BATCH_BYTES_EXCEEDED,
                        declaredBytes);
            }
        }

        if (isCancelled(cancellation, state)) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    displayName,
                    mediaType,
                    PickerErrorCode.CANCELLED,
                    MSG_CANCELLED,
                    0L);
        }

        InputStream openedInput;
        try {
            openedInput = source.openInputStream();
        } catch (SecurityException e) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    displayName,
                    mediaType,
                    PickerErrorCode.URI_REVOKED,
                    MSG_URI_REVOKED,
                    0L);
        } catch (FileNotFoundException e) {
            if (isCancelled(cancellation, state)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        -1,
                        displayName,
                        mediaType,
                        PickerErrorCode.CANCELLED,
                        MSG_CANCELLED,
                        0L);
            }
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    displayName,
                    mediaType,
                    PickerErrorCode.SOURCE_UNAVAILABLE,
                    MSG_SOURCE_UNAVAILABLE,
                    0L);
        } catch (IOException e) {
            if (isCancellationException(e, cancellation, state)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        -1,
                        displayName,
                        mediaType,
                        PickerErrorCode.CANCELLED,
                        MSG_CANCELLED,
                        0L);
            }
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    displayName,
                    mediaType,
                    PickerErrorCode.READ_FAILED,
                    MSG_READ_FAILED,
                    0L);
        } catch (RuntimeException e) {
            if (isCancelled(cancellation, state)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        -1,
                        displayName,
                        mediaType,
                        PickerErrorCode.CANCELLED,
                        MSG_CANCELLED,
                        0L);
            }
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    displayName,
                    mediaType,
                    PickerErrorCode.READ_FAILED,
                    MSG_READ_FAILED,
                    0L);
        }

        if (openedInput == null) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    displayName,
                    mediaType,
                    PickerErrorCode.SOURCE_UNAVAILABLE,
                    MSG_SOURCE_UNAVAILABLE,
                    0L);
        }

        try {
            return streamToSink(
                    selectionIndex,
                    displayName,
                    mediaType,
                    declaredBytes,
                    openedInput,
                    sink,
                    config,
                    cancellation,
                    buffer,
                    state);
        } finally {
            closeQuietly(openedInput);
        }
    }

    private PickerItemResult streamToSink(
            int selectionIndex,
            String displayName,
            String mediaType,
            long declaredBytes,
            InputStream input,
            IntakeSink sink,
            PickerImportConfig config,
            PickerCancellation cancellation,
            byte[] buffer,
            BatchState state) {
        if (isCancelled(cancellation, state)) {
            return PickerItemResult.failed(
                    selectionIndex,
                    -1,
                    displayName,
                    mediaType,
                    PickerErrorCode.CANCELLED,
                    MSG_CANCELLED,
                    0L);
        }

        int slotPos = state.nextSinkPosition++;
        IntakeSink.Slot activeSlot;
        try {
            activeSlot = sink.begin(slotPos, displayName, mediaType);
        } catch (SecurityException e) {
            return PickerItemResult.failed(
                    selectionIndex,
                    slotPos,
                    displayName,
                    mediaType,
                    PickerErrorCode.SINK_WRITE_FAILED,
                    MSG_SINK_WRITE_FAILED,
                    0L);
        } catch (IOException e) {
            if (isCancellationException(e, cancellation, state)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.CANCELLED,
                        MSG_CANCELLED,
                        0L);
            }
            return sinkFailure(selectionIndex, slotPos, displayName, mediaType, e, 0L);
        } catch (RuntimeException e) {
            return sinkFailure(selectionIndex, slotPos, displayName, mediaType, e, 0L);
        }
        if (activeSlot == null) {
            return PickerItemResult.failed(
                    selectionIndex,
                    slotPos,
                    displayName,
                    mediaType,
                    PickerErrorCode.SINK_WRITE_FAILED,
                    MSG_SINK_WRITE_FAILED,
                    0L);
        }

        OutputStream out = null;
        boolean outputClosed = false;
        long bytesRead = 0L;
        try {
            try {
                out = activeSlot.openOutput();
            } catch (SecurityException e) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.SINK_WRITE_FAILED,
                        MSG_SINK_WRITE_FAILED,
                        0L);
            } catch (IOException e) {
                if (isCancellationException(e, cancellation, state)) {
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.CANCELLED,
                            MSG_CANCELLED,
                            0L);
                }
                return sinkFailure(selectionIndex, slotPos, displayName, mediaType, e, 0L);
            } catch (RuntimeException e) {
                return sinkFailure(selectionIndex, slotPos, displayName, mediaType, e, 0L);
            }
            if (out == null) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.SINK_WRITE_FAILED,
                        MSG_SINK_WRITE_FAILED,
                        0L);
            }

            int consecutiveZeroReads = 0;
            while (true) {
                if (isCancelled(cancellation, state)) {
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.CANCELLED,
                            MSG_CANCELLED,
                            bytesRead);
                }

                int n;
                try {
                    n = input.read(buffer);
                } catch (SecurityException e) {
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.URI_REVOKED,
                            MSG_URI_REVOKED,
                            bytesRead);
                } catch (EOFException e) {
                    if (isCancelled(cancellation, state)) {
                        return PickerItemResult.failed(
                                selectionIndex,
                                slotPos,
                                displayName,
                                mediaType,
                                PickerErrorCode.CANCELLED,
                                MSG_CANCELLED,
                                bytesRead);
                    }
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.STREAM_TRUNCATED,
                            MSG_STREAM_TRUNCATED,
                            bytesRead);
                } catch (IOException e) {
                    if (isCancellationException(e, cancellation, state)) {
                        return PickerItemResult.failed(
                                selectionIndex,
                                slotPos,
                                displayName,
                                mediaType,
                                PickerErrorCode.CANCELLED,
                                MSG_CANCELLED,
                                bytesRead);
                    }
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.READ_FAILED,
                            MSG_READ_FAILED,
                            bytesRead);
                } catch (RuntimeException e) {
                    if (isCancelled(cancellation, state)) {
                        return PickerItemResult.failed(
                                selectionIndex,
                                slotPos,
                                displayName,
                                mediaType,
                                PickerErrorCode.CANCELLED,
                                MSG_CANCELLED,
                                bytesRead);
                    }
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.READ_FAILED,
                            MSG_READ_FAILED,
                            bytesRead);
                }

                if (n == -1) {
                    break;
                }
                if (n < 0 || n > buffer.length) {
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.READ_FAILED,
                            MSG_READ_FAILED,
                            bytesRead);
                }
                if (n == 0) {
                    consecutiveZeroReads++;
                    if (consecutiveZeroReads > MAX_CONSECUTIVE_ZERO_READS) {
                        return PickerItemResult.failed(
                                selectionIndex,
                                slotPos,
                                displayName,
                                mediaType,
                                PickerErrorCode.READ_FAILED,
                                MSG_READ_FAILED,
                                bytesRead);
                    }
                    continue;
                }
                consecutiveZeroReads = 0;

                if (config.maxFileBytes() < n || bytesRead > config.maxFileBytes() - n) {
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.FILE_TOO_LARGE,
                            MSG_FILE_TOO_LARGE,
                            safeAddLong(bytesRead, n));
                }
                if (!config.allowOverPromptThreshold()
                        && (config.promptBytes() < n || bytesRead > config.promptBytes() - n)) {
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.OVER_PROMPT_THRESHOLD,
                            MSG_OVER_PROMPT_THRESHOLD,
                            safeAddLong(bytesRead, n));
                }
                if (config.maxBatchBytes() > 0L) {
                    long remainingBatch = config.maxBatchBytes() - state.committedBatchBytes;
                    if (remainingBatch < n || bytesRead > remainingBatch - n) {
                        return PickerItemResult.failed(
                                selectionIndex,
                                slotPos,
                                displayName,
                                mediaType,
                                PickerErrorCode.BATCH_BYTES_EXCEEDED,
                                MSG_BATCH_BYTES_EXCEEDED,
                                safeAddLong(bytesRead, n));
                    }
                }

                try {
                    out.write(buffer, 0, n);
                } catch (SecurityException e) {
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.SINK_WRITE_FAILED,
                            MSG_SINK_WRITE_FAILED,
                            bytesRead);
                } catch (IOException e) {
                    if (isCancellationException(e, cancellation, state)) {
                        return PickerItemResult.failed(
                                selectionIndex,
                                slotPos,
                                displayName,
                                mediaType,
                                PickerErrorCode.CANCELLED,
                                MSG_CANCELLED,
                                bytesRead);
                    }
                    return sinkFailure(selectionIndex, slotPos, displayName, mediaType, e, bytesRead);
                } catch (RuntimeException e) {
                    return sinkFailure(selectionIndex, slotPos, displayName, mediaType, e, bytesRead);
                }
                bytesRead = safeAddLong(bytesRead, n);
            }

            if (isCancelled(cancellation, state)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.CANCELLED,
                        MSG_CANCELLED,
                        bytesRead);
            }

            if (declaredBytes > 0L && bytesRead < declaredBytes) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.STREAM_TRUNCATED,
                        MSG_STREAM_TRUNCATED,
                        bytesRead);
            }

            try {
                out.close();
            } catch (SecurityException e) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.SINK_WRITE_FAILED,
                        MSG_SINK_WRITE_FAILED,
                        bytesRead);
            } catch (IOException e) {
                if (isCancellationException(e, cancellation, state)) {
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.CANCELLED,
                            MSG_CANCELLED,
                            bytesRead);
                }
                return sinkFailure(selectionIndex, slotPos, displayName, mediaType, e, bytesRead);
            } catch (RuntimeException e) {
                return sinkFailure(selectionIndex, slotPos, displayName, mediaType, e, bytesRead);
            } finally {
                outputClosed = true;
            }

            if (isCancelled(cancellation, state)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.CANCELLED,
                        MSG_CANCELLED,
                        bytesRead);
            }

            IntakeSink.Receipt receipt;
            try {
                receipt = activeSlot.commit();
            } catch (SecurityException e) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.SINK_WRITE_FAILED,
                        MSG_SINK_WRITE_FAILED,
                        bytesRead);
            } catch (IOException e) {
                if (isCancellationException(e, cancellation, state)) {
                    return PickerItemResult.failed(
                            selectionIndex,
                            slotPos,
                            displayName,
                            mediaType,
                            PickerErrorCode.CANCELLED,
                            MSG_CANCELLED,
                            bytesRead);
                }
                return sinkFailure(selectionIndex, slotPos, displayName, mediaType, e, bytesRead);
            } catch (RuntimeException e) {
                return sinkFailure(selectionIndex, slotPos, displayName, mediaType, e, bytesRead);
            }

            if (!isValidReceipt(receipt, bytesRead)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.SINK_WRITE_FAILED,
                        MSG_SINK_RECEIPT_MISMATCH,
                        bytesRead);
            }

            state.committedBatchBytes = safeAddLong(state.committedBatchBytes, bytesRead);
            boolean overPrompt = bytesRead > config.promptBytes();
            return PickerItemResult.succeeded(selectionIndex, slotPos, receipt, overPrompt);
        } finally {
            try {
                if (out != null && !outputClosed) {
                    closeQuietly(out);
                }
            } finally {
                closeQuietly(activeSlot);
            }
        }
    }

    private static boolean isValidReceipt(IntakeSink.Receipt receipt, long expectedBytes) {
        return receipt != null
                && receipt.bytes() == expectedBytes
                && isNonEmpty(receipt.localFileId())
                && isNonEmpty(receipt.sha256())
                && isNonEmpty(receipt.name())
                && isNonEmpty(receipt.mediaType());
    }

    private static boolean isNonEmpty(String value) {
        if (value == null || value.isEmpty()) {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (!Character.isWhitespace(ch) && !Character.isSpaceChar(ch)) {
                return true;
            }
        }
        return false;
    }

    private static PickerItemResult sinkFailure(
            int selectionIndex,
            int slotPos,
            String displayName,
            String mediaType,
            Throwable e,
            long bytesObserved) {
        if (!(e instanceof SecurityException)) {
            if (isStorageFull(e)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.STORAGE_FULL,
                        MSG_STORAGE_FULL,
                        bytesObserved);
            }
            if (isFileTooLarge(e)) {
                return PickerItemResult.failed(
                        selectionIndex,
                        slotPos,
                        displayName,
                        mediaType,
                        PickerErrorCode.FILE_TOO_LARGE,
                        MSG_FILE_TOO_LARGE,
                        bytesObserved);
            }
        }
        return PickerItemResult.failed(
                selectionIndex,
                slotPos,
                displayName,
                mediaType,
                PickerErrorCode.SINK_WRITE_FAILED,
                MSG_SINK_WRITE_FAILED,
                bytesObserved);
    }

    private static boolean isCancelled(PickerCancellation cancellation, BatchState state) {
        if (state.cancelled) {
            return true;
        }
        if (Thread.currentThread().isInterrupted() || cancellation.isCancelled()) {
            state.cancelled = true;
            return true;
        }
        return false;
    }

    private static boolean isCancellationException(
            IOException e, PickerCancellation cancellation, BatchState state) {
        if (e instanceof PickerOperationCanceledIOException) {
            state.cancelled = true;
            return true;
        }
        if (e instanceof SocketTimeoutException) {
            return isCancelled(cancellation, state);
        }
        if (e instanceof InterruptedIOException) {
            state.cancelled = true;
            if (!Thread.currentThread().isInterrupted()) {
                Thread.currentThread().interrupt();
            }
            return true;
        }
        return isCancelled(cancellation, state);
    }

    private interface ThrowableMatcher {
        boolean matches(Throwable t);
    }

    private static boolean anyThrowableMatches(Throwable root, ThrowableMatcher matcher) {
        if (root == null) {
            return false;
        }
        Set<Throwable> visited = Collections.newSetFromMap(new IdentityHashMap<Throwable, Boolean>());
        Deque<Throwable> queue = new ArrayDeque<>();
        visited.add(root);
        queue.add(root);
        int inspected = 0;

        while (!queue.isEmpty() && inspected < MAX_THROWABLE_TRAVERSAL) {
            Throwable current = queue.poll();
            inspected++;

            if (matcher.matches(current)) {
                return true;
            }

            Throwable cause = current.getCause();
            if (cause != null && visited.add(cause)) {
                queue.add(cause);
            }
            Throwable[] suppressed = current.getSuppressed();
            if (suppressed != null) {
                for (Throwable sup : suppressed) {
                    if (sup != null && visited.add(sup)) {
                        queue.add(sup);
                    }
                }
            }
        }
        return false;
    }

    static boolean isStorageFull(Throwable e) {
        return anyThrowableMatches(e, PickerStreamImporter::matchesStorageFull);
    }

    static boolean isFileTooLarge(Throwable e) {
        return anyThrowableMatches(e, PickerStreamImporter::matchesFileTooLarge);
    }

    private static boolean matchesStorageFull(Throwable current) {
        if (isSqliteFullClass(current)) {
            return true;
        }
        String message = current.getMessage();
        if (message == null) {
            return false;
        }
        String lower = message.toLowerCase(Locale.ROOT);
        return lower.contains("storage_full")
                || lower.contains("enospc")
                || lower.contains("no space left")
                || lower.contains("edquot")
                || lower.contains("disk quota")
                || lower.contains("insufficient storage")
                || lower.contains("out of space")
                || lower.contains("disk is full")
                || lower.contains("disk full")
                || lower.contains("sqlite_full")
                || lower.contains("not enough space");
    }

    private static boolean matchesFileTooLarge(Throwable current) {
        String message = current.getMessage();
        if (message == null) {
            return false;
        }
        String lower = message.toLowerCase(Locale.ROOT);
        return lower.contains("file_too_large");
    }

    private static boolean isSqliteFullClass(Throwable t) {
        for (Class<?> cls = t.getClass(); cls != null && cls != Object.class; cls = cls.getSuperclass()) {
            if ("SQLiteFullException".equals(cls.getSimpleName())) {
                return true;
            }
        }
        return false;
    }

    static long safeAddLong(long left, long right) {
        if (right <= 0L) {
            return left;
        }
        if (left > Long.MAX_VALUE - right) {
            return Long.MAX_VALUE;
        }
        return left + right;
    }

    private static void closeQuietly(AutoCloseable closeable) {
        if (closeable == null) {
            return;
        }
        try {
            closeable.close();
        } catch (Exception ignored) {
            // Preserve primary result or error.
        }
    }

    private static final class BatchState {
        int nextSinkPosition;
        long committedBatchBytes;
        boolean cancelled;
    }
}
