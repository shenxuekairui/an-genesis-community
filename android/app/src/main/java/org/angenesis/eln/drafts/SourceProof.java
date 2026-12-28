package org.angenesis.eln.drafts;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/** Validate a K2 version-one receipt against an immutable local slot order. */
final class SourceProof {
    private SourceProof() {}

    record Slot(String localFileId, String fileId, boolean verified) {
        @Override public String toString() { return "Slot[redacted]"; }
    }

    record Receipt(String sourceId, List<Slot> files) {
        Receipt {
            files = Collections.unmodifiableList(new ArrayList<>(files));
        }
        @Override public String toString() { return "Receipt[redacted]"; }
    }

    private static IOException invalid() { return new IOException("INVALID_SOURCE_RECEIPT"); }

    /** On PUT, require a transition for the specific slot named by the in-flight request. */
    static Receipt verify(String json, List<String> localIds, Receipt previous, String uploadedLocalId)
            throws IOException {
        if (json == null || localIds == null) throw invalid();
        try {
            var expected = new ArrayList<>(localIds);
            var root = ReceiptJson.parse(json);
            if (root.length() != 3 || !Long.valueOf(1).equals(root.opt("version")) ||
                !(root.opt("files") instanceof JSONArray rows) || rows.length() != expected.size()) throw invalid();
            String sourceId = ReceiptJson.id(root.opt("sourceId"));
            if (previous != null && (!sourceId.equals(previous.sourceId()) ||
                previous.files().size() != expected.size())) throw invalid();

            var slots = new HashMap<String, Slot>();
            var fileIds = new HashSet<String>();
            for (int i = 0; i < rows.length(); i++) {
                if (!(rows.opt(i) instanceof JSONObject row) || row.length() != 3) throw invalid();
                String local = ReceiptJson.id(row.opt("localFileId"));
                String file = ReceiptJson.id(row.opt("fileId"));
                boolean verified = "verified".equals(row.opt("state"));
                if (!verified && !"pending".equals(row.opt("state"))) throw invalid();
                if (!fileIds.add(file) || slots.put(local, new Slot(local, file, verified)) != null) throw invalid();
            }

            // Removing each entry also rejects duplicate IDs in the local draft.
            var ordered = new ArrayList<Slot>(expected.size());
            boolean acknowledged = false;
            for (String local : expected) {
                var slot = slots.remove(local);
                if (slot == null) throw invalid();
                if (previous != null) {
                    var old = previous.files().get(ordered.size());
                    if (old == null || !local.equals(old.localFileId()) || !slot.fileId().equals(old.fileId()) ||
                        (old.verified() && !slot.verified())) throw invalid();
                    if (local.equals(uploadedLocalId)) acknowledged = !old.verified() && slot.verified();
                }
                ordered.add(slot);
            }
            if (uploadedLocalId != null && !acknowledged) throw invalid();
            return new Receipt(sourceId, ordered);
        } catch (IOException malformed) {
            // Neither a parser message nor its cause may disclose identifiers or response data.
            throw invalid();
        }
    }
}
