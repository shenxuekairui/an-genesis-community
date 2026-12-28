package org.angenesis.eln.drafts;

import android.content.Context;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.angenesis.eln.intake.IntakeSink;
import org.angenesis.eln.session.DeviceSessionPlugin;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "DeviceDrafts")
public class DeviceDraftsPlugin extends Plugin {
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private static final SessionFence FENCE = DeviceSessionPlugin.sessionFence();
    private static DraftDatabase database;

    private static synchronized DraftDatabase database(Context app) {
        if (database == null) database = DraftDatabase.open(app);
        return database;
    }

    static DraftStore store(Context app, SessionFence.Lease lease) throws IOException {
        return new DraftStore(database(app), app.getNoBackupFilesDir(), FENCE, lease, OriginalFiles::new, p -> {});
    }

    DraftStore currentStore(Context app, SessionFence.Lease lease) throws IOException {
        return store(app, lease);
    }

    static SessionFence.Lease require(SessionFence fence, String generation) throws IOException {
        var lease = fence.current(System.currentTimeMillis());
        if (!lease.generation().toString().equals(generation)) throw new IOException("STALE_SESSION");
        return lease;
    }

    // Native-only. A caller retains this sink across picker and camera callbacks.
    public static IntakeSink intake(Context app, String generation) throws IOException {
        return store(app, require(FENCE, generation)).intake();
    }

    // Native-only, worker threads. A WebView response owns and closes the returned stream.
    public static InputStream openOriginal(Context app, String generation, String localFileId) throws IOException {
        var lease = require(FENCE, generation);
        try {
            return store(app, lease).openOriginal(localFileId);
        } catch (IOException | RuntimeException unavailable) {
            FENCE.check(lease, System.currentTimeMillis());
            throw new IOException("MISSING_ORIGINAL");
        }
    }

    @PluginMethod public void bind(PluginCall call) {
        synchronized (FENCE) {
            try {
                var lease = FENCE.current(System.currentTimeMillis());
                var partition = lease.partition();
                if (!partition.userId().equals(call.getString("userId")) ||
                    !partition.spaceId().equals(call.getString("spaceId"))) {
                    throw new IOException("STALE_SESSION");
                }
                call.resolve(new JSObject().put("generation", lease.generation().toString()));
            } catch (IOException unavailable) {
                call.reject("STALE_SESSION");
            }
        }
    }

    private interface Action { JSObject run(DraftStore store) throws Exception; }

    private void submit(PluginCall call, Action action) {
        Context app = getContext().getApplicationContext();
        WORKER.execute(() -> {
            try {
                var lease = require(FENCE, call.getString("generation"));
                var result = action.run(currentStore(app, lease));
                synchronized (FENCE) {
                    FENCE.check(lease, System.currentTimeMillis());
                    call.resolve(result);
                }
            } catch (IOException failure) {
                String code = failure.getMessage();
                call.reject(code != null && code.matches(
                    "SESSION_EXPIRED|STALE_SESSION|INVALID_DRAFT|INVALID_SLOT|VERSION_CONFLICT|" +
                    "STORAGE_FULL|MISSING_ORIGINAL|DAMAGED_DRAFT") ? code : "STORAGE_UNAVAILABLE");
            } catch (Exception failure) {
                call.reject("STORAGE_UNAVAILABLE");
            }
        });
    }

    @PluginMethod public void save(PluginCall call) {
        submit(call, store -> {
            var saved = store.save(call.getObject("input"));
            var result = new JSObject();
            result.put("draftId", saved.input().getString("draftId"));
            result.put("version", saved.version());
            result.put("operationId", saved.operationId());
            return result;
        });
    }

    @PluginMethod public void ids(PluginCall call) {
        submit(call, store -> new JSObject().put("ids", new JSONArray(store.ids())));
    }

    private static JSObject revisions(List<DraftStore.Revision> source) throws Exception {
        var items = new JSONArray();
        for (var row : source) {
            items.put(new JSONObject().put("operationId", row.operationId()).put("version", row.version())
                .put("input", row.input()).put("missing", new JSONArray(row.missing())));
        }
        return new JSObject().put("revisions", items);
    }

    @PluginMethod public void history(PluginCall call) {
        submit(call, store -> revisions(store.history(call.getString("draftId"))));
    }

    @PluginMethod public void pending(PluginCall call) {
        submit(call, store -> revisions(store.pending()));
    }

    @PluginMethod public void recover(PluginCall call) {
        submit(call, store -> {
            var items = new JSONArray();
            for (var row : store.recover()) {
                var json = new JSONObject().put("batch", row.batch()).put("position", row.position())
                    .put("localFileId", row.localFileId()).put("name", row.name())
                    .put("mediaType", row.mediaType()).put("state", row.state());
                var file = row.receipt();
                if (file != null) {
                    json.put("receipt", new JSONObject().put("localFileId", file.localFileId())
                        .put("name", file.name()).put("mediaType", file.mediaType())
                        .put("bytes", file.bytes()).put("sha256", file.sha256()));
                }
                items.put(json);
            }
            return new JSObject().put("items", items);
        });
    }
}
