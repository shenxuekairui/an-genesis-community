package org.angenesis.eln.drafts;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Preflight the entire K2/K3 plan before pinning a send intent or touching the network. */
final class DeliveryPlan {
    private static final int COMMAND_BYTES = 64 * 1024;
    private static final long SAFE = 9_007_199_254_740_991L;

    record Source(String request, List<String> localIds) {
        Source {
            localIds = Collections.unmodifiableList(new ArrayList<>(localIds));
        }
        @Override public String toString() { return "Source[redacted]"; }
    }

    final DraftCodec.Input draft;
    final List<Source> sources;

    private DeliveryPlan(DraftCodec.Input draft, List<Source> sources) {
        this.draft = draft;
        this.sources = Collections.unmodifiableList(sources);
    }

    private static String bounded(String json) throws IOException {
        if (json == null || json.length() > COMMAND_BYTES ||
            json.getBytes(StandardCharsets.UTF_8).length > COMMAND_BYTES) throw new IOException("COMMAND_TOO_LARGE");
        return json;
    }

    static DeliveryPlan prepare(DraftCodec.Input draft, long prompt, long maximum, boolean consent)
            throws IOException {
        if (prompt < 0 || prompt > SAFE || maximum <= 0 || maximum > SAFE) throw new IOException("INVALID_SESSION");
        boolean needsConsent = false;
        var ids = new ArrayList<String>();
        for (var file : draft.files()) {
            if (file.bytes() > maximum) throw new IOException("FILE_TOO_LARGE");
            if (file.bytes() > prompt) needsConsent = true;
            ids.add(file.localFileId());
        }
        if (needsConsent && !consent) throw new IOException("CONSENT_REQUIRED");
        var sources = new ArrayList<Source>();
        try {
            // Local canonical JSON can span many K2 requests. Bound each command,
            // not the total size of all external locations in the draft.
            var raw = new JSONObject(draft.json());
            if (!draft.equals(DraftCodec.decode(raw))) throw new IOException("DAMAGED_DRAFT");
            if (!DraftCodec.blank(draft.text())) {
                var text = new JSONObject().put("kind", "text").put("text", draft.text());
                sources.add(new Source(bounded(text.toString()), Collections.emptyList()));
            }
            if (!ids.isEmpty()) {
                var files = new JSONObject().put("kind", "managed").put("files", raw.getJSONArray("files"));
                sources.add(new Source(bounded(files.toString()), ids));
            }
            JSONArray locations = raw.getJSONArray("external");
            for (int i = 0; i < locations.length(); i++) {
                sources.add(new Source(bounded(locations.getJSONObject(i).toString()), Collections.emptyList()));
            }
        } catch (JSONException invalid) {
            throw new IOException("DAMAGED_DRAFT");
        }
        // Every actual source ID occupies exactly 36 ASCII bytes. Preflight the pinned note as
        // well, so an oversized note cannot strand already-created sources on the server.
        var placeholders = new ArrayList<String>();
        for (int i = 0; i < sources.size(); i++) {
            placeholders.add(new UUID(0x4000L, Long.MIN_VALUE + i).toString());
        }
        bounded(NoteProof.request(draft.text(), placeholders));
        return new DeliveryPlan(draft, sources);
    }
}
