package org.angenesis.eln.drafts;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.room.ColumnInfo;
import androidx.room.Dao;
import androidx.room.migration.Migration;
import androidx.room.Database;
import androidx.room.Entity;
import androidx.room.Embedded;
import androidx.room.ForeignKey;
import androidx.room.Index;
import androidx.room.Insert;
import androidx.room.Query;
import androidx.room.Update;
import androidx.room.Room;
import androidx.room.RoomDatabase;
import androidx.sqlite.db.SupportSQLiteDatabase;
import androidx.sqlite.db.SupportSQLiteOpenHelper;
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory;
import java.util.List;

@Database(entities = {DraftDatabase.SlotRow.class, DraftDatabase.Entry.class, DraftDatabase.Chunk.class,
    DraftDatabase.Delivery.class, DraftDatabase.BodyEdit.class, DraftDatabase.Rejection.class},
    version = 5, exportSchema = true)
abstract class DraftDatabase extends RoomDatabase implements AutoCloseable {
    static final String NAME = "device-drafts.db";

    static final Migration FROM_1 = new Migration(1, 2) {
        @Override public void migrate(@NonNull SupportSQLiteDatabase db) {
            db.execSQL("DROP INDEX index_slots_owner_batch_position");
            db.execSQL("CREATE INDEX index_slots_owner_batch_position ON slots(owner, batch, position)");
            db.execSQL("ALTER TABLE entries ADD COLUMN createdAt INTEGER NOT NULL DEFAULT 0");
            db.execSQL("CREATE INDEX index_entries_owner_createdAt ON entries(owner, createdAt)");
        }
    };

    static final Migration FROM_2 = new Migration(2, 3) {
        @Override public void migrate(@NonNull SupportSQLiteDatabase db) {
            // Never opt old drafts in to upload during migration.
            db.execSQL("CREATE TABLE deliveries (owner TEXT NOT NULL, operationId TEXT NOT NULL, " +
                "journal TEXT NOT NULL, digest TEXT NOT NULL, attempt INTEGER NOT NULL, generation TEXT, " +
                "untilElapsedMs INTEGER NOT NULL, notBefore INTEGER NOT NULL, failures INTEGER NOT NULL, " +
                "automatic INTEGER NOT NULL, consentAt INTEGER NOT NULL, complete INTEGER NOT NULL, " +
                "PRIMARY KEY(owner, operationId), FOREIGN KEY(owner, operationId) REFERENCES " +
                "entries(owner, operationId) ON UPDATE NO ACTION ON DELETE NO ACTION)");
        }
    };

    static final Migration FROM_3 = new Migration(3, 4) {
        @Override public void migrate(@NonNull SupportSQLiteDatabase db) {
            db.execSQL("CREATE TABLE body_edits (owner TEXT NOT NULL, operationId TEXT NOT NULL, " +
                "baseVersion INTEGER NOT NULL, baseRevisionId TEXT NOT NULL, recordId TEXT NOT NULL, " +
                "editKey TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL, revisionId TEXT, " +
                "digest TEXT NOT NULL, PRIMARY KEY(owner, operationId, baseVersion), " +
                "FOREIGN KEY(owner, operationId) REFERENCES deliveries(owner, operationId) " +
                "ON UPDATE NO ACTION ON DELETE NO ACTION)");
            db.execSQL("CREATE UNIQUE INDEX index_body_edits_owner_editKey ON body_edits(owner, editKey)");
        }
    };

    static final Migration FROM_4 = new Migration(4, 5) {
        @Override public void migrate(@NonNull SupportSQLiteDatabase db) {
            db.execSQL("CREATE TABLE body_rejections (owner TEXT NOT NULL, operationId TEXT NOT NULL, " +
                "baseVersion INTEGER NOT NULL, baseRevisionId TEXT NOT NULL, recordId TEXT NOT NULL, " +
                "editKey TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL, revisionId TEXT, " +
                "digest TEXT NOT NULL, PRIMARY KEY(owner, editKey), " +
                "FOREIGN KEY(owner, operationId) REFERENCES deliveries(owner, operationId) " +
                "ON UPDATE NO ACTION ON DELETE NO ACTION)");
            db.execSQL("CREATE INDEX index_body_rejections_owner_operationId ON body_rejections(owner, operationId)");
        }
    };

    static DraftDatabase open(Context context) {
        return open(context, FROM_1);
    }

    static DraftDatabase open(Context context, Migration migration) {
        return open(context, NAME, migration, FROM_2, FROM_3, FROM_4);
    }

    static DraftDatabase open(Context context, String name, Migration... migrations) {
        return Room.databaseBuilder(context.getApplicationContext(), DraftDatabase.class, name)
            .openHelperFactory(config -> new FrameworkSQLiteOpenHelperFactory().create(
                SupportSQLiteOpenHelper.Configuration.builder(config.context).name(config.name)
                    .callback(preserve(config.callback)).allowDataLossOnRecovery(false).build()))
            .addMigrations(migrations)
            .setJournalMode(JournalMode.TRUNCATE)
            .addCallback(new Callback() {
                @Override public void onOpen(@NonNull SupportSQLiteDatabase db) {
                    db.execSQL("PRAGMA synchronous=FULL");
                }
            })
            .build();
    }

    // The default AndroidX corruption handler deletes the database and its attachments.
    // A damaged unsynced notebook must remain available for explicit recovery.
    static SupportSQLiteOpenHelper.Callback preserve(SupportSQLiteOpenHelper.Callback delegate) {
        return new SupportSQLiteOpenHelper.Callback(delegate.version) {
            @Override public void onConfigure(@NonNull SupportSQLiteDatabase db) { delegate.onConfigure(db); }
            @Override public void onCreate(@NonNull SupportSQLiteDatabase db) { delegate.onCreate(db); }
            @Override public void onUpgrade(@NonNull SupportSQLiteDatabase db, int from, int to) {
                delegate.onUpgrade(db, from, to);
            }
            @Override public void onDowngrade(@NonNull SupportSQLiteDatabase db, int from, int to) {
                delegate.onDowngrade(db, from, to);
            }
            @Override public void onOpen(@NonNull SupportSQLiteDatabase db) { delegate.onOpen(db); }
            @Override public void onCorruption(@NonNull SupportSQLiteDatabase db) {
                throw new IllegalStateException("DAMAGED_DATABASE");
            }
        };
    }

    @Entity(tableName = "slots", primaryKeys = {"owner", "id"},
        indices = @Index(value = {"owner", "batch", "position"}))
    public static class SlotRow {
        @NonNull public String owner = "";
        @NonNull public String id = "";
        @NonNull public String batch = "";
        public int position;
        @NonNull public String name = "";
        @NonNull public String mediaType = "";
        @NonNull public String phase = "receiving";
        public long bytes;
        @NonNull public String sha256 = "";
    }

    // A null version is a durable intent. SQLite permits competing uncommitted edits
    // but at most one published revision for each (partition, draft, version).
    @Entity(tableName = "entries", primaryKeys = {"owner", "operationId"}, indices = {
        @Index(value = {"owner", "createdAt"}),
        @Index(value = {"owner", "draftId", "version"}, unique = true),
        @Index(value = {"owner", "draftId", "digest"}, unique = true)
    })
    public static class Entry {
        @NonNull public String owner = "";
        @NonNull public String operationId = "";
        @NonNull public String draftId = "";
        @NonNull public String digest = "";
        public Long version;
        @ColumnInfo(defaultValue = "0") public long createdAt;
    }

    // Bound individual CursorWindow rows even when the user pastes a long notebook.
    @Entity(tableName = "payload", primaryKeys = {"owner", "operationId", "sequence"},
        foreignKeys = @ForeignKey(entity = Entry.class, parentColumns = {"owner", "operationId"},
            childColumns = {"owner", "operationId"}))
    public static class Chunk {
        @NonNull public String owner = "";
        @NonNull public String operationId = "";
        public int sequence;
        @NonNull public byte[] data = new byte[0];
    }

    @Entity(tableName = "deliveries", primaryKeys = {"owner", "operationId"},
        foreignKeys = @ForeignKey(entity = Entry.class, parentColumns = {"owner", "operationId"},
            childColumns = {"owner", "operationId"}))
    public static class Delivery {
        @NonNull public String owner = "";
        @NonNull public String operationId = "";
        @NonNull public String journal = "";
        @NonNull public String digest = "";
        public long attempt;
        public String generation;
        public long untilElapsedMs;
        public long notBefore;
        public int failures;
        public boolean automatic;
        public long consentAt = -1;
        public boolean complete;
    }

    @Entity(tableName = "body_edits", primaryKeys = {"owner", "operationId", "baseVersion"},
        indices = @Index(value = {"owner", "editKey"}, unique = true),
        foreignKeys = @ForeignKey(entity = Delivery.class, parentColumns = {"owner", "operationId"},
            childColumns = {"owner", "operationId"}))
    public static class BodyEdit {
        @NonNull public String owner = "";
        @NonNull public String operationId = "";
        public int baseVersion;
        @NonNull public String baseRevisionId = "";
        @NonNull public String recordId = "";
        @NonNull public String editKey = "";
        @NonNull public String body = "";
        @NonNull public String state = "";
        public String revisionId;
        @NonNull public String digest = "";
    }

    @Entity(tableName = "body_rejections", primaryKeys = {"owner", "editKey"},
        indices = @Index(value = {"owner", "operationId"}),
        foreignKeys = @ForeignKey(entity = Delivery.class, parentColumns = {"owner", "operationId"},
            childColumns = {"owner", "operationId"}))
    public static class Rejection {
        @Embedded @NonNull public BodyEdit edit = new BodyEdit();
    }

    abstract Journal journal();

    @Dao
    interface Journal {
        @Insert void begin(SlotRow row);
        @Query("SELECT * FROM slots WHERE owner=:owner AND id=:id")
        SlotRow slot(String owner, String id);
        @Query("SELECT s.* FROM slots s JOIN (SELECT batch, MIN(rowid) AS firstSeen FROM slots " +
            "WHERE owner=:owner GROUP BY batch) b ON s.batch=b.batch WHERE s.owner=:owner " +
            "ORDER BY b.firstSeen, s.position, s.rowid")
        List<SlotRow> slots(String owner);
        @Query("UPDATE slots SET bytes=:bytes, sha256=:hash, phase='sealed' " +
            "WHERE owner=:owner AND id=:id AND phase='receiving'")
        int seal(String owner, String id, long bytes, String hash);
        @Query("UPDATE slots SET phase='ready' WHERE owner=:owner AND id=:id AND phase='sealed'")
        int publish(String owner, String id);

        @Query("SELECT * FROM entries WHERE owner=:owner AND operationId=:key AND version IS NOT NULL")
        Entry committed(String owner, String key);
        @Query("SELECT * FROM deliveries WHERE owner=:owner AND operationId=:key")
        Delivery delivery(String owner, String key);
        @Query("SELECT operationId FROM deliveries WHERE owner=:owner AND complete=0 ORDER BY rowid")
        List<String> queued(String owner);
        @Query("SELECT operationId FROM deliveries WHERE owner=:owner AND (:before IS NULL OR rowid < " +
            "(SELECT rowid FROM deliveries WHERE owner=:owner AND operationId=:before)) ORDER BY rowid DESC LIMIT 11")
        List<String> deliveryPage(String owner, String before);
        @Query("SELECT d.operationId FROM deliveries d JOIN entries e ON e.owner=d.owner " +
            "AND e.operationId=d.operationId WHERE d.owner=:owner AND e.draftId=:draft AND d.complete=0 " +
            "ORDER BY e.version ASC LIMIT 1")
        String outstanding(String owner, String draft);
        @Insert void enqueue(Delivery row);
        @Update int progress(Delivery row);
        @Query("SELECT * FROM body_edits WHERE owner=:owner AND operationId=:operation " +
            "ORDER BY baseVersion DESC LIMIT 1")
        BodyEdit latestEdit(String owner, String operation);
        @Query("SELECT * FROM body_edits WHERE owner=:owner AND operationId=:operation " +
            "AND baseVersion>:after ORDER BY baseVersion LIMIT 8")
        List<BodyEdit> editPage(String owner, String operation, long after);
        @Insert void saveEdit(BodyEdit edit);
        @Update int settleEdit(BodyEdit edit);
        @Insert void archiveRejection(Rejection rejection);
        @Query("SELECT * FROM body_rejections WHERE owner=:owner AND editKey=:key")
        Rejection rejected(String owner, String key);

        @Insert void prepare(Entry entry);
        @Insert void append(Chunk chunk);
        @Query("SELECT * FROM entries WHERE owner=:owner AND draftId=:draft AND digest=:digest")
        Entry intent(String owner, String draft, String digest);
        @Query("SELECT * FROM payload WHERE owner=:owner AND operationId=:key ORDER BY sequence")
        List<Chunk> chunks(String owner, String key);
        @Query("SELECT * FROM entries WHERE owner=:owner AND draftId=:draft AND version IS NOT NULL ORDER BY version DESC")
        List<Entry> history(String owner, String draft);
        @Query("SELECT * FROM entries WHERE owner=:owner AND version IS NULL ORDER BY rowid")
        List<Entry> pending(String owner);
        @Query("SELECT draftId FROM entries WHERE owner=:owner GROUP BY draftId ORDER BY MAX(createdAt) DESC, draftId")
        List<String> ids(String owner);
        @Query("SELECT IFNULL(MAX(version),0) FROM entries WHERE owner=:owner AND draftId=:draft")
        long head(String owner, String draft);
        @Query("UPDATE entries SET version=:version WHERE owner=:owner AND operationId=:key AND version IS NULL")
        int commit(String owner, String key, long version);
    }
}
