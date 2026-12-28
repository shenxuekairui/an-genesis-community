package org.angenesis.eln.drafts;

import android.content.Context;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.angenesis.eln.session.DeviceChannel;
import org.angenesis.eln.session.DeviceSessionPlugin;
import org.angenesis.eln.session.PhotoAiRequest;
import org.angenesis.eln.session.SessionFence;

/** One explicit request, without outbox scheduling, automatic submission or retry. */
@CapacitorPlugin(name = "DevicePhotoAi")
public class DevicePhotoAiPlugin extends Plugin {
    private static final SessionFence FENCE = DeviceSessionPlugin.sessionFence();
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();

    private static void online(SessionFence.Lease lease) throws IOException {
        FENCE.check(lease, System.currentTimeMillis());
        if (!DeliveryWorker.accepts(lease, false)) throw new IOException("STALE_SESSION");
    }

    private static InputStream open(Context app, SessionFence.Lease lease, PhotoAiRequest.Original file)
            throws IOException {
        if (file == null) return null;
        if (file.bytes() > lease.maxFileBytes()) throw new IOException("FILE_TOO_LARGE");
        return DeviceDraftsPlugin.store(app, lease).openOriginal(file.localFileId(),
            new OriginalFiles.Digest(file.bytes(), file.sha256()));
    }

    @PluginMethod public void request(PluginCall call) {
        Context app = getContext().getApplicationContext();
        WORKER.execute(() -> {
            try {
                var request = PhotoAiRequest.read(call.getData());
                var lease = DeviceDraftsPlugin.require(FENCE, request.generation);
                online(lease);
                var channel = DeviceChannel.open(app, lease);
                var preflight = channel.preflight();
                online(lease);
                if (preflight.status() != 200) throw new IOException("PREFLIGHT_FAILED");
                var result = new JSObject();
                try (InputStream original = open(app, lease, request.file)) {
                    online(lease);
                    var reply = channel.photo(request, original);
                    result.put("status", reply.status());
                    result.put("body", reply.body());
                }
                synchronized (FENCE) {
                    online(lease);
                    call.resolve(result);
                }
            } catch (Exception failure) {
                String code = failure.getMessage();
                if ("POLICY_CHANGED".equals(code)) code = "SESSION_EXPIRED";
                call.reject(code != null && code.matches("INVALID_INPUT|SESSION_EXPIRED|STALE_SESSION|" +
                    "MISSING_ORIGINAL|FILE_TOO_LARGE|PREFLIGHT_FAILED") ? code : "PHOTO_AI_UNAVAILABLE");
            }
        });
    }
}
