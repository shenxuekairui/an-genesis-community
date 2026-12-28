package org.angenesis.eln.drafts;

import java.io.IOException;
import java.util.UUID;
import org.angenesis.eln.session.DeviceChannel;
import org.json.JSONObject;

/** K3 records may originate on another device. This read never grants editing rights. */
final class CatalogHistory {
    private CatalogHistory() {}

    // The bridge always returns all contiguous revisions. version is the
    // required lower bound, never a client-selected index into an unchecked array.
    record Request(String generation, String recordId, int version) {
        @Override public String toString() { return "CatalogHistory.Request[redacted]"; }
    }

    static Request request(JSONObject input) throws IOException {
        if (input.length() != 3) throw new IOException("INVALID_INPUT");
        String generation = ReceiptJson.id(input.opt("generation"));
        String recordId = ReceiptJson.id(input.opt("recordId"));
        // A direct lookup requires a complete history starting at v1. Only
        // the UI selects its final revision, after checking the whole response.
        if (Boolean.TRUE.equals(input.opt("latest"))) return new Request(generation, recordId, 1);
        var number = input.opt("version");
        if (!(number instanceof Long || number instanceof Integer)) throw new IOException("INVALID_INPUT");
        long version = ((Number) number).longValue();
        if (version < 1 || version > Integer.MAX_VALUE) throw new IOException("INVALID_INPUT");
        return new Request(generation, recordId, (int) version);
    }

    static JSONObject checked(String body, String recordId, int version) throws IOException {
        var history = ReceiptJson.parse(body);
        ConfirmedHistory.validate(history, ReceiptJson.id(recordId), false);
        if (version < 1 || version > history.optJSONArray("items").length()) throw new IOException("RECORD_UNAVAILABLE");
        return history;
    }

    static JSONObject read(DeviceChannel channel, String recordId, int version) throws IOException {
        var id = UUID.fromString(ReceiptJson.id(recordId));
        if (version < 1) throw new IOException("INVALID_INPUT");
        CatalogSearch.requireSuccess(channel.preflight());
        var reply = channel.recordHistory(id);
        if (reply.status() == 404) throw new IOException("RECORD_UNAVAILABLE");
        CatalogSearch.requireSuccess(reply);
        return checked(reply.body(), recordId, version);
    }
}
