package org.angenesis.eln.drafts;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.Assert.*;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteFullException;
import androidx.annotation.NonNull;
import androidx.room.migration.Migration;
import androidx.sqlite.db.SupportSQLiteDatabase;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Scanner;
import java.util.UUID;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DeliveryMigrationTest {
    private final String name = "synthetic-delivery-" + UUID.randomUUID() + ".db";
    private Context app;
    private String oldIdentity;

    private static String schema(SQLiteDatabase db, int version) throws Exception {
        String schema;
        try (InputStream input = DeliveryMigrationTest.class.getResourceAsStream(
                "/org.angenesis.eln.drafts.DraftDatabase/" + version + ".json")) {
            assertNotNull(input);
            schema = new Scanner(input, "UTF-8").useDelimiter("\\A").next();
        }
        var json = new JSONObject(schema).getJSONObject("database");
        assertEquals(version, json.getInt("version"));
        var tables = json.getJSONArray("entities");
        for (int i = 0; i < tables.length(); i++) {
            var table = tables.getJSONObject(i);
            String tableName = table.getString("tableName");
            db.execSQL(table.getString("createSql").replace("${TABLE_NAME}", tableName));
            var indices = table.optJSONArray("indices");
            for (int n = 0; indices != null && n < indices.length(); n++) {
                db.execSQL(indices.getJSONObject(n).getString("createSql").replace("${TABLE_NAME}", tableName));
            }
        }
        var setup = json.getJSONArray("setupQueries");
        for (int i = 0; i < setup.length(); i++) db.execSQL(setup.getString(i));
        return json.getString("identityHash");
    }

    @Before public void createVersionTwo() throws Exception {
        app = RuntimeEnvironment.getApplication();
        try (var db = app.openOrCreateDatabase(name, Context.MODE_PRIVATE, null)) {
            oldIdentity = schema(db, 2);
            // Both accounts reuse the same draft, operation and file IDs.
            db.execSQL("INSERT INTO entries VALUES ('a','k1','d','h1',1,0),"
                + "('a','k2','d','h2',2,1700000000000),('a','k3','d','h3',NULL,1700000000001),"
                + "('b','k1','d','h4',1,42)");
            db.execSQL("INSERT INTO payload VALUES ('a','k1',0,X'00FF'),('a','k1',1,X'0102'),"
                + "('a','k2',0,X'03'),('a','k3',0,X'04'),('b','k1',0,X'CAFE')");
            db.execSQL("INSERT INTO slots VALUES ('a','f','batch',0,'原件.jpg','image/jpeg','ready',3,'shaA'),"
                + "('b','f','batch',0,'原件.jpg','image/jpeg','sealed',8,'shaB')");
            db.setVersion(2);
        }
        checkDisk(2);
    }

    private static void rows(SQLiteDatabase db, String sql, String... expected) {
        try (var cursor = db.rawQuery(sql, null)) {
            assertEquals(sql, expected.length, cursor.getCount());
            for (String row : expected) {
                assertTrue(cursor.moveToNext());
                assertEquals(sql, row, cursor.getString(0));
            }
        }
    }

    // Inspect the closed database independently of Room's current entities and DAO projections.
    private void checkDisk(int version) {
        try (var db = SQLiteDatabase.openDatabase(app.getDatabasePath(name).getAbsolutePath(), null,
                SQLiteDatabase.OPEN_READONLY)) {
            assertEquals(version, db.getVersion());
            rows(db, "PRAGMA integrity_check", "ok");
            rows(db, "PRAGMA foreign_key_check");
            rows(db, "SELECT owner||':'||operationId||':'||draftId||':'||digest||':'||ifnull(version,'pending')"
                    + "||':'||createdAt FROM entries ORDER BY owner,operationId",
                "a:k1:d:h1:1:0", "a:k2:d:h2:2:1700000000000", "a:k3:d:h3:pending:1700000000001",
                "b:k1:d:h4:1:42");
            rows(db, "SELECT owner||':'||operationId||':'||sequence||':'||typeof(data)||':'||hex(data)"
                    + " FROM payload ORDER BY owner,operationId,sequence",
                "a:k1:0:blob:00FF", "a:k1:1:blob:0102", "a:k2:0:blob:03", "a:k3:0:blob:04", "b:k1:0:blob:CAFE");
            rows(db, "SELECT owner||':'||id||':'||batch||':'||position||':'||name||':'||mediaType||':'"
                    + "||phase||':'||bytes||':'||sha256 FROM slots ORDER BY owner",
                "a:f:batch:0:原件.jpg:image/jpeg:ready:3:shaA", "b:f:batch:0:原件.jpg:image/jpeg:sealed:8:shaB");
            String deliveryTable = "SELECT name FROM sqlite_master WHERE type='table' AND name='deliveries'";
            if (version == 2) {
                rows(db, "SELECT identity_hash FROM room_master_table WHERE id=42", oldIdentity);
                rows(db, deliveryTable);
                rows(db, "SELECT name FROM sqlite_master WHERE name IN ('body_edits','body_rejections')");
            } else {
                rows(db, deliveryTable, "deliveries");
                rows(db, "SELECT count(*) FROM deliveries", "0");
                rows(db, "SELECT count(*) FROM body_edits", "0");
                rows(db, "SELECT count(*) FROM body_rejections", "0");
            }
        }
    }

    private void open(Migration... migrations) {
        try (var room = DraftDatabase.open(app, name, migrations)) {
            assertEquals(5, room.getOpenHelper().getWritableDatabase().getVersion());
        }
    }

    private void upgrade() {
        open(DraftDatabase.FROM_2, DraftDatabase.FROM_3, DraftDatabase.FROM_4);
        checkDisk(5);
    }

    @Test public void oldRevisionsDoNotImplyPermissionToSendOnUpgradeOrReopen() {
        upgrade();
        open();
        checkDisk(5);
    }

    @Test public void fullDiskAfterCreatingQueueRollsBackAndRetries() {
        var reached = new AtomicBoolean();
        var fault = new Migration(2, 3) {
            @Override public void migrate(@NonNull SupportSQLiteDatabase db) {
                DraftDatabase.FROM_2.migrate(db);
                try (var cursor = db.query("SELECT count(*) FROM deliveries")) {
                    assertTrue(cursor.moveToFirst());
                    assertEquals(0, cursor.getLong(0));
                }
                reached.set(true);
                throw new SQLiteFullException("synthetic");
            }
        };
        assertThrows(RuntimeException.class, () -> open(fault, DraftDatabase.FROM_3, DraftDatabase.FROM_4));
        assertTrue(reached.get());
        checkDisk(2);
        upgrade();
    }

    @Test public void sqliteRunsOutOfPagesDuringQueueCreationAndCanRetry() {
        var exhausted = new AtomicBoolean();
        var fault = new Migration(2, 3) {
            @Override public void migrate(@NonNull SupportSQLiteDatabase db) {
                // Use the actual migration connection. Only this synthetic DB is capped.
                try (var free = db.query("PRAGMA main.freelist_count")) {
                    assertTrue(free.moveToFirst());
                    assertEquals(0, free.getLong(0));
                }
                long pages;
                try (var count = db.query("PRAGMA main.page_count")) {
                    assertTrue(count.moveToFirst());
                    pages = count.getLong(0);
                }
                assertTrue(pages > 0);
                long limit = pages * db.getPageSize();
                assertEquals(limit, db.setMaximumSize(limit));
                try {
                    DraftDatabase.FROM_2.migrate(db);
                } catch (SQLiteFullException full) {
                    exhausted.set(true);
                    throw full;
                }
            }
        };
        assertThrows(RuntimeException.class, () -> open(fault, DraftDatabase.FROM_3, DraftDatabase.FROM_4));
        assertTrue("SQLite itself must report a full database", exhausted.get());
        checkDisk(2);
        upgrade();
        open();
        checkDisk(5);
    }

    @Test public void missingMigrationDoesNotRecreateDatabase() {
        assertThrows(RuntimeException.class, this::open);
        checkDisk(2);
        upgrade();
    }

    @Test public void failedSchemaValidationUndoesEvenDestructiveStatements() {
        var reached = new AtomicBoolean();
        var wrong = new Migration(2, 3) {
            @Override public void migrate(@NonNull SupportSQLiteDatabase db) {
                db.execSQL("DELETE FROM slots");
                db.execSQL("CREATE TABLE deliveries (wrong TEXT)");
                reached.set(true);
            }
        };
        assertThrows(RuntimeException.class, () -> open(wrong, DraftDatabase.FROM_3, DraftDatabase.FROM_4));
        assertTrue(reached.get());
        checkDisk(2);
        upgrade();
    }

    @Test public void v3RollbackKeepsDeliveryKeys() throws Exception {
        String schema;
        try (var input = DeliveryMigrationTest.class.getResourceAsStream(
                "/org.angenesis.eln.drafts.DraftDatabase/3.json")) {
            assertNotNull(input);
            schema = new Scanner(input, "UTF-8").useDelimiter("\\A").next();
        }
        var json = new JSONObject(schema).getJSONObject("database");
        try (var db = app.openOrCreateDatabase(name, Context.MODE_PRIVATE, null)) {
            var tables = json.getJSONArray("entities");
            for (int i = 0; i < tables.length(); i++) {
                var table = tables.getJSONObject(i);
                if ("deliveries".equals(table.getString("tableName"))) {
                    db.execSQL(table.getString("createSql").replace("${TABLE_NAME}", "deliveries"));
                }
            }
            var setup = json.getJSONArray("setupQueries");
            for (int i = 0; i < setup.length(); i++) db.execSQL(setup.getString(i));
            db.execSQL("INSERT INTO deliveries VALUES ('a','k1','waiting','d1',2,NULL,0,77,1,1,105,0),"
                + "('b','k1','confirmed','d2',1,NULL,0,0,0,0,-1,1)");
            db.setVersion(3);
        }
        var reached = new AtomicBoolean();
        var fault = new Migration(3, 4) {
            @Override public void migrate(@NonNull SupportSQLiteDatabase db) {
                DraftDatabase.FROM_3.migrate(db);
                reached.set(true);
                throw new SQLiteFullException("synthetic interruption");
            }
        };
        assertThrows(RuntimeException.class, () -> open(fault, DraftDatabase.FROM_4));
        assertTrue(reached.get());
        for (int pass = 0; pass < 3; pass++) {
            if (pass == 1) open(DraftDatabase.FROM_3, DraftDatabase.FROM_4);
            if (pass == 2) open();
            try (var db = SQLiteDatabase.openDatabase(app.getDatabasePath(name).getAbsolutePath(), null,
                    SQLiteDatabase.OPEN_READONLY)) {
                assertEquals(pass == 0 ? 3 : 5, db.getVersion());
                rows(db, "PRAGMA integrity_check", "ok");
                rows(db, "PRAGMA foreign_key_check");
                rows(db, "SELECT owner||':'||operationId||':'||journal||':'||digest||':'||attempt||':'||"
                    + "notBefore||':'||failures||':'||automatic||':'||consentAt||':'||complete FROM deliveries ORDER BY owner",
                    "a:k1:waiting:d1:2:77:1:1:105:0", "b:k1:confirmed:d2:1:0:0:0:-1:1");
                if (pass == 0) {
                    rows(db, "SELECT identity_hash FROM room_master_table WHERE id=42", json.getString("identityHash"));
                    rows(db, "SELECT name FROM sqlite_master WHERE name='body_edits'");
                    rows(db, "SELECT name FROM sqlite_master WHERE name='body_rejections'");
                } else {
                    rows(db, "SELECT count(*) FROM body_edits", "0");
                    rows(db, "SELECT count(*) FROM body_rejections", "0");
                }
            }
        }
    }

    private static String hash(String text) throws Exception {
        return OriginalFiles.hex(MessageDigest.getInstance("SHA-256").digest(text.getBytes(UTF_8)));
    }

    private static String id(int n) {
        return new UUID(0x4000L, Long.MIN_VALUE + n).toString();
    }

    // Frozen v4 representation, independent of the current Room writers. Both partitions
    // reuse the same draft, operation and two edit keys but have different receipts and bodies.
    private static void seedAccount(SQLiteDatabase db, int user, String state) throws Exception {
        String owner = hash("dev\0" + id(user) + "\0" + id(3));
        String operation = id(4), draft = id(5), record = id(10 * user), first = id(10 * user + 1);
        String second = id(10 * user + 2);
        String input = new JSONObject().put("draftId", draft).put("expectedVersion", 0)
            .put("text", "原始记录 " + user).put("files", new JSONArray()).put("external", new JSONArray()).toString();
        String digest = hash(input);
        db.execSQL("INSERT INTO entries VALUES (?,?,?,?,1,1700000000000)",
            new Object[]{owner, operation, draft, digest});
        db.execSQL("INSERT INTO payload VALUES (?,?,0,?)", new Object[]{owner, operation, input.getBytes(UTF_8)});
        var source = new JSONObject().put("sourceId", id(10 * user + 3)).put("version", 1).put("files", new JSONArray());
        String journal = new JSONObject().put("format", 1).put("draft", digest)
            .put("keys", new JSONArray().put(id(8)).put(id(9))).put("receipts", new JSONArray().put(source))
            .put("confirmed", new JSONObject().put("recordId", record).put("revisionId", first)).toString();
        String proof = hash(owner + ":" + operation + ":1:null:0:0:0:false:-1:true:" + journal);
        db.execSQL("INSERT INTO deliveries VALUES (?,?,?,?,1,NULL,0,0,0,0,-1,1)",
            new Object[]{owner, operation, journal, proof});
        for (int base = 1; base <= 2; base++) {
            String prior = base == 1 ? first : second;
            String after = base == 1 ? second : null;
            String key = id(5 + base), status = base == 1 ? "confirmed" : state;
            String body = "  合成正文 🧪 " + user + "\r\n版本:" + base + " ";
            String checksum = hash(owner + ":" + operation + ":" + record + ":" + base + ":" + prior + ":"
                + key + ":" + status + ":" + after + ":" + body);
            db.execSQL("INSERT INTO body_edits VALUES (?,?,?,?,?,?,?,?,?,?)",
                new Object[]{owner, operation, base, prior, record, key, body, status, after, checksum});
        }
    }

    private record Cell(int type, String value) {}

    private static List<List<Cell>> snapshot(SQLiteDatabase db) {
        var rows = new ArrayList<List<Cell>>();
        for (String table : List.of("entries", "payload", "deliveries", "body_edits")) {
            try (var cursor = db.rawQuery("SELECT rowid,* FROM " + table + " ORDER BY rowid", null)) {
                assertEquals(table, "body_edits".equals(table) ? 4 : 2, cursor.getCount());
                while (cursor.moveToNext()) {
                    var row = new ArrayList<Cell>();
                    for (int i = 0; i < cursor.getColumnCount(); i++) {
                        int type = cursor.getType(i);
                        String value = type == Cursor.FIELD_TYPE_BLOB
                            ? OriginalFiles.hex(cursor.getBlob(i)) : cursor.getString(i);
                        row.add(new Cell(type, value));
                    }
                    rows.add(row);
                }
            }
        }
        return rows;
    }

    private void checkAccount(DraftDatabase room, int user, String state) throws Exception {
        var fence = new SessionFence();
        var partition = new SessionFence.Partition("dev", id(user), id(3));
        long now = System.currentTimeMillis();
        var lease = fence.activate(fence.lock(), partition, now + 60_000, now);
        var store = new DraftStore(room, app.getNoBackupFilesDir(), fence, lease, HostFiles::create, p -> {});
        assertEquals("原始记录 " + user, store.history(id(5)).get(0).input().getString("text"));
        assertEquals(new NoteProof.Receipt(id(10 * user), id(10 * user + 1)),
            store.outbox().confirmedJournal(id(4)).confirmed());
        var change = BodySender.current(store, id(4));
        assertNotNull(change);
        assertEquals(2, change.baseVersion());
        assertEquals(id(10 * user + 2), change.baseRevisionId());
        assertEquals(id(7), change.key());
        assertEquals("  合成正文 🧪 " + user + "\r\n版本:2 ", change.body());
        assertEquals(state, change.state());
    }

    @Test public void v4Rollback() throws Exception {
        String file = "v4-" + UUID.randomUUID() + ".db";
        List<List<Cell>> before;
        String identity;
        try (var db = app.openOrCreateDatabase(file, Context.MODE_PRIVATE, null)) {
            identity = schema(db, 4);
            seedAccount(db, 1, "pending");
            seedAccount(db, 2, "conflict");
            db.setVersion(4);
            rows(db, "PRAGMA foreign_key_check");
            before = snapshot(db);
        }
        var reached = new AtomicBoolean();
        var fault = new Migration(4, 5) {
            @Override public void migrate(@NonNull SupportSQLiteDatabase db) {
                DraftDatabase.FROM_4.migrate(db);
                try (var c = db.query("SELECT count(*) FROM body_rejections")) {
                    assertTrue(c.moveToFirst());
                    assertEquals(0, c.getLong(0));
                }
                reached.set(true);
                throw new SQLiteFullException("synthetic interruption");
            }
        };
        try (var room = DraftDatabase.open(app, file, fault)) {
            assertThrows(RuntimeException.class, () -> room.getOpenHelper().getWritableDatabase());
        }
        assertTrue(reached.get());
        for (int pass = 0; pass < 3; pass++) {
            if (pass > 0) {
                Migration[] path = pass == 1 ? new Migration[]{DraftDatabase.FROM_4} : new Migration[0];
                var task = new FutureTask<Void>(() -> {
                    try (var room = DraftDatabase.open(app, file, path)) {
                        checkAccount(room, 1, "pending");
                        checkAccount(room, 2, "conflict");
                    }
                    return null;
                });
                new Thread(task).start();
                task.get(60, TimeUnit.SECONDS);
            }
            try (var db = SQLiteDatabase.openDatabase(app.getDatabasePath(file).getAbsolutePath(), null,
                    SQLiteDatabase.OPEN_READONLY)) {
                assertEquals(pass == 0 ? 4 : 5, db.getVersion());
                rows(db, "PRAGMA integrity_check", "ok");
                rows(db, "PRAGMA foreign_key_check");
                assertEquals(before, snapshot(db));
                if (pass == 0) {
                    rows(db, "SELECT identity_hash FROM room_master_table WHERE id=42", identity);
                    rows(db, "SELECT name FROM sqlite_master WHERE name='body_rejections'");
                } else rows(db, "SELECT count(*) FROM body_rejections", "0");
            }
        }
    }
}
