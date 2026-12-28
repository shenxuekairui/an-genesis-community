package org.angenesis.eln.picker;

import android.app.Activity;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import androidx.activity.result.PickVisualMediaRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Objects;

/**
 * Pure launch planning, result ordering, and Android {@link Intent} adapters for native pickers.
 *
 * <p>All intents request only transient read access ({@link Intent#FLAG_GRANT_READ_URI_PERMISSION}).
 */
public final class PickerIntents {
    private static final int API_ORDERED_SELECTION = 35;

    private PickerIntents() {}

    /**
     * Pure-JVM launch planner translating a {@link PickerRequest} and device
     * {@link PickerCapabilities} into a concrete {@link PickerLaunchSpec}.
     */
    public static PickerLaunchSpec plan(PickerRequest request, PickerCapabilities capabilities) {
        Objects.requireNonNull(request, "request");
        Objects.requireNonNull(capabilities, "capabilities");

        switch (request.mode()) {
            case DOCUMENTS:
                return new PickerLaunchSpec(
                        PickerTransport.SAF_OPEN_DOCUMENT,
                        request.mimeTypes(),
                        request.isMultiSelect(),
                        request.maxItems(),
                        false,
                        false,
                        null);
            case VISUAL_MEDIA:
                return planVisualMedia(request, capabilities);
            default:
                throw new IllegalArgumentException("Unsupported picker mode: " + request.mode());
        }
    }

    /**
     * Pure-JVM ordered item collector that preserves exact {@code clipItems} order (including
     * {@code null} placeholders for non-URI entries) and prepends {@code primaryData} only when
     * absent from {@code clipItems}.
     */
    public static <T> List<T> collectOrderedItems(
            boolean resultOk, T primaryData, List<T> clipItems) {
        if (!resultOk) {
            return Collections.emptyList();
        }
        if (clipItems != null && !clipItems.isEmpty()) {
            var result = new ArrayList<T>(clipItems.size() + 1);
            if (primaryData != null && !containsElement(clipItems, primaryData)) {
                result.add(primaryData);
            }
            result.addAll(clipItems);
            return Collections.unmodifiableList(result);
        }
        if (primaryData != null) {
            return Collections.singletonList(primaryData);
        }
        return Collections.emptyList();
    }

    private static <T> boolean containsElement(List<T> items, T target) {
        for (T item : items) {
            if (Objects.equals(item, target)) {
                return true;
            }
        }
        return false;
    }

    public static PickerLaunchSpec plan(Context context, PickerRequest request) {
        Objects.requireNonNull(context, "context");
        Objects.requireNonNull(request, "request");
        return plan(request, PickerCapabilities.detect(context));
    }

    public static Intent createIntent(Context context, PickerRequest request) {
        Objects.requireNonNull(context, "context");
        Objects.requireNonNull(request, "request");
        return createIntent(context, plan(context, request));
    }

    public static Intent createIntent(Context context, PickerLaunchSpec spec) {
        Objects.requireNonNull(context, "context");
        Objects.requireNonNull(spec, "spec");

        switch (spec.transport()) {
            case PHOTO_PICKER:
                return createPhotoPickerIntent(context, spec);
            case SAF_OPEN_DOCUMENT:
                return createSafDocumentIntent(context, spec);
            default:
                throw new IllegalArgumentException("Unsupported picker transport: " + spec.transport());
        }
    }

    public static PickerResult parseActivityResult(
            PickerTransport transport, int resultCode, Intent data) {
        Objects.requireNonNull(transport, "transport");
        if (resultCode != Activity.RESULT_OK || data == null) {
            return PickerResult.cancelled(transport);
        }
        Uri primary = data.getData();
        ClipData clip = data.getClipData();
        List<Uri> clipUris = null;
        if (clip != null && clip.getItemCount() > 0) {
            int count = clip.getItemCount();
            clipUris = new ArrayList<>(count);
            for (int i = 0; i < count; i++) {
                ClipData.Item item = clip.getItemAt(i);
                clipUris.add(item != null ? item.getUri() : null);
            }
        }
        List<Uri> uris = collectOrderedItems(true, primary, clipUris);
        if (uris.isEmpty()) {
            return PickerResult.cancelled(transport);
        }
        return PickerResult.selected(transport, uris);
    }

    private static PickerLaunchSpec planVisualMedia(
            PickerRequest request, PickerCapabilities capabilities) {
        if (request.forceSafFallback()) {
            return new PickerLaunchSpec(
                    PickerTransport.SAF_OPEN_DOCUMENT,
                    request.mimeTypes(),
                    request.isMultiSelect(),
                    request.maxItems(),
                    false,
                    true,
                    PickerLaunchSpec.FALLBACK_FORCED_SAF);
        }
        if (!capabilities.photoPickerAvailable()) {
            return new PickerLaunchSpec(
                    PickerTransport.SAF_OPEN_DOCUMENT,
                    request.mimeTypes(),
                    request.isMultiSelect(),
                    request.maxItems(),
                    false,
                    true,
                    PickerLaunchSpec.FALLBACK_PHOTO_PICKER_UNAVAILABLE);
        }
        if (!isPhotoPickerExpressible(request.mimeTypes())) {
            return new PickerLaunchSpec(
                    PickerTransport.SAF_OPEN_DOCUMENT,
                    request.mimeTypes(),
                    request.isMultiSelect(),
                    request.maxItems(),
                    false,
                    true,
                    PickerLaunchSpec.FALLBACK_NON_VISUAL_MIME);
        }
        int effectiveMaxItems = capabilities.photoPickerMaxLimit() > 0
                ? Math.min(request.maxItems(), capabilities.photoPickerMaxLimit())
                : request.maxItems();
        boolean allowMultiple = effectiveMaxItems > 1;
        boolean requestOrderedSelection =
                allowMultiple && capabilities.sdkInt() >= API_ORDERED_SELECTION;
        return new PickerLaunchSpec(
                PickerTransport.PHOTO_PICKER,
                request.mimeTypes(),
                allowMultiple,
                effectiveMaxItems,
                requestOrderedSelection,
                false,
                null);
    }

    private static Intent createPhotoPickerIntent(Context context, PickerLaunchSpec spec) {
        PickVisualMediaRequest mediaRequest = new PickVisualMediaRequest.Builder()
                .setMediaType(resolveVisualMediaType(spec.mimeTypes()))
                .build();
        int effectiveMax = spec.effectiveMaxItems();
        int platformLimit = PickerCapabilities.detectPhotoPickerMaxLimit();
        if (platformLimit > 0) {
            effectiveMax = Math.min(effectiveMax, platformLimit);
        }
        boolean multi = spec.allowMultiple() && effectiveMax > 1;
        Intent intent = multi
                ? new ActivityResultContracts.PickMultipleVisualMedia(effectiveMax)
                        .createIntent(context, mediaRequest)
                : new ActivityResultContracts.PickVisualMedia()
                        .createIntent(context, mediaRequest);
        if (multi
                && spec.requestOrderedSelection()
                && Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM
                && MediaStore.ACTION_PICK_IMAGES.equals(intent.getAction())) {
            intent.putExtra(MediaStore.EXTRA_PICK_IMAGES_IN_ORDER, true);
        }
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        return intent;
    }

    private static Intent createSafDocumentIntent(Context context, PickerLaunchSpec spec) {
        String[] mimes = spec.mimeTypes().toArray(new String[0]);
        boolean multi = spec.allowMultiple() && spec.effectiveMaxItems() > 1;
        Intent intent = multi
                ? new ActivityResultContracts.OpenMultipleDocuments().createIntent(context, mimes)
                : new ActivityResultContracts.OpenDocument().createIntent(context, mimes);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        return intent;
    }

    private static boolean isPhotoPickerExpressible(List<String> mimeTypes) {
        if (mimeTypes == null || mimeTypes.isEmpty()) {
            return false;
        }
        if (mimeTypes.size() == 1) {
            String normalized = mimeTypes.get(0).toLowerCase(Locale.ROOT);
            if ("image/*".equals(normalized) || "video/*".equals(normalized)) {
                return true;
            }
            return isSingleVisualSubtype(normalized);
        }
        if (mimeTypes.size() == 2) {
            String first = mimeTypes.get(0).toLowerCase(Locale.ROOT);
            String second = mimeTypes.get(1).toLowerCase(Locale.ROOT);
            return ("image/*".equals(first) && "video/*".equals(second))
                    || ("video/*".equals(first) && "image/*".equals(second));
        }
        return false;
    }

    private static boolean isSingleVisualSubtype(String normalizedMime) {
        String subtype;
        if (normalizedMime.startsWith("image/")) {
            subtype = normalizedMime.substring("image/".length());
        } else if (normalizedMime.startsWith("video/")) {
            subtype = normalizedMime.substring("video/".length());
        } else {
            return false;
        }
        return !subtype.isEmpty() && !"*".equals(subtype) && subtype.indexOf('/') < 0;
    }

    private static ActivityResultContracts.PickVisualMedia.VisualMediaType resolveVisualMediaType(
            List<String> mimeTypes) {
        if (mimeTypes.size() == 1) {
            String normalized = mimeTypes.get(0).toLowerCase(Locale.ROOT);
            if ("image/*".equals(normalized)) {
                return ActivityResultContracts.PickVisualMedia.ImageOnly.INSTANCE;
            }
            if ("video/*".equals(normalized)) {
                return ActivityResultContracts.PickVisualMedia.VideoOnly.INSTANCE;
            }
            if (isSingleVisualSubtype(normalized)) {
                return new ActivityResultContracts.PickVisualMedia.SingleMimeType(normalized);
            }
        } else if (mimeTypes.size() == 2) {
            String first = mimeTypes.get(0).toLowerCase(Locale.ROOT);
            String second = mimeTypes.get(1).toLowerCase(Locale.ROOT);
            if (("image/*".equals(first) && "video/*".equals(second))
                    || ("video/*".equals(first) && "image/*".equals(second))) {
                return ActivityResultContracts.PickVisualMedia.ImageAndVideo.INSTANCE;
            }
        }
        throw new IllegalArgumentException(
                "MIME types are not expressible by Android Photo Picker: " + mimeTypes);
    }
}
