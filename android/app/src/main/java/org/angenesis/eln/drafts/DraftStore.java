package org.angenesis.eln.drafts;

import static java.nio.charset.StandardCharsets.UTF_8;

import android.database.sqlite.SQLiteException;
import android.database.sqlite.SQLiteFullException;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import org.angenesis.eln.drafts.DraftDatabase.Entry;
import org.angenesis.eln.drafts.DraftDatabase.SlotRow;
import org.angenesis.eln.intake.IntakeSink;
import org.angenesis.eln.intake.IntakeSink.Receipt;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONException;
import org.json.JSONObject;

/** One handle per lease. Only the native session can select a partition. Worker threads only. */
final class DraftStore {
    interface Files { OriginalFiles create(File root, String hash) throws IOException; }
    interface Checkpoint { void at(String point) throws IOException; }
    interface Work<T> { T run() throws IOException; }

    record Revision(String operationId, long version, JSONObject input, List<String> missing) {
        @Override public String toString() { return "Revision[redacted]"; }
    }
    record Item(String batch, int position, String localFileId, String name, String mediaType,
                String state, Receipt receipt) {
        @Override public String toString() { return "Item[redacted]"; }
    }

    private final DraftDatabase db;
    private final DraftDatabase.Journal dao;
    private final SessionFence fence;
    private final SessionFence.Lease lease;
    private final Checkpoint checkpoint;
    private final String owner;
    private final OriginalFiles files;

    DraftStore(DraftDatabase db, File root, SessionFence fence, SessionFence.Lease lease,
               Files factory, Checkpoint checkpoint) throws IOException {
        this.db = db;
        this.dao = db.journal();
        this.fence = fence;
        this.lease = lease;
        this.checkpoint = checkpoint;
        check();
        var p = lease.partition();
        owner = digest((p.instanceId() + "\0" + p.userId() + "\0" + p.spaceId()).getBytes(UTF_8));
        files = factory.create(root, owner);
    }

    private static String digest(byte[] bytes) {
        try {
            return OriginalFiles.hex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (NoSuchAlgorithmException error) {
            throw new AssertionError(error);
        }
    }

    private void check() throws IOException { fence.check(lease, System.currentTimeMillis()); }

    // Serialize only the SQL commit against logout. Never hold the fence across file hashing.
    <T> T transaction(Work<T> work) throws IOException {
        synchronized (fence) {
            check();
            try {
                return db.runInTransaction(() -> {
                    T result = work.run();
                    check();
                    return result;
                });
            } catch (SQLiteFullException full) {
                throw new IOException("STORAGE_FULL");
            } catch (SQLiteException failed) {
                throw new IOException("STORAGE_UNAVAILABLE");
            }
        }
    }

    IntakeSink intake() {
        String batch = UUID.randomUUID().toString();
        return (position, name, type) -> {
            check();
            DraftCodec.validateNames(name, type);
            if (position < 0) throw new IOException("INVALID_SLOT");
            var row = new SlotRow();
            row.owner = owner;
            row.id = UUID.randomUUID().toString();
            row.batch = batch;
            row.position = position;
            row.name = name;
            row.mediaType = type;
            transaction(() -> { dao.begin(row); return null; });
            checkpoint.at("begin");
            check();
            return new Capture(row);
        };
    }

    private final class Capture implements IntakeSink.Slot {
        private final SlotRow row;
        private OriginalFiles.Writer output;
        private boolean closed;

        Capture(SlotRow row) { this.row = row; }

        @Override public synchronized OutputStream openOutput() throws IOException {
            check();
            if (closed || output != null) throw new IOException("INVALID_SLOT");
            output = files.create(row.id, lease.maxFileBytes());
            return new OutputStream() {
                @Override public void write(int b) throws IOException { check(); output.write(b); }
                @Override public void write(byte[] bytes, int off, int len) throws IOException {
                    check();
                    output.write(bytes, off, len);
                }
                @Override public void close() throws IOException { output.close(); }
            };
        }

        @Override public synchronized Receipt commit() throws IOException {
            check();
            if (closed || output == null) throw new IOException("INVALID_SLOT");
            var bytes = output.digest();
            checkpoint.at("flushed");
            SlotRow sealed = transaction(() -> {
                if (dao.seal(owner, row.id, bytes.bytes(), bytes.sha256()) != 1) {
                    throw new IOException("INVALID_SLOT");
                }
                checkpoint.at("sealing");
                return dao.slot(owner, row.id);
            });
            checkpoint.at("sealed");
            Receipt result = publish(sealed);
            checkpoint.at("receipt");
            check();
            return result;
        }

        @Override public synchronized void close() throws IOException {
            if (closed) return;
            closed = true;
            if (output != null) output.close();
        }
    }

    private static Receipt receipt(SlotRow row) {
        return new Receipt(row.id, row.name, row.bytes, row.sha256, row.mediaType);
    }

    private static OriginalFiles.Digest expected(SlotRow row) {
        return new OriginalFiles.Digest(row.bytes, row.sha256);
    }

    InputStream openOriginal(String id) throws IOException {
        return openOriginal(id, null);
    }

    InputStream openOriginal(String id, OriginalFiles.Digest selected) throws IOException {
        check();
        SlotRow row = dao.slot(owner, id);
        if (row == null || !"ready".equals(row.phase) || (selected != null && !selected.equals(expected(row)))) {
            throw new IOException("MISSING_ORIGINAL");
        }
        return OriginalRead.open(files, id, expected(row), fence, lease);
    }

    private Receipt publish(SlotRow row) throws IOException {
        check();
        files.publish(row.id, expected(row));
        checkpoint.at("linked");
        return transaction(() -> {
            if (dao.publish(owner, row.id) != 1 && !"ready".equals(dao.slot(owner, row.id).phase)) {
                throw new IOException("INVALID_SLOT");
            }
            checkpoint.at("publishing");
            return receipt(row);
        });
    }

    List<Item> recover() throws IOException {
        check();
        List<Item> items = new ArrayList<>();
        for (SlotRow row : dao.slots(owner)) {
            check();
            Receipt verified = null;
            String state = "interrupted";
            try {
                if ("sealed".equals(row.phase)) verified = publish(row);
                else if ("ready".equals(row.phase)) {
                    if (files.verified(row.id, expected(row))) verified = receipt(row);
                    else state = "missing";
                }
            } catch (IOException unavailable) {
                check();
                state = "unavailable";
            }
            items.add(new Item(row.batch, row.position, row.id, row.name, row.mediaType,
                verified == null ? state : "ready", verified));
        }
        check();
        return items;
    }

    private List<String> missing(DraftCodec.Input input, boolean strict) throws IOException {
        List<String> missing = new ArrayList<>();
        for (Receipt file : input.files()) {
            check();
            SlotRow row = dao.slot(owner, file.localFileId());
            if (row == null || !"ready".equals(row.phase) || !file.equals(receipt(row))) {
                if (strict) throw new IOException("INVALID_SLOT");
            } else {
                try {
                    if (files.verified(row.id, expected(row))) continue;
                } catch (IOException unreadable) {
                    check();
                }
            }
            missing.add(file.localFileId());
        }
        return missing;
    }

    private void verifyBeforePrepare(DraftCodec.Input input) throws IOException {
        var unavailable = missing(input, true);
        check();
        if (unavailable.isEmpty()) return;
        // A bad new attachment must not create a pending edit over a readable head.
        // If all lost originals already belong to the damaged base, retain the
        // user's additional text as a recoverable intent, never as a new version.
        var history = dao.history(owner, input.draftId());
        if (history.isEmpty() || history.get(0).version != input.expectedVersion() ||
                !read(history.get(0)).missing().containsAll(unavailable)) {
            throw new IOException("MISSING_ORIGINAL");
        }
    }

    private Entry prepare(DraftCodec.Input input, byte[] bytes, String hash) throws IOException {
        Entry existing = dao.intent(owner, input.draftId(), hash);
        if (existing != null) return existing;
        if (dao.head(owner, input.draftId()) != input.expectedVersion()) throw new IOException("VERSION_CONFLICT");
        var entry = new Entry();
        entry.owner = owner;
        entry.operationId = UUID.randomUUID().toString();
        entry.draftId = input.draftId();
        entry.digest = hash;
        entry.createdAt = System.currentTimeMillis();
        dao.prepare(entry);
        var chunk = new DraftDatabase.Chunk();
        chunk.owner = owner;
        chunk.operationId = entry.operationId;
        for (int offset = 0; offset < bytes.length; offset += chunk.data.length) {
            chunk.data = Arrays.copyOfRange(bytes, offset, offset + Math.min(65536, bytes.length - offset));
            dao.append(chunk);
            chunk.sequence++;
            checkpoint.at("chunk");
        }
        return entry;
    }

    Revision save(JSONObject value) throws IOException {
        check();
        var input = DraftCodec.decode(value);
        if (input.expectedVersion() >= 9_007_199_254_740_991L) throw new IOException("VERSION_CONFLICT");
        verifyBeforePrepare(input);
        byte[] bytes = input.json().getBytes(UTF_8);
        String hash = digest(bytes);
        Entry prepared = transaction(() -> prepare(input, bytes, hash));
        checkpoint.at("prepared");
        if (!missing(input, true).isEmpty()) throw new IOException("MISSING_ORIGINAL");
        // A lost reply must return the same immutable revision, even after later edits.
        Entry saved = transaction(() -> {
            Entry row = dao.intent(owner, input.draftId(), hash);
            if (row == null || !row.operationId.equals(prepared.operationId)) throw new IOException("DAMAGED_DRAFT");
            if (row.version == null) {
                // Never advance the head on the strength of the digest column alone.
                // A previously interrupted intent may have lost a chunk.
                payload(row);
                if (dao.head(owner, input.draftId()) != input.expectedVersion()) throw new IOException("VERSION_CONFLICT");
                row.version = input.expectedVersion() + 1;
                if (dao.commit(owner, row.operationId, row.version) != 1) throw new IOException("VERSION_CONFLICT");
                checkpoint.at("committing");
            }
            return row;
        });
        checkpoint.at("committed");
        Revision result = read(saved);
        if (!result.missing().isEmpty()) throw new IOException("MISSING_ORIGINAL");
        checkpoint.at("reply");
        check();
        return result;
    }

    private byte[] payload(Entry entry) throws IOException {
        check();
        var buffer = new ByteArrayOutputStream();
        int sequence = 0;
        for (var chunk : dao.chunks(owner, entry.operationId)) {
            if (chunk.sequence != sequence++) throw new IOException("DAMAGED_DRAFT");
            buffer.write(chunk.data);
        }
        var bytes = buffer.toByteArray();
        if (!digest(bytes).equals(entry.digest)) throw new IOException("DAMAGED_DRAFT");
        return bytes;
    }

    private Revision read(Entry entry) throws IOException {
        byte[] bytes = payload(entry);
        try {
            var json = new JSONObject(new String(bytes, UTF_8));
            var input = DraftCodec.decode(json);
            if (!entry.draftId.equals(input.draftId()) ||
                    (entry.version != null && entry.version != input.expectedVersion() + 1)) {
                throw new IOException("DAMAGED_DRAFT");
            }
            return new Revision(entry.operationId, entry.version == null ? 0 : entry.version, json, missing(input, false));
        } catch (JSONException invalid) {
            throw new IOException("DAMAGED_DRAFT");
        }
    }

    DeliveryQueue outbox() { return new DeliveryQueue(this, dao, owner, lease); }
    BodyLedger bodyLedger() { return new BodyLedger(this, dao, owner); }
    boolean authoredByCurrentUser(Object authorId) throws IOException {
        check();
        return lease.partition().userId().equals(authorId);
    }

    // A stored receipt describes what the server confirmed then. Inspecting history
    // does not need to re-open or hash private originals, or grant upload consent.
    DraftCodec.Input deliveryMetadata(Entry entry) throws IOException {
        check();
        try {
            if (!owner.equals(entry.owner)) throw new IOException("DAMAGED_DRAFT");
            var input = DraftCodec.decode(new JSONObject(new String(payload(entry), UTF_8)));
            if (!entry.draftId.equals(input.draftId()) ||
                (entry.version != null && entry.version != input.expectedVersion() + 1)) {
                throw new IOException("DAMAGED_DRAFT");
            }
            check();
            return input;
        } catch (JSONException invalid) {
            throw new IOException("DAMAGED_DRAFT");
        }
    }

    DraftCodec.Input deliveryInput(String key) throws IOException {
        check();
        var row = dao.committed(owner, key);
        if (row == null) throw new IOException("DRAFT_NOT_FOUND");
        var revision = read(row);
        if (!revision.missing().isEmpty()) throw new IOException("MISSING_ORIGINAL");
        check();
        return DraftCodec.decode(revision.input());
    }

    List<String> ids() throws IOException {
        check();
        List<String> result = dao.ids(owner);
        check();
        return result;
    }

    List<Revision> history(String draft) throws IOException {
        check();
        return readAll(dao.history(owner, draft));
    }

    List<Revision> pending() throws IOException {
        check();
        return readAll(dao.pending(owner));
    }

    private List<Revision> readAll(List<Entry> entries) throws IOException {
        List<Revision> result = new ArrayList<>();
        for (Entry entry : entries) result.add(read(entry));
        check();
        return result;
    }
}
