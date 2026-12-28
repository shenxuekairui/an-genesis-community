package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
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

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DeliveryQueueRecoveryTest {
    private static String id() { return UUID.randomUUID().toString(); }
    private final SessionFence fence = new SessionFence();
    private final SessionFence.Partition alpha = new SessionFence.Partition("synthetic", id(), id());
    private final String draft = id();
    private Context app;
    private DraftDatabase db;
    private DraftStore store;
    private DeliveryQueue queue;
    private String owner, key;

    private void login(SessionFence.Partition partition, long limit) throws IOException {
        var lease = fence.activate(fence.lock(), partition, Long.MAX_VALUE, System.currentTimeMillis(), limit, 10);
        store = new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, (root, hash) -> {
            owner = hash;
            return HostFiles.create(root, hash);
        }, step -> {});
        queue = store.outbox();
    }

    private interface Scenario { void run() throws Exception; }

    private void worker(Scenario scenario) throws Exception {
        app = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            db = DraftDatabase.open(app);
            try {
                login(alpha, 100);
                scenario.run();
            } finally { db.close(); }
            return null;
        });
        new Thread(task).start();
        task.get(60, TimeUnit.SECONDS);
    }

    private void save(String text, JSONArray files) throws Exception {
        key = store.save(new JSONObject().put("draftId", draft).put("expectedVersion", 0)
            .put("text", text).put("files", files).put("external", new JSONArray())).operationId();
        queue.pin(key, files.length() > 0, draft, 1);
    }

    private DraftDatabase.Delivery row() { return db.journal().delivery(owner, key); }

    // Simulate a legacy row with a valid checksum, not an accidental checksum failure.
    private void writeFixture(DraftDatabase.Delivery row) throws Exception {
        String data = row.owner + ":" + row.operationId + ":" + row.attempt + ":" + row.generation +
            ":" + row.untilElapsedMs + ":" + row.notBefore + ":" + row.failures + ":" + row.automatic +
            ":" + row.consentAt + ":" + row.complete + ":" + row.journal;
        row.digest = OriginalFiles.hex(MessageDigest.getInstance("SHA-256").digest(data.getBytes(StandardCharsets.UTF_8)));
        assertEquals(1, db.journal().progress(row));
    }

    @Test
    public void onlyOverlongSafeDeadlineRecoversAndOnlySuccessfulClaimPersistsIt() throws Exception {
        worker(() -> {
            save("合成退避", new JSONArray());
            var first = queue.acquire(key, false);
            var decision = queue.fail(first, 429, "RATE_LIMITED", true, "2147483", 0);
            assertTrue(decision.automatic());
            assertEquals(decision.notBefore(), queue.history(null).items().get(0).notBefore());
            assertNull(queue.acquire(key, true));
            assertNull(queue.acquire(key, false));

            var legacy = row();
            legacy.notBefore = 9_007_199_254_740_991L;
            writeFixture(legacy);
            assertEquals(0, queue.history(null).items().get(0).notBefore());
            assertEquals(legacy.digest, row().digest);
            var retry = queue.acquire(key, false);
            assertNotNull(retry);
            assertEquals(0, row().notBefore);
            assertEquals(legacy.failures, row().failures);
            assertEquals(first.journal.noteKey(), retry.journal.noteKey());
            queue.guard(retry);
            assertNull(queue.acquire(key, true));
        });
    }

    @Test
    public void unsafeDeadlineStaysDamagedEvenWithAValidRowDigest() throws Exception {
        worker(() -> {
            save("坏时间", new JSONArray());
            var broken = row();
            broken.notBefore = 9_007_199_254_740_992L;
            writeFixture(broken);
            assertEquals("damaged", queue.history(null).items().get(0).state());
            for (boolean manual : new boolean[]{false, true}) {
                assertEquals("DAMAGED_DELIVERY", assertThrows(IOException.class,
                    () -> queue.acquire(key, manual)).getMessage());
            }
            assertEquals(broken.digest, row().digest);
        });
    }

    @Test
    public void repeatConsentCannotInvalidateAnInFlightAcknowledgement() throws Exception {
        worker(() -> {
            save("在途回执", new JSONArray());
            var ticket = queue.acquire(key, false);
            var before = row();
            assertNull(queue.pin(key, true, draft, 1));
            assertEquals(before.digest, row().digest);
            assertEquals(-1, row().consentAt);
            assertNull(queue.acquire(key, true));
            queue.guard(ticket);
            var saved = queue.accept(ticket, new JSONObject().put("sourceId", id())
                .put("version", 1).put("files", new JSONArray()).toString(), null);
            queue.pause(saved);
            queue.pin(key, true, draft, 1);
            assertEquals(10, row().consentAt);
            assertEquals(saved.journal.encode(), queue.acquire(key, true).journal.encode());
        });
    }

    private NoteProof.Receipt confirmFile(String localId) throws Exception {
        var ticket = queue.acquire(key, false);
        String at = "2026-12-24T00:00:00.000Z";
        var slot = new JSONObject().put("localFileId", localId).put("fileId", id()).put("state", "pending");
        var source = new JSONObject().put("sourceId", id()).put("version", 1).put("files", new JSONArray().put(slot));
        ticket = queue.accept(ticket, source.toString(), null);
        slot.put("state", "verified");
        ticket = queue.accept(ticket, source.toString(), localId);
        var detail = source.put("source", new JSONObject(ticket.plan.sources.get(0).request()))
            .put("parentVersion", JSONObject.NULL).put("note", JSONObject.NULL).put("createdAt", at);
        ticket = queue.inspect(ticket, detail.toString());
        var result = new NoteProof.Receipt(id(), id());
        var created = new JSONObject().put("recordId", result.recordId()).put("revisionId", result.revisionId())
            .put("version", 1);
        var snapshot = new JSONObject(ticket.journal.noteRequest()).put("recordId", result.recordId())
            .put("revisionId", result.revisionId()).put("version", 1).put("createdAt", at).put("modifiedAt", at)
            .put("execution", "draft").put("filing", "unfiled").put("occurred", new JSONObject()
                .put("localDate", JSONObject.NULL).put("precision", "unknown"))
            .put("sections", new JSONObject()).put("relatedIds", new JSONArray()).put("events", new JSONArray())
            .put("mergedInto", JSONObject.NULL).put("mergedIds", new JSONArray());
        var history = new JSONObject().put("items", new JSONArray().put(new JSONObject()
            .put("action", "create").put("version", 1).put("revisionId", result.revisionId()).put("snapshot", snapshot)));
        queue.confirm(ticket, created.toString(), history.toString());
        return result;
    }

    @Test
    public void confirmedReplayNeedsExactOwnerRevisionAndProofButNoNewUpload() throws Exception {
        worker(() -> {
            String localId;
            try (var slot = store.intake().begin(0, "合成.bin", "application/octet-stream")) {
                try (var out = slot.openOutput()) { out.write(new byte[11]); }
                var file = slot.commit();
                localId = file.localFileId();
                save("", new JSONArray().put(new JSONObject().put("localFileId", localId).put("name", file.name())
                    .put("bytes", file.bytes()).put("sha256", file.sha256()).put("mediaType", file.mediaType())));
            }
            var proof = confirmFile(localId);
            String digest = row().digest;
            login(alpha, 5);
            assertEquals(proof, queue.pin(key, false, draft, 1));
            Files.delete(app.getNoBackupFilesDir().toPath().resolve(owner).resolve(localId));
            login(alpha, 100);
            assertEquals(proof, queue.pin(key, false, draft, 1));
            assertEquals(digest, row().digest);
            assertNull(queue.acquire(key, true));
            assertEquals("VERSION_CONFLICT", assertThrows(IOException.class,
                () -> queue.pin(key, false, id(), 1)).getMessage());
            assertEquals("VERSION_CONFLICT", assertThrows(IOException.class,
                () -> queue.pin(key, false, draft, 2)).getMessage());
            login(new SessionFence.Partition("synthetic", id(), id()), 100);
            assertThrows(IOException.class, () -> queue.pin(key, false, draft, 1));
            login(alpha, 100);
            var damaged = row();
            damaged.journal = "{}";
            writeFixture(damaged);
            assertEquals("DAMAGED_REPLAY", assertThrows(IOException.class,
                () -> queue.pin(key, false, draft, 1)).getMessage());
        });
    }
}
