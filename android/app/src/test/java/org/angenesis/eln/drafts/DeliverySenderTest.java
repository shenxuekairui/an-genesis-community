package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import androidx.work.ListenableWorker.Result;
import java.io.IOException;
import java.io.InputStream;
import java.net.SocketTimeoutException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.session.DeliveryRemote;
import org.angenesis.eln.session.DeviceTransport.Reply;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowSystemClock;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DeliverySenderTest {
    private static final String BODY = "  合成快记 🧪\r\n第二行  ";
    private static final String TIME = "2026-12-24T00:00:00.000Z";
    private static final String LOCATOR = "合成/仪器/1";
    private static final byte[][] ORIGINALS = {{0, 1, -1, 2}, {0, 1, -1, 3}};
    private static String id() { return UUID.randomUUID().toString(); }

    private static JSONObject object(Object... pairs) {
        try {
            var value = new JSONObject();
            for (int i = 0; i < pairs.length; i += 2) value.put((String) pairs[i], pairs[i + 1]);
            return value;
        } catch (JSONException invalid) { throw new AssertionError(invalid); }
    }

    private enum Fault { NONE, LOST_PUT, LOST_NOTE, BAD_MANIFEST, BAD_HISTORY, DENIED, RATE_LIMIT, SWITCH, SLOW_UPLOAD, DNS, EXPIRED_LEASE }

    // The peer outlives Room and the sender. A committed PUT or note survives a lost response.
    private interface DuringRead { void run() throws IOException; }

    private final class Peer implements DeliveryRemote {
        DuringRead onHistory;
        final List<UUID> sources = List.of(UUID.randomUUID(), UUID.randomUUID(), UUID.randomUUID());
        final List<UUID> files = List.of(UUID.randomUUID(), UUID.randomUUID());
        final List<JSONObject> requests = new ArrayList<>();
        final HashSet<UUID> operations = new HashSet<>();
        final String record = id(), revision = id();
        final int[] reads = new int[3], details = new int[3], uploads = new int[2];
        int preflights, notePosts, histories, inspected;
        String note;
        UUID noteKey;
        Fault fault;
        JSONObject creation;
        Reply historyOverride;
        Reply forcedPatchReply;
        boolean lockOnPreflight, lockOnHistory;

        @Override public Reply preflight() throws IOException {
            preflights++;
            if (lockOnPreflight) fence.lock();
            if (fault == Fault.DNS) throw new java.net.UnknownHostException();
            if (fault == Fault.EXPIRED_LEASE) ShadowSystemClock.advanceBy(121, TimeUnit.SECONDS);
            inspected = 0;
            if (fault == Fault.DENIED) return new Reply(401, "", null);
            if (fault == Fault.RATE_LIMIT) {
                var error = object("code", "RATE_LIMITED", "requestId", "synthetic", "retryable", true);
                return new Reply(429, object("error", error).toString(), "60");
            }
            return new Reply(200, "{}", null);
        }

        private JSONArray slots(int index) {
            var rows = new JSONArray();
            if (index == 1) {
                for (int i = 0; i < files.size(); i++) {
                    rows.put(object("localFileId", local.get(i), "fileId", files.get(i).toString(),
                        "state", uploads[i] == 0 ? "pending" : "verified"));
                }
            }
            return rows;
        }

        private Reply receipt(int index, int status) {
            return new Reply(status, object("sourceId", sources.get(index).toString(), "version", 1,
                "files", slots(index)).toString(), null);
        }

        @Override public Reply createSource(UUID operation, String json) throws IOException {
            assertTrue(preflights > 0);
            assertEquals(requests.size(), inspected);
            assertTrue(operations.add(operation));
            int index = requests.size();
            var source = ReceiptJson.parse(json);
            assertEquals(List.of("text", "managed", "external").get(index), source.opt("kind"));
            if (index == 0) assertEquals(BODY, source.opt("text"));
            if (index == 1) {
                var manifest = source.optJSONArray("files");
                assertEquals(2, manifest.length());
                for (int i = 0; i < 2; i++) {
                    assertEquals(local.get(i), manifest.optJSONObject(i).opt("localFileId"));
                    assertEquals("同名.bin", manifest.optJSONObject(i).opt("name"));
                }
            }
            if (index == 2) assertEquals(LOCATOR, source.opt("locator"));
            requests.add(source);
            return receipt(index, 201);
        }

        @Override public Reply sourceReceipt(UUID sourceId) {
            int index = sources.indexOf(sourceId);
            assertTrue(index >= 0 && index < requests.size());
            reads[index]++;
            return receipt(index, 200);
        }

        @Override public Reply uploadOriginal(UUID operation, UUID source, UUID file, InputStream in, long bytes)
                throws IOException {
            try (in) {
                assertTrue(operations.add(operation));
                assertEquals(sources.get(1), source);
                int index = files.indexOf(file);
                assertEquals(ORIGINALS[index].length, bytes);
                if (fault == Fault.SLOW_UPLOAD) {
                    for (byte value : ORIGINALS[index]) {
                        ShadowSystemClock.advanceBy(35, TimeUnit.SECONDS);
                        assertEquals(value & 255, in.read());
                        assertNull(store.outbox().acquire(key, true));
                    }
                    assertEquals(-1, in.read());
                } else assertArrayEquals(ORIGINALS[index], in.readAllBytes());
                assertEquals(1, ++uploads[index]);
                if (index == 0 && fault == Fault.LOST_PUT) throw new SocketTimeoutException();
                if (index == 0 && fault == Fault.SWITCH) fence.lock();
                return receipt(1, 200);
            }
        }

        @Override public Reply sourceDetail(UUID sourceId) {
            int index = sources.indexOf(sourceId);
            assertEquals(inspected++, index);
            details[index]++;
            if (index == 1) assertArrayEquals(new int[] {1, 1}, uploads);
            String detail = object("sourceId", sourceId.toString(), "version", 1, "files", slots(index),
                "source", requests.get(index), "note", JSONObject.NULL, "parentVersion", JSONObject.NULL,
                "createdAt", TIME).toString();
            if (index == 1 && fault == Fault.BAD_MANIFEST) detail = detail.replace("同名.bin", "改名.bin");
            return new Reply(200, detail, null);
        }

        @Override public Reply createRecord(UUID operation, String json) throws IOException {
            assertEquals(3, inspected);
            var command = ReceiptJson.parse(json);
            assertEquals("note", command.opt("kind"));
            assertEquals(BODY, command.opt("body"));
            var refs = command.optJSONArray("sourceRefs");
            assertEquals(sources.size(), refs.length());
            for (int i = 0; i < refs.length(); i++) {
                assertEquals(sources.get(i).toString(), refs.optJSONObject(i).opt("sourceId"));
                assertEquals(1L, refs.optJSONObject(i).opt("version"));
            }
            notePosts++;
            if (note == null) {
                assertTrue(operations.add(operation));
                noteKey = operation;
                note = json;
                if (fault == Fault.LOST_NOTE) throw new SocketTimeoutException();
            } else {
                assertEquals(noteKey, operation);
                assertEquals(note, json);
            }
            return new Reply(201, object("recordId", record, "revisionId", revision, "version", 1).toString(), null);
        }

        PatchFault patchFault = PatchFault.NONE;
        UUID patchKey;
        int patches;
        JSONObject edit, concurrentEdit;
        int expectedBase = 1;
        String expectedBody = EDITED;
        String patchJson;

        @Override public Reply patchBody(UUID operation, UUID recordId, String json) throws IOException {
            assertFalse(db.inTransaction());
            assertEquals(record, recordId.toString());
            assertFalse(operations.contains(operation));
            assertNotEquals(key, operation.toString());
            var command = ReceiptJson.parse(json);
            assertEquals(2, command.length());
            assertEquals((long) expectedBase, command.opt("baseVersion"));
            var changes = command.optJSONObject("changes");
            assertNotNull(changes);
            assertEquals(1, changes.length());
            assertEquals(expectedBody, changes.opt("body"));
            if (patchKey == null) {
                patchKey = operation;
                patchJson = json;
            }
            assertEquals(patchKey, operation);
            assertEquals(patchJson, json);
            assertChange("pending");
            patches++;
            if (forcedPatchReply != null) return forcedPatchReply;
            if (patchFault == PatchFault.DENIED) return new Reply(401, "", null);
            if (patchFault == PatchFault.REJECT || patchFault == PatchFault.REUSED ||
                    patchFault == PatchFault.MALFORMED || patchFault == PatchFault.LIMIT) {
                int status = patchFault == PatchFault.REUSED ? 409 : patchFault == PatchFault.LIMIT ? 413 : 400;
                String code = status == 409 ? "OPERATION_REUSED" : status == 413 ? "FILE_TOO_LARGE" : "INVALID_INPUT";
                return new Reply(status, object("error", object("code", code,
                    "retryable", patchFault == PatchFault.MALFORMED, "message", "denied", "requestId", "fixture")).toString(), null);
            }
            if (patchFault == PatchFault.CONFLICT || patchFault == PatchFault.OTHER_CONFLICT) {
                if (patchFault == PatchFault.CONFLICT) {
                    try {
                        concurrentEdit = appendEdit(2);
                        serveHistory(concurrentEdit);
                        return versionConflict(creation.getJSONObject("snapshot"),
                            concurrentEdit.getJSONObject("snapshot"), "valid");
                    } catch (JSONException malformed) { throw new AssertionError(malformed); }
                }
                String code = "IDEMPOTENCY_CONFLICT";
                return new Reply(409, object("error", object("code", code)).toString(), null);
            }
            // A lost reply does not undo the server edit. A replay returns the very same revision.
            try {
                if (edit == null) {
                    edit = appendEdit(expectedBase + 1);
                    var snapshot = edit.getJSONObject("snapshot");
                    snapshot.put("body", expectedBody);
                    if (concurrentEdit != null) {
                        snapshot.put("modifiedAt", "2026-12-24T00:02:00.000Z");
                        edit.put("createdAt", snapshot.getString("modifiedAt"));
                    }
                }
                var returned = new JSONObject(edit.toString());
                if (patchFault == PatchFault.WRONG_BODY) returned.getJSONObject("snapshot").put("body", BODY);
                if (patchFault == PatchFault.WRONG_AUTHOR) returned.put("authorId", id());
                if (patchFault == PatchFault.BAD_DATE) returned.getJSONObject("snapshot").put("modifiedAt", "");
                if (patchFault == PatchFault.OLD_DATE) returned.getJSONObject("snapshot").put(
                    "modifiedAt", "2026-12-23T23:59:59.999Z");
                if (patchFault == PatchFault.WRONG_SOURCE) {
                    returned.getJSONObject("snapshot").getJSONArray("sourceRefs")
                        .getJSONObject(0).put("sourceId", id());
                }
                var rows = new JSONArray().put(creation);
                if (concurrentEdit != null) rows.put(concurrentEdit);
                if (patchFault != PatchFault.LATER) {
                    historyOverride = new Reply(200, object("items", rows.put(returned)).toString(), null);
                }
            } catch (JSONException malformed) { throw new AssertionError(malformed); }
            if (patchFault == PatchFault.LOST) throw new SocketTimeoutException();
            if (patchFault == PatchFault.LOCK) fence.lock();
            return new Reply(200, object("recordId", patchFault == PatchFault.WRONG_RECORD ? id() : record,
                "revisionId", patchFault == PatchFault.WRONG_REVISION ? id() : edit.opt("revisionId"),
                "version", patchFault == PatchFault.WRONG_VERSION ? 3 : expectedBase + 1).toString(), null);
        }

        @Override public Reply recordHistory(UUID recordId) throws IOException {
            assertEquals(record, recordId.toString());
            histories++;
            if (lockOnHistory) fence.lock();
            if (onHistory != null) {
                var hook = onHistory;
                onHistory = null;
                hook.run();
            }
            if (historyOverride != null) return historyOverride;
            var view = object("recordId", record, "revisionId", revision, "version", 1, "kind", "note",
                "body", fault == Fault.BAD_HISTORY ? "其他版本" : BODY,
                "sourceRefs", ReceiptJson.parse(note).optJSONArray("sourceRefs"),
                "createdAt", TIME, "modifiedAt", TIME, "execution", "draft", "filing", "unfiled",
                "occurred", object("localDate", JSONObject.NULL, "precision", "unknown"),
                "sections", new JSONObject(), "relatedIds", new JSONArray(), "events", new JSONArray(),
                "mergedInto", JSONObject.NULL, "mergedIds", new JSONArray());
            var row = revisionRow(1, revision, "create", view);
            creation = row;
            return new Reply(200, object("items", new JSONArray().put(row)).toString(), null);
        }
    }

    private final SessionFence.Partition owner = new SessionFence.Partition("dev", id(), id());
    private final SessionFence fence = new SessionFence();
    private final List<String> local = new ArrayList<>();
    private final Peer peer = new Peer();
    private Context app;
    private DraftDatabase db;
    private DraftStore store;
    private DeliverySender sender;
    private String key;

    private void reopen() throws IOException {
        if (db != null) db.close();
        db = DraftDatabase.open(app);
        long now = System.currentTimeMillis();
        var lease = fence.activate(fence.lock(), owner, now + 600_000, now, 1024, 64);
        store = new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, HostFiles::create, p -> {});
        sender = new DeliverySender(store, peer);
    }

    private interface Scenario { void run() throws Exception; }

    private void worker(Fault fault, Scenario scenario) throws Exception {
        app = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            reopen();
            try {
                var files = new JSONArray();
                var batch = store.intake();
                for (int i = 0; i < ORIGINALS.length; i++) {
                    try (var slot = batch.begin(i, "同名.bin", "application/octet-stream")) {
                        try (var out = slot.openOutput()) { out.write(ORIGINALS[i]); }
                        var file = slot.commit();
                        local.add(file.localFileId());
                        files.put(object("localFileId", file.localFileId(), "name", file.name(), "bytes", file.bytes(),
                            "mediaType", file.mediaType(), "sha256", file.sha256()));
                    }
                }
                var external = new JSONArray().put(object("kind", "external", "locator", LOCATOR));
                key = store.save(object("draftId", id(), "expectedVersion", 0, "text", BODY, "files", files,
                    "external", external)).operationId();
                store.outbox().pin(key, false);
                peer.fault = fault;
                scenario.run();
            } finally { db.close(); }
            return null;
        });
        new Thread(task).start();
        task.get(60, TimeUnit.SECONDS);
    }

    private void delivered() throws Exception {
        var result = sender.send(key, false);
        assertEquals(new NoteProof.Receipt(peer.record, peer.revision), result);
        assertTrue(store.outbox().pending().isEmpty());
        assertFalse(store.outbox().automatic(key));
        var history = store.outbox().history(null);
        assertEquals(1, history.items().size());
        assertEquals(peer.record, history.items().get(0).recordId());
        assertEquals("confirmed", history.items().get(0).state());
        assertEquals(6, peer.operations.size());
        assertArrayEquals(new int[] {1, 1}, peer.uploads);
        assertEquals(1, peer.histories);
        int calls = peer.preflights;
        assertNull(sender.send(key, true));
        assertEquals(calls, peer.preflights);
        assertEquals(1, peer.histories);
    }

    private void awaitRetryDeadline(long started) throws Exception {
        long deadline;
        try (var cursor = db.getOpenHelper().getReadableDatabase().query("SELECT notBefore FROM deliveries")) {
            assertTrue(cursor.moveToFirst());
            deadline = cursor.getLong(0);
        }
        assertTrue(deadline >= started + 1000);
        ShadowSystemClock.advanceBy(3, TimeUnit.SECONDS);
        // On hosts where the JVM wall clock is independent of Robolectric's elapsed clock.
        long remaining = deadline - System.currentTimeMillis();
        assertTrue(remaining <= 2000);
        if (remaining > 0) Thread.sleep(remaining + 1);
    }

    private void recoverTimeout() throws Exception {
        long started = System.currentTimeMillis();
        assertEquals("NETWORK_INTERRUPTED", assertThrows(IOException.class, () -> sender.send(key, false)).getMessage());
        reopen();
        assertEquals(List.of(key), store.outbox().pending());
        awaitRetryDeadline(started);
        peer.fault = Fault.NONE;
        delivered();
        assertEquals(2, peer.preflights);
        assertTrue(peer.reads[0] > 0 && peer.reads[1] > 0);
        assertEquals(2, peer.details[0]);
    }

    @Test public void verifiesOrderedTextSameNameOriginalsAndExternalLocation() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            assertEquals(1, peer.preflights);
            assertEquals(1, peer.notePosts);
        });
    }

    @Test public void pausedWorkerReleasesTheLeaseWithoutSpendingRetriesOrLosingReceipts() throws Exception {
        worker(Fault.NONE, () -> {
            for (int i = 0; i < 5; i++) {
                int count = peer.preflights;
                var paused = new DeliverySender(store, peer, () ->
                    peer.preflights > count && !peer.requests.isEmpty());
                assertEquals("WORK_PAUSED", assertThrows(IOException.class, () -> paused.send(key, false)).getMessage());
                assertTrue(store.outbox().automatic(key));
                assertEquals(1, peer.requests.size());
                assertEquals(0, peer.notePosts);
            }
            reopen();
            delivered();
        });
    }

    @Test public void dnsOutageLeavesWorkPendingAndPreservesTheBackoff() throws Exception {
        worker(Fault.DNS, () -> {
            // The draft key identifies the queue entry. Its three creates, two uploads and note
            // already have separate, durable keys before the first preflight.
            var pinned = new HashSet<UUID>();
            try (var cursor = db.getOpenHelper().getReadableDatabase().query("SELECT operationId, journal FROM deliveries")) {
                assertEquals(1, cursor.getCount());
                assertTrue(cursor.moveToFirst());
                assertEquals(key, cursor.getString(0));
                var keys = ReceiptJson.parse(cursor.getString(1)).getJSONArray("keys");
                assertEquals(6, keys.length());
                for (int i = 0; i < keys.length(); i++) assertTrue(pinned.add(UUID.fromString(keys.getString(i))));
            }
            long started = System.currentTimeMillis();
            assertEquals("NETWORK_INTERRUPTED", assertThrows(IOException.class, () -> sender.send(key, false)).getMessage());
            reopen();
            assertTrue(store.outbox().automatic(key));
            assertNull(sender.send(key, false));
            assertEquals(1, peer.preflights);
            assertTrue(peer.operations.isEmpty());
            assertEquals(List.of(key), store.outbox().pending());

            awaitRetryDeadline(started);
            peer.fault = Fault.NONE;
            assertEquals(Result.success(), DeliveryWorker.dispatch(key, store.outbox(), sender));
            assertEquals(new NoteProof.Receipt(peer.record, peer.revision), store.outbox().confirmedJournal(key).confirmed());

            // A duplicate wake after another restart must see the original confirmation.
            reopen();
            var queue = store.outbox();
            assertEquals(Result.success(), DeliveryWorker.dispatch(key, queue, sender));
            assertTrue(queue.pending().isEmpty());
            assertFalse(queue.automatic(key));
            var history = queue.history(null).items();
            assertEquals(1, history.size());
            assertEquals(key, history.get(0).operationId());
            assertEquals("confirmed", history.get(0).state());
            assertEquals(peer.record, history.get(0).recordId());
            assertEquals(2, peer.preflights);
            assertEquals(1, peer.notePosts);
            assertEquals(1, peer.histories);
            assertArrayEquals(new int[] {1, 1}, peer.uploads);
            assertEquals(pinned, peer.operations);
        });
    }

    @Test public void workerKeepsTheWakeupAcrossBusyAndExpiredLeasesAndSkipsConfirmedWork() throws Exception {
        worker(Fault.EXPIRED_LEASE, () -> {
            var queue = store.outbox();
            assertNotNull(queue.acquire(key, true));
            assertEquals(Result.retry(), DeliveryWorker.dispatch(key, queue, sender));
            assertEquals(0, peer.preflights);
            ShadowSystemClock.advanceBy(121, TimeUnit.SECONDS);
            assertEquals(Result.retry(), DeliveryWorker.dispatch(key, queue, sender));
            assertEquals(1, peer.preflights);
            assertTrue(peer.operations.isEmpty());
            peer.fault = Fault.NONE;
            assertEquals(Result.success(), DeliveryWorker.dispatch(key, queue, sender));
            assertEquals(Result.success(), DeliveryWorker.dispatch(key, queue, sender));
            assertEquals(2, peer.preflights);
            assertEquals(1, peer.notePosts);
            assertFalse(queue.automatic(key));
        });
    }

    @Test public void workerRejectsInconsistentProofWithoutSchedulingRepeatedSubmissions() throws Exception {
        worker(Fault.BAD_HISTORY, () -> {
            var queue = store.outbox();
            assertEquals(Result.failure(), DeliveryWorker.dispatch(key, queue, sender));
            assertFalse(queue.automatic(key));
            assertEquals(Result.success(), DeliveryWorker.dispatch(key, queue, sender));
            assertEquals(1, peer.notePosts);
            assertEquals(List.of(key), queue.pending());
        });
    }

    @Test public void activeSlowUploadRenewsLeaseAndDeniesCompetingRetry() throws Exception {
        worker(Fault.SLOW_UPLOAD, this::delivered);
    }

    @Test public void lostPutReceiptReconcilesTheVerifiedSlotWithoutUploadingAgain() throws Exception {
        worker(Fault.LOST_PUT, () -> {
            recoverTimeout();
            assertEquals(1, peer.notePosts);
        });
    }

    @Test public void lostNoteReceiptReplaysTheExactCommandAndRechecksAllSources() throws Exception {
        worker(Fault.LOST_NOTE, () -> {
            recoverTimeout();
            assertEquals(2, peer.notePosts);
            assertTrue(peer.reads[2] > 0);
            assertArrayEquals(new int[] {2, 2, 2}, peer.details);
        });
    }

    @Test public void changedManifestNeverReachesNoteCreation() throws Exception {
        worker(Fault.BAD_MANIFEST, () -> {
            assertThrows(IOException.class, () -> sender.send(key, true));
            assertEquals(1, peer.details[1]);
            assertFalse(store.outbox().automatic(key));
            assertEquals(0, peer.notePosts);
            assertEquals(List.of(key), store.outbox().pending());
        });
    }

    @Test public void mismatchedHistoryLeavesCommittedNoteUnconfirmed() throws Exception {
        worker(Fault.BAD_HISTORY, () -> {
            assertThrows(IOException.class, () -> sender.send(key, true));
            assertEquals(1, peer.notePosts);
            assertEquals(1, peer.histories);
            assertEquals(List.of(key), store.outbox().pending());
        });
    }

    @Test public void denialNeverStartsSending() throws Exception {
        worker(Fault.DENIED, () -> {
            assertEquals("SESSION_EXPIRED", assertThrows(IOException.class, () -> sender.send(key, true)).getMessage());
            assertEquals(1, peer.preflights);
            assertTrue(peer.operations.isEmpty());
            reopen();
            assertEquals(List.of(key), store.outbox().pending());
        });
    }

    @Test public void rateLimitAppliesToManualAndBackgroundAttemptsAfterReopen() throws Exception {
        worker(Fault.RATE_LIMIT, () -> {
            assertEquals("RATE_LIMITED", assertThrows(IOException.class, () -> sender.send(key, false)).getMessage());
            reopen();
            peer.fault = Fault.NONE;
            ShadowSystemClock.advanceBy(30, TimeUnit.SECONDS);
            assertNull(sender.send(key, true));
            assertNull(sender.send(key, false));
            assertEquals(1, peer.preflights);
            assertTrue(peer.operations.isEmpty());
            assertEquals(List.of(key), store.outbox().pending());
        });
    }

    @Test public void switchAfterFirstUploadStopsFurtherSlotsAndPreservesPendingOperation() throws Exception {
        worker(Fault.SWITCH, () -> {
            assertThrows(IOException.class, () -> sender.send(key, true));
            assertArrayEquals(new int[] {1, 0}, peer.uploads);
            assertEquals(0, peer.notePosts);
            reopen();
            assertEquals(List.of(key), store.outbox().pending());
        });
    }

    private void assertNoResend() {
        assertEquals(6, peer.operations.size());
        assertEquals(3, peer.requests.size());
        assertArrayEquals(new int[] {1, 1}, peer.uploads);
        assertEquals(1, peer.notePosts);
    }

    private JSONObject revisionRow(int version, String revision, String action, JSONObject view) {
        return object("version", version, "revisionId", revision, "action", action, "snapshot", view,
            "createdAt", view.opt("modifiedAt"), "authorId", owner.userId(), "reason", JSONObject.NULL,
            "undoes", JSONObject.NULL, "restores", JSONObject.NULL, "evidence", new JSONArray());
    }

    private JSONObject appendEdit(int version) throws JSONException {
        String revision = id();
        var view = new JSONObject(peer.creation.getJSONObject("snapshot").toString());
        view.put("version", version).put("revisionId", revision).put("body", "电脑上修改")
            .put("modifiedAt", "2026-12-24T00:01:00.000Z");
        return revisionRow(version, revision, "edit", view);
    }

    private void serveHistory(JSONObject edit) {
        var rows = new JSONArray().put(peer.creation).put(edit);
        peer.historyOverride = new Reply(200, object("items", rows).toString(), null);
    }

    @Test public void confirmedHistorySurvivesReopenAndReturnsLaterEditsWithoutResending() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            reopen();
            var queue = store.outbox();
            var before = queue.history(null);
            var edit = appendEdit(2);
            serveHistory(edit);
            var result = ConfirmedHistory.read(queue, key, peer);
            assertEquals(before.items().get(0).draftId(), result.getString("draftId"));
            assertEquals(key, result.getString("operationId"));
            assertEquals(before.items().get(0).version(), result.getLong("version"));
            assertEquals(peer.record, result.getString("recordId"));
            assertEquals(peer.revision, result.getString("revisionId"));
            var items = result.getJSONObject("history").getJSONArray("items");
            assertEquals(2, items.length());
            assertEquals(BODY, items.getJSONObject(0).getJSONObject("snapshot").getString("body"));
            assertEquals(edit.getString("revisionId"), items.getJSONObject(1).getString("revisionId"));
            assertEquals("电脑上修改", items.getJSONObject(1).getJSONObject("snapshot").getString("body"));
            assertEquals(2, peer.preflights);
            assertEquals(2, peer.histories);
            assertEquals(before, queue.history(null));
            assertNoResend();
        });
    }

    @Test public void confirmedHistoryRejectsPendingKeysUnknownKeysAndOtherAccountsLocally() throws Exception {
        worker(Fault.NONE, () -> {
            var queue = store.outbox();
            assertThrows(IOException.class, () -> ConfirmedHistory.read(queue, key, peer));
            assertEquals(0, peer.preflights);
            assertEquals(0, peer.histories);
            assertTrue(peer.operations.isEmpty());
            delivered();
            assertThrows(IOException.class, () -> ConfirmedHistory.read(queue, peer.record, peer));
            var other = new SessionFence.Partition(owner.instanceId(), id(), owner.spaceId());
            long now = System.currentTimeMillis();
            var lease = fence.activate(fence.lock(), other, now + 600_000, now, 1024, 64);
            var foreign = new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, HostFiles::create, p -> {});
            assertThrows(IOException.class, () -> ConfirmedHistory.read(foreign.outbox(), key, peer));
            assertThrows(IOException.class, () -> ConfirmedHistory.read(queue, key, peer));
            assertEquals(1, peer.preflights);
            assertEquals(1, peer.histories);
            assertNoResend();
        });
    }

    @Test public void confirmedHistoryRechecksCreationAndRejectsGapsAndForeignSnapshots() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            var queue = store.outbox();
            var before = queue.history(null);
            serveHistory(appendEdit(3));
            assertThrows(IOException.class, () -> ConfirmedHistory.read(queue, key, peer));
            var edit = appendEdit(2);
            edit.getJSONObject("snapshot").put("recordId", id());
            serveHistory(edit);
            assertThrows(IOException.class, () -> ConfirmedHistory.read(queue, key, peer));
            var valid = appendEdit(2);
            peer.creation.getJSONObject("snapshot").put("body", "首版内容被替换");
            serveHistory(valid);
            assertThrows(IOException.class, () -> ConfirmedHistory.read(queue, key, peer));
            assertEquals(4, peer.histories);
            assertEquals(before, queue.history(null));
            assertNoResend();
        });
    }

    @Test public void confirmedHistoryHandlesDenialAndMissingRecordWithoutChangingConfirmation() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            var queue = store.outbox();
            var before = queue.history(null);
            peer.historyOverride = new Reply(404, "", null);
            assertEquals("RECORD_UNAVAILABLE", assertThrows(IOException.class,
                () -> ConfirmedHistory.read(queue, key, peer)).getMessage());
            peer.historyOverride = new Reply(401, "", null);
            assertEquals("SESSION_EXPIRED", assertThrows(IOException.class,
                () -> ConfirmedHistory.read(queue, key, peer)).getMessage());
            reopen();
            peer.fault = Fault.DENIED;
            peer.historyOverride = null;
            assertEquals("SESSION_EXPIRED", assertThrows(IOException.class,
                () -> ConfirmedHistory.read(store.outbox(), key, peer)).getMessage());
            assertEquals(4, peer.preflights);
            assertEquals(3, peer.histories);
            reopen();
            assertEquals(before, store.outbox().history(null));
            assertNoResend();
        });
    }

    @Test public void confirmedHistoryDropsResponsesWhenSessionChangesDuringNetworkCalls() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.lockOnPreflight = true;
            assertThrows(IOException.class, () -> ConfirmedHistory.read(store.outbox(), key, peer));
            assertEquals(1, peer.histories);
            reopen();
            peer.lockOnPreflight = false;
            peer.lockOnHistory = true;
            assertThrows(IOException.class, () -> ConfirmedHistory.read(store.outbox(), key, peer));
            assertEquals(2, peer.histories);
            assertNoResend();
        });
    }

    private static final String EDITED = "  移动端复核 🧪\r\n保留空白  ";
    private enum PatchFault {
        NONE, LOST, WRONG_RECORD, WRONG_REVISION, WRONG_VERSION, WRONG_BODY, WRONG_SOURCE, WRONG_AUTHOR,
        CONFLICT, OTHER_CONFLICT, DENIED, LOCK, REJECT, MALFORMED, REUSED, LIMIT, BAD_DATE, OLD_DATE, LATER
    }

    private NoteProof.Receipt editBody() throws IOException {
        return BodySender.send(store, key, 1, peer.revision, EDITED, peer);
    }

    private void assertChange(String state) throws IOException {
        var change = BodySender.current(store, key);
        assertNotNull(change);
        assertEquals(peer.patchKey.toString(), change.key());
        assertEquals(peer.expectedBody, change.body());
        assertEquals(peer.expectedBase, change.baseVersion());
        assertEquals(peer.expectedBase == 1 ? peer.revision : peer.concurrentEdit.opt("revisionId"),
            change.baseRevisionId());
        assertEquals(state, change.state());
    }

    @Test public void coldReadRequiresThePreviouslyConfirmedBodyAndAllowsLaterDesktopRevisions() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            var receipt = editBody();
            assertChange("confirmed");
            reopen();
            var queue = store.outbox();
            var before = queue.history(null);
            peer.historyOverride = null;
            assertThrows(IOException.class, () -> ConfirmedHistory.read(queue, key, peer));
            for (String fault : List.of("id", "author", "text", "source", "action")) {
                var row = new JSONObject(peer.edit.toString());
                var body = row.getJSONObject("snapshot");
                switch (fault) {
                    case "id" -> {
                        String foreign = id();
                        row.put("revisionId", foreign);
                        body.put("revisionId", foreign);
                    }
                    case "author" -> row.put("authorId", id());
                    case "text" -> body.put("body", EDITED.trim());
                    case "source" -> body.getJSONArray("sourceRefs").getJSONObject(0).put("sourceId", id());
                    case "action" -> row.put("action", "restore");
                }
                serveHistory(row);
                assertThrows(fault, IOException.class, () -> ConfirmedHistory.read(queue, key, peer));
                assertChange("confirmed");
            }
            peer.historyOverride = new Reply(200, object("items", new JSONArray()
                .put(peer.creation).put(peer.edit).put(appendEdit(3))).toString(), null);
            var result = ConfirmedHistory.read(queue, key, peer).getJSONObject("history").getJSONArray("items");
            assertEquals(3, result.length());
            assertEquals(receipt.revisionId(), result.getJSONObject(1).getString("revisionId"));
            assertEquals(EDITED, result.getJSONObject(1).getJSONObject("snapshot").getString("body"));
            assertEquals(before, queue.history(null));
            assertEquals(1, peer.patches);
            assertNoResend();
        });
    }

    @Test public void pendingNextEditMustNotHideAnEarlierConfirmationAfterReopen() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            var receipt = editBody();
            var correct = peer.historyOverride;
            var next = store.bodyLedger().pin(key, peer.record, 2, receipt.revisionId(), "下一条待确认");
            reopen();
            var queue = store.outbox();
            peer.historyOverride = null;
            assertThrows(IOException.class, () -> ConfirmedHistory.read(queue, key, peer));
            var changed = new JSONObject(peer.edit.toString());
            changed.getJSONObject("snapshot").put("body", "同修订号的错误正文");
            serveHistory(changed);
            assertThrows(IOException.class, () -> ConfirmedHistory.read(queue, key, peer));
            peer.historyOverride = correct;
            assertEquals(2, ConfirmedHistory.read(queue, key, peer)
                .getJSONObject("history").getJSONArray("items").length());
            assertEquals(next.editKey, BodySender.current(store, key).key());
            assertEquals("pending", BodySender.current(store, key).state());
            assertEquals(1, peer.patches);
            assertNoResend();
        });
    }

    @Test public void aCommitDuringTheFetchInvalidatesTheOldReplyEvenWhenAnotherEditStarts() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            var pinned = store.bodyLedger().pin(key, peer.record, 1, peer.revision, EDITED);
            var changed = appendEdit(2);
            changed.getJSONObject("snapshot").put("body", EDITED);
            String revision = changed.getString("revisionId");
            peer.onHistory = () -> {
                store.bodyLedger().settle(pinned, revision, false);
                store.bodyLedger().pin(key, peer.record, 2, revision, "并发待确认");
            };
            assertThrows(IOException.class, () -> ConfirmedHistory.read(store.outbox(), key, peer));
            serveHistory(changed);
            assertEquals(2, ConfirmedHistory.read(store.outbox(), key, peer)
                .getJSONObject("history").getJSONArray("items").length());
            assertEquals("pending", BodySender.current(store, key).state());
            assertEquals(0, peer.patches);
            assertNoResend();
        });
    }

    @Test public void sparseDesktopHistoryCannotMaskOldReceiptsAfterConflictAndCorrection() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.patchFault = PatchFault.CONFLICT;
            assertEquals("VERSION_CONFLICT", assertThrows(IOException.class, this::editBody).getMessage());
            reopen();
            assertEquals("VERSION_CONFLICT", assertThrows(IOException.class, this::editBody).getMessage());
            assertEquals(1, peer.patches);
            String desktop = peer.concurrentEdit.getString("revisionId");
            peer.patchKey = null;
            peer.expectedBase = 2;
            peer.patchFault = PatchFault.REJECT;
            assertEquals("EDIT_REJECTED", assertThrows(IOException.class, () ->
                BodySender.send(store, key, 2, desktop, EDITED, peer)).getMessage());
            UUID refused = peer.patchKey;
            reopen();
            peer.patchKey = null;
            peer.patchFault = PatchFault.NONE;
            peer.expectedBody = EDITED + "修正";
            BodySender.send(store, key, 2, desktop, peer.expectedBody, peer);
            assertNotEquals(refused, peer.patchKey);

            // Only odd successors are phone edits. A changed acknowledgment
            // cannot be caught accidentally by a subsequent phone baseline.
            var rows = new JSONArray().put(peer.creation).put(peer.concurrentEdit).put(peer.edit);
            var ledger = store.bodyLedger();
            for (int version = 4; version <= 18; version++) {
                var row = appendEdit(version);
                String body = (version % 2 == 0 ? "电脑" : "手机") + version;
                String stamp = "2026-12-24T00:03:00.000Z";
                row.put("createdAt", stamp).getJSONObject("snapshot").put("body", body).put("modifiedAt", stamp);
                if (version % 2 != 0) {
                    String base = rows.getJSONObject(version - 2).getString("revisionId");
                    var edit = ledger.pin(key, peer.record, version - 1, base, body);
                    ledger.settle(edit, row.getString("revisionId"), false);
                }
                rows.put(row);
            }
            var pending = ledger.pin(key, peer.record, 18, rows.getJSONObject(17).getString("revisionId"), "未决");
            reopen();
            var queue = store.outbox();
            var intact = new Reply(200, object("items", rows).toString(), null);
            peer.historyOverride = intact;
            assertEquals(18, ConfirmedHistory.read(queue, key, peer).getJSONObject("history").getJSONArray("items").length());
            for (int version : List.of(3, 15, 17)) {
                var altered = new JSONArray(rows.toString());
                String replacement = id();
                altered.getJSONObject(version - 1).put("revisionId", replacement)
                    .getJSONObject("snapshot").put("revisionId", replacement);
                peer.historyOverride = new Reply(200, object("items", altered).toString(), null);
                assertEquals("EDIT_UNAVAILABLE", assertThrows(IOException.class,
                    () -> ConfirmedHistory.read(queue, key, peer)).getMessage());
            }
            peer.historyOverride = intact;
            ConfirmedHistory.read(queue, key, peer);
            assertEquals(pending.editKey, BodySender.current(store, key).key());
            assertEquals("pending", BodySender.current(store, key).state());
            assertEquals(3, peer.patches);
            assertNoResend();
        });
    }

    @Test public void everyConfirmedBodyIsCheckedAcrossPagesEvenUnderAnIntactNewerHead() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            var revisions = new JSONArray().put(peer.creation);
            String previous = peer.revision;
            for (int version = 2; version <= 12; version++) {
                var row = appendEdit(version);
                String body = "核验第 " + version + " 版";
                row.getJSONObject("snapshot").put("body", body);
                var edit = store.bodyLedger().pin(key, peer.record, version - 1, previous, body);
                previous = row.getString("revisionId");
                store.bodyLedger().settle(edit, previous, false);
                revisions.put(row);
            }
            reopen();
            var queue = store.outbox();
            for (int position : List.of(1, 8, 9, 10)) {
                var corrupt = new JSONArray(revisions.toString());
                corrupt.getJSONObject(position).getJSONObject("snapshot").put("body", "被替换");
                peer.historyOverride = new Reply(200, object("items", corrupt).toString(), null);
                assertThrows(IOException.class, () -> ConfirmedHistory.read(queue, key, peer));
            }
            peer.historyOverride = new Reply(200, object("items", revisions).toString(), null);
            assertEquals(12, ConfirmedHistory.read(queue, key, peer)
                .getJSONObject("history").getJSONArray("items").length());
            assertEquals("confirmed", BodySender.current(store, key).state());
            assertEquals(0, peer.patches);
            assertNoResend();
        });
    }

    @Test public void confirmedReplayCannotReportSuccessAgainstASubstitutedRevision() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            var receipt = editBody();
            reopen();
            var substitute = appendEdit(2);
            substitute.getJSONObject("snapshot").put("body", EDITED);
            serveHistory(substitute);
            assertThrows(IOException.class, this::editBody);
            assertChange("confirmed");
            serveHistory(peer.edit);
            assertEquals(receipt, editBody());
            assertEquals(1, peer.patches);
            assertNoResend();
        });
    }

    @Test public void lostBodyReceiptSurvivesReopenAndOnlyReplaysTheFrozenCommand() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            var before = store.outbox().history(null);
            assertNull(BodySender.current(store, key));
            peer.patchFault = PatchFault.LOST;
            assertThrows(IOException.class, this::editBody);
            assertEquals(1, peer.patches);
            reopen();
            assertChange("pending");
            String next = peer.edit.getString("revisionId");
            assertThrows(IOException.class, () -> BodySender.send(store, key, 1, peer.revision, "另一份", peer));
            assertThrows(IOException.class, () -> BodySender.send(store, key, 1, id(), EDITED, peer));
            assertThrows(IOException.class, () -> BodySender.send(store, key, 2, next, EDITED, peer));
            assertEquals(1, peer.patches);
            assertChange("pending");
            peer.patchFault = PatchFault.NONE;
            assertEquals(new NoteProof.Receipt(peer.record, next), editBody());
            assertEquals(2, peer.patches);
            reopen();
            assertChange("confirmed");
            assertEquals(before, store.outbox().history(null));
            var original = store.history(before.items().get(0).draftId());
            assertEquals(1, original.size());
            assertEquals(BODY, original.get(0).input().getString("text"));
            assertNoResend();
        });
    }

    @Test public void bodyEditRequiresMatchingRecordVersionRevisionAndHistoryBody() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            for (var bad : List.of(PatchFault.WRONG_RECORD, PatchFault.WRONG_VERSION,
                    PatchFault.WRONG_REVISION, PatchFault.WRONG_BODY, PatchFault.WRONG_SOURCE, PatchFault.WRONG_AUTHOR,
                    PatchFault.BAD_DATE, PatchFault.OLD_DATE)) {
                peer.patchFault = bad;
                int before = peer.patches;
                assertThrows(IOException.class, this::editBody);
                assertEquals(before + 1, peer.patches);
                reopen();
                assertChange("pending");
                serveHistory(peer.edit);
            }
            peer.patchFault = PatchFault.NONE;
            assertEquals(new NoteProof.Receipt(peer.record, peer.edit.getString("revisionId")), editBody());
            assertChange("confirmed");
            assertNoResend();
        });
    }

    @Test public void invalidAndOversizeBodyEditsCannotConsumeKeysOrAlterTheQueue() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            int checks = peer.preflights;
            for (String input : List.of("before\0after", "\ud800", "\n".repeat(32768), "汉".repeat(22000))) {
                assertThrows(IOException.class, () -> BodySender.send(store, key, 1, peer.revision, input, peer));
            }
            assertNull(BodySender.current(store, key));
            assertEquals(checks, peer.preflights);
            assertEquals(0, peer.patches);
            assertNoResend();
        });
    }

    @Test public void corruptBodyEditMustNotBeDisclosedOrReplacedOnReplay() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.patchFault = PatchFault.LOST;
            assertThrows(IOException.class, this::editBody);
            db.getOpenHelper().getWritableDatabase().execSQL("UPDATE body_edits SET body='changed'");
            reopen();
            assertThrows(IOException.class, () -> BodySender.current(store, key));
            assertThrows(IOException.class, this::editBody);
            assertEquals(1, peer.patches);
            assertNoResend();
        });
    }

    @Test public void correctionsKeepEveryRefusedBodyAndRequireFreshKeys() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            var keys = new java.util.HashSet<UUID>();
            for (var cause : List.of(PatchFault.REJECT, PatchFault.REUSED, PatchFault.LIMIT)) {
                peer.patchFault = cause;
                assertEquals("EDIT_REJECTED", assertThrows(IOException.class, () ->
                    BodySender.send(store, key, 1, peer.revision, peer.expectedBody, peer)).getMessage());
                assertTrue(keys.add(peer.patchKey));
                reopen();
                assertChange("rejected");
                assertThrows(IOException.class, () -> BodySender.send(store, key, 1, peer.revision, peer.expectedBody, peer));
                assertEquals(keys.size(), peer.patches);
                peer.patchKey = null;
                peer.expectedBody += "修正";
            }
            peer.patchFault = PatchFault.NONE;
            BodySender.send(store, key, 1, peer.revision, peer.expectedBody, peer);
            assertTrue(keys.add(peer.patchKey));
            reopen();
            assertChange("confirmed");
            try (var cursor = db.getOpenHelper().getReadableDatabase().query(
                    "SELECT editKey,body,state FROM body_rejections ORDER BY rowid")) {
                String text = EDITED;
                assertEquals(3, cursor.getCount());
                while (cursor.moveToNext()) {
                    assertTrue(keys.remove(UUID.fromString(cursor.getString(0))));
                    assertEquals(text, cursor.getString(1));
                    assertEquals("rejected", cursor.getString(2));
                    text += "修正";
                }
            }
            assertEquals(java.util.Set.of(peer.patchKey), keys);
            assertNoResend();
        });
    }

    @Test public void refusalWithADifferentImmediateSuccessorAllowsExplicitMergeAfterRestart() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.concurrentEdit = appendEdit(2);
            serveHistory(peer.concurrentEdit);
            peer.patchFault = PatchFault.LIMIT;
            assertEquals("VERSION_CONFLICT", assertThrows(IOException.class, this::editBody).getMessage());
            reopen();
            assertChange("conflict");
            UUID refused = peer.patchKey;
            assertThrows(IOException.class, this::editBody);
            assertEquals(1, peer.patches);
            peer.patchKey = null;
            peer.expectedBase = 2;
            peer.patchFault = PatchFault.NONE;
            BodySender.send(store, key, 2, peer.concurrentEdit.getString("revisionId"), EDITED, peer);
            assertNotEquals(refused, peer.patchKey);
            assertChange("confirmed");
            assertNoResend();
        });
    }

    // Test peer can return a conflict for a replay without changing the actual remote history.
    private static Reply versionConflict(JSONObject base, JSONObject current, String fault) throws JSONException {
        JSONObject anchor = new JSONObject(base.toString());
        JSONObject latest = new JSONObject(current.toString());
        JSONObject details = object("targetId", anchor.getString("recordId"), "baseVersion", anchor.getInt("version"),
            "currentVersion", latest.getInt("version"), "base", anchor, "current", latest,
            "actions", new JSONArray().put("compare").put("merge").put("save-as"));
        JSONObject error = object("code", "VERSION_CONFLICT", "message", "冲突", "retryable", false,
            "requestId", "fixture", "details", details);
        switch (fault) {
            case "code" -> error = object("code", "VERSION_CONFLICT");
            case "retryable" -> error.put("retryable", true);
            case "target" -> details.put("targetId", id());
            case "base-version" -> details.put("baseVersion", 2);
            case "head-version" -> details.put("currentVersion", 3);
            case "base-revision" -> anchor.put("revisionId", id());
            case "base-text" -> anchor.put("body", "基线被换");
            case "head-revision" -> latest.put("revisionId", id());
            case "head-text" -> latest.put("body", "后继被换");
            case "no-request" -> error.put("requestId", "  ");
            case "no-message" -> error.put("message", JSONObject.NULL);
            case "extra" -> error.put("other", true);
            case "wrong-type" -> details.put("baseVersion", "1");
            case "duplicate-action" -> details.getJSONArray("actions").put(1, "compare");
            case "no-actions" -> details.remove("actions");
            case "wrong-refs" -> latest.getJSONArray("sourceRefs").getJSONObject(0).put("version", 2);
            case "valid" -> {}
            default -> throw new AssertionError(fault);
        }
        return new Reply(409, object("error", error).toString(), null);
    }

    @Test public void aConflictingErrorForAnotherEditCannotRetireALostReceipt() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.patchFault = PatchFault.LOST;
            assertThrows(SocketTimeoutException.class, this::editBody);
            UUID original = peer.patchKey;
            peer.patchFault = PatchFault.NONE;
            for (String fault : List.of("target", "retryable", "code", "base-version", "head-version",
                    "base-revision", "base-text", "head-revision", "head-text", "no-request", "no-message",
                    "extra", "wrong-type", "duplicate-action", "no-actions", "wrong-refs")) {
                reopen();
                peer.forcedPatchReply = versionConflict(peer.creation.getJSONObject("snapshot"),
                    peer.edit.getJSONObject("snapshot"), fault);
                int calls = peer.patches;
                assertThrows(IOException.class, this::editBody);
                assertEquals(fault, calls + 1, peer.patches);
                reopen();
                assertEquals(fault, "pending", BodySender.current(store, key).state());
                assertChange("pending");
                assertEquals(original, peer.patchKey);
                String base = peer.edit.getString("revisionId");
                assertEquals("EDIT_PENDING", assertThrows(IOException.class,
                    () -> BodySender.send(store, key, 2, base, "不可另发", peer)).getMessage());
                assertEquals(fault, calls + 1, peer.patches);
            }
            peer.forcedPatchReply = null;
            assertEquals(new NoteProof.Receipt(peer.record, peer.edit.getString("revisionId")), editBody());
            assertEquals(original, peer.patchKey);
            reopen();
            assertChange("confirmed");
            assertNoResend();
        });
    }

    @Test public void aBoundVersionConflictRemainsValidWhenAnotherDesktopEditArrives() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            JSONObject second = appendEdit(2);
            JSONObject third = appendEdit(3);
            third.getJSONObject("snapshot").put("body", "电脑又改了一次");
            peer.historyOverride = new Reply(200, object("items", new JSONArray()
                .put(peer.creation).put(second).put(third)).toString(), null);
            peer.forcedPatchReply = versionConflict(peer.creation.getJSONObject("snapshot"),
                second.getJSONObject("snapshot"), "valid");
            assertEquals("VERSION_CONFLICT", assertThrows(IOException.class, this::editBody).getMessage());
            reopen();
            assertChange("conflict");
            assertEquals(1, peer.patches);
            assertNoResend();
        });
    }

    private static Reply historyReply(JSONObject... rows) {
        JSONArray items = new JSONArray();
        for (JSONObject row : rows) items.put(row);
        return new Reply(200, object("items", items).toString(), null);
    }

    private void twoReads(Reply first, Reply second) {
        peer.historyOverride = first;
        peer.onHistory = () -> peer.onHistory = () -> peer.historyOverride = second;
    }

    @Test public void refusalCannotDiscardAnImmediateSuccessorSeenBeforeTheReplay() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.patchFault = PatchFault.LOST;
            assertThrows(SocketTimeoutException.class, this::editBody);
            UUID original = peer.patchKey;
            Reply first = historyReply(peer.creation, peer.edit);
            JSONObject altered = new JSONObject(peer.edit.toString());
            altered.getJSONObject("snapshot").put("body", "被换成其他值");
            for (Reply after : List.of(historyReply(peer.creation), historyReply(peer.creation, altered))) {
                reopen();
                peer.patchFault = PatchFault.REUSED;
                twoReads(first, after);
                int reads = peer.histories;
                assertThrows(IOException.class, this::editBody);
                assertEquals(reads + 2, peer.histories);
                reopen();
                assertChange("pending");
                assertEquals(original, peer.patchKey);
                try (var cursor = db.getOpenHelper().getReadableDatabase().query(
                        "SELECT editKey FROM body_rejections")) {
                    assertEquals(0, cursor.getCount());
                }
            }
            peer.historyOverride = first;
            peer.patchFault = PatchFault.NONE;
            assertEquals(new NoteProof.Receipt(peer.record, peer.edit.getString("revisionId")), editBody());
            assertChange("confirmed");
            assertEquals(original, peer.patchKey);
            assertNoResend();
        });
    }

    @Test public void successfulReceiptCannotTruncateOrRewriteTheHistoryVisibleBeforeReplay() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.patchFault = PatchFault.LOST;
            assertThrows(SocketTimeoutException.class, this::editBody);
            UUID original = peer.patchKey;
            JSONObject third = appendEdit(3);
            Reply before = historyReply(peer.creation, peer.edit, third);
            JSONObject changed = new JSONObject(third.toString());
            changed.getJSONObject("snapshot").put("body", "桌面后继被替换");
            JSONObject metadata = new JSONObject(third.toString()).put("authorId", id());
            JSONObject shifted = new JSONObject(third.toString());
            shifted.getJSONObject("snapshot").getJSONArray("sourceRefs").getJSONObject(0).put("version", 2);
            peer.patchFault = PatchFault.LATER;
            for (Reply after : List.of(historyReply(peer.creation, peer.edit, changed),
                    historyReply(peer.creation, peer.edit), historyReply(peer.creation, peer.edit, metadata),
                    historyReply(peer.creation, peer.edit, shifted))) {
                reopen();
                twoReads(before, after);
                int reads = peer.histories;
                assertThrows(IOException.class, this::editBody);
                assertEquals(reads + 2, peer.histories);
                reopen();
                assertChange("pending");
                assertEquals(original, peer.patchKey);
            }
            // The same v3 with different object-key order and an appended v4 remains valid.
            JSONObject reordered = new JSONObject();
            for (String field : List.of("snapshot", "authorId", "action", "revisionId", "version", "evidence",
                    "undoes", "restores", "reason", "createdAt")) reordered.put(field, third.get(field));
            JSONObject fourth = appendEdit(4);
            fourth.getJSONObject("snapshot").put("body", "桌面新增版本");
            twoReads(before, historyReply(peer.creation, peer.edit, reordered, fourth));
            assertEquals(new NoteProof.Receipt(peer.record, peer.edit.getString("revisionId")), editBody());
            reopen();
            assertChange("confirmed");
            assertEquals(original, peer.patchKey);
            assertNoResend();
        });
    }

    @Test public void ambiguousDenialsKeepTheOriginalPendingKey() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.patchFault = PatchFault.MALFORMED;
            assertThrows(IOException.class, this::editBody);
            assertChange("pending");
            peer.patchFault = PatchFault.LOST;
            assertThrows(IOException.class, this::editBody);
            reopen();
            peer.patchFault = PatchFault.REUSED;
            assertThrows(IOException.class, this::editBody);
            assertChange("pending");
            assertThrows(IOException.class, () -> BodySender.send(store, key, 1, peer.revision, "另一份", peer));
            assertEquals(3, peer.patches);
            peer.patchFault = PatchFault.NONE;
            editBody();
            assertChange("confirmed");
        });
    }

    @Test public void laterDesktopEditDoesNotHideALostAcknowledgement() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.patchFault = PatchFault.LOST;
            assertThrows(IOException.class, this::editBody);
            reopen();
            var third = appendEdit(3);
            peer.historyOverride = new Reply(200, object("items", new JSONArray()
                .put(peer.creation).put(peer.edit).put(third)).toString(), null);
            peer.patchFault = PatchFault.LATER;
            assertEquals(peer.edit.getString("revisionId"), editBody().revisionId());
            assertChange("confirmed");
            assertEquals(3, ReceiptJson.parse(peer.historyOverride.body()).getJSONArray("items").length());
        });
    }

    @Test public void onlyVersionConflictMarksThePersistedBodyAsConflicted() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.patchFault = PatchFault.OTHER_CONFLICT;
            assertThrows(IOException.class, this::editBody);
            reopen();
            assertChange("pending");
            peer.patchFault = PatchFault.CONFLICT;
            assertThrows(IOException.class, this::editBody);
            reopen();
            assertEquals(2, peer.patches);
            assertChange("conflict");
            peer.patchFault = PatchFault.NONE;
            assertThrows(IOException.class, this::editBody);
            assertThrows(IOException.class, () -> BodySender.send(store, key, 1, peer.revision, "覆盖旧基线", peer));
            assertThrows(IOException.class, () -> BodySender.send(store, key, 2, id(), EDITED, peer));
            assertEquals(2, peer.patches);
            assertChange("conflict");

            UUID prior = peer.patchKey;
            peer.patchKey = null;
            peer.expectedBase = 2;
            String current = peer.concurrentEdit.getString("revisionId");
            var receipt = BodySender.send(store, key, 2, current, EDITED, peer);
            assertEquals(new NoteProof.Receipt(peer.record, peer.edit.getString("revisionId")), receipt);
            assertEquals(3, peer.patches);
            assertNotEquals(prior, peer.patchKey);
            reopen();
            assertChange("confirmed");
            assertNoResend();
        });
    }

    @Test public void bodyDenialAndSessionLossAfterPatchCannotConfirmOrReplacePendingEdit() throws Exception {
        worker(Fault.NONE, () -> {
            delivered();
            peer.patchFault = PatchFault.DENIED;
            assertThrows(IOException.class, this::editBody);
            reopen();
            assertChange("pending");
            peer.patchFault = PatchFault.LOCK;
            assertThrows(IOException.class, this::editBody);
            assertEquals(2, peer.patches);
            reopen();
            assertChange("pending");
            assertNoResend();
        });
    }

    @Test public void bodyEditStaysBoundToConfirmedOperationAndOriginalAccount() throws Exception {
        worker(Fault.NONE, () -> {
            assertThrows(IOException.class, this::editBody);
            assertEquals(0, peer.patches);
            delivered();
            peer.patchFault = PatchFault.LOST;
            assertThrows(IOException.class, this::editBody);
            assertChange("pending");
            var other = new SessionFence.Partition(owner.instanceId(), id(), owner.spaceId());
            long now = System.currentTimeMillis();
            var lease = fence.activate(fence.lock(), other, now + 600_000, now, 1024, 64);
            var foreign = new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, HostFiles::create, p -> {});
            assertNull(BodySender.current(foreign, key));
            assertThrows(IOException.class, () -> BodySender.send(foreign, key, 1, peer.revision, EDITED, peer));
            assertThrows(IOException.class, this::editBody);
            assertEquals(1, peer.patches);
            reopen();
            assertChange("pending");
            assertNoResend();
        });
    }
}
