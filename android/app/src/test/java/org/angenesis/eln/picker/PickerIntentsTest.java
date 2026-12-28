package org.angenesis.eln.picker;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;

public class PickerIntentsTest {

    // --- Photo Picker selection & capabilities clamping ---

    @Test
    public void plan_api33WithPhotoPicker_usesPhotoPickerWithoutOrderedSelection() {
        var request = PickerRequest.visualMedia(10);
        var capabilities = new PickerCapabilities(33, true, 100);

        PickerLaunchSpec spec = PickerIntents.plan(request, capabilities);

        assertEquals(PickerTransport.PHOTO_PICKER, spec.transport());
        assertEquals(Collections.singletonList("image/*"), spec.mimeTypes());
        assertTrue(spec.allowMultiple());
        assertEquals(10, spec.effectiveMaxItems());
        assertFalse(spec.requestOrderedSelection());
        assertFalse(spec.fallbackUsed());
        assertNull(spec.fallbackReason());
    }

    @Test
    public void plan_api34WithPhotoPicker_disablesOrderedSelection() {
        var request = PickerRequest.visualMedia(10);
        var capabilities = new PickerCapabilities(34, true, 100);

        PickerLaunchSpec spec = PickerIntents.plan(request, capabilities);

        assertEquals(PickerTransport.PHOTO_PICKER, spec.transport());
        assertTrue(spec.allowMultiple());
        assertEquals(10, spec.effectiveMaxItems());
        assertFalse(spec.requestOrderedSelection());
        assertFalse(spec.fallbackUsed());
    }

    @Test
    public void plan_api35And36MultiSelect_enablesOrderedSelection() {
        var request = PickerRequest.visualMedia(25);

        PickerLaunchSpec spec35 = PickerIntents.plan(request, new PickerCapabilities(35, true, 100));
        assertEquals(PickerTransport.PHOTO_PICKER, spec35.transport());
        assertTrue(spec35.allowMultiple());
        assertEquals(25, spec35.effectiveMaxItems());
        assertTrue(spec35.requestOrderedSelection());
        assertFalse(spec35.fallbackUsed());
        assertNull(spec35.fallbackReason());

        PickerLaunchSpec spec36 = PickerIntents.plan(request, new PickerCapabilities(36, true, 100));
        assertEquals(PickerTransport.PHOTO_PICKER, spec36.transport());
        assertTrue(spec36.allowMultiple());
        assertEquals(25, spec36.effectiveMaxItems());
        assertTrue(spec36.requestOrderedSelection());
        assertFalse(spec36.fallbackUsed());
        assertNull(spec36.fallbackReason());
    }

    @Test
    public void plan_clampsToPhotoPickerMaxLimitAndHandlesZeroUnlimited() {
        var request = PickerRequest.visualMedia(50);

        PickerLaunchSpec clamped = PickerIntents.plan(request, new PickerCapabilities(35, true, 12));
        assertEquals(PickerTransport.PHOTO_PICKER, clamped.transport());
        assertTrue(clamped.allowMultiple());
        assertEquals(12, clamped.effectiveMaxItems());
        assertTrue(clamped.requestOrderedSelection());

        PickerLaunchSpec unclamped = PickerIntents.plan(request, new PickerCapabilities(35, true, 0));
        assertEquals(PickerTransport.PHOTO_PICKER, unclamped.transport());
        assertTrue(unclamped.allowMultiple());
        assertEquals(50, unclamped.effectiveMaxItems());
        assertTrue(unclamped.requestOrderedSelection());
    }

    @Test
    public void plan_effectiveMaxItemsOne_disablesMultiSelectAndOrderedSelection() {
        // Explicit single-item request on API 35
        PickerLaunchSpec singleReq =
                PickerIntents.plan(PickerRequest.visualMedia(1), new PickerCapabilities(35, true, 100));
        assertEquals(PickerTransport.PHOTO_PICKER, singleReq.transport());
        assertFalse(singleReq.allowMultiple());
        assertEquals(1, singleReq.effectiveMaxItems());
        assertFalse(singleReq.requestOrderedSelection());
        assertFalse(singleReq.fallbackUsed());

        // Multi-item request clamped to platform limit of 1 on API 36
        PickerLaunchSpec clampedToOne =
                PickerIntents.plan(PickerRequest.visualMedia(10), new PickerCapabilities(36, true, 1));
        assertEquals(PickerTransport.PHOTO_PICKER, clampedToOne.transport());
        assertFalse(clampedToOne.allowMultiple());
        assertEquals(1, clampedToOne.effectiveMaxItems());
        assertFalse(clampedToOne.requestOrderedSelection());
        assertFalse(clampedToOne.fallbackUsed());
    }

    @Test
    public void plan_supportedVisualMimeTypes_usePhotoPicker() {
        var caps = new PickerCapabilities(35, true, 50);

        PickerLaunchSpec videoOnly =
                PickerIntents.plan(
                        new PickerRequest(PickerMode.VISUAL_MEDIA, List.of("video/*"), 5, false), caps);
        assertEquals(PickerTransport.PHOTO_PICKER, videoOnly.transport());
        assertFalse(videoOnly.fallbackUsed());

        PickerLaunchSpec imageAndVideo =
                PickerIntents.plan(
                        new PickerRequest(
                                PickerMode.VISUAL_MEDIA, List.of("IMAGE/*", "VIDEO/*"), 5, false),
                        caps);
        assertEquals(PickerTransport.PHOTO_PICKER, imageAndVideo.transport());
        assertFalse(imageAndVideo.fallbackUsed());

        PickerLaunchSpec videoAndImage =
                PickerIntents.plan(
                        new PickerRequest(
                                PickerMode.VISUAL_MEDIA, List.of("video/*", "image/*"), 5, false),
                        caps);
        assertEquals(PickerTransport.PHOTO_PICKER, videoAndImage.transport());
        assertFalse(videoAndImage.fallbackUsed());

        PickerLaunchSpec singleSubtype =
                PickerIntents.plan(
                        new PickerRequest(PickerMode.VISUAL_MEDIA, List.of("image/png"), 5, false),
                        caps);
        assertEquals(PickerTransport.PHOTO_PICKER, singleSubtype.transport());
        assertFalse(singleSubtype.fallbackUsed());
    }

    // --- Automatic and forced SAF fallbacks ---

    @Test
    public void plan_photoPickerUnavailableOnApi24And29_fallsBackToSaf() {
        var multiReq = PickerRequest.visualMedia(10);
        PickerLaunchSpec api24 = PickerIntents.plan(multiReq, new PickerCapabilities(24, false, 0));
        assertEquals(PickerTransport.SAF_OPEN_DOCUMENT, api24.transport());
        assertTrue(api24.allowMultiple());
        assertEquals(10, api24.effectiveMaxItems());
        assertFalse(api24.requestOrderedSelection());
        assertTrue(api24.fallbackUsed());
        assertEquals(PickerLaunchSpec.FALLBACK_PHOTO_PICKER_UNAVAILABLE, api24.fallbackReason());

        var singleReq = PickerRequest.visualMedia(1);
        PickerLaunchSpec api29 = PickerIntents.plan(singleReq, new PickerCapabilities(29, false, 0));
        assertEquals(PickerTransport.SAF_OPEN_DOCUMENT, api29.transport());
        assertFalse(api29.allowMultiple());
        assertEquals(1, api29.effectiveMaxItems());
        assertFalse(api29.requestOrderedSelection());
        assertTrue(api29.fallbackUsed());
        assertEquals(PickerLaunchSpec.FALLBACK_PHOTO_PICKER_UNAVAILABLE, api29.fallbackReason());
    }

    @Test
    public void plan_nonVisualMimeTypes_fallsBackToSaf() {
        var caps = new PickerCapabilities(35, true, 100);

        PickerLaunchSpec pdf =
                PickerIntents.plan(
                        new PickerRequest(
                                PickerMode.VISUAL_MEDIA, List.of("application/pdf"), 5, false),
                        caps);
        assertEquals(PickerTransport.SAF_OPEN_DOCUMENT, pdf.transport());
        assertTrue(pdf.fallbackUsed());
        assertEquals(PickerLaunchSpec.FALLBACK_NON_VISUAL_MIME, pdf.fallbackReason());
        assertFalse(pdf.requestOrderedSelection());

        PickerLaunchSpec wildcard =
                PickerIntents.plan(
                        new PickerRequest(PickerMode.VISUAL_MEDIA, List.of("*/*"), 5, false), caps);
        assertEquals(PickerTransport.SAF_OPEN_DOCUMENT, wildcard.transport());
        assertTrue(wildcard.fallbackUsed());
        assertEquals(PickerLaunchSpec.FALLBACK_NON_VISUAL_MIME, wildcard.fallbackReason());

        PickerLaunchSpec mixed =
                PickerIntents.plan(
                        new PickerRequest(
                                PickerMode.VISUAL_MEDIA,
                                List.of("image/*", "application/pdf"),
                                5,
                                false),
                        caps);
        assertEquals(PickerTransport.SAF_OPEN_DOCUMENT, mixed.transport());
        assertTrue(mixed.fallbackUsed());
        assertEquals(PickerLaunchSpec.FALLBACK_NON_VISUAL_MIME, mixed.fallbackReason());

        PickerLaunchSpec multipleSubtypes =
                PickerIntents.plan(
                        new PickerRequest(
                                PickerMode.VISUAL_MEDIA,
                                List.of("image/jpeg", "image/png"),
                                5,
                                false),
                        caps);
        assertEquals(PickerTransport.SAF_OPEN_DOCUMENT, multipleSubtypes.transport());
        assertTrue(multipleSubtypes.fallbackUsed());
        assertEquals(PickerLaunchSpec.FALLBACK_NON_VISUAL_MIME, multipleSubtypes.fallbackReason());
    }

    @Test
    public void plan_forcedSafFallback_usesSafWithForcedReason() {
        var request = PickerRequest.visualMediaWithSafFallback(8);

        PickerLaunchSpec onApi35 = PickerIntents.plan(request, new PickerCapabilities(35, true, 100));
        assertEquals(PickerTransport.SAF_OPEN_DOCUMENT, onApi35.transport());
        assertTrue(onApi35.allowMultiple());
        assertEquals(8, onApi35.effectiveMaxItems());
        assertFalse(onApi35.requestOrderedSelection());
        assertTrue(onApi35.fallbackUsed());
        assertEquals(PickerLaunchSpec.FALLBACK_FORCED_SAF, onApi35.fallbackReason());

        // Forced SAF takes precedence even when Photo Picker is unavailable.
        PickerLaunchSpec onApi24 = PickerIntents.plan(request, new PickerCapabilities(24, false, 0));
        assertEquals(PickerTransport.SAF_OPEN_DOCUMENT, onApi24.transport());
        assertTrue(onApi24.fallbackUsed());
        assertEquals(PickerLaunchSpec.FALLBACK_FORCED_SAF, onApi24.fallbackReason());
    }

    @Test
    public void plan_documentsMode_alwaysSelectsSafWithoutFallback() {
        var caps = new PickerCapabilities(36, true, 100);

        PickerLaunchSpec defaultDocs = PickerIntents.plan(PickerRequest.documents(), caps);
        assertEquals(PickerTransport.SAF_OPEN_DOCUMENT, defaultDocs.transport());
        assertEquals(Collections.singletonList("*/*"), defaultDocs.mimeTypes());
        assertTrue(defaultDocs.allowMultiple());
        assertEquals(PickerRequest.DEFAULT_MAX_ITEMS, defaultDocs.effectiveMaxItems());
        assertFalse(defaultDocs.requestOrderedSelection());
        assertFalse(defaultDocs.fallbackUsed());
        assertNull(defaultDocs.fallbackReason());

        // Even with image/* MIME, DOCUMENTS mode uses SAF without marking fallbackUsed.
        PickerLaunchSpec imageDocs =
                PickerIntents.plan(PickerRequest.documents(List.of("image/*"), 1), caps);
        assertEquals(PickerTransport.SAF_OPEN_DOCUMENT, imageDocs.transport());
        assertFalse(imageDocs.allowMultiple());
        assertEquals(1, imageDocs.effectiveMaxItems());
        assertFalse(imageDocs.requestOrderedSelection());
        assertFalse(imageDocs.fallbackUsed());
        assertNull(imageDocs.fallbackReason());
    }

    @Test
    public void plan_rejectsNullArguments() {
        var request = PickerRequest.visualMedia();
        var caps = new PickerCapabilities(35, true, 50);

        assertThrows(NullPointerException.class, () -> PickerIntents.plan((PickerRequest) null, caps));
        assertThrows(NullPointerException.class, () -> PickerIntents.plan(request, null));
    }

    // --- collectOrderedItems ---

    @Test
    public void collectOrderedItems_cancelledOrEmpty_returnsEmptyList() {
        assertTrue(PickerIntents.collectOrderedItems(false, "u1", List.of("u1", "u2")).isEmpty());
        assertTrue(PickerIntents.collectOrderedItems(false, null, Arrays.asList("u1", null, "u2")).isEmpty());
        assertTrue(PickerIntents.collectOrderedItems(true, null, null).isEmpty());
        assertTrue(PickerIntents.collectOrderedItems(true, null, Collections.emptyList()).isEmpty());
    }

    @Test
    public void collectOrderedItems_singlePrimaryData_returnsSingletonList() {
        assertEquals(
                List.of("u1"),
                PickerIntents.collectOrderedItems(true, "u1", null));
        assertEquals(
                List.of("u1"),
                PickerIntents.collectOrderedItems(true, "u1", Collections.emptyList()));
    }

    @Test
    public void collectOrderedItems_preservesClipOrderAndDeduplicatesPrimaryData() {
        // Exact order preserved
        List<String> clipOnly =
                PickerIntents.collectOrderedItems(true, null, List.of("u3", "u1", "u2"));
        assertEquals(List.of("u3", "u1", "u2"), clipOnly);

        // Classic Android duplication: primaryData == clipItems.get(0) is NOT duplicated
        List<String> classicDup =
                PickerIntents.collectOrderedItems(true, "u1", List.of("u1", "u2", "u3"));
        assertEquals(List.of("u1", "u2", "u3"), classicDup);

        // primaryData present later in clipItems is also NOT duplicated
        List<String> midDup =
                PickerIntents.collectOrderedItems(true, "u2", List.of("u1", "u2", "u3"));
        assertEquals(List.of("u1", "u2", "u3"), midDup);

        // Distinct primaryData is prepended before clipItems
        List<String> distinctPrimary =
                PickerIntents.collectOrderedItems(true, "u0", List.of("u1", "u2"));
        assertEquals(List.of("u0", "u1", "u2"), distinctPrimary);
        assertThrows(UnsupportedOperationException.class, () -> distinctPrimary.add("u3"));
    }

    @Test
    public void collectOrderedItems_preservesNullPlaceholdersAndExactSelectionIndices() {
        // [URI A, plainText (null), URI B] MUST preserve length 3 and keep URI B at index 2!
        List<String> mixed =
                PickerIntents.collectOrderedItems(true, null, Arrays.asList("uriA", null, "uriB"));
        assertEquals(3, mixed.size());
        assertEquals("uriA", mixed.get(0));
        assertNull(mixed.get(1));
        assertEquals("uriB", mixed.get(2));
        assertThrows(UnsupportedOperationException.class, () -> mixed.add("uriC"));

        // Plain-text-only ClipData ([null]) MUST NOT collapse to empty/cancelled!
        List<String> singleNull =
                PickerIntents.collectOrderedItems(true, null, Collections.singletonList(null));
        assertEquals(1, singleNull.size());
        assertNull(singleNull.get(0));

        List<String> allNulls =
                PickerIntents.collectOrderedItems(true, null, Arrays.asList(null, null));
        assertEquals(2, allNulls.size());
        assertNull(allNulls.get(0));
        assertNull(allNulls.get(1));

        // Primary data deduplicated when present, or prepended ahead of null-containing clipItems
        List<String> primaryDupWithNull =
                PickerIntents.collectOrderedItems(true, "uriA", Arrays.asList("uriA", null, "uriB"));
        assertEquals(Arrays.asList("uriA", null, "uriB"), primaryDupWithNull);

        List<String> primaryWithAllNullClip =
                PickerIntents.collectOrderedItems(true, "u1", Arrays.asList(null, null));
        assertEquals(Arrays.asList("u1", null, null), primaryWithAllNullClip);

        List<String> mutableClip = new ArrayList<>(Arrays.asList(null, "u1", null, "u2", null));
        List<String> withNulls =
                PickerIntents.collectOrderedItems(true, "u0", mutableClip);
        mutableClip.set(0, "mutated");
        assertEquals(Arrays.asList("u0", null, "u1", null, "u2", null), withNulls);
        assertThrows(UnsupportedOperationException.class, () -> withNulls.add("u3"));
    }

    // --- Validation of PickerRequest, PickerCapabilities, PickerLaunchSpec, PickerResult ---

    @Test
    public void pickerRequest_validationAndMimeDeduplication() {
        assertThrows(
                NullPointerException.class,
                () -> new PickerRequest(null, List.of("image/*"), 1, false));
        assertThrows(IllegalArgumentException.class, () -> PickerRequest.visualMedia(0));
        assertThrows(IllegalArgumentException.class, () -> PickerRequest.visualMedia(-5));

        // Null or empty mimeTypes fall back to mode defaults
        assertEquals(
                List.of("image/*"),
                new PickerRequest(PickerMode.VISUAL_MEDIA, null, 2, false).mimeTypes());
        assertEquals(
                List.of("*/*"),
                new PickerRequest(PickerMode.DOCUMENTS, Collections.emptyList(), 2, false).mimeTypes());

        // Rejects invalid MIME entries (including RFC 2045 token & wildcard violations)
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(Arrays.asList("application/pdf", null), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of(""), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("   "), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/png\n"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/\u0000png"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/png\u007f"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/png\u0085"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image /png"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/p\u00a0ng"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("/png"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/png/extra"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("*/pdf"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/p*ng"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/**"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/png;charset=utf-8"), 2));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerRequest.documents(List.of("image/p(n)g"), 2));

        // Normalizes to lowercase and deduplicates trimmed MIME types in first-seen order
        var req =
                PickerRequest.documents(
                        List.of(
                                "APPLICATION/PDF",
                                " Image/JPEG ",
                                "application/pdf",
                                "text/csv",
                                "IMAGE/jpeg"),
                        5);
        assertEquals(List.of("application/pdf", "image/jpeg", "text/csv"), req.mimeTypes());
        assertTrue(req.isMultiSelect());
        assertFalse(PickerRequest.visualMedia(1).isMultiSelect());
        assertThrows(UnsupportedOperationException.class, () -> req.mimeTypes().add("text/plain"));

        // Uppercase + lowercase duplicate visual MIME deduplicates to single "image/*" -> PHOTO_PICKER
        var visualDupCase =
                new PickerRequest(
                        PickerMode.VISUAL_MEDIA, List.of("IMAGE/*", "image/*"), 5, false);
        assertEquals(List.of("image/*"), visualDupCase.mimeTypes());
        PickerLaunchSpec spec =
                PickerIntents.plan(visualDupCase, new PickerCapabilities(35, true, 50));
        assertEquals(PickerTransport.PHOTO_PICKER, spec.transport());
        assertEquals(List.of("image/*"), spec.mimeTypes());
        assertFalse(spec.fallbackUsed());
        assertNull(spec.fallbackReason());
    }

    @Test
    public void pickerCapabilitiesAndLaunchSpecAndResult_validation() {
        assertThrows(IllegalArgumentException.class, () -> new PickerCapabilities(0, false, 0));
        assertThrows(IllegalArgumentException.class, () -> new PickerCapabilities(-1, true, 10));
        assertThrows(IllegalArgumentException.class, () -> new PickerCapabilities(33, true, -1));

        assertThrows(
                NullPointerException.class,
                () -> new PickerLaunchSpec(null, List.of("image/*"), true, 5, false, false, null));
        assertThrows(
                NullPointerException.class,
                () -> new PickerLaunchSpec(
                        PickerTransport.PHOTO_PICKER, null, true, 5, false, false, null));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerLaunchSpec(
                        PickerTransport.PHOTO_PICKER,
                        Collections.emptyList(),
                        true,
                        5,
                        false,
                        false,
                        null));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerLaunchSpec(
                        PickerTransport.PHOTO_PICKER,
                        Arrays.asList("image/*", "  "),
                        true,
                        5,
                        false,
                        false,
                        null));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerLaunchSpec(
                        PickerTransport.PHOTO_PICKER, List.of("image/*"), false, 0, false, false, null));

        // Cross-field invariants on PickerLaunchSpec
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerLaunchSpec(
                        PickerTransport.PHOTO_PICKER, List.of("image/*"), true, 1, false, false, null));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerLaunchSpec(
                        PickerTransport.SAF_OPEN_DOCUMENT, List.of("image/*"), true, 5, true, false, null));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerLaunchSpec(
                        PickerTransport.PHOTO_PICKER, List.of("image/*"), false, 1, true, false, null));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerLaunchSpec(
                        PickerTransport.SAF_OPEN_DOCUMENT, List.of("image/*"), true, 5, false, true, null));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerLaunchSpec(
                        PickerTransport.SAF_OPEN_DOCUMENT, List.of("image/*"), true, 5, false, true, "  "));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerLaunchSpec(
                        PickerTransport.SAF_OPEN_DOCUMENT,
                        List.of("image/*"),
                        true,
                        5,
                        false,
                        false,
                        PickerLaunchSpec.FALLBACK_FORCED_SAF));

        // Defensive trim + lowercase on PickerLaunchSpec.mimeTypes
        var mutableMimes = new ArrayList<>(List.of(" IMAGE/* "));
        var spec =
                new PickerLaunchSpec(
                        PickerTransport.PHOTO_PICKER, mutableMimes, true, 5, true, false, null);
        mutableMimes.add("video/*");
        assertEquals(List.of("image/*"), spec.mimeTypes());
        assertThrows(UnsupportedOperationException.class, () -> spec.mimeTypes().add("text/plain"));

        // Pure-JVM PickerResult checks without touching android.net.Uri stubs
        var cancelled = PickerResult.cancelled(PickerTransport.PHOTO_PICKER);
        assertTrue(cancelled.cancelled());
        assertTrue(cancelled.isEmpty());
        assertEquals(0, cancelled.invalidItemCount());
        assertEquals(0, cancelled.validUriCount());
        assertFalse(cancelled.hasInvalidItems());
        assertEquals(PickerTransport.PHOTO_PICKER, cancelled.transport());
        assertThrows(
                NullPointerException.class,
                () -> new PickerResult(true, null, Collections.emptyList()));
        assertThrows(
                IllegalArgumentException.class,
                () -> new PickerResult(false, PickerTransport.PHOTO_PICKER, Collections.emptyList()));
        assertThrows(
                IllegalArgumentException.class,
                () -> PickerResult.selected(PickerTransport.SAF_OPEN_DOCUMENT, Collections.emptyList()));
    }

    @Test
    public void pickerResult_allowsInvalidNullPlaceholdersAndSanitizesToString() throws Exception {
        // Plain-text-only ClipData entries produce non-cancelled PickerResult with null placeholders
        PickerResult twoNulls =
                PickerResult.selected(
                        PickerTransport.SAF_OPEN_DOCUMENT, Arrays.asList(null, null));
        assertFalse(twoNulls.cancelled());
        assertFalse(twoNulls.isEmpty());
        assertEquals(2, twoNulls.uris().size());
        assertNull(twoNulls.uris().get(0));
        assertNull(twoNulls.uris().get(1));
        assertEquals(2, twoNulls.invalidItemCount());
        assertEquals(0, twoNulls.validUriCount());
        assertTrue(twoNulls.hasInvalidItems());
        assertThrows(UnsupportedOperationException.class, () -> twoNulls.uris().add(null));

        PickerResult singleNull =
                PickerResult.selected(
                        PickerTransport.SAF_OPEN_DOCUMENT, Collections.singletonList(null));
        assertFalse(singleNull.cancelled());
        assertEquals(1, singleNull.uris().size());
        assertEquals(1, singleNull.invalidItemCount());
        assertEquals(0, singleNull.validUriCount());
        assertTrue(singleNull.hasInvalidItems());
        assertThrows(UnsupportedOperationException.class, () -> singleNull.uris().clear());

        // Must explicitly override Record.toString() and never format raw URI entries
        assertEquals(PickerResult.class, PickerResult.class.getDeclaredMethod("toString").getDeclaringClass());
        assertEquals(
                "PickerResult[cancelled=false, transport=SAF_OPEN_DOCUMENT, itemCount=2, invalidItemCount=2]",
                twoNulls.toString());
        assertEquals(
                "PickerResult[cancelled=true, transport=PHOTO_PICKER, itemCount=0, invalidItemCount=0]",
                PickerResult.cancelled(PickerTransport.PHOTO_PICKER).toString());
        assertFalse(twoNulls.toString().contains("uris="));
        assertFalse(twoNulls.toString().contains("null"));

        // UriSourceMetadata.toString() must also never echo raw untrusted provider displayName/mediaType
        var rawMeta =
                new UriSourceMetadata(
                        "content://secret-authority/document/primary:lab/token=xyz",
                        "application/x-secret-path",
                        128L);
        String metaString = rawMeta.toString();
        assertEquals(
                "UriSourceMetadata[hasDisplayName=true, hasMediaType=true, declaredBytes=128]",
                metaString);
        assertFalse(metaString.contains("content://"));
        assertFalse(metaString.contains("secret-authority"));
        assertFalse(metaString.contains("token=xyz"));
        assertFalse(metaString.contains("x-secret-path"));
    }

    // --- UriSourceResolver pure-Java helpers ---

    @Test
    public void countCodePoints_handlesAsciiChineseEmojiAndUnpairedSurrogates() {
        assertEquals(0, UriSourceResolver.countCodePoints(null));
        assertEquals(0, UriSourceResolver.countCodePoints(""));
        assertEquals(5, UriSourceResolver.countCodePoints("hello"));
        assertEquals(4, UriSourceResolver.countCodePoints("实验记录"));
        assertEquals(2, UriSourceResolver.countCodePoints("🧪📄"));
        assertEquals(5, UriSourceResolver.countCodePoints("A🧪中📄Z"));
        // Unpaired high/low surrogates each count as 1 unit without throwing
        assertEquals(3, UriSourceResolver.countCodePoints("a\uD83Db"));
        assertEquals(3, UriSourceResolver.countCodePoints("a\uDE00b"));
    }

    @Test
    public void normalizeDisplayName_preservesDuplicatesChineseEmojiAndStripsTraversal() {
        // Duplicate names preserved verbatim across different selection indices
        assertEquals("page.jpg", UriSourceResolver.normalizeDisplayName("page.jpg", 0, "image/jpeg"));
        assertEquals("page.jpg", UriSourceResolver.normalizeDisplayName("page.jpg", 1, "image/jpeg"));

        // Chinese and emoji characters preserved
        assertEquals(
                "实验记录-2026🧪.jpg",
                UriSourceResolver.normalizeDisplayName("实验记录-2026🧪.jpg", 0, "image/jpeg"));

        // Unix & Windows path traversal stripped to basename
        assertEquals(
                "passwd",
                UriSourceResolver.normalizeDisplayName("../../etc/passwd", 0, "text/plain"));
        assertEquals(
                "sample.csv",
                UriSourceResolver.normalizeDisplayName("C:\\Users\\lab\\data\\sample.csv", 0, "text/csv"));
        assertEquals(
                "photo.png",
                UriSourceResolver.normalizeDisplayName("dir/sub\\nested/photo.png", 0, "image/png"));
        // Trailing slash yields empty basename -> fallback
        assertEquals(
                "import-1.png",
                UriSourceResolver.normalizeDisplayName("folder/sub/", 0, "image/png"));
    }

    @Test
    public void normalizeDisplayName_rejectsUrisDotsControlCharsAndUnpairedSurrogates() {
        assertEquals(
                "import-1.jpg",
                UriSourceResolver.normalizeDisplayName(
                        "content://media/external/images/media/42", 0, "image/jpeg"));
        assertEquals(
                "import-2.pdf",
                UriSourceResolver.normalizeDisplayName(
                        "CONTENT://com.android.providers.downloads/document/99", 1, "application/pdf"));
        assertEquals(
                "import-3.bin",
                UriSourceResolver.normalizeDisplayName(
                        "file:///data/user/0/org.angenesis.eln/cache/x.bin",
                        2,
                        "application/octet-stream"));
        assertEquals(
                "import-4.txt",
                UriSourceResolver.normalizeDisplayName("https://example.com/a.txt", 3, "text/plain"));

        assertEquals("import-1.jpg", UriSourceResolver.normalizeDisplayName(".", 0, "image/jpeg"));
        assertEquals("import-2.jpg", UriSourceResolver.normalizeDisplayName("..", 1, "image/jpeg"));
        assertEquals("import-1.bin", UriSourceResolver.normalizeDisplayName(null, -3, null));
        assertEquals("import-1.bin", UriSourceResolver.normalizeDisplayName("   \t\r\n  ", 0, "x/unknown"));

        // Strips NUL, control chars, and unpaired surrogates while preserving valid emoji surrogate pairs
        String dirty = "\u0000\u0007lab_\uD83Dreport\uDE00_\u001F🧪\u007F.png";
        assertEquals(
                "lab_report_🧪.png",
                UriSourceResolver.normalizeDisplayName(dirty, 0, "image/png"));
    }

    @Test
    public void normalizeDisplayName_sanitizesNbspC1BidiOverridesAndGeneralUriSchemes() {
        // NBSP, narrow NBSP, figure space treated as whitespace
        assertEquals(
                "import-1.bin",
                UriSourceResolver.normalizeDisplayName("\u00A0\u202F\u2007", 0, "application/octet-stream"));
        assertEquals(
                "report.jpg",
                UriSourceResolver.normalizeDisplayName("\u00A0report.jpg\u00A0", 0, "image/jpeg"));
        assertEquals(
                "import-2.jpg",
                UriSourceResolver.normalizeDisplayName("dir/\u00A0..\u00A0", 1, "image/jpeg"));

        // C1 control chars (0x80..0x9F), BiDi overrides (U+202A..U+202E), isolates (U+2066..U+2069), BOM (U+FEFF)
        assertEquals(
                "gpj.exe",
                UriSourceResolver.normalizeDisplayName("\u202Egpj.exe", 0, "application/octet-stream"));
        assertEquals(
                "import-1.png",
                UriSourceResolver.normalizeDisplayName("\u202E\u2066\uFEFF\u0085", 0, "image/png"));
        assertEquals(
                "lab_notes.pdf",
                UriSourceResolver.normalizeDisplayName(
                        "\uFEFF\u202Alab_\u0085\u2066notes\u2069\u009F.pdf", 0, "application/pdf"));

        // General URI schemes (data:, blob:, android.resource:, content:, file:, custom://)
        assertEquals(
                "import-1.txt",
                UriSourceResolver.normalizeDisplayName(
                        "data:text/plain;base64,SGVsbG8=", 0, "text/plain"));
        assertEquals(
                "import-2.png",
                UriSourceResolver.normalizeDisplayName(
                        "android.resource://org.angenesis.eln/drawable/icon.png", 1, "image/png"));
        assertEquals(
                "import-3.png",
                UriSourceResolver.normalizeDisplayName(
                        "android.resource:12345", 2, "image/png"));
        assertEquals(
                "import-4.bin",
                UriSourceResolver.normalizeDisplayName(
                        "blob:https://example.com/uuid-1", 3, "application/octet-stream"));
        assertEquals(
                "import-5.pdf",
                UriSourceResolver.normalizeDisplayName(
                        "ftp://files.lab.local/protocol.pdf", 4, "application/pdf"));
        assertEquals(
                "import-6.csv",
                UriSourceResolver.normalizeDisplayName(
                        "s3+v2.0-eu://bucket/data.csv", 5, "text/csv"));
        assertEquals(
                "import-7.txt",
                UriSourceResolver.normalizeDisplayName(
                        "\u00A0data:text/plain,hello", 6, "text/plain"));

        // Does NOT infer MIME type from data: or android.resource:// display names
        assertEquals(
                UriSourceResolver.FALLBACK_MEDIA_TYPE,
                UriSourceResolver.normalizeMediaType(
                        null, "android.resource://org.angenesis.eln/raw/sample.pdf"));
        assertEquals(
                UriSourceResolver.FALLBACK_MEDIA_TYPE,
                UriSourceResolver.normalizeMediaType(null, "data:application/pdf;base64,JVBERi0.pdf"));

        // Regular filename containing a colon (not a URI scheme) is still preserved
        assertEquals(
                "experiment:2026-01.csv",
                UriSourceResolver.normalizeDisplayName("experiment:2026-01.csv", 0, "text/csv"));

        // Extension containing NBSP is not preserved across 255-code-point truncation
        String nbspExt = "y".repeat(255) + ".a\u00A0b";
        String truncatedNbspExt =
                UriSourceResolver.normalizeDisplayName(nbspExt, 0, "application/octet-stream");
        assertEquals(255, UriSourceResolver.countCodePoints(truncatedNbspExt));
        assertEquals("y".repeat(255), truncatedNbspExt);
    }

    @Test
    public void normalizeDisplayName_truncatesOver255CodePointsOnCodePointBoundary() {
        // ASCII stem + short extension preserved
        String longAscii = "a".repeat(300) + ".jpeg";
        String truncatedAscii =
                UriSourceResolver.normalizeDisplayName(longAscii, 0, "image/jpeg");
        assertEquals(UriSourceResolver.MAX_NAME_CODE_POINTS, UriSourceResolver.countCodePoints(truncatedAscii));
        assertTrue(truncatedAscii.endsWith(".jpeg"));
        assertEquals("a".repeat(250) + ".jpeg", truncatedAscii);

        // Emoji stem (each emoji is 2 UTF-16 chars / 1 code point) + .png preserved cleanly
        String longEmoji = "🧪".repeat(260) + ".png";
        String truncatedEmoji =
                UriSourceResolver.normalizeDisplayName(longEmoji, 0, "image/png");
        assertEquals(UriSourceResolver.MAX_NAME_CODE_POINTS, UriSourceResolver.countCodePoints(truncatedEmoji));
        assertTrue(truncatedEmoji.endsWith(".png"));
        assertEquals("🧪".repeat(251) + ".png", truncatedEmoji);
        assertNoUnpairedSurrogates(truncatedEmoji);

        // No extension -> plain 255 code point truncation
        String longNoExt = "中".repeat(270);
        String truncatedNoExt =
                UriSourceResolver.normalizeDisplayName(longNoExt, 0, "application/octet-stream");
        assertEquals(255, UriSourceResolver.countCodePoints(truncatedNoExt));
        assertEquals("中".repeat(255), truncatedNoExt);

        // Oversized extension (> 16 code points) or extension with whitespace is NOT specially preserved
        String longExt = "x".repeat(250) + ".verylongextension123";
        String truncatedLongExt =
                UriSourceResolver.normalizeDisplayName(longExt, 0, "application/octet-stream");
        assertEquals(255, UriSourceResolver.countCodePoints(truncatedLongExt));
        assertFalse(truncatedLongExt.endsWith(".verylongextension123"));

        String spaceExt = "y".repeat(255) + ".a b";
        String truncatedSpaceExt =
                UriSourceResolver.normalizeDisplayName(spaceExt, 0, "application/octet-stream");
        assertEquals(255, UriSourceResolver.countCodePoints(truncatedSpaceExt));
        assertEquals("y".repeat(255), truncatedSpaceExt);
    }

    @Test
    public void normalizeMediaType_normalizesInfersAndFallsBackCleanly() {
        // Explicit valid MIME normalized (trimmed, lowercased, parameters stripped)
        assertEquals(
                "text/plain",
                UriSourceResolver.normalizeMediaType("  Text/Plain ; charset=utf-8 ", "ignored.pdf"));
        assertEquals(
                "image/jpeg",
                UriSourceResolver.normalizeMediaType("IMAGE/JPEG", null));

        // Wildcard, blank, malformed, or control-char MIME falls back to displayName inference
        assertEquals(
                "application/pdf",
                UriSourceResolver.normalizeMediaType("*/*", "protocol/report.PDF"));
        assertEquals(
                "image/png",
                UriSourceResolver.normalizeMediaType("   ", "gel.png"));
        assertEquals(
                "text/csv",
                UriSourceResolver.normalizeMediaType("image/*", "measurements.csv"));
        assertEquals(
                "application/json",
                UriSourceResolver.normalizeMediaType("invalid-no-slash", "meta.json"));
        assertEquals(
                "text/markdown",
                UriSourceResolver.normalizeMediaType("text/plain\n", "notes.md"));
        assertEquals(
                "video/mp4",
                UriSourceResolver.normalizeMediaType("image/j(p)g", "clip.mp4"));

        // Does NOT infer from URI-like display name
        assertEquals(
                UriSourceResolver.FALLBACK_MEDIA_TYPE,
                UriSourceResolver.normalizeMediaType(null, "content://authority/doc/file.pdf"));

        // Unknown extension or null metadata falls back to application/octet-stream
        assertEquals(
                UriSourceResolver.FALLBACK_MEDIA_TYPE,
                UriSourceResolver.normalizeMediaType(null, "archive.unknownext"));
        assertEquals(
                UriSourceResolver.FALLBACK_MEDIA_TYPE,
                UriSourceResolver.normalizeMediaType("a/b/c", null));
        assertEquals(
                UriSourceResolver.FALLBACK_MEDIA_TYPE,
                UriSourceResolver.normalizeMediaType("application/" + "x".repeat(260), null));
    }

    private static void assertNoUnpairedSurrogates(String text) {
        for (int i = 0; i < text.length(); i++) {
            char ch = text.charAt(i);
            if (Character.isHighSurrogate(ch)) {
                assertTrue("Unpaired high surrogate at " + i, i + 1 < text.length());
                assertTrue(
                        "High surrogate not followed by low surrogate at " + i,
                        Character.isLowSurrogate(text.charAt(i + 1)));
                i++;
            } else {
                assertFalse("Unpaired low surrogate at " + i, Character.isLowSurrogate(ch));
            }
        }
    }
}
