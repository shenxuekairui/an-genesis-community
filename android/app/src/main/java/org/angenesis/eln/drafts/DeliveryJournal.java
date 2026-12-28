package org.angenesis.eln.drafts;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONStringer;

/**
 * One immutable pending note per frozen draft version. The database authenticates the
 * checkpoint's partition and sequence. Recheck known K2 IDs and snapshots on every run.
 */
final class DeliveryJournal {
    private final DeliveryPlan plan;
    private final List<UUID> creates;
    private final List<UUID> uploads;
    private final UUID note;
    private final List<SourceProof.Receipt> receipts;
    private final NoteProof.Receipt confirmed;

    private static IOException invalid() { return new IOException("INVALID_REPLAY"); }

    private DeliveryJournal(DeliveryPlan plan, List<UUID> keys, List<SourceProof.Receipt> receipts,
                            NoteProof.Receipt confirmed) throws IOException {
        this.plan = plan;
        int count = plan.sources.size();
        if (keys.size() != count + plan.draft.files().size() + 1 || new HashSet<>(keys).size() != keys.size()) {
            throw invalid();
        }
        creates = Collections.unmodifiableList(keys.subList(0, count));
        uploads = Collections.unmodifiableList(keys.subList(count, keys.size() - 1));
        note = keys.get(keys.size() - 1);
        this.receipts = Collections.unmodifiableList(receipts);
        this.confirmed = confirmed;
        validatePrefix();
    }

    private DeliveryJournal(DeliveryJournal prior, List<SourceProof.Receipt> receipts, NoteProof.Receipt confirmed)
            throws IOException {
        plan = prior.plan;
        creates = prior.creates;
        uploads = prior.uploads;
        note = prior.note;
        this.receipts = Collections.unmodifiableList(receipts);
        this.confirmed = confirmed;
        validatePrefix();
    }

    private static SourceProof.Slot pending(SourceProof.Receipt receipt) {
        for (var slot : receipt.files()) if (!slot.verified()) return slot;
        return null;
    }

    private void validatePrefix() throws IOException {
        if (receipts.size() > plan.sources.size()) throw invalid();
        var ids = new HashSet<String>();
        for (int i = 0; i < receipts.size(); i++) {
            var receipt = receipts.get(i);
            if (!ids.add(receipt.sourceId()) || (i + 1 < receipts.size() && pending(receipt) != null)) throw invalid();
        }
        if (confirmed != null) completeSources();
    }

    private List<String> completeSources() throws IOException {
        if (receipts.size() != plan.sources.size()) throw invalid();
        var ids = new ArrayList<String>();
        for (var receipt : receipts) {
            if (pending(receipt) != null) throw invalid();
            ids.add(receipt.sourceId());
        }
        return ids;
    }

    static DeliveryJournal start(DeliveryPlan plan) throws IOException {
        if (plan == null) throw invalid();
        int count = plan.sources.size() + plan.draft.files().size() + 1;
        var keys = new ArrayList<UUID>(count);
        for (int i = 0; i < count; i++) keys.add(UUID.randomUUID());
        return new DeliveryJournal(plan, keys, Collections.emptyList(), null);
    }

    UUID createKey(int index) { return creates.get(index); }
    UUID uploadKey(int slot) { return uploads.get(slot); }
    UUID noteKey() { return note; }
    List<SourceProof.Receipt> receipts() { return receipts; }
    NoteProof.Receipt confirmed() { return confirmed; }
    String draftId() { return plan.draft.draftId(); }
    long version() { return plan.draft.expectedVersion() + 1; }

    void verifyCreation(JSONObject history) throws IOException {
        if (confirmed == null) throw invalid();
        NoteProof.verify(confirmed, history, plan.draft.text(), completeSources());
    }

    DeliveryJournal accept(int index, String responseJson, String uploadedLocalId) throws IOException {
        if (confirmed != null || index < 0 || index > receipts.size() || index >= plan.sources.size()) throw invalid();
        var previous = index == receipts.size() ? null : receipts.get(index);
        if (uploadedLocalId != null) {
            var first = previous == null ? null : pending(previous);
            if (first == null || !first.localFileId().equals(uploadedLocalId)) throw invalid();
        }
        var receipt = SourceProof.verify(responseJson, plan.sources.get(index).localIds(), previous, uploadedLocalId);
        var updated = new ArrayList<>(receipts);
        if (previous == null) updated.add(receipt);
        else updated.set(index, receipt);
        return new DeliveryJournal(this, updated, null);
    }

    String noteRequest() throws IOException {
        if (confirmed != null) throw invalid();
        return NoteProof.request(plan.draft.text(), completeSources());
    }

    DeliveryJournal confirm(String creationJson, String historyJson) throws IOException {
        if (confirmed != null) throw invalid();
        var proof = NoteProof.verify(creationJson, historyJson, plan.draft.text(), completeSources());
        return new DeliveryJournal(this, receipts, proof);
    }

    private static String digest(DeliveryPlan plan) {
        try {
            return OriginalFiles.hex(MessageDigest.getInstance("SHA-256")
                .digest(plan.draft.json().getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    // Store only IDs and verified states. The immutable body and manifest live in the original draft.
    String encode() throws IOException {
        try {
            var out = new JSONStringer().object().key("format").value(1).key("draft").value(digest(plan))
                .key("keys").array();
            for (var key : creates) out.value(key.toString());
            for (var key : uploads) out.value(key.toString());
            out.value(note.toString()).endArray().key("receipts").array();
            for (var receipt : receipts) {
                out.object().key("sourceId").value(receipt.sourceId()).key("version").value(1).key("files").array();
                for (var slot : receipt.files()) {
                    out.object().key("localFileId").value(slot.localFileId()).key("fileId").value(slot.fileId())
                        .key("state").value(slot.verified() ? "verified" : "pending").endObject();
                }
                out.endArray().endObject();
            }
            out.endArray();
            if (confirmed != null) {
                out.key("confirmed").object().key("recordId").value(confirmed.recordId())
                    .key("revisionId").value(confirmed.revisionId()).endObject();
            }
            return out.endObject().toString();
        } catch (JSONException malformed) {
            throw invalid();
        }
    }

    static DeliveryJournal restore(DeliveryPlan plan, String json) throws IOException {
        try {
            if (plan == null) throw invalid();
            var root = ReceiptJson.parse(json);
            if (!Long.valueOf(1).equals(root.opt("format")) || !digest(plan).equals(root.opt("draft")) ||
                !(root.opt("keys") instanceof JSONArray keys) || !(root.opt("receipts") instanceof JSONArray rows)
                || rows.length() > plan.sources.size() ||
                keys.length() != plan.sources.size() + plan.draft.files().size() + 1) throw invalid();
            var operations = new ArrayList<UUID>();
            for (int i = 0; i < keys.length(); i++) operations.add(UUID.fromString(ReceiptJson.id(keys.opt(i))));
            var receipts = new ArrayList<SourceProof.Receipt>();
            for (int i = 0; i < rows.length(); i++) {
                if (!(rows.opt(i) instanceof JSONObject row)) throw invalid();
                receipts.add(SourceProof.verify(row.toString(), plan.sources.get(i).localIds(), null, null));
            }
            NoteProof.Receipt confirmed = null;
            if (root.has("confirmed")) {
                if (!(root.opt("confirmed") instanceof JSONObject saved)) throw invalid();
                confirmed = new NoteProof.Receipt(ReceiptJson.id(saved.opt("recordId")),
                    ReceiptJson.id(saved.opt("revisionId")));
            }
            var restored = new DeliveryJournal(plan, operations, receipts, confirmed);
            // Require the exact closed checkpoint format, including stored local slot order.
            if (!restored.encode().equals(json)) throw invalid();
            return restored;
        } catch (IOException malformed) {
            throw new IOException("DAMAGED_REPLAY");
        }
    }

    @Override public String toString() { return "DeliveryJournal[redacted]"; }
}
