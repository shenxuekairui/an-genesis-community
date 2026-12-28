package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/** All paths and DB rows are local Robolectric fixtures. Never connects to a host or a device. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class UpgradeCoverage {
    private static String id() { return UUID.randomUUID().toString(); }

    private DraftStore store;
    private DraftDatabase db;
    private SessionFence.Lease lease;
    private String owner;
    private File root;
    private final String draft = id();

    private interface Scenario { void run() throws Exception; }

    private void worker(Scenario body) throws Exception {
        var task = new FutureTask<Void>(() -> {
            var app = RuntimeEnvironment.getApplication();
            var fence = new SessionFence();
            var partition = new SessionFence.Partition("fixture", id(), id());
            lease = fence.activate(fence.lock(), partition, Long.MAX_VALUE, System.currentTimeMillis(), 100, 10);
            root = app.getNoBackupFilesDir();
            try (var database = DraftDatabase.open(app)) {
                db = database;
                store = new DraftStore(db, root, fence, lease, (dir, hash) -> {
                    owner = hash;
                    return HostFiles.create(dir, hash);
                }, step -> {});
                body.run();
            }
            return null;
        });
        new Thread(task).start();
        task.get(30, TimeUnit.SECONDS);
    }

    private JSONObject original() throws Exception {
        try (var slot = store.intake().begin(0, "图.bin", "application/octet-stream")) {
            try (var out = slot.openOutput()) { out.write(new byte[]{1, 2, 3}); }
            var f = slot.commit();
            return new JSONObject().put("localFileId", f.localFileId()).put("name", f.name())
                .put("mediaType", f.mediaType()).put("sha256", f.sha256()).put("bytes", f.bytes());
        }
    }

    private String pin(JSONObject original) throws Exception {
        var key = store.save(new JSONObject().put("draftId", draft).put("expectedVersion", 0)
            .put("text", "").put("external", new JSONArray()).put("files", new JSONArray().put(original))).operationId();
        store.outbox().pin(key, false, draft, 1);
        return key;
    }

    private String capture() throws Exception {
        return UpgradeSnapshot.capture(store, db, lease).getString("historySha256");
    }

    @Test public void receivingUploadProofMustMoveFingerprintEvenWithSameAttemptAndStatus() throws Exception {
        worker(() -> {
            var file = original();
            String key = pin(file);
            var queue = store.outbox();
            var initial = db.journal().delivery(owner, key);
            String localId = file.getString("localFileId");
            var slot = new JSONObject().put("localFileId", localId).put("fileId", id()).put("state", "pending");
            var reply = new JSONObject().put("sourceId", id()).put("version", 1).put("files", new JSONArray().put(slot));
            var t = queue.acquire(key, false);
            queue.pause(queue.accept(t, reply.toString(), null));
            var before = db.journal().delivery(owner, key);
            String partial = capture();
            assertEquals(partial, capture());
            var oldStatus = queue.history(null);

            // Replay the same interruption boundary twice, with and without the first PUT receipt.
            assertEquals(1, db.journal().progress(initial));
            var again = queue.accept(queue.acquire(key, false), reply.toString(), null);
            slot.put("state", "verified");
            queue.pause(queue.accept(again, reply.toString(), localId));
            var after = db.journal().delivery(owner, key);
            assertNotEquals(before.journal, after.journal);
            assertEquals(before.attempt, after.attempt);
            assertEquals(oldStatus, queue.history(null));
            assertNotEquals(partial, capture());
        });
    }

    @Test public void newDeliveryKeysForSameDraftOperationMustMoveFingerprint() throws Exception {
        worker(() -> {
            String key = pin(original());
            var before = db.journal().delivery(owner, key);
            var baseline = capture();
            var queue = store.outbox();
            var oldStatus = queue.history(null);
            // Synthetic loss of the immutable checkpoint, followed by a fresh pin of the same revision.
            db.getOpenHelper().getWritableDatabase().execSQL(
                "DELETE FROM deliveries WHERE owner=? AND operationId=?", new Object[]{owner, key});
            queue.pin(key, false, draft, 1);
            var after = db.journal().delivery(owner, key);
            assertNotEquals(before.journal, after.journal);
            assertEquals(oldStatus, queue.history(null));
            assertNotEquals(baseline, capture());
        });
    }

    @Test public void permissionChangeMustMoveFingerprintEvenWhenJournalBytesAreIdentical() throws Exception {
        worker(() -> {
            String key = pin(original());
            var before = db.journal().delivery(owner, key);
            var baseline = capture();
            var queue = store.outbox();
            var oldStatus = queue.history(null);
            queue.pin(key, true, draft, 1);
            var after = db.journal().delivery(owner, key);
            assertEquals(before.journal, after.journal);
            assertNotEquals(before.consentAt, after.consentAt);
            assertEquals(oldStatus, queue.history(null));
            assertNotEquals(baseline, capture());
        });
    }

    private void damage(JSONObject file) throws Exception {
        var path = root.toPath().resolve(owner).resolve(file.getString("localFileId"));
        assertArrayEquals(new byte[]{1, 2, 3}, Files.readAllBytes(path));
        Files.write(path, new byte[]{3, 2, 1});
    }

    @Test public void readyUnattachedOriginalMustBeVerified() throws Exception {
        worker(() -> {
            pin(original());
            var unattached = original();
            capture();
            damage(unattached);
            assertEquals("missing", store.recover().get(1).state());
            assertThrows(IOException.class, this::capture);
        });
    }

    @Test public void historyOnlyOriginalMustBeVerified() throws Exception {
        worker(() -> {
            var old = original();
            pin(old);
            store.save(new JSONObject().put("draftId", draft).put("expectedVersion", 1)
                .put("text", "v2").put("external", new JSONArray()).put("files", new JSONArray()));
            capture();
            damage(old);
            var history = store.history(draft);
            assertTrue(history.get(0).missing().isEmpty());
            assertEquals(1, history.get(1).missing().size());
            assertThrows(IOException.class, this::capture);
        });
    }
}
