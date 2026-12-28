package org.angenesis.eln.camera;

import android.app.Activity;
import android.content.Context;
import android.os.Looper;

import androidx.annotation.NonNull;
import androidx.core.content.ContextCompat;
import androidx.lifecycle.DefaultLifecycleObserver;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;

import java.util.Objects;
import java.util.concurrent.Executor;

/**
 * Thin Android lifecycle-aware coordinator connecting a {@link LifecycleOwner},
 * {@link CameraPermissionBridge}, and {@link CameraSessionController}.
 *
 * <p>Safe to invoke from either the Android main thread or a background bridge thread (such as a
 * Capacitor plugin executor): all {@link Lifecycle} observer mutations are dispatched onto the
 * main thread, and {@link #finish()} / {@link #cancelSession()} always terminate the controller.
 */
public final class CameraSessionCoordinator implements DefaultLifecycleObserver {
    private final Context appContext;
    private final LifecycleOwner lifecycleOwner;
    private final CameraSessionController controller;
    private final Executor mainExecutor;
    private final Object observerLock = new Object();

    private boolean observerAttachRequested = false;
    private boolean observerAttached = false;
    private boolean closed = false;
    private volatile int lastRotationDegrees;

    public CameraSessionCoordinator(
            Context context, LifecycleOwner lifecycleOwner, CameraSessionController controller) {
        this(context, lifecycleOwner, controller, null);
    }

    public CameraSessionCoordinator(
            Context context,
            LifecycleOwner lifecycleOwner,
            CameraSessionController controller,
            Executor mainExecutor) {
        Objects.requireNonNull(context, "context");
        Context resolvedApp = context.getApplicationContext();
        this.appContext = resolvedApp != null ? resolvedApp : context;
        this.lifecycleOwner = Objects.requireNonNull(lifecycleOwner, "lifecycleOwner");
        this.controller = Objects.requireNonNull(controller, "controller");
        this.mainExecutor =
                mainExecutor != null ? mainExecutor : ContextCompat.getMainExecutor(this.appContext);
        this.lastRotationDegrees = controller.snapshot().targetRotationDegrees();
    }

    public CameraSessionSummary start() {
        boolean shouldScheduleAttach = false;
        synchronized (observerLock) {
            if (closed) {
                return controller.snapshot();
            }
            if (!observerAttachRequested) {
                observerAttachRequested = true;
                shouldScheduleAttach = true;
            }
        }

        if (shouldScheduleAttach) {
            if (isOnMainThread()) {
                if (!attachObserverOnMainThread()) {
                    return controller.cancelSession();
                }
            } else {
                // Always start controller cleanly; main thread will attach or cancel if DESTROYED.
                CameraSessionSummary started = controller.start();
                runOnMainThread(
                        () -> {
                            if (!attachObserverOnMainThread()) {
                                controller.cancelSession();
                            }
                        });
                return started;
            }
        }
        return controller.start();
    }

    public boolean captureNext() {
        return controller.captureNext();
    }

    public boolean retakeSlot(int position) {
        return controller.retakeSlot(position);
    }

    public boolean cancelActiveCapture() {
        return controller.cancelActiveCapture();
    }

    public boolean onRotationDegreesChanged(int degrees) {
        if (!CameraErrorMapper.isValidRotationDegrees(degrees)) {
            return false;
        }
        if (lastRotationDegrees == degrees) {
            return true;
        }
        boolean updated = controller.updateTargetRotationDegrees(degrees);
        if (updated) {
            lastRotationDegrees = degrees;
        }
        return updated;
    }

    public boolean onSurfaceRotationChanged(int surfaceRotation) {
        int degrees = CameraRotationMapper.surfaceRotationToDegrees(surfaceRotation);
        return onRotationDegreesChanged(degrees);
    }

    public boolean onOrientationSensorChanged(int orientationDegrees) {
        int current = lastRotationDegrees;
        int degrees =
                CameraRotationMapper.orientationDegreesToTargetRotationDegrees(
                        orientationDegrees, current);
        if (degrees == current) {
            return true;
        }
        return onRotationDegreesChanged(degrees);
    }

    public CameraSessionSummary refreshPermissionState(
            boolean shouldShowRationale, boolean hasRequestedBefore) {
        CameraPermissionState state =
                CameraPermissionBridge.evaluate(
                        appContext, shouldShowRationale, hasRequestedBefore);
        return controller.onPermissionStateChanged(state);
    }

    public CameraSessionSummary refreshPermissionState(
            Activity activity, boolean hasRequestedBefore) {
        Objects.requireNonNull(activity, "activity");
        CameraPermissionState state =
                CameraPermissionBridge.evaluate(activity, hasRequestedBefore);
        return controller.onPermissionStateChanged(state);
    }

    public CameraSessionSummary finish() {
        CameraSessionSummary summary = controller.finish();
        detachObserverAndClose();
        return summary;
    }

    public CameraSessionSummary cancelSession() {
        CameraSessionSummary summary = controller.cancelSession();
        detachObserverAndClose();
        return summary;
    }

    public CameraSessionSummary snapshot() {
        return controller.snapshot();
    }

    @Override
    public void onPause(@NonNull LifecycleOwner owner) {
        if (isControllerTerminal()) {
            detachObserverAndClose();
            return;
        }
        controller.onPause();
    }

    @Override
    public void onResume(@NonNull LifecycleOwner owner) {
        if (isControllerTerminal()) {
            detachObserverAndClose();
            return;
        }
        controller.onResume();
    }

    @Override
    public void onDestroy(@NonNull LifecycleOwner owner) {
        detachObserverAndClose();
        controller.cancelSession();
    }

    boolean isObserverAttached() {
        synchronized (observerLock) {
            return observerAttached;
        }
    }

    private boolean isControllerTerminal() {
        CameraSessionPhase phase = controller.snapshot().phase();
        return phase == CameraSessionPhase.FINISHED || phase == CameraSessionPhase.CANCELLED;
    }

    /**
     * Runs strictly on the Android main thread. Returns {@code false} if the lifecycle is already
     * {@code DESTROYED} or the coordinator was already closed.
     */
    private boolean attachObserverOnMainThread() {
        synchronized (observerLock) {
            if (closed) {
                observerAttachRequested = false;
                return false;
            }
            if (observerAttached) {
                return true;
            }
        }

        Lifecycle lifecycle = lifecycleOwner.getLifecycle();
        if (lifecycle.getCurrentState() == Lifecycle.State.DESTROYED) {
            synchronized (observerLock) {
                closed = true;
                observerAttachRequested = false;
                observerAttached = false;
            }
            return false;
        }

        try {
            lifecycle.addObserver(this);
        } catch (RuntimeException error) {
            synchronized (observerLock) {
                observerAttachRequested = false;
                observerAttached = false;
            }
            return false;
        }

        // Re-check closed after addObserver so a concurrent finish()/cancelSession() never leaks.
        boolean closedDuringAttach;
        synchronized (observerLock) {
            closedDuringAttach = closed;
            observerAttached = !closedDuringAttach;
        }
        if (closedDuringAttach) {
            try {
                lifecycle.removeObserver(this);
            } catch (RuntimeException ignored) {
                // Ignore secondary teardown failure.
            }
            return false;
        }
        return true;
    }

    private void detachObserverAndClose() {
        final boolean needMainDetach;
        synchronized (observerLock) {
            closed = true;
            needMainDetach = observerAttached || observerAttachRequested;
            observerAttached = false;
            observerAttachRequested = false;
        }
        if (!needMainDetach) {
            return;
        }
        Runnable removeTask =
                () -> {
                    synchronized (observerLock) {
                        observerAttached = false;
                        observerAttachRequested = false;
                    }
                    try {
                        lifecycleOwner.getLifecycle().removeObserver(CameraSessionCoordinator.this);
                    } catch (RuntimeException ignored) {
                        // Ignore teardown failure when lifecycle is already torn down.
                    }
                };
        if (isOnMainThread()) {
            removeTask.run();
        } else {
            runOnMainThread(removeTask);
        }
    }

    private boolean isOnMainThread() {
        Looper mainLooper = Looper.getMainLooper();
        return mainLooper != null && Looper.myLooper() == mainLooper;
    }

    private void runOnMainThread(Runnable task) {
        try {
            mainExecutor.execute(task);
        } catch (RuntimeException ignored) {
            // Keep shutdown resilient if executor rejects tasks.
        }
    }

    @Override
    @NonNull
    public String toString() {
        return "CameraSessionCoordinator{observerAttached="
                + isObserverAttached()
                + ", phase="
                + controller.snapshot().phase()
                + "}";
    }
}
