package org.angenesis.eln.drafts;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.session.DeviceChannel;
import org.angenesis.eln.session.DeliveryRemote;
import org.angenesis.eln.session.SessionFence;
import org.angenesis.eln.session.TestGrant;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.JUnitCore;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public final class RoomInterop {
    private static String id() { return UUID.randomUUID().toString(); }

    // Lose the response only after the real server committed the operation.
    private static DeliveryRemote lose(DeliveryRemote peer, String boundary) {
        return lose(peer, boundary, 0);
    }

    static DeliveryRemote lose(DeliveryRemote peer, String boundary, int skipUploads) {
        var remaining = new java.util.concurrent.atomic.AtomicInteger(skipUploads);
        return (DeliveryRemote) java.lang.reflect.Proxy.newProxyInstance(DeliveryRemote.class.getClassLoader(),
            new Class<?>[]{ DeliveryRemote.class }, (proxy, method, arguments) -> {
                try {
                    if (method.getName().equals("uploadOriginal") && remaining.getAndDecrement() > 0) {
                        return method.invoke(peer, arguments);
                    }
                    if ("midPut".equals(boundary) && method.getName().equals("uploadOriginal")) {
                        arguments[3] = new java.io.FilterInputStream((java.io.InputStream) arguments[3]) {
                            private int sent;
                            @Override public int read(byte[] bytes, int off, int len) throws IOException {
                                if (sent == 8192) throw new SocketTimeoutException();
                                int size = super.read(bytes, off, Math.min(len, 8192 - sent));
                                if (size > 0) sent += size;
                                return size;
                            }
                        };
                    }
                    Object result = method.invoke(peer, arguments);
                    if (boundary.equals(method.getName())) {
                        int status = ((org.angenesis.eln.session.DeviceTransport.Reply) result).status();
                        assertEquals("uploadOriginal".equals(boundary) || "patchBody".equals(boundary) ? 200 : 201, status);
                        throw new SocketTimeoutException();
                    }
                    return result;
                } catch (java.lang.reflect.InvocationTargetException wrapped) { throw wrapped.getCause(); }
            });
    }

    @Test public void roundTrip() throws Exception {
        var app = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            var in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
            try (var grant = new TestGrant(Integer.parseInt(in.readLine()), in.readLine(), in.readLine(),
                    in.readLine(), in.readLine())) {
                String otherRecord = ReceiptJson.id(in.readLine());
                Sent last = null;
                for (int round = 0; round < 3; round++) {
                    last = submit(app, grant, round);
                    System.out.println("DELIVERED " + last.receipt.recordId());
                }
                var command = in.readLine();
                var lease = grant.reopen();
                try (var db = DraftDatabase.open(app)) {
                    var store = new DraftStore(db, app.getNoBackupFilesDir(), grant.fence, lease, HostFiles::create, p -> {});
                    search(grant.channel(lease), store.outbox(), otherRecord,
                        "CHECK_EDIT".equals(command) ? last.receipt.recordId() : null);
                }
                if ("CHECK_EDIT".equals(command)) {
                    try (var db = DraftDatabase.open(app)) {
                        var store = new DraftStore(db, app.getNoBackupFilesDir(), grant.fence, lease, HostFiles::create, p -> {});
                        var queue = store.outbox();
                        var before = queue.history(null);
                        var read = ConfirmedHistory.read(queue, last.operationId, grant.channel(lease));
                        assertEquals(last.receipt.recordId(), read.getString("recordId"));
                        assertEquals(last.receipt.revisionId(), read.getString("revisionId"));
                        assertEquals(last.operationId, read.getString("operationId"));
                        assertEquals(last.draftId, read.getString("draftId"));
                        assertEquals(1, read.getLong("version"));
                        var items = read.getJSONObject("history").getJSONArray("items");
                        assertEquals(2, items.length());
                        var lookup = CatalogHistory.request(new JSONObject()
                            .put("generation", lease.generation().toString())
                            .put("recordId", last.receipt.recordId()).put("latest", true));
                        assertEquals(lease.generation().toString(), lookup.generation());
                        var direct = CatalogHistory.read(grant.channel(lease), lookup.recordId(), lookup.version())
                            .getJSONArray("items");
                        assertEquals(items.length(), direct.length());
                        var newest = direct.getJSONObject(direct.length() - 1).getJSONObject("snapshot");
                        assertEquals(items.getJSONObject(1).getString("revisionId"), newest.getString("revisionId"));
                        assertEquals(last.receipt.recordId(), newest.getString("recordId"));
                        assertEquals(items.getJSONObject(1).getJSONObject("snapshot").getString("body"),
                            newest.getString("body"));
                        var first = items.getJSONObject(0).getJSONObject("snapshot");
                        var edit = items.getJSONObject(1).getJSONObject("snapshot");
                        assertEquals("离线合成记录🧪2", first.getString("body"));
                        assertEquals("离线合成记录🧪2 桌面复核", edit.getString("body"));
                        assertEquals(2, first.getJSONArray("sourceRefs").length());
                        assertEquals(first.getJSONArray("sourceRefs").toString(), edit.getJSONArray("sourceRefs").toString());
                        checkEditedHistory(grant.channel(lease), last.receipt.recordId(), items);
                        assertEquals(before, queue.history(null));
                        assertTrue(queue.pending().isEmpty());
                        // Private pipe to the contract checker, never print credentials or transport data.
                        System.out.println("REREAD " + java.util.Base64.getEncoder().encodeToString(
                            read.toString().getBytes(StandardCharsets.UTF_8)));
                    }
                    edit(app, grant, last);
                } else {
                    assertEquals("DONE", command);
                }
            }
            return null;
        });
        new Thread(task).start();
        task.get(60, TimeUnit.SECONDS);
    }

    private record Sent(String operationId, String draftId, NoteProof.Receipt receipt) {}

    // The first JVM's note has no local journal. Search must include it alongside
    // all three deliveries, with the actual desktop head rather than a draft version.
    private static void search(DeviceChannel remote, DeliveryQueue queue, String otherRecord,
                               String editedRecord) throws Exception {
        var before = queue.history(null);
        var expected = new HashMap<String, Long>();
        for (var item : before.items()) {
            String record = ReceiptJson.id(item.recordId());
            expected.put(record, record.equals(editedRecord) ? 2L : 1L);
        }
        assertEquals(3, expected.size());
        assertNull(expected.put(otherRecord, 1L));
        var request = new JSONObject().put("query", "合成").put("mode", "literal").put("limit", 2)
            .put("filters", new JSONObject().put("kinds", new JSONArray().put("note")));
        JSONObject nonLocalHit = null;
        assertEquals(200, remote.preflight().status());
        for (int page = 0; page < 2; page++) {
            var reply = remote.search(request.toString());
            assertEquals(200, reply.status());
            var result = ReceiptJson.parse(reply.body());
            assertEquals("合成", result.getJSONObject("scope").getString("query"));
            assertEquals(4, result.getInt("totalMatched"));
            var hits = result.getJSONArray("items");
            assertEquals(2, hits.length());
            for (int i = 0; i < hits.length(); i++) {
                var hit = hits.getJSONObject(i);
                assertEquals("note", hit.getString("kind"));
                Long version = expected.remove(ReceiptJson.id(hit.opt("id")));
                assertNotNull(version);
                assertEquals(version, hit.get("version"));
                if (otherRecord.equals(hit.getString("id"))) nonLocalHit = hit;
            }
            if (page == 0) {
                request.put("cursor", result.getString("nextCursor"));
                var changed = new JSONObject(request.toString()).put("query", "合成图文");
                assertEquals(400, remote.search(changed.toString()).status());
            } else {
                assertEquals(JSONObject.NULL, result.get("nextCursor"));
            }
        }
        assertTrue(expected.isEmpty());
        assertNotNull(nonLocalHit);
        checkNonLocalHistory(remote, nonLocalHit);
        assertEquals(before, queue.history(null));
        assertTrue(queue.pending().isEmpty());
    }

    private static void checkNonLocalHistory(DeviceChannel remote, JSONObject hit) throws Exception {
        String record = hit.getString("id");
        int selected = hit.getInt("version");
        var items = CatalogHistory.read(remote, record, selected).getJSONArray("items");
        assertEquals(1, items.length());
        var row = items.getJSONObject(0);
        assertEquals("create", row.getString("action"));
        assertEquals(selected, row.getInt("version"));
        var snapshot = row.getJSONObject("snapshot");
        assertEquals(record, snapshot.getString("recordId"));
        assertEquals(selected, snapshot.getInt("version"));
        assertEquals(ReceiptJson.id(row.opt("revisionId")), snapshot.getString("revisionId"));
        assertEquals("note", snapshot.getString("kind"));
        assertEquals("合成图文", snapshot.getString("body"));
        var refs = snapshot.getJSONArray("sourceRefs");
        assertEquals(1, refs.length());
        var hitRefs = hit.getJSONArray("sourceRefs");
        assertEquals(1, hitRefs.length());
        assertEquals(1, hitRefs.getJSONObject(0).getInt("version"));
        assertEquals(1, refs.getJSONObject(0).getInt("version"));
        assertEquals(ReceiptJson.id(hitRefs.getJSONObject(0).opt("sourceId")),
            refs.getJSONObject(0).getString("sourceId"));
        var missing = assertThrows(IOException.class, () -> CatalogHistory.read(remote, record, selected + 1));
        assertEquals("RECORD_UNAVAILABLE", missing.getMessage());
    }

    // A v1 hit must still open after the desktop edit. Compare both selections
    // with the independent journal-bound read, including the ordered sources.
    private static void checkEditedHistory(DeviceChannel remote, String record, JSONArray expected) throws Exception {
        for (int selected : new int[]{1, 2}) {
            var versions = CatalogHistory.read(remote, record, selected).getJSONArray("items");
            assertEquals(expected.length(), versions.length());
            for (int i = 0; i < versions.length(); i++) {
                var actual = versions.getJSONObject(i);
                var original = expected.getJSONObject(i);
                assertEquals(i + 1, actual.getInt("version"));
                assertEquals(original.getString("revisionId"), actual.getString("revisionId"));
                var snapshot = actual.getJSONObject("snapshot");
                assertEquals(record, snapshot.getString("recordId"));
                assertEquals(i + 1, snapshot.getInt("version"));
                assertEquals(actual.getString("revisionId"), snapshot.getString("revisionId"));
                var prior = original.getJSONObject("snapshot");
                assertEquals(prior.getString("body"), snapshot.getString("body"));
                assertEquals(prior.getJSONArray("sourceRefs").toString(), snapshot.getJSONArray("sourceRefs").toString());
            }
        }
    }

    private static void edit(android.content.Context app, TestGrant grant, Sent sent) throws Exception {
        String operation = sent.operationId;
        String merged = "离线合成记录🧪2 桌面复核 手机补充";
        String revision;
        String key;
        String localSnapshot, confirmedRevision;
        UpgradeSnapshot.Edits conflicted, waiting, settled;
        BodySender.Change competing;
        BodySender.Change uncertain;
        var lease = grant.reopen();
        try (var db = DraftDatabase.open(app)) {
            var store = new DraftStore(db, app.getNoBackupFilesDir(), grant.fence, lease, HostFiles::create, p -> {});
            var remote = grant.channel(lease);
            localSnapshot = UpgradeSnapshot.capture(store, db, lease).toString();
            assertEquals(0, UpgradeSnapshot.edits(db, lease).commands());
            var conflict = assertThrows(IOException.class, () -> BodySender.send(store, operation, 1,
                sent.receipt.revisionId(), "本机改动待合并", remote));
            assertEquals("VERSION_CONFLICT", conflict.getMessage());
            competing = BodySender.current(store, operation);
            assertEquals("conflict", competing.state());
            assertEquals("本机改动待合并", competing.body());
            assertEquals(1, competing.baseVersion());
            assertEquals(sent.receipt.revisionId(), competing.baseRevisionId());
            conflicted = UpgradeSnapshot.edits(db, lease);
            assertEquals(1, conflicted.commands());
            assertEquals(0, conflicted.rejections());
        }
        // Reopen while the conflict still needs a decision. The pinned send was v1,
        // although the local draft already has v2 and Windows independently wrote v2.
        var resumed = grant.reopen();
        try (var db = DraftDatabase.open(app)) {
            var store = new DraftStore(db, app.getNoBackupFilesDir(), grant.fence, resumed, HostFiles::create, p -> {});
            assertEquals(competing, BodySender.current(store, operation));
            assertEquals(localSnapshot, UpgradeSnapshot.capture(store, db, resumed).toString());
            assertEquals(conflicted, UpgradeSnapshot.edits(db, resumed));
            var history = store.history(sent.draftId);
            assertEquals(2, history.size());
            assertEquals(operation, history.get(1).operationId());
            assertEquals(1, history.get(1).version());
            assertEquals("离线合成记录🧪2", history.get(1).input().getString("text"));
            assertEquals("仅本机第二版🧪", history.get(0).input().getString("text"));
            var remote = grant.channel(resumed);
            var rows = ConfirmedHistory.read(store.outbox(), operation, remote)
                .getJSONObject("history").getJSONArray("items");
            assertEquals(2, rows.length());
            revision = rows.getJSONObject(1).getString("revisionId");
            // Exercise the local archive before the real PATCH. No request is sent for this
            // synthetic refusal. The correction replaces the active row, never its archive.
            var ledger = store.bodyLedger();
            var declined = ledger.pin(operation, sent.receipt.recordId(), 2, revision, "合成拒绝待订正");
            ledger.settle(declined, null, true);
            var refused = UpgradeSnapshot.edits(db, resumed);
            assertEquals(2, refused.commands());
            assertEquals(1, refused.rejections());
            assertThrows(SocketTimeoutException.class, () -> BodySender.send(store, operation, 2,
                revision, merged, lose(remote, "patchBody")));
            uncertain = BodySender.current(store, operation);
            key = uncertain.key();
            assertNotEquals(competing.key(), key);
            assertEquals("pending", uncertain.state());
            assertEquals(2, uncertain.baseVersion());
            assertEquals(revision, uncertain.baseRevisionId());
            waiting = UpgradeSnapshot.edits(db, resumed);
            assertNotEquals(declined.editKey, key);
            assertNotEquals(refused.sha256(), waiting.sha256());
            assertEquals(2, waiting.commands());
            assertEquals(1, waiting.rejections());
        }
        var again = grant.reopen();
        try (var db = DraftDatabase.open(app)) {
            var store = new DraftStore(db, app.getNoBackupFilesDir(), grant.fence, again, HostFiles::create, p -> {});
            var pending = BodySender.current(store, operation);
            assertEquals(uncertain, pending);
            assertEquals(localSnapshot, UpgradeSnapshot.capture(store, db, again).toString());
            assertEquals(waiting, UpgradeSnapshot.edits(db, again));
            checkHiddenEdits(db, store, again, operation, uncertain, waiting);
            assertEquals(key, pending.key());
            assertEquals(merged, pending.body());
            var replaced = assertThrows(IOException.class, () -> BodySender.send(store, operation, 2,
                revision, "未确认前不得替换", grant.channel(again)));
            assertEquals("EDIT_PENDING", replaced.getMessage());
            assertEquals(uncertain, BodySender.current(store, operation));
            var result = BodySender.send(store, operation, 2, revision, merged, grant.channel(again));
            assertEquals(sent.receipt.recordId(), result.recordId());
            assertEquals("confirmed", BodySender.current(store, operation).state());
            assertEquals(key, BodySender.current(store, operation).key());
            assertEquals("仅本机第二版🧪", store.history(sent.draftId).get(0).input().getString("text"));
            assertEquals(localSnapshot, UpgradeSnapshot.capture(store, db, again).toString());
            assertTrue(store.outbox().pending().isEmpty());
            settled = UpgradeSnapshot.edits(db, again);
            assertEquals(2, settled.commands());
            assertEquals(1, settled.rejections());
            assertNotEquals(waiting.sha256(), settled.sha256());
            confirmedRevision = result.revisionId();
        }
        var finalLease = grant.reopen();
        try (var db = DraftDatabase.open(app)) {
            var store = new DraftStore(db, app.getNoBackupFilesDir(), grant.fence, finalLease, HostFiles::create, p -> {});
            assertEquals(localSnapshot, UpgradeSnapshot.capture(store, db, finalLease).toString());
            assertEquals(settled, UpgradeSnapshot.edits(db, finalLease));
            assertEquals(key, BodySender.current(store, operation).key());
            assertEquals(confirmedRevision, store.bodyLedger().current(operation).revisionId);
            System.out.println("MERGED " + confirmedRevision);
        }
    }

    private static void checkHiddenEdits(DraftDatabase db, DraftStore store, SessionFence.Lease lease,
            String operation, BodySender.Change current, UpgradeSnapshot.Edits expected) throws Exception {
        // The visible pending command survives both mutations. Only the older command or the
        // archived correction changes. Roll back each synthetic mutation before any replay.
        for (String sql : new String[]{
                "UPDATE body_edits SET body='旧冲突被替换' WHERE owner=? AND operationId=? AND baseVersion=1",
                "UPDATE body_rejections SET body='旧拒绝被替换' WHERE owner=? AND operationId=?"}) {
            var database = db.getOpenHelper().getWritableDatabase();
            database.beginTransaction();
            try {
                database.execSQL(sql, new Object[]{UpgradeSnapshot.owner(lease), operation});
                assertEquals(current, BodySender.current(store, operation));
                var changed = UpgradeSnapshot.edits(db, lease);
                assertEquals(expected.commands(), changed.commands());
                assertEquals(expected.rejections(), changed.rejections());
                assertNotEquals(expected.sha256(), changed.sha256());
            } finally { database.endTransaction(); }
            assertEquals(expected, UpgradeSnapshot.edits(db, lease));
        }
    }

    private static void snapshot(String phase, DraftStore store, DraftDatabase db, SessionFence.Lease lease)
            throws Exception {
        var data = UpgradeSnapshot.capture(store, db, lease);
        var edits = UpgradeSnapshot.edits(db, lease);
        assertEquals(0, edits.commands());
        assertEquals(0, edits.rejections());
        System.out.println(phase + " " + java.util.Base64.getEncoder().encodeToString(
            data.toString().getBytes(StandardCharsets.UTF_8)));
    }

    private static Sent submit(android.content.Context app, TestGrant grant, int round) throws Exception {
        String key = null;
        String pinnedJournal = null;
        var draft = id();
        for (var drop : new String[]{"createSource", "midPut", "uploadOriginal", "createRecord", "none"}) {
            var lease = grant.reopen();
            try (var db = DraftDatabase.open(app)) {
                var store = new DraftStore(db, app.getNoBackupFilesDir(), grant.fence, lease, HostFiles::create, p -> {});
                var queue = store.outbox();
                if (key == null) {
                    var originals = new JSONArray();
                    var batch = store.intake();
                    for (int i = 0; i < 2; i++) {
                        try (var slot = batch.begin(i, "同名.bin", "application/octet-stream")) {
                            var contents = new byte[16387];
                            for (int n = 0; n < contents.length; n++) contents[n] = (byte) ((n + i + round) % 128);
                            try (var sink = slot.openOutput()) { sink.write(contents); }
                            var file = slot.commit();
                            originals.put(new JSONObject().put("localFileId", file.localFileId()).put("name", file.name())
                                .put("mediaType", file.mediaType()).put("bytes", file.bytes()).put("sha256", file.sha256()));
                        }
                    }
                    key = store.save(new JSONObject().put("draftId", draft).put("expectedVersion", 0)
                        .put("text", "离线合成记录🧪" + round).put("external", new JSONArray()).put("files", originals)).operationId();
                    queue.pin(key, false, draft, 1);
                }
                assertEquals(java.util.List.of(key), queue.pending());
                if (round == 2 && "uploadOriginal".equals(drop)) {
                    // No network or queue mutation between closing Room and this second sample.
                    snapshot("ROOM_AFTER", store, db, lease);
                    assertNotNull(pinnedJournal);
                    assertTrue(pinnedJournal.equals(journal(db, lease, key)));
                }
                var sender = new DeliverySender(store, lose(grant.channel(lease), drop));
                if ("none".equals(drop)) {
                    assertFalse(queue.automatic(key));
                    assertNull(sender.send(key, false));
                    var note = sender.send(key, true);
                    assertNotNull(note);
                    assertTrue(queue.pending().isEmpty());
                    assertEquals(note, queue.pin(key, false, draft, 1));
                    assertEquals(note.recordId(), queue.history(null).items().get(0).recordId());
                    assertNull(sender.send(key, true));
                    return new Sent(key, draft, note);
                }
                String selected = key;
                var fault = assertThrows(IOException.class, () -> sender.send(selected, false));
                assertEquals("NETWORK_INTERRUPTED", fault.getMessage());
                var row = queue.history(null).items().get(0);
                assertEquals("createRecord".equals(drop) ? "paused" : "waiting", row.state());
                assertNull(row.recordId());
                if (round == 2 && "midPut".equals(drop)) {
                    // A newer local head must not replace the exact revision pinned for replay.
                    var input = store.history(draft).get(0).input();
                    var newer = store.save(input.put("expectedVersion", 1).put("text", "仅本机第二版🧪"));
                    assertEquals(2, newer.version());
                    assertNotEquals(key, newer.operationId());
                    snapshot("ROOM_BEFORE", store, db, lease);
                    pinnedJournal = journal(db, lease, key);
                }
                long delay = row.notBefore() - System.currentTimeMillis();
                assertTrue(delay < 6000);
                if (delay >= 0) Thread.sleep(delay + 5);
            }
        }
        throw new AssertionError();
    }

    private static String journal(DraftDatabase db, SessionFence.Lease lease,
                                  String key) throws Exception {
        var row = db.journal().delivery(UpgradeSnapshot.owner(lease), key);
        assertNotNull(row);
        assertFalse(row.complete);
        return row.journal;
    }

    public static void main(String[] args) {
        boolean replay = args.length == 1 && "--replay".equals(args[0]);
        var result = replay ? JUnitCore.runClasses(ReplayInterop.class)
            : JUnitCore.runClasses(RoomInterop.class, UpgradeCoverage.class);
        if (!result.wasSuccessful() || result.getRunCount() != (replay ? 1 : 6) || result.getIgnoreCount() != 0) {
            for (var failure : result.getFailures()) {
                for (Throwable err = failure.getException(); err != null; err = err.getCause()) {
                    System.err.println(err.getClass().getName());
                    for (var frame : err.getStackTrace()) {
                        if (frame.getClassName().startsWith("org.angenesis.")) System.err.println(frame);
                    }
                }
            }
            System.exit(1);
        }
        System.exit(0);
    }
}
