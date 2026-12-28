package org.angenesis.eln.host;

import android.app.Dialog;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;

import androidx.appcompat.app.AppCompatActivity;

import org.angenesis.eln.session.DeviceSessionPlugin;

import java.io.IOException;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** One small view and one secure inspection window share the same sampled photo. */
final class CameraReview {
    // An older decode must neither block the shutter nor queue the entire burst.
    private static final ThreadPoolExecutor DECODER = new ThreadPoolExecutor(
            0, 1, 20, TimeUnit.SECONDS, new ArrayBlockingQueue<>(1),
            new ThreadPoolExecutor.DiscardOldestPolicy());
    private final AppCompatActivity activity;
    private final String generation;
    private final BooleanSupplier foreground;
    private final Runnable retake, finish, revoke;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ImageButton thumbnail;
    private final Selection selection = new Selection();
    private Dialog detail;
    private ImageView enlarged;

    // Identity matters even if resume requests the same original again.
    static final class Selection {
        record Request(String id) {}
        private volatile Request current;

        Request select(String id) {
            if (id == null) current = null;
            else if (current == null || !id.equals(current.id())) return current = new Request(id);
            return null;
        }

        boolean owns(Request request) { return request != null && current == request; }
    }

    CameraReview(AppCompatActivity activity, String generation, LinearLayout row,
                 BooleanSupplier foreground, Runnable retake, Runnable finish, Runnable revoke) {
        this.activity = activity;
        this.generation = generation;
        this.foreground = foreground;
        this.retake = retake;
        this.finish = finish;
        this.revoke = revoke;
        thumbnail = new ImageButton(activity);
        thumbnail.setScaleType(ImageView.ScaleType.CENTER_CROP);
        thumbnail.setBackgroundColor(Color.WHITE);
        int dp = Math.round(2 * activity.getResources().getDisplayMetrics().density);
        thumbnail.setPadding(dp, dp, dp, dp);
        thumbnail.setVisibility(View.GONE);
        int side = Math.round(64 * activity.getResources().getDisplayMetrics().density);
        var params = new LinearLayout.LayoutParams(side, side);
        params.setMargins(dp * 4, dp * 3, dp * 4, dp * 3);
        row.addView(thumbnail, params);
    }

    void show(String id, boolean idle) {
        thumbnail.setEnabled(idle);
        var request = selection.select(id);
        if (request == null) return;
        clearViews();
        // Keep the viewfinder size stable between consecutive frames.
        thumbnail.setVisibility(View.INVISIBLE);
        var app = activity.getApplicationContext();
        DECODER.execute(() -> {
            if (!selection.owns(request)) return;
            Bitmap photo;
            try { photo = CameraPhoto.load(app, generation, request.id()); }
            catch (IOException | RuntimeException | OutOfMemoryError unavailable) {
                // A preview failure must not revoke or replace a verified receipt.
                main.post(() -> display(request, null));
                return;
            }
            main.post(() -> display(request, photo));
        });
    }

    private boolean valid(Selection.Request request) {
        if (!selection.owns(request) || !foreground.getAsBoolean()) return false;
        try {
            var lease = DeviceSessionPlugin.sessionFence().current(System.currentTimeMillis());
            if (lease.generation().toString().equals(generation)) return true;
        } catch (IOException revoked) { /* Close without delivering receipts. */ }
        revoke.run();
        return false;
    }

    private void display(Selection.Request request, Bitmap photo) {
        if (!valid(request)) {
            if (photo != null) photo.recycle();
            return;
        }
        if (photo == null) {
            thumbnail.setImageResource(android.R.drawable.ic_popup_sync);
            thumbnail.setContentDescription("预览失败，点按重试");
        } else {
            thumbnail.setImageBitmap(photo);
            thumbnail.setContentDescription("查看最近一张照片");
        }
        thumbnail.setVisibility(View.VISIBLE);
        thumbnail.setOnClickListener(v -> {
            if (!valid(request) || !thumbnail.isEnabled()) return;
            if (photo != null) inspect(request, photo);
            else {
                clear();
                show(request.id(), true);
            }
        });
    }

    private void inspect(Selection.Request request, Bitmap photo) {
        if (detail != null) return;
        var window = new Dialog(activity, android.R.style.Theme_Material_NoActionBar_Fullscreen);
        window.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        window.setCanceledOnTouchOutside(false);
        var column = new LinearLayout(activity);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setBackgroundColor(Color.BLACK);
        CameraHost.applyInsets(column);
        enlarged = new ImageView(activity);
        enlarged.setImageBitmap(photo);
        enlarged.setScaleType(ImageView.ScaleType.FIT_CENTER);
        enlarged.setContentDescription("最近一张照片");
        column.addView(enlarged, new LinearLayout.LayoutParams(MATCH_PARENT, 0, 1));
        var controls = new LinearLayout(activity);
        controls.setGravity(Gravity.CENTER);
        controls.setBackgroundColor(Color.rgb(12, 56, 59));
        CameraHost.button(controls, "返回取景", this::dismiss);
        CameraHost.button(controls, "重拍", () -> {
            if (detail != window || !window.isShowing() || !valid(request)) return;
            dismiss();
            retake.run();
        });
        CameraHost.button(controls, "完成", () -> {
            if (detail == window && window.isShowing() && valid(request)) finish.run();
        });
        column.addView(controls, MATCH_PARENT, WRAP_CONTENT);
        window.setContentView(column);
        detail = window;
        window.setOnDismissListener(ignored -> {
            if (detail == window) dismiss();
        });
        window.show();
        window.getWindow().setLayout(MATCH_PARENT, MATCH_PARENT);
    }

    private void dismiss() {
        var window = detail;
        if (window == null) return;
        detail = null;
        enlarged.setImageDrawable(null);
        enlarged = null;
        window.setOnDismissListener(null);
        if (window.isShowing()) {
            try { window.dismiss(); }
            catch (IllegalArgumentException detached) { /* Activity has already detached. */ }
        }
    }

    private void clearViews() {
        dismiss();
        thumbnail.setVisibility(View.GONE);
        thumbnail.setOnClickListener(null);
        thumbnail.setImageDrawable(null);
    }

    void clear() {
        selection.select(null);
        clearViews();
    }
}
