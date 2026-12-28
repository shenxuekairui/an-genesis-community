package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteFullException;
import androidx.annotation.NonNull;
import androidx.room.migration.Migration;
import androidx.sqlite.db.SupportSQLiteDatabase;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Scanner;
import java.util.concurrent.FutureTask;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class MigrationTest {
    private static void previous(Context app) throws Exception {
        String schema;
        try (InputStream input = MigrationTest.class.getResourceAsStream(
                "/org.angenesis.eln.drafts.DraftDatabase/1.json")) {
            assertNotNull(input);
            schema = new Scanner(input, "UTF-8").useDelimiter("\\A").next();
        }
        var json = new JSONObject(schema).getJSONObject("database");
        try (var db = app.openOrCreateDatabase(DraftDatabase.NAME, Context.MODE_PRIVATE, null)) {
            var tables = json.getJSONArray("entities");
            for (int i = 0; i < tables.length(); i++) {
                var table = tables.getJSONObject(i);
                String name = table.getString("tableName");
                db.execSQL(table.getString("createSql").replace("${TABLE_NAME}", name));
                var indices = table.optJSONArray("indices");
                for (int n = 0; indices != null && n < indices.length(); n++) {
                    db.execSQL(indices.getJSONObject(n).getString("createSql").replace("${TABLE_NAME}", name));
                }
            }
            var setup = json.getJSONArray("setupQueries");
            for (int i = 0; i < setup.length(); i++) db.execSQL(setup.getString(i));
            db.execSQL("INSERT INTO slots VALUES ('a','f','b',0,'记录.jpg','image/jpeg','sealed',3,'filehash')");
            db.execSQL("INSERT INTO entries VALUES ('a','key','draft','digest',1), ('a','pending','draft','digest2',NULL)");
            db.execSQL("INSERT INTO payload VALUES ('a','key',0,?), ('a','pending',0,?)",
                new Object[]{new byte[]{1,2,3}, "未存".getBytes(StandardCharsets.UTF_8)});
            db.setVersion(1);
        }
    }

    @Test public void interruptedUpgradeKeepsOldCopyAndRetries() throws Exception {
        var test = new FutureTask<Void>(() -> {
            Context app = RuntimeEnvironment.getApplication();
            previous(app);
            var backup = app.getDatabasePath("synthetic-closed-copy.db");
            Files.copy(app.getDatabasePath(DraftDatabase.NAME).toPath(), backup.toPath());
            var reached = new AtomicBoolean();
            Migration fault = new Migration(1, 2) {
                @Override public void migrate(@NonNull SupportSQLiteDatabase db) {
                    DraftDatabase.FROM_1.migrate(db);
                    reached.set(true);
                    throw new SQLiteFullException("synthetic");
                }
            };
            try (DraftDatabase failed = DraftDatabase.open(app, fault)) {
                assertThrows(RuntimeException.class, () -> failed.journal().ids("a"));
            }
            assertTrue(reached.get());
            try (var old = SQLiteDatabase.openDatabase(app.getDatabasePath(DraftDatabase.NAME)
                    .getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
                 var rows = old.rawQuery("SELECT * FROM entries", null)) {
                assertEquals(1, old.getVersion());
                assertEquals(-1, rows.getColumnIndex("createdAt"));
                assertEquals(2, rows.getCount());
            }
            for (int i = 0; i < 2; i++) {
                try (DraftDatabase current = DraftDatabase.open(app)) {
                    var dao = current.journal();
                    assertEquals(1, dao.head("a", "draft"));
                    assertEquals("key", dao.history("a","draft").get(0).operationId);
                    assertEquals("pending", dao.pending("a").get(0).operationId);
                    assertArrayEquals(new byte[]{1,2,3}, dao.chunks("a","key").get(0).data);
                    assertEquals("未存", new String(dao.chunks("a","pending").get(0).data, StandardCharsets.UTF_8));
                    assertEquals("sealed", dao.slot("a", "f").phase);
                    assertEquals("filehash", dao.slot("a", "f").sha256);
                    assertTrue(dao.ids("b").isEmpty());
                }
            }
            try (DraftDatabase restored = DraftDatabase.open(app, backup.getName(), DraftDatabase.FROM_1,
                    DraftDatabase.FROM_2, DraftDatabase.FROM_3, DraftDatabase.FROM_4)) {
                assertEquals("key", restored.journal().history("a", "draft").get(0).operationId);
                assertEquals("pending", restored.journal().pending("a").get(0).operationId);
                assertEquals("filehash", restored.journal().slot("a", "f").sha256);
                assertArrayEquals(new byte[]{1,2,3}, restored.journal().chunks("a", "key").get(0).data);
            }
            try (var future = app.openOrCreateDatabase(backup.getName(), Context.MODE_PRIVATE, null)) {
                future.setVersion(6);
            }
            try (DraftDatabase older = DraftDatabase.open(app, backup.getName(), DraftDatabase.FROM_1,
                    DraftDatabase.FROM_2, DraftDatabase.FROM_3, DraftDatabase.FROM_4)) {
                assertThrows(RuntimeException.class, () -> older.journal().ids("a"));
            }
            try (var future = SQLiteDatabase.openDatabase(backup.getAbsolutePath(), null, SQLiteDatabase.OPEN_READONLY);
                 var rows = future.rawQuery("SELECT operationId FROM entries", null)) {
                assertEquals(6, future.getVersion());
                assertEquals(2, rows.getCount());
            }
            return null;
        });
        new Thread(test).start();
        test.get();
    }
}
