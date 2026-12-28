package org.angenesis.eln.drafts;

import static java.nio.charset.StandardCharsets.UTF_8;

import java.io.IOException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.UUID;
import org.angenesis.eln.drafts.DraftDatabase.BodyEdit;

/** Every explicit resolution starts another row. Never reuse or replace an uncertain edit. */
final class BodyLedger {
    private final DraftStore store;
    private final DraftDatabase.Journal dao;
    private final String owner;

    BodyLedger(DraftStore store, DraftDatabase.Journal dao, String owner) {
        this.store = store;
        this.dao = dao;
        this.owner = owner;
    }

    private static IOException invalid() { return new IOException("EDIT_UNAVAILABLE"); }

    private static String digest(BodyEdit row) {
        // The body is the only free-text field and is always last.
        String data = row.owner + ":" + row.operationId + ":" + row.recordId + ":" + row.baseVersion + ":" +
            row.baseRevisionId + ":" + row.editKey + ":" + row.state + ":" + row.revisionId + ":" + row.body;
        try {
            return OriginalFiles.hex(MessageDigest.getInstance("SHA-256").digest(data.getBytes(UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    private BodyEdit load(String operation) throws IOException {
        var row = dao.latestEdit(owner, ReceiptJson.id(operation));
        if (row != null) validate(operation, row);
        return row;
    }

    private void validate(String operation, BodyEdit row) throws IOException {
        if (!owner.equals(row.owner) || !operation.equals(row.operationId) ||
            !digest(row).equals(row.digest) || row.baseVersion < 1 || row.baseVersion == Integer.MAX_VALUE ||
            !row.state.matches("pending|conflict|confirmed|rejected") ||
            ("confirmed".equals(row.state) != (row.revisionId != null))) throw invalid();
        ReceiptJson.id(row.editKey);
        ReceiptJson.id(row.baseRevisionId);
        ReceiptJson.id(row.recordId);
        if (row.revisionId != null) ReceiptJson.id(row.revisionId);
        if ("rejected".equals(row.state)) {
            var archived = dao.rejected(owner, row.editKey);
            if (archived == null || !row.digest.equals(archived.edit.digest) ||
                    !row.digest.equals(digest(archived.edit))) throw invalid();
        }
    }

    // Read one local snapshot *after* the HTTP response. A newer pending
    // command must not conceal any prior confirmed revision. Bound the amount
    // of command text loaded at once, including rejected and conflicting edits.
    void verifyHistory(String operation, String record, org.json.JSONArray rows) throws IOException {
        ReceiptJson.id(operation);
        store.transaction(() -> {
            long after = Long.MIN_VALUE;
            while (true) {
                var edits = dao.editPage(owner, operation, after);
                if (edits.isEmpty()) return null;
                for (var edit : edits) {
                    validate(operation, edit);
                    if (edit.baseVersion <= after || !record.equals(edit.recordId)) throw invalid();
                    BodySender.verifyRecorded(store, rows, edit);
                    after = edit.baseVersion;
                }
            }
        });
    }

    BodyEdit current(String operation) throws IOException {
        return store.transaction(() -> load(operation));
    }

    BodyEdit pin(String operation, String record, int version, String revision, String body) throws IOException {
        return store.transaction(() -> {
            var prior = load(operation);
            if (prior != null) {
                if (!prior.recordId.equals(record)) throw invalid();
                if (prior.baseVersion == version && prior.baseRevisionId.equals(revision) &&
                        prior.body.equals(body)) return prior;
                if ("rejected".equals(prior.state) && prior.body.equals(body)) throw new IOException("EDIT_REJECTED");
                if ("pending".equals(prior.state) || version < prior.baseVersion ||
                        (version == prior.baseVersion && (!"rejected".equals(prior.state) ||
                            !revision.equals(prior.baseRevisionId)))) {
                    throw new IOException("EDIT_PENDING");
                }
            }
            var row = new BodyEdit();
            row.owner = owner;
            row.operationId = operation;
            row.recordId = record;
            row.baseVersion = version;
            row.baseRevisionId = revision;
            row.body = body;
            row.editKey = UUID.randomUUID().toString();
            row.state = "pending";
            row.digest = digest(row);
            if (prior != null && prior.baseVersion == version) {
                // load() verified the old command is safely archived under its own key.
                if (dao.settleEdit(row) != 1) throw invalid();
            } else dao.saveEdit(row);
            return row;
        });
    }

    void settle(BodyEdit pinned, String revision, boolean rejected) throws IOException {
        store.transaction(() -> {
            var row = load(pinned.operationId);
            if (row == null || !pinned.digest.equals(row.digest) || !"pending".equals(row.state)) throw invalid();
            row.revisionId = revision == null ? null : ReceiptJson.id(revision);
            row.state = rejected ? "rejected" : revision == null ? "conflict" : "confirmed";
            row.digest = digest(row);
            if (rejected) {
                if (revision != null) throw invalid();
                var archive = new DraftDatabase.Rejection();
                archive.edit = row;
                dao.archiveRejection(archive);
            }
            if (dao.settleEdit(row) != 1) throw invalid();
            return null;
        });
    }
}
