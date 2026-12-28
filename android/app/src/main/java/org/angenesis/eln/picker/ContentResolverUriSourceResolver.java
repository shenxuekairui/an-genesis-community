package org.angenesis.eln.picker;

import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.os.CancellationSignal;
import android.os.OperationCanceledException;
import android.provider.OpenableColumns;

import org.angenesis.eln.intake.IntakeSink;

import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import java.util.Objects;

/**
 * Thin Android {@link ContentResolver} adapter for streaming picker imports.
 * Never requests broad storage permissions or persists temporary URI grants.
 */
public final class ContentResolverUriSourceResolver implements UriSourceResolver<Uri> {
    private static final String[] PROJECTION =
            new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};

    private final ContentResolver contentResolver;

    public ContentResolverUriSourceResolver(ContentResolver contentResolver) {
        this.contentResolver = Objects.requireNonNull(contentResolver, "contentResolver");
    }

    @Override
    public UriSource resolve(Uri uri) {
        return new ContentResolverUriSource(contentResolver, uri);
    }

    public static PickerCancellation fromCancellationSignal(CancellationSignal signal) {
        if (signal == null) {
            return PickerCancellation.none();
        }
        return signal::isCanceled;
    }

    public static PickerImportBatchResult importUris(
            ContentResolver resolver,
            List<Uri> uris,
            IntakeSink sink,
            PickerImportConfig config,
            PickerCancellation cancellation) {
        return new PickerStreamImporter()
                .importBatch(
                        uris,
                        new ContentResolverUriSourceResolver(resolver),
                        sink,
                        config,
                        cancellation);
    }

    private static final class ContentResolverUriSource implements UriSource {
        private final ContentResolver contentResolver;
        private final Uri uri;

        private ContentResolverUriSource(ContentResolver contentResolver, Uri uri) {
            this.contentResolver = contentResolver;
            this.uri = uri;
        }

        @Override
        public String scheme() {
            return uri == null ? null : uri.getScheme();
        }

        @Override
        public UriSourceMetadata inspectMetadata() throws IOException {
            if (uri == null) {
                throw new FileNotFoundException("URI is null");
            }
            if (!"content".equalsIgnoreCase(uri.getScheme())) {
                throw new IOException("Unsupported URI scheme");
            }
            String displayName = null;
            long declaredBytes = UriSourceMetadata.UNKNOWN_BYTES;
            try (Cursor cursor = contentResolver.query(uri, PROJECTION, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (nameIndex >= 0 && !cursor.isNull(nameIndex)) {
                        try {
                            int nameType = cursor.getType(nameIndex);
                            if (nameType != Cursor.FIELD_TYPE_NULL
                                    && nameType != Cursor.FIELD_TYPE_BLOB) {
                                displayName = cursor.getString(nameIndex);
                            }
                        } catch (SecurityException | OperationCanceledException e) {
                            throw e;
                        } catch (RuntimeException ignored) {
                            displayName = null;
                        }
                    }
                    int sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE);
                    if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) {
                        try {
                            declaredBytes = readDeclaredSize(cursor, sizeIndex);
                        } catch (SecurityException | OperationCanceledException e) {
                            throw e;
                        } catch (RuntimeException ignored) {
                            declaredBytes = UriSourceMetadata.UNKNOWN_BYTES;
                        }
                    }
                }
            } catch (SecurityException e) {
                throw e;
            } catch (OperationCanceledException e) {
                throw new PickerOperationCanceledIOException("Metadata query cancelled", e);
            } catch (RuntimeException ignored) {
                // Broken OEM provider: degrade gracefully to unknown metadata.
            }

            String mediaType = null;
            try {
                mediaType = contentResolver.getType(uri);
            } catch (SecurityException e) {
                throw e;
            } catch (OperationCanceledException e) {
                throw new PickerOperationCanceledIOException("MIME type query cancelled", e);
            } catch (RuntimeException ignored) {
                mediaType = null;
            }
            return new UriSourceMetadata(displayName, mediaType, declaredBytes);
        }

        @Override
        public InputStream openInputStream() throws IOException {
            if (uri == null) {
                throw new FileNotFoundException("URI is null");
            }
            if (!"content".equalsIgnoreCase(uri.getScheme())) {
                throw new IOException("Unsupported URI scheme");
            }
            try {
                return contentResolver.openInputStream(uri);
            } catch (SecurityException e) {
                throw e;
            } catch (OperationCanceledException e) {
                throw new PickerOperationCanceledIOException("Opening input stream cancelled", e);
            } catch (RuntimeException e) {
                throw new IOException("Failed to open content stream", e);
            }
        }

        private static long readDeclaredSize(Cursor cursor, int sizeIndex) {
            switch (cursor.getType(sizeIndex)) {
                case Cursor.FIELD_TYPE_INTEGER: {
                    long size = cursor.getLong(sizeIndex);
                    return size >= 0L ? size : UriSourceMetadata.UNKNOWN_BYTES;
                }
                case Cursor.FIELD_TYPE_STRING: {
                    String rawSize = cursor.getString(sizeIndex);
                    if (rawSize == null) {
                        return UriSourceMetadata.UNKNOWN_BYTES;
                    }
                    String trimmed = rawSize.trim();
                    if (trimmed.isEmpty()) {
                        return UriSourceMetadata.UNKNOWN_BYTES;
                    }
                    try {
                        long size = Long.parseLong(trimmed);
                        return size >= 0L ? size : UriSourceMetadata.UNKNOWN_BYTES;
                    } catch (NumberFormatException ignored) {
                        return UriSourceMetadata.UNKNOWN_BYTES;
                    }
                }
                case Cursor.FIELD_TYPE_NULL:
                case Cursor.FIELD_TYPE_FLOAT:
                case Cursor.FIELD_TYPE_BLOB:
                default:
                    return UriSourceMetadata.UNKNOWN_BYTES;
            }
        }
    }
}
