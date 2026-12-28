package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class SourceProofTest {
    private static final String SOURCE = "00000000-0000-4000-8000-000000000001";
    private static final String A = "00000000-0000-4000-8000-000000000002";
    private static final String B = "00000000-0000-4000-8000-000000000003";
    private static final String X = "00000000-0000-4000-8000-000000000004";
    private static final String Y = "00000000-0000-4000-8000-000000000005";
    private static final String OTHER = "00000000-0000-4000-8000-000000000006";
    private static final List<String> ORDER = Arrays.asList(A, B);

    private static String slot(String local, String file, String state) {
        return "{\"localFileId\":\"" + local + "\",\"fileId\":\"" + file + "\",\"state\":\"" + state + "\"}";
    }

    private static String response(String... rows) {
        return "{\"sourceId\":\"" + SOURCE + "\",\"version\":1,\"files\":[" + String.join(",", rows) + "]}";
    }

    private static final String FIRST = slot(A, X, "pending");
    private static final String SECOND = slot(B, Y, "pending");
    private static final String DONE = slot(A, X, "verified");
    private static final String OTHER_DONE = slot(B, Y, "verified");
    private static final String INITIAL = response(FIRST, SECOND);

    private static void reject(String json, List<String> ids, SourceProof.Receipt previous, String uploaded) {
        IOException failure = assertThrows(IOException.class, () -> SourceProof.verify(json, ids, previous, uploaded));
        assertEquals("INVALID_SOURCE_RECEIPT", failure.getMessage());
        assertNull(failure.getCause());
    }

    @Test public void acceptsOnlyEmptySlotsForTextOrExternal() throws Exception {
        List<String> empty = Collections.emptyList();
        var text = SourceProof.verify(response(), empty, null, null);
        assertEquals(SOURCE, text.sourceId());
        assertTrue(text.files().isEmpty());
        assertEquals(text, SourceProof.verify(response(), empty, text, null));
        reject(INITIAL, empty, null, null);
        reject(response(), empty, text, A);
        reject(response(), ORDER, null, null);
    }

    @Test public void ordersByDraftAndAdvancesOnlyPinnedSlots() throws Exception {
        var first = SourceProof.verify(response(SECOND, FIRST), ORDER, null, null);
        assertEquals(Arrays.asList(new SourceProof.Slot(A, X, false), new SourceProof.Slot(B, Y, false)), first.files());
        var next = SourceProof.verify(response(SECOND, DONE), ORDER, first, A);
        assertTrue(next.files().get(0).verified());
        assertFalse(next.files().get(1).verified());
        assertFalse(first.files().get(0).verified());
        var complete = SourceProof.verify(response(DONE, OTHER_DONE), ORDER, next, B);
        assertTrue(complete.files().get(1).verified());
        // After a lost PUT response, GET can prove multiple slots at once.
        assertEquals(complete, SourceProof.verify(response(OTHER_DONE, DONE), ORDER, first, null));
        assertEquals(complete, SourceProof.verify(response(DONE, OTHER_DONE), ORDER, complete, null));
    }

    @Test public void refusesWrongUploadAcknowledgmentOrStaleRequest() throws Exception {
        var first = SourceProof.verify(INITIAL, ORDER, null, null);
        var next = SourceProof.verify(response(DONE, SECOND), ORDER, first, A);
        reject(response(DONE, SECOND), ORDER, null, A);
        reject(response(DONE, SECOND), ORDER, next, A);
        reject(response(FIRST, OTHER_DONE), ORDER, first, A);
        reject(response(DONE, OTHER_DONE), ORDER, first, OTHER);
        reject(INITIAL, ORDER, first, A);
    }

    @Test public void rejectsChangedIdentityAndRegressionEvenWhenTargetIsVerified() throws Exception {
        var next = SourceProof.verify(response(DONE, SECOND), ORDER, null, null);
        String complete = response(DONE, OTHER_DONE);
        reject(complete.replace(SOURCE, OTHER), ORDER, next, B);
        reject(complete.replace(X, OTHER), ORDER, next, B);
        reject(complete.replace(Y, OTHER), ORDER, next, B);
        reject(response(slot(A, Y, "verified"), slot(B, X, "verified")), ORDER, next, B);
        reject(response(FIRST, OTHER_DONE), ORDER, next, B);
        reject(complete, Arrays.asList(B, A), next, null);
        reject(response(DONE), Collections.singletonList(A), next, null);
    }

    @Test public void rejectsDuplicatesUnexpectedMissingAndInvalidLocalIds() {
        for (String bad : Arrays.asList(response(FIRST), response(FIRST, SECOND, DONE),
            response(FIRST, slot(A, Y, "pending")), response(FIRST, slot(B, X, "pending")),
            response(FIRST, slot(OTHER, Y, "pending")), response(FIRST, "null"),
            INITIAL.replace(Y, "not-an-id"), INITIAL.replace(SOURCE, "invalid"))) {
            reject(bad, ORDER, null, null);
        }
        reject(INITIAL, Arrays.asList(A, A), null, null);
        reject(INITIAL, Arrays.asList(A, null), null, null);
        reject(INITIAL, null, null, null);
        reject(INITIAL.replace(B, "bad"), Arrays.asList(A, "bad"), null, null);
    }

    @Test public void requiresExactVersionStateAndClosedJsonObjects() {
        for (String version : Arrays.asList("0", "2", "1.0", "\"1\"", "true", "null")) {
            reject(INITIAL.replace("\"version\":1", "\"version\":" + version), ORDER, null, null);
        }
        for (String bad : Arrays.asList(null, "[]", "{}", INITIAL + "secret", response("1", SECOND),
            INITIAL.replace("\"pending\"", "true"), INITIAL.replace("pending", "ready"),
            INITIAL.replace("\"files\":", "\"extra\":null,\"files\":"),
            INITIAL.replace("\"state\":", "\"extra\":0,\"state\":"),
            INITIAL.replace("\"fileId\":", "\"other\":"),
            INITIAL.replace("\"sourceId\":", "\"other\":"),
            INITIAL.replace("\"version\":", "\"version\":1,\"version\":"))) {
            reject(bad, ORDER, null, null);
        }
    }

    @Test public void receiptOwnsImmutableCopyAndRedactsIdentity() throws Exception {
        var receipt = SourceProof.verify(INITIAL, ORDER, null, null);
        var mutable = new ArrayList<>(receipt.files());
        var copy = new SourceProof.Receipt(SOURCE, mutable);
        mutable.clear();
        assertEquals(receipt, copy);
        assertThrows(UnsupportedOperationException.class, () -> receipt.files().clear());
        assertEquals("Receipt[redacted]", receipt.toString());
        assertEquals("Slot[redacted]", receipt.files().get(0).toString());
    }
}
