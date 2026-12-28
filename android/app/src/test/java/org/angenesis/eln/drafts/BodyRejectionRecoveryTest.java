package org.angenesis.eln.drafts;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.Assert.*;

import android.content.Context;
import androidx.sqlite.db.SupportSQLiteDatabase;
import java.io.IOException;
import java.util.List;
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

/** Exercises the first refusal and a same-base correction in the v5 archive. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class BodyRejectionRecoveryTest {
    private static String id() { return UUID.randomUUID().toString(); }
    private final SessionFence.Partition owner = new SessionFence.Partition("dev", id(), id());
    private final String record = id(), first = id(), second = id();
    private final String body = "退回🧪".repeat(5400) + "\r\n合成文本 ";
    private final String corrected = "修正🧪";

    private DraftStore open(Context app, DraftDatabase db) throws IOException {
        var fence = new SessionFence();
        long now = System.currentTimeMillis();
        var lease = fence.activate(fence.lock(), owner, now + 600_000, now);
        return new DraftStore(db, app.getNoBackupFilesDir(), fence, lease, HostFiles::create, p -> {});
    }

    private String delivered(DraftStore store) throws Exception {
        var entry = store.save(new JSONObject().put("draftId", id()).put("expectedVersion", 0)
            .put("text", "原始记录").put("files", new JSONArray()).put("external", new JSONArray()));
        String operation = entry.operationId();
        var queue = store.outbox();
        queue.pin(operation, false);
        var receipt = new JSONObject().put("sourceId", id()).put("version", 1).put("files", new JSONArray());
        var accepted = queue.accept(queue.acquire(operation, true), receipt.toString(), null);
        String at = "2026-12-24T00:00:00.000Z";
        var detail = receipt.put("source", new JSONObject(accepted.plan.sources.get(0).request()))
            .put("parentVersion", JSONObject.NULL).put("note", JSONObject.NULL).put("createdAt", at);
        var checked = queue.inspect(accepted, detail.toString());
        var result = new JSONObject().put("recordId", record).put("version", 1).put("revisionId", first);
        var snapshot = new JSONObject(checked.journal.noteRequest()).put("recordId", record)
            .put("version", 1).put("revisionId", first).put("createdAt", at).put("modifiedAt", at)
            .put("execution", "draft").put("filing", "unfiled").put("occurred", new JSONObject()
                .put("localDate", JSONObject.NULL).put("precision", "unknown"))
            .put("sections", new JSONObject()).put("relatedIds", new JSONArray()).put("events", new JSONArray())
            .put("mergedInto", JSONObject.NULL).put("mergedIds", new JSONArray());
        var created = new JSONObject().put("action", "create").put("version", 1)
            .put("revisionId", first).put("snapshot", snapshot);
        queue.confirm(checked, result.toString(), new JSONObject().put("items", new JSONArray().put(created)).toString());
        return operation;
    }

    private static long number(SupportSQLiteDatabase sql, String query) {
        try (var cursor = sql.query(query)) {
            assertTrue(cursor.moveToFirst());
            return cursor.getLong(0);
        }
    }

    private void recover(boolean full) throws Exception {
        Context app = RuntimeEnvironment.getApplication();
        var task = new FutureTask<Void>(() -> {
            String name = "synthetic-rejection-" + id() + ".db";
            String op, priorDigest, correctedKey, archivedDigest;
            DraftDatabase.BodyEdit pending;
            try (var room = DraftDatabase.open(app, name)) {
                var store = open(app, room);
                op = delivered(store);
                var ledger = store.bodyLedger();
                ledger.settle(ledger.pin(op, record, 1, first, "确认过的编辑"), second, false);
                priorDigest = ledger.current(op).digest;
                pending = ledger.pin(op, record, 2, second, body);
                var sql = room.getOpenHelper().getWritableDatabase();
                if (full) {
                    // Only this synthetic SQLite database is capped. No filesystem filling.
                    assertEquals(number(sql, "PRAGMA page_count"), number(sql, "PRAGMA max_page_count=1"));
                    assertTrue((number(sql, "PRAGMA freelist_count") + 1) * number(sql, "PRAGMA page_size")
                        < body.getBytes(UTF_8).length);
                } else {
                    // ABORT cancels just the UPDATE. The outer transaction must undo the prior INSERT.
                    sql.execSQL("CREATE TEMP TRIGGER fail_settle BEFORE UPDATE ON body_edits "
                        + "WHEN NEW.state='rejected' AND EXISTS (SELECT 1 FROM body_rejections "
                        + "WHERE owner=NEW.owner AND editKey=NEW.editKey AND digest=NEW.digest) "
                        + "BEGIN SELECT RAISE(ABORT,'synthetic settlement interruption'); END");
                }
                var failure = assertThrows(IOException.class, () -> ledger.settle(pending, null, true));
                if (full) {
                    // SQLite may have rolled the transaction back before Room issues its own rollback.
                    assertTrue(List.of("STORAGE_FULL", "STORAGE_UNAVAILABLE").contains(failure.getMessage()));
                } else assertEquals("STORAGE_UNAVAILABLE", failure.getMessage());
                assertEquals(0, number(sql, "SELECT count(*) FROM body_rejections"));
            }
            try (var room = DraftDatabase.open(app, name)) {
                var store = open(app, room);
                var ledger = store.bodyLedger();
                assertEquals(new BodySender.Change(pending.editKey, 2, second, body, "pending"),
                    BodySender.current(store, op));
                assertEquals(pending.digest, ledger.current(op).digest);
                assertNull(room.journal().rejected(pending.owner, pending.editKey));
                assertEquals("EDIT_PENDING", assertThrows(IOException.class,
                    () -> ledger.pin(op, record, 2, second, corrected)).getMessage());
                var replay = ledger.pin(op, record, 2, second, body);
                assertEquals(pending.editKey, replay.editKey);
                ledger.settle(replay, null, true);
                var rejected = ledger.current(op);
                assertEquals("rejected", rejected.state);
                archivedDigest = rejected.digest;
                var replacement = ledger.pin(op, record, 2, second, corrected);
                correctedKey = replacement.editKey;
                assertNotEquals(pending.editKey, correctedKey);
                assertEquals("EDIT_UNAVAILABLE", assertThrows(IOException.class,
                    () -> ledger.settle(replay, null, true)).getMessage());
            }
            try (var room = DraftDatabase.open(app, name)) {
                var store = open(app, room);
                assertEquals(new BodySender.Change(correctedKey, 2, second, corrected, "pending"),
                    BodySender.current(store, op));
                var edits = room.journal().editPage(pending.owner, op, 0);
                assertEquals(2, edits.size());
                assertEquals(priorDigest, edits.get(0).digest);
                assertEquals(second, edits.get(0).revisionId);
                var sql = room.getOpenHelper().getReadableDatabase();
                assertEquals(1, number(sql, "SELECT count(*) FROM body_rejections"));
                var archived = room.journal().rejected(pending.owner, pending.editKey).edit;
                assertEquals(op, archived.operationId);
                assertEquals(archivedDigest, archived.digest);
                assertEquals("rejected", archived.state);
                assertEquals(body, archived.body);
                assertEquals(second, archived.baseRevisionId);
                assertTrue(store.outbox().pending().isEmpty());
            }
            return null;
        });
        new Thread(task).start();
        task.get(60, TimeUnit.SECONDS);
    }

    @Test public void fullArchivePreservesPendingKeyForReplay() throws Exception { recover(true); }

    @Test public void interruptedSettlementRollsBackArchiveWithEdit() throws Exception { recover(false); }
}
