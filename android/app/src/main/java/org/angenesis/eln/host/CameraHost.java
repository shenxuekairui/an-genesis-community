package org.angenesis.eln.host;

import android.graphics.Color;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.OrientationEventListener;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.activity.ComponentDialog;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.camera.view.PreviewView;
import androidx.core.content.ContextCompat;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.lifecycle.DefaultLifecycleObserver;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;
import androidx.lifecycle.Observer;

import org.angenesis.eln.camera.CameraCaptureConfig;
import org.angenesis.eln.camera.CameraErrorCode;
import org.angenesis.eln.camera.CameraErrorMapper;
import org.angenesis.eln.camera.CameraFallbackAction;
import org.angenesis.eln.camera.CameraPermissionBridge;
import org.angenesis.eln.camera.CameraPermissionState;
import org.angenesis.eln.camera.CameraRotationMapper;
import org.angenesis.eln.camera.CameraSessionController;
import org.angenesis.eln.camera.CameraSessionCoordinator;
import org.angenesis.eln.camera.CameraSessionListener;
import org.angenesis.eln.camera.CameraSessionPhase;
import org.angenesis.eln.camera.CameraSessionSummary;
import org.angenesis.eln.camera.CameraShotResult;
import org.angenesis.eln.camera.CameraXCaptureBackend;
import org.angenesis.eln.intake.IntakeSink;

import java.util.List;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** One foreground camera request. The plugin owns permission and the generation-bound sink. */
public final class CameraHost implements AutoCloseable, DefaultLifecycleObserver {
    // Allow late CameraX completion and N06 slot teardown even after a dialog is dismissed.
    private static final ThreadPoolExecutor IO = new ThreadPoolExecutor(
            0, 1, 20, TimeUnit.SECONDS, new LinkedBlockingQueue<>());
    private final AppCompatActivity activity;
    private final IntakeSink sink;
    private final String generation;
    private final CameraBatch batch;
    private final boolean single;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Observer<PreviewView.StreamState> streamObserver = this::streamChanged;
    private final Runnable previewTimeout = this::unavailable;
    private ComponentDialog dialog;
    private PreviewView preview;
    private TextView status;
    private Button cancel, shoot, retake, finish;
    private CameraSessionController controller;
    private CameraSessionCoordinator session;
    private OrientationEventListener orientation;
    private CameraReview review;
    private boolean streaming, resumed, previewPaused;
    private String message;

    public CameraHost(AppCompatActivity activity, IntakeSink sink, String generation, boolean single,
                      Consumer<List<IntakeSink.Receipt>> done, Consumer<String> fail) {
        this.activity = activity;
        this.sink = sink;
        this.generation = generation;
        this.single = single;
        batch = new CameraBatch(single, receipts -> {
            release();
            done.accept(receipts);
        }, reason -> {
            release();
            fail.accept(reason);
        });
    }

    public void start() {
        if (Looper.myLooper() != Looper.getMainLooper()) { main.post(this::start); return; }
        if (batch.closed() || dialog != null) return;
        if (activity.isFinishing() || activity.isDestroyed() ||
                !activity.getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) {
            close();
            return;
        }
        try {
            var permission = CameraPermissionBridge.evaluate(activity, true);
            if (permission != CameraPermissionState.GRANTED) {
                batch.reject("CAMERA_DENIED");
                return;
            }
            showPreview();
            var config = CameraCaptureConfig.defaults();
            var backend = new CameraXCaptureBackend(activity, activity, preview.getSurfaceProvider(), config, IO);
            int rotation = preview.getDisplay() == null ? 0
                    : CameraRotationMapper.surfaceRotationToDegrees(preview.getDisplay().getRotation());
            controller = new CameraSessionController(sink, backend, config, permission, rotation,
                    IO, ContextCompat.getMainExecutor(activity), events);
            session = new CameraSessionCoordinator(activity, activity, controller);
            orientation = new OrientationEventListener(activity) {
                @Override public void onOrientationChanged(int degrees) {
                    if (resumed && !batch.closed()) session.onOrientationSensorChanged(degrees);
                }
            };
            session.start();
            activity.getLifecycle().addObserver(this);
            preview.getPreviewStreamState().observe(activity, streamObserver);
        } catch (RuntimeException unavailable) {
            batch.reject("CAMERA_UNAVAILABLE");
        }
    }

    static void applyInsets(LinearLayout column) {
        ViewCompat.setOnApplyWindowInsetsListener(column, (v, insets) -> {
            var safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            v.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return insets;
        });
    }

    private void showPreview() {
        dialog = new ComponentDialog(activity, android.R.style.Theme_Material_NoActionBar_Fullscreen);
        dialog.getOnBackPressedDispatcher().addCallback(new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                if (batch.closed() || !resumed) return;
                batch.back(session.snapshot());
                if (!batch.replacing()) message = null;
                render();
            }
        });
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE |
                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        dialog.setCanceledOnTouchOutside(false);
        dialog.setOnDismissListener(ignored -> close());

        var column = new LinearLayout(activity);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setBackgroundColor(Color.BLACK);
        applyInsets(column);
        preview = new PreviewView(activity);
        preview.setImplementationMode(PreviewView.ImplementationMode.COMPATIBLE);
        preview.setScaleType(PreviewView.ScaleType.FIT_CENTER);
        preview.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (session != null && !batch.closed() && v.getDisplay() != null && !orientation.canDetectOrientation()) {
                session.onSurfaceRotationChanged(v.getDisplay().getRotation());
            }
        });
        column.addView(preview, new LinearLayout.LayoutParams(MATCH_PARENT, 0, 1));
        var info = new LinearLayout(activity);
        info.setGravity(Gravity.CENTER_VERTICAL);
        review = new CameraReview(activity, generation, info,
                () -> !batch.closed() && resumed && dialog.isShowing()
                        && !activity.isFinishing() && !activity.isDestroyed(),
                this::prepareRetake, this::finishBatch, this::close);
        status = new TextView(activity);
        status.setTextColor(Color.WHITE);
        status.setTextSize(16);
        status.setGravity(Gravity.CENTER);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        info.addView(status, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        column.addView(info, MATCH_PARENT, WRAP_CONTENT);

        var controls = new LinearLayout(activity);
        controls.setGravity(Gravity.CENTER);
        controls.setBackgroundColor(Color.rgb(12, 56, 59));
        cancel = button(controls, "取消", this::close);
        retake = button(controls, "重拍", () -> {
            if (!batch.replacing()) prepareRetake();
            else if (batch.cancelRetake()) {
                message = null;
                render();
            }
        });
        shoot = button(controls, "拍照", this::capture);
        finish = button(controls, "完成", this::finishBatch);
        shoot.setEnabled(false);
        finish.setEnabled(false);
        retake.setEnabled(false);
        retake.setContentDescription("重拍最后一张");
        column.addView(controls, MATCH_PARENT, WRAP_CONTENT);
        dialog.setContentView(column);
        dialog.show();
        dialog.getWindow().setLayout(MATCH_PARENT, MATCH_PARENT);
    }

    static Button button(LinearLayout row, String label, Runnable click) {
        var button = new Button(row.getContext());
        button.setText(label);
        button.setTextSize(16);
        button.setMinHeight(Math.round(56 * row.getResources().getDisplayMetrics().density));
        int padding = Math.round(4 * row.getResources().getDisplayMetrics().density);
        button.setPaddingRelative(padding, button.getPaddingTop(), padding, button.getPaddingBottom());
        button.setOnClickListener(v -> click.run());
        row.addView(button, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        return button;
    }

    private void prepareRetake() {
        if (batch.closed() || !resumed || !batch.prepareRetake(session.snapshot())) return;
        message = null;
        render();
    }

    private void finishBatch() {
        if (!batch.closed() && resumed) batch.finish(controller);
    }

    private void capture() {
        if (batch.closed() || !resumed) return;
        message = null;
        batch.shoot(controller, streaming);
        render();
    }

    private void streamChanged(PreviewView.StreamState stream) {
        if (batch.closed()) return;
        streaming = stream == PreviewView.StreamState.STREAMING;
        if (streaming) previewPaused = false;
        main.removeCallbacks(previewTimeout);
        if (!streaming && resumed) main.postDelayed(previewTimeout, 15000);
        render();
    }

    private void unavailable() {
        if (batch.closed() || !resumed || streaming) return;
        var state = session.snapshot();
        if (state.captureInProgress()) return;
        if (state.committedCount() == 0) batch.reject("CAMERA_UNAVAILABLE");
        else {
            previewPaused = true;
            render();
        }
    }

    private void render() {
        if (batch.closed()) return;
        var state = session.snapshot();
        int count = state.committedCount();
        boolean replacing = batch.replacing();
        if (resumed && count > 0) {
            review.show(state.committedReceipts().get(count - 1).localFileId(),
                    batch.canFinish(state));
        }
        cancel.setVisibility(replacing ? View.GONE : View.VISIBLE);
        cancel.setText(count == 0 ? "取消" : single ? "取消拍照" : "取消整批");
        shoot.setEnabled(batch.canShoot(state, resumed && streaming));
        shoot.setVisibility(!replacing && single && count > 0 ? View.GONE : View.VISIBLE);
        shoot.setText(replacing ? "拍照替换" : "拍照");
        retake.setText(replacing ? "取消重拍" : "重拍");
        retake.setContentDescription(replacing ? "取消重拍" : "重拍最后一张");
        retake.setEnabled(resumed && (replacing ? !batch.savingReplacement() : streaming && batch.canFinish(state)));
        finish.setVisibility(replacing ? View.GONE : View.VISIBLE);
        finish.setEnabled(resumed && batch.canFinish(state));
        String hint = state.captureInProgress() || batch.savingReplacement() ? "正在保存原件…"
                : previewPaused ? (replacing ? "预览暂停，可取消重拍保留原图" : "预览暂停，点完成保留已拍原件")
                : message != null ? message : !streaming ? "正在连接相机…"
                : replacing ? "重新对准后拍照，替换最后一张"
                : count == 0 ? "对准纸面，点拍照"
                : single ? "点完成使用新照片" : "点小图查看，或继续拍照";
        status.setText(count == 0 ? hint : "已拍 " + count + " 张 · " + hint);
    }

    final CameraSessionListener events = new CameraSessionListener() {
        @Override public void onPhaseChanged(CameraSessionPhase phase, CameraPermissionState permission,
                                             CameraFallbackAction fallback) {
            if (phase == CameraSessionPhase.PERMISSION_BLOCKED) batch.reject("CAMERA_DENIED");
            else render();
        }

        @Override public void onShotCompleted(CameraShotResult result, CameraSessionSummary summary) {
            if (batch.closed()) return;
            batch.shotCompleted(result);
            if (!result.committed()) {
                CameraErrorCode code = result.errorCode();
                if (CameraErrorMapper.isSessionFatal(code)) {
                    batch.reject(code.name());
                    return;
                }
                message = switch (code) {
                    case STORAGE_FULL -> "空间不足，本张未保存";
                    case FILE_TOO_LARGE -> "文件过大，本张未保存";
                    case CAMERA_UNAVAILABLE, CAMERA_IN_USE -> "相机不可用，请稍后重试";
                    case CANCELLED, SESSION_PAUSED -> "本次拍照中断，请重试";
                    case SINK_WRITE_FAILED -> "本机保存未完成，请先到工作台找回本机原件";
                    default -> CameraErrorMapper.messageFor(code);
                };
            }
            render();
        }

        @Override public void onSessionEnded(CameraSessionSummary summary) {
            if (summary.phase() == CameraSessionPhase.CANCELLED) batch.reject("CAPTURE_FAILED");
        }
    };

    @Override public void onResume(LifecycleOwner owner) {
        if (batch.closed()) return;
        resumed = true;
        if (session.refreshPermissionState(activity, true).permissionState() != CameraPermissionState.GRANTED) {
            batch.reject("CAMERA_DENIED");
            return;
        }
        if (orientation.canDetectOrientation()) orientation.enable();
        streamChanged(preview.getPreviewStreamState().getValue());
    }

    @Override public void onPause(LifecycleOwner owner) {
        resumed = false;
        review.clear();
        main.removeCallbacks(previewTimeout);
        orientation.disable();
        render();
    }

    @Override public void onDestroy(LifecycleOwner owner) { close(); }

    @Override public void close() {
        if (Looper.myLooper() != Looper.getMainLooper()) { main.post(this::close); return; }
        batch.reject("CANCELLED");
    }

    private void release() {
        if (review != null) review.clear();
        main.removeCallbacks(previewTimeout);
        activity.getLifecycle().removeObserver(this);
        if (orientation != null) orientation.disable();
        if (preview != null) preview.getPreviewStreamState().removeObserver(streamObserver);
        if (session != null) session.cancelSession();
        if (dialog != null) {
            dialog.setOnDismissListener(null);
            if (dialog.isShowing()) {
                try { dialog.dismiss(); }
                catch (IllegalArgumentException detached) { /* The Activity window is already gone. */ }
            }
        }
    }
}
