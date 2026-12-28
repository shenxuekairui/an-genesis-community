package org.angenesis.eln.host;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.os.Handler;
import android.os.Looper;
import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.lifecycle.DefaultLifecycleObserver;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import java.io.IOException;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import org.angenesis.eln.drafts.DeviceDraftsPlugin;
import org.angenesis.eln.intake.IntakeSink;
import org.angenesis.eln.picker.*;
import org.angenesis.eln.session.DeviceSessionPlugin;
import org.angenesis.eln.session.SessionFence;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "DeviceCapture", permissions = {
    @Permission(alias = "camera", strings = {Manifest.permission.CAMERA})
})
public final class DeviceCapturePlugin extends Plugin {
    private static final SessionFence FENCE = DeviceSessionPlugin.sessionFence();
    private final java.util.concurrent.ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicBoolean destroyed = new AtomicBoolean();
    // Only the activity thread changes the current operation. Native callbacks
    // must agree with both its original call and its original login generation.
    private final CaptureFlight<PluginCall> flight = new CaptureFlight<>();
    private CameraHost camera;
    private ActivityResultLauncher<?> launcher;
    private volatile long page;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable checkSession = new Runnable() {
        @Override public void run() {
            if (camera != null && current(flight.active())) main.postDelayed(this, 1000);
        }
    };

    private static SessionFence.Lease authorize(PluginCall call) throws IOException {
        var lease = FENCE.current(System.currentTimeMillis());
        if (!lease.generation().toString().equals(call.getString("generation"))) throw new IOException("STALE_SESSION");
        return lease;
    }

    private boolean current(PluginCall call) {
        if (!flight.owns(call) || destroyed.get()) return false;
        try { authorize(call); return true; }
        catch (IOException error) { fail(call, "STALE_SESSION"); return false; }
    }

    private void unregister() {
        if (launcher != null) launcher.unregister();
        launcher = null;
    }

    private boolean retire(PluginCall call) {
        if (!flight.end(call)) return false;
        main.removeCallbacks(checkSession);
        unregister();
        var host = camera;
        camera = null;
        if (host != null) host.close();
        return true;
    }

    private void fail(PluginCall call, String code) {
        if (!retire(call)) return;
        reject(call, code);
    }

    // Even a cancellation or a camera teardown can be the first signal
    // delivered after revocation. Never downgrade it to a retryable failure.
    private void reject(PluginCall call, String code) {
        synchronized (FENCE) {
            try { authorize(call); }
            catch (IOException stale) { code = "STALE_SESSION"; }
            call.reject(code);
        }
    }

    // Capacitor Bridge.reset() clears calls and invokes this no-argument hook
    // on page navigation. Do not target a callback ID in the replacement page.
    @Override public void removeAllListeners() {
        super.removeAllListeners();
        page++;
        retire(flight.active());
    }

    @PluginMethod public void cancel(PluginCall call) {
        long origin = page;
        getActivity().runOnUiThread(() -> {
            if (origin != page || destroyed.get()) return;
            boolean matched = flight.matches(call.getString("generation"), call.getString("requestId"));
            if (matched) fail(flight.active(), "CANCELLED");
            synchronized (FENCE) {
                try { authorize(call); }
                catch (IOException revoked) { call.reject("STALE_SESSION"); return; }
                call.resolve(new JSObject().put("cancelled", matched));
            }
        });
    }

    private void complete(PluginCall call, List<IntakeSink.Receipt> files, int skipped) {
        if (!current(call)) return;
        if (files.isEmpty()) { fail(call, "CAPTURE_FAILED"); return; }
        try {
            var items = new JSONArray();
            for (var file : files) {
                items.put(new JSONObject().put("localFileId", file.localFileId()).put("name", file.name())
                    .put("mediaType", file.mediaType()).put("bytes", file.bytes()).put("sha256", file.sha256()));
            }
            synchronized (FENCE) {
                if (!current(call)) return;
                retire(call);
                call.resolve(new JSObject().put("files", items).put("skipped", skipped));
            }
        } catch (org.json.JSONException invalid) { fail(call, "CAPTURE_FAILED"); }
    }

    @PluginMethod public void capture(PluginCall call) {
        long origin = page;
        getActivity().runOnUiThread(() -> {
            if (origin != page || destroyed.get()) return;
            // Evict only an expired previous owner. A stale incoming request
            // must never displace a valid camera, permission prompt or picker.
            if (flight.active() != null) current(flight.active());
            if (!flight.begin(call, call.getString("generation"), call.getString("requestId"))) {
                reject(call, "CAPTURE_BUSY");
                return;
            }
            if (!current(call)) return;
            String kind = call.getString("kind", "");
            try {
                switch (kind) {
                    case "camera-append", "camera-retake" -> {
                        flight.prompt(call);
                        if (getPermissionState("camera") == PermissionState.GRANTED) cameraGranted(call);
                        else {
                            var prompt = getActivity().getActivityResultRegistry().register(
                                "camera-" + UUID.randomUUID(), new ActivityResultContracts.RequestPermission(),
                                granted -> cameraGranted(call));
                            launcher = prompt;
                            prompt.launch(Manifest.permission.CAMERA);
                        }
                    }
                    case "album-pick", "file-import" -> launch(call, kind.equals("album-pick"));
                    default -> fail(call, "INVALID_INPUT");
                }
            } catch (RuntimeException unavailable) { fail(call, "CAPTURE_FAILED"); }
        });
    }

    private void cameraGranted(PluginCall call) {
        if (!flight.permission(call) || !current(call)) return;
        unregister();
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            fail(call, "CAMERA_DENIED");
            return;
        }
        var activity = getActivity();
        worker.execute(() -> {
            try {
                var sink = DeviceDraftsPlugin.intake(activity.getApplicationContext(), call.getString("generation"));
                activity.runOnUiThread(() -> {
                    if (!current(call)) return;
                    try {
                        camera = new CameraHost(activity, sink, call.getString("generation"),
                            "camera-retake".equals(call.getString("kind")),
                            files -> complete(call, files, 0), reason -> fail(call, reason));
                        var host = camera;
                        main.postDelayed(checkSession, 1000);
                        var lifecycle = activity.getLifecycle();
                        if (lifecycle.getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) host.start();
                        else if (lifecycle.getCurrentState() == Lifecycle.State.DESTROYED) host.close();
                        else lifecycle.addObserver(new DefaultLifecycleObserver() {
                            @Override public void onResume(LifecycleOwner owner) {
                                owner.getLifecycle().removeObserver(this);
                                if (current(call) && camera == host) host.start();
                                else host.close();
                            }
                            @Override public void onDestroy(LifecycleOwner owner) {
                                owner.getLifecycle().removeObserver(this);
                                host.close();
                            }
                        });
                    } catch (RuntimeException error) {
                        fail(call, "CAMERA_UNAVAILABLE");
                    }
                });
            } catch (IOException | RuntimeException error) {
                activity.runOnUiThread(() -> { if (current(call)) fail(call, "CAPTURE_FAILED"); });
            }
        });
    }

    private void launch(PluginCall call, boolean album) {
        var activity = getActivity();
        var request = album ? PickerRequest.visualMedia() : PickerRequest.documents();
        var plan = PickerIntents.plan(activity, request);
        flight.pick(call);
        try { launchPicker(call, plan); }
        catch (ActivityNotFoundException unavailable) {
            unregister();
            if (plan.transport() != PickerTransport.PHOTO_PICKER) throw unavailable;
            launchPicker(call, PickerIntents.plan(activity, PickerRequest.visualMediaWithSafFallback(request.maxItems())));
        }
    }

    // Capacitor's shared lastPluginCallId cannot distinguish a late result
    // from a new launch. Give each external request its own AndroidX key.
    private void launchPicker(PluginCall call, PickerLaunchSpec plan) {
        var activity = getActivity();
        var picker = activity.getActivityResultRegistry().register("picker-" + UUID.randomUUID(),
            new ActivityResultContracts.StartActivityForResult(), result -> picked(call, plan.transport(), result));
        launcher = picker;
        picker.launch(PickerIntents.createIntent(activity, plan));
    }

    private void picked(PluginCall call, PickerTransport transport, ActivityResult result) {
        if (!flight.picked(call) || !current(call)) return;
        unregister();
        var activity = getActivity();
        try {
            var selection = PickerIntents.parseActivityResult(transport, result.getResultCode(), result.getData());
            if (selection.cancelled()) { fail(call, "CANCELLED"); return; }
            worker.execute(() -> {
                try {
                    if (!flight.owns(call)) return;
                    var lease = authorize(call);
                    var sink = DeviceDraftsPlugin.intake(activity.getApplicationContext(), lease.generation().toString());
                    var config = PickerImportConfig.withLimits(Math.min(lease.promptBytes(), lease.maxFileBytes()),
                        lease.maxFileBytes());
                    var batch = ContentResolverUriSourceResolver.importUris(activity.getContentResolver(),
                        selection.uris(), sink, config, () -> destroyed.get() ||
                            flight.cancelled(call, FENCE, lease, System.currentTimeMillis()));
                    activity.runOnUiThread(() -> {
                        if (!current(call)) return;
                        if (batch.committedCount() == 0) {
                            for (var item : batch.items()) {
                                if (item.errorCode() == PickerErrorCode.STORAGE_FULL ||
                                        item.errorCode() == PickerErrorCode.FILE_TOO_LARGE) {
                                    fail(call, item.errorCode().name());
                                    return;
                                }
                            }
                            fail(call, "PICKER_FAILED");
                            return;
                        }
                        complete(call, batch.committedReceipts(), batch.failedCount() + batch.cancelledCount());
                    });
                } catch (IOException | RuntimeException error) {
                    activity.runOnUiThread(() -> { if (current(call)) fail(call, "PICKER_FAILED"); });
                }
            });
        } catch (RuntimeException error) { fail(call, "PICKER_FAILED"); }
    }

    @Override protected void handleOnDestroy() {
        destroyed.set(true);
        retire(flight.active());
        worker.shutdownNow();
        super.handleOnDestroy();
    }
}
