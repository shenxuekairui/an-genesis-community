package org.angenesis.eln.drafts;

import android.content.Context;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.util.concurrent.Executors;
import org.angenesis.eln.session.DeviceChannel;
import org.angenesis.eln.session.DeviceSessionPlugin;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.json.JSONObject;

/** A page can select one saved version. Credentials, targets and original paths stay native. */
@CapacitorPlugin(name = "DeviceDelivery")
public class DeviceDeliveryPlugin extends Plugin {
    private static final SessionFence FENCE = DeviceSessionPlugin.sessionFence();
    private static final java.util.concurrent.ExecutorService WORKER = Executors.newSingleThreadExecutor();

    record Selection(String generation, String draftId, String operationId, long version, boolean consent) {
        @Override public String toString() { return "Selection[redacted]"; }

        static Selection read(JSONObject data) throws IOException {
            Object raw = data.opt("version");
            if (data.length() != 5 || !(raw instanceof Long || raw instanceof Integer) ||
                !(data.opt("consent") instanceof Boolean consent)) throw new IOException("INVALID_INPUT");
            long version = ((Number) raw).longValue();
            if (version < 1 || version > 9_007_199_254_740_991L) throw new IOException("INVALID_INPUT");
            return new Selection(ReceiptJson.id(data.opt("generation")), ReceiptJson.id(data.opt("draftId")),
                ReceiptJson.id(data.opt("operationId")), version, consent);
        }
    }

    private static final java.util.concurrent.ExecutorService READER = Executors.newSingleThreadExecutor();

    @PluginMethod public void outstanding(PluginCall call) {
        Context app = getContext().getApplicationContext();
        READER.execute(() -> {
            try {
                var data = call.getData();
                if (data.length() != 2) throw new IOException("INVALID_INPUT");
                var lease = DeviceDraftsPlugin.require(FENCE, ReceiptJson.id(data.opt("generation")));
                String draftId = ReceiptJson.id(data.opt("draftId"));
                String key = DeviceDraftsPlugin.store(app, lease).outbox().outstanding(draftId);
                synchronized (FENCE) {
                    FENCE.check(lease, System.currentTimeMillis());
                    call.resolve(new JSObject().put("draftId", draftId)
                        .put("operationId", key == null ? JSONObject.NULL : key));
                }
            } catch (Exception failure) {
                String code = failure.getMessage();
                call.reject("STALE_SESSION".equals(code) || "SESSION_EXPIRED".equals(code) ? code : "HISTORY_UNAVAILABLE");
            }
        });
    }

    @PluginMethod public void history(PluginCall call) {
        Context app = getContext().getApplicationContext();
        READER.execute(() -> {
            try {
                var data = call.getData();
                if (data.length() != 2 || !data.has("before")) throw new IOException("INVALID_INPUT");
                var lease = DeviceDraftsPlugin.require(FENCE, ReceiptJson.id(data.opt("generation")));
                String before = data.isNull("before") ? null : ReceiptJson.id(data.opt("before"));
                var page = DeviceDraftsPlugin.store(app, lease).outbox().history(before);
                var items = new JSONArray();
                for (var item : page.items()) {
                    items.put(new JSONObject().put("draftId", item.draftId()).put("operationId", item.operationId())
                        .put("version", item.version()).put("state", item.state()).put("notBefore", item.notBefore())
                        .put("recordId", item.recordId() == null ? JSONObject.NULL : item.recordId()));
                }
                synchronized (FENCE) {
                    FENCE.check(lease, System.currentTimeMillis());
                    call.resolve(new JSObject().put("items", items).put("next", page.next() == null ? JSONObject.NULL : page.next()));
                }
            } catch (Exception failure) {
                String code = failure.getMessage();
                call.reject("STALE_SESSION".equals(code) || "SESSION_EXPIRED".equals(code) ? code : "HISTORY_UNAVAILABLE");
            }
        });
    }

    private static final java.util.concurrent.ExecutorService CLOUD_READER = Executors.newSingleThreadExecutor();

    // Offline unlock permits local reads and previously authorized queue work,
    // but no interactive cloud operation, even if connectivity has returned.
    private static SessionFence.Lease requireOnline(String generation) throws IOException {
        var lease = DeviceDraftsPlugin.require(FENCE, generation);
        if (!DeliveryWorker.accepts(lease, false)) throw new IOException("STALE_SESSION");
        return lease;
    }

    @PluginMethod public void searchCatalog(PluginCall call) {
        Context app = getContext().getApplicationContext();
        CLOUD_READER.execute(() -> {
            try {
                var data = call.getData();
                String body = CatalogSearch.body(data);
                var lease = requireOnline(ReceiptJson.id(data.opt("generation")));
                var channel = DeviceChannel.open(app, lease);
                CatalogSearch.requireSuccess(channel.preflight());
                var reply = channel.search(body);
                CatalogSearch.requireSuccess(reply);
                var result = JSObject.fromJSONObject(ReceiptJson.parse(reply.body()));
                synchronized (FENCE) {
                    FENCE.check(lease, System.currentTimeMillis());
                    call.resolve(result);
                }
            } catch (Exception failure) {
                String code = failure.getMessage();
                if ("REVOCATION_PENDING".equals(code) || "INVALID_SESSION".equals(code) ||
                    "SESSION_MISMATCH".equals(code) || "POLICY_CHANGED".equals(code)) code = "SESSION_EXPIRED";
                call.reject("STALE_SESSION".equals(code) || "SESSION_EXPIRED".equals(code)
                    ? code : "SEARCH_UNAVAILABLE");
            }
        });
    }

    @PluginMethod public void catalogHistory(PluginCall call) {
        Context app = getContext().getApplicationContext();
        CLOUD_READER.execute(() -> {
            try {
                var request = CatalogHistory.request(call.getData());
                var lease = requireOnline(request.generation());
                var result = JSObject.fromJSONObject(CatalogHistory.read(DeviceChannel.open(app, lease),
                    request.recordId(), request.version()));
                synchronized (FENCE) {
                    FENCE.check(lease, System.currentTimeMillis());
                    call.resolve(result);
                }
            } catch (Exception failure) {
                rejectHistory(call, failure);
            }
        });
    }

    private static void rejectHistory(PluginCall call, Exception failure) {
        String code = failure.getMessage();
        if ("REVOCATION_PENDING".equals(code) || "INVALID_SESSION".equals(code) ||
            "SESSION_MISMATCH".equals(code) || "POLICY_CHANGED".equals(code)) code = "SESSION_EXPIRED";
        call.reject("STALE_SESSION".equals(code) || "SESSION_EXPIRED".equals(code) ||
            "RECORD_UNAVAILABLE".equals(code) ? code : "HISTORY_UNAVAILABLE");
    }

    @PluginMethod public void confirmedHistory(PluginCall call) {
        Context app = getContext().getApplicationContext();
        CLOUD_READER.execute(() -> {
            try {
                var data = call.getData();
                if (data.length() != 2) throw new IOException("INVALID_INPUT");
                var lease = requireOnline(ReceiptJson.id(data.opt("generation")));
                var key = ReceiptJson.id(data.opt("operationId"));
                var queue = DeviceDraftsPlugin.store(app, lease).outbox();
                var result = JSObject.fromJSONObject(ConfirmedHistory.read(queue, key, DeviceChannel.open(app, lease)));
                synchronized (FENCE) {
                    FENCE.check(lease, System.currentTimeMillis());
                    call.resolve(result);
                }
            } catch (Exception failure) {
                rejectHistory(call, failure);
            }
        });
    }

    @PluginMethod public void currentBodyEdit(PluginCall call) { edit(call, false); }

    @PluginMethod public void sendBodyEdit(PluginCall call) { edit(call, true); }

    private void edit(PluginCall call, boolean send) {
        Context app = getContext().getApplicationContext();
        (send ? CLOUD_READER : READER).execute(() -> {
            try {
                var data = call.getData();
                if (data.length() != (send ? 5 : 2)) throw new IOException("INVALID_INPUT");
                String generation = ReceiptJson.id(data.opt("generation"));
                var lease = send ? requireOnline(generation) : DeviceDraftsPlugin.require(FENCE, generation);
                var operation = ReceiptJson.id(data.opt("operationId"));
                var store = DeviceDraftsPlugin.store(app, lease);
                var receipt = store.outbox().confirmedJournal(operation).confirmed();
                var result = new JSObject().put("operationId", operation).put("recordId", receipt.recordId());
                if (send) {
                    var raw = data.opt("baseVersion");
                    if (!(raw instanceof Long || raw instanceof Integer) || !(data.opt("body") instanceof String body))
                        throw new IOException("INVALID_INPUT");
                    long version = ((Number) raw).longValue();
                    if (version < 1 || version >= Integer.MAX_VALUE) throw new IOException("INVALID_INPUT");
                    var ack = BodySender.send(store, operation, (int) version,
                        ReceiptJson.id(data.opt("baseRevisionId")), body, DeviceChannel.open(app, lease));
                    if (!receipt.recordId().equals(ack.recordId())) throw new IOException("EDIT_UNAVAILABLE");
                    result.put("version", version + 1).put("revisionId", ack.revisionId());
                } else {
                    var change = BodySender.current(store, operation);
                    result.put("change", change == null ? JSONObject.NULL : new JSONObject()
                        .put("baseVersion", change.baseVersion()).put("baseRevisionId", change.baseRevisionId())
                        .put("body", change.body()).put("state", change.state()));
                }
                synchronized (FENCE) {
                    FENCE.check(lease, System.currentTimeMillis());
                    call.resolve(result);
                }
            } catch (Exception failure) {
                String code = failure.getMessage();
                if ("REVOCATION_PENDING".equals(code) || "INVALID_SESSION".equals(code) ||
                    "SESSION_MISMATCH".equals(code) || "POLICY_CHANGED".equals(code)) code = "SESSION_EXPIRED";
                call.reject(code != null && code.matches("STALE_SESSION|SESSION_EXPIRED|VERSION_CONFLICT|" +
                    "COMMAND_TOO_LARGE|EDIT_PENDING|STORAGE_FULL") ? code : "EDIT_UNAVAILABLE");
            }
        });
    }

    @PluginMethod public void deliver(PluginCall call) { select(call, false); }

    @PluginMethod public void enqueue(PluginCall call) { select(call, true); }

    private void select(PluginCall call, boolean enqueueOnly) {
        Context app = getContext().getApplicationContext();
        WORKER.execute(() -> {
            try {
                var selected = Selection.read(call.getData());
                var lease = DeviceDraftsPlugin.require(FENCE, selected.generation());
                if (!DeliveryWorker.accepts(lease, enqueueOnly)) throw new IOException("STALE_SESSION");
                var store = DeviceDraftsPlugin.store(app, lease);
                String key = selected.operationId();
                var receipt = store.outbox().pin(key, selected.consent(), selected.draftId(), selected.version());
                if (enqueueOnly) {
                    if (receipt != null) throw new IOException("ALREADY_CONFIRMED");
                    if (!store.outbox().automatic(key)) throw new IOException("MANUAL_REQUIRED");
                    DeliveryWorker.schedule(app, lease, key, false);
                    synchronized (FENCE) {
                        FENCE.check(lease, System.currentTimeMillis());
                        call.resolve(new JSObject().put("draftId", selected.draftId()).put("operationId", key)
                            .put("version", selected.version()).put("state", "queued"));
                    }
                    return;
                }
                if (receipt == null) {
                    DeliveryWorker.schedule(app, lease, key, true);
                    var remote = DeviceChannel.open(app, lease);
                    receipt = new DeliverySender(store, remote).send(key, true);
                    if (receipt == null) throw new IOException("DELIVERY_BUSY");
                }
                synchronized (FENCE) {
                    FENCE.check(lease, System.currentTimeMillis());
                    call.resolve(new JSObject().put("draftId", selected.draftId()).put("operationId", key)
                        .put("version", selected.version()).put("recordId", receipt.recordId())
                        .put("revisionId", receipt.revisionId()));
                }
            } catch (IOException failure) {
                String code = failure.getMessage();
                if ("REVOCATION_PENDING".equals(code) || "INVALID_SESSION".equals(code) ||
                    "SESSION_MISMATCH".equals(code)) code = "SESSION_EXPIRED";
                call.reject(code != null && code.matches("STALE_SESSION|SESSION_EXPIRED|POLICY_CHANGED|DRAFT_PENDING|" +
                    "VERSION_CONFLICT|FILE_TOO_LARGE|CONSENT_REQUIRED|MISSING_ORIGINAL|COMMAND_TOO_LARGE|ALREADY_CONFIRMED|MANUAL_REQUIRED|DELIVERY_BUSY")
                    ? code : "DELIVERY_UNCONFIRMED");
            } catch (Exception failure) {
                call.reject("DELIVERY_UNCONFIRMED");
            }
        });
    }
}
