package org.angenesis.eln.camera;

import android.content.Context;
import android.hardware.camera2.CameraAccessException;
import android.view.Surface;

import androidx.annotation.NonNull;
import androidx.camera.core.CameraInfoUnavailableException;
import androidx.camera.core.CameraSelector;
import androidx.camera.core.CameraUnavailableException;
import androidx.camera.core.ImageCapture;
import androidx.camera.core.ImageCaptureException;
import androidx.camera.core.Preview;
import androidx.camera.lifecycle.ProcessCameraProvider;
import androidx.core.content.ContextCompat;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;

import com.google.common.util.concurrent.ListenableFuture;

import java.io.OutputStream;
import java.util.Objects;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Android CameraX 1.6.2 implementation of {@link CameraCaptureBackend}.
 *
 * <p>All still captures stream directly into the caller-supplied {@link OutputStream} via
 * {@link ImageCapture.OutputFileOptions.Builder#Builder(OutputStream)} with zero intermediate
 * filesystem writes or public gallery exports.
 */
public final class CameraXCaptureBackend implements CameraCaptureBackend {
    interface CameraProviderClient {
        boolean hasCamera(CameraSelector selector) throws CameraInfoUnavailableException;

        void bindToLifecycle(
                LifecycleOwner lifecycleOwner, CameraSelector selector, UseCaseDriver driver);

        void unbind(UseCaseDriver driver);
    }

    interface UseCaseDriver {
        void attachSurfaceProvider(Preview.SurfaceProvider surfaceProvider);

        void setTargetRotation(int surfaceRotation);

        void setCaptureTargetRotation(int surfaceRotation);

        void takePicture(
                ImageCapture.OutputFileOptions outputFileOptions,
                Executor executor,
                ImageCapture.OnImageSavedCallback callback);

        void detachSurfaceProvider();
    }

    interface ProviderFutureSupplier {
        ListenableFuture<CameraProviderClient> getProviderFuture();
    }

    interface UseCaseDriverFactory {
        UseCaseDriver create(
                CameraCaptureConfig config, int initialSurfaceRotation, Executor captureExecutor);
    }

    private final LifecycleOwner lifecycleOwner;
    private final Preview.SurfaceProvider surfaceProvider;
    private final CameraCaptureConfig config;
    private final Executor mainExecutor;
    private final Executor captureExecutor;
    private final ProviderFutureSupplier providerFutureSupplier;
    private final UseCaseDriverFactory driverFactory;

    private final Object lock = new Object();
    private boolean released = false;
    private boolean previewDesired = false;
    private boolean bound = false;
    private boolean providerRequestInFlight = false;
    private CameraProviderClient cameraProvider = null;
    private UseCaseDriver activeDriver = null;
    private CameraSelector activeSelector = null;
    private int targetRotationDegrees = 0;
    private int targetSurfaceRotation = Surface.ROTATION_0;
    private long bindGeneration = 0L;

    public CameraXCaptureBackend(
            Context context,
            LifecycleOwner lifecycleOwner,
            Preview.SurfaceProvider surfaceProvider,
            CameraCaptureConfig config,
            Executor mainExecutor,
            Executor captureExecutor) {
        this(
                lifecycleOwner,
                surfaceProvider,
                config,
                resolveMainExecutor(context, mainExecutor),
                captureExecutor,
                createProcessProviderSupplier(resolveAppContext(context)),
                RealUseCaseDriver::new);
    }

    public CameraXCaptureBackend(
            Context context,
            LifecycleOwner lifecycleOwner,
            Preview.SurfaceProvider surfaceProvider,
            CameraCaptureConfig config,
            Executor captureExecutor) {
        this(
                context,
                lifecycleOwner,
                surfaceProvider,
                config,
                ContextCompat.getMainExecutor(resolveAppContext(context)),
                captureExecutor);
    }

    CameraXCaptureBackend(
            LifecycleOwner lifecycleOwner,
            Preview.SurfaceProvider surfaceProvider,
            CameraCaptureConfig config,
            Executor mainExecutor,
            Executor captureExecutor,
            ProviderFutureSupplier providerFutureSupplier,
            UseCaseDriverFactory driverFactory) {
        this.lifecycleOwner = Objects.requireNonNull(lifecycleOwner, "lifecycleOwner");
        this.surfaceProvider = Objects.requireNonNull(surfaceProvider, "surfaceProvider");
        this.config = Objects.requireNonNull(config, "config");
        this.mainExecutor = Objects.requireNonNull(mainExecutor, "mainExecutor");
        this.captureExecutor = Objects.requireNonNull(captureExecutor, "captureExecutor");
        this.providerFutureSupplier =
                Objects.requireNonNull(providerFutureSupplier, "providerFutureSupplier");
        this.driverFactory = Objects.requireNonNull(driverFactory, "driverFactory");
    }

    public static CameraErrorCode mapImageCaptureException(ImageCaptureException exception) {
        if (exception == null) {
            return CameraErrorCode.CAPTURE_FAILED;
        }
        final CameraErrorCode mapped;
        switch (exception.getImageCaptureError()) {
            case ImageCapture.ERROR_CAMERA_CLOSED:
            case ImageCapture.ERROR_INVALID_CAMERA:
                mapped = CameraErrorCode.CAMERA_UNAVAILABLE;
                break;
            case ImageCapture.ERROR_FILE_IO:
                mapped = CameraErrorCode.SINK_WRITE_FAILED;
                break;
            case ImageCapture.ERROR_CAPTURE_FAILED:
            case ImageCapture.ERROR_UNKNOWN:
            default:
                mapped = CameraErrorCode.CAPTURE_FAILED;
                break;
        }
        Throwable cause = exception.getCause();
        if (cause != null) {
            if (isCameraInUseCause(cause)) {
                return CameraErrorCode.CAMERA_IN_USE;
            }
            return CameraErrorMapper.classifyThrowable(cause, mapped);
        }
        return mapped;
    }

    private static boolean isCameraInUseCause(Throwable root) {
        Throwable cursor = root;
        for (int depth = 0; depth < 32 && cursor != null; depth++) {
            if (cursor instanceof CameraUnavailableException) {
                int reason = ((CameraUnavailableException) cursor).getReason();
                if (reason == CameraUnavailableException.CAMERA_IN_USE
                        || reason == CameraUnavailableException.CAMERA_MAX_IN_USE) {
                    return true;
                }
            } else if (cursor instanceof CameraAccessException) {
                int reason = ((CameraAccessException) cursor).getReason();
                if (reason == CameraAccessException.CAMERA_IN_USE
                        || reason == CameraAccessException.MAX_CAMERAS_IN_USE) {
                    return true;
                }
            }
            Throwable next = cursor.getCause();
            if (next == cursor) {
                break;
            }
            cursor = next;
        }
        return false;
    }

    @Override
    public void setTargetRotationDegrees(int rotationDegrees) {
        if (!CameraErrorMapper.isValidRotationDegrees(rotationDegrees)) {
            return;
        }
        final int surfaceRotation = CameraRotationMapper.degreesToSurfaceRotation(rotationDegrees);
        final UseCaseDriver driver;
        synchronized (lock) {
            if (released) {
                return;
            }
            if (targetRotationDegrees == rotationDegrees
                    && targetSurfaceRotation == surfaceRotation) {
                return;
            }
            targetRotationDegrees = rotationDegrees;
            targetSurfaceRotation = surfaceRotation;
            driver = bound ? activeDriver : null;
        }
        if (driver != null) {
            executeOnMain(
                    () -> {
                        final UseCaseDriver current;
                        final int latestSurfaceRotation;
                        synchronized (lock) {
                            if (released || !bound || activeDriver != driver) {
                                return;
                            }
                            current = activeDriver;
                            latestSurfaceRotation = targetSurfaceRotation;
                        }
                        try {
                            current.setTargetRotation(latestSurfaceRotation);
                        } catch (RuntimeException ignored) {
                            // Keep backend resilient if driver rejects update during teardown.
                        }
                    });
        }
    }

    @Override
    public void resumePreview() {
        final long generation;
        final boolean needsProviderFetch;
        final boolean alreadyHaveProvider;
        synchronized (lock) {
            if (released) {
                return;
            }
            previewDesired = true;
            if (bound) {
                return;
            }
            generation = ++bindGeneration;
            if (cameraProvider != null) {
                alreadyHaveProvider = true;
                needsProviderFetch = false;
            } else if (!providerRequestInFlight) {
                providerRequestInFlight = true;
                alreadyHaveProvider = false;
                needsProviderFetch = true;
            } else {
                alreadyHaveProvider = false;
                needsProviderFetch = false;
            }
        }

        if (alreadyHaveProvider) {
            executeOnMain(() -> bindIfDesiredOnMain(generation));
        } else if (needsProviderFetch) {
            requestCameraProvider();
        }
    }

    @Override
    public void pausePreview() {
        final CameraProviderClient providerToUnbind;
        final UseCaseDriver driverToDetach;
        synchronized (lock) {
            if (released) {
                return;
            }
            previewDesired = false;
            bindGeneration++;
            providerToUnbind = bound ? cameraProvider : null;
            driverToDetach = activeDriver;
            bound = false;
            activeDriver = null;
            activeSelector = null;
        }

        if (driverToDetach != null) {
            executeOnMain(
                    () -> {
                        safeDetachDriver(driverToDetach);
                        if (providerToUnbind != null) {
                            safeUnbindOnMain(providerToUnbind, driverToDetach);
                        }
                    });
        }
    }

    @Override
    public void release() {
        final CameraProviderClient providerToUnbind;
        final UseCaseDriver driverToDetach;
        synchronized (lock) {
            if (released) {
                return;
            }
            released = true;
            previewDesired = false;
            bindGeneration++;
            providerToUnbind = bound ? cameraProvider : null;
            driverToDetach = activeDriver;
            cameraProvider = null;
            bound = false;
            activeDriver = null;
            activeSelector = null;
        }

        if (driverToDetach != null) {
            executeOnMain(
                    () -> {
                        safeDetachDriver(driverToDetach);
                        if (providerToUnbind != null) {
                            safeUnbindOnMain(providerToUnbind, driverToDetach);
                        }
                    });
        }
    }

    @Override
    public CaptureHandle takePictureToStream(
            OutputStream target, int rotationDegrees, CaptureCallback callback) {
        Objects.requireNonNull(callback, "callback");
        if (target == null) {
            callback.onCaptureError(CameraErrorCode.SINK_WRITE_FAILED);
            return CaptureHandle.NOOP;
        }
        if (!CameraErrorMapper.isValidRotationDegrees(rotationDegrees)) {
            callback.onCaptureError(CameraErrorCode.ROTATION_INVALID);
            return CaptureHandle.NOOP;
        }

        final int shotSurfaceRotation =
                CameraRotationMapper.degreesToSurfaceRotation(rotationDegrees);
        final UseCaseDriver driver;
        synchronized (lock) {
            if (released || !previewDesired || !bound || activeDriver == null) {
                driver = null;
            } else {
                driver = activeDriver;
            }
        }

        if (driver == null) {
            callback.onCaptureError(CameraErrorCode.CAMERA_UNAVAILABLE);
            return CaptureHandle.NOOP;
        }

        final ImageCapture.OutputFileOptions outputFileOptions =
                new ImageCapture.OutputFileOptions.Builder(target).build();
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        final AtomicBoolean settled = new AtomicBoolean(false);
        final CaptureHandle handle = () -> cancelled.set(true);

        final ImageCapture.OnImageSavedCallback imageSavedCallback =
                new GuardedImageSavedCallback(cancelled, settled, callback);

        final Runnable triggerCapture =
                () -> {
                    if (cancelled.get()) {
                        return;
                    }
                    final boolean stillBound;
                    final int latestSurfaceRotation;
                    synchronized (lock) {
                        stillBound =
                                !released && previewDesired && bound && activeDriver == driver;
                        latestSurfaceRotation = targetSurfaceRotation;
                    }
                    if (!stillBound) {
                        if (!cancelled.get() && settled.compareAndSet(false, true)) {
                            callback.onCaptureError(CameraErrorCode.CAMERA_UNAVAILABLE);
                        }
                        return;
                    }
                    try {
                        // Apply this shot's rotation strictly to ImageCapture without mutating live Preview.
                        driver.setCaptureTargetRotation(shotSurfaceRotation);
                        driver.takePicture(outputFileOptions, captureExecutor, imageSavedCallback);
                        if (latestSurfaceRotation != shotSurfaceRotation) {
                            driver.setCaptureTargetRotation(latestSurfaceRotation);
                        }
                    } catch (RuntimeException error) {
                        if (!cancelled.get() && settled.compareAndSet(false, true)) {
                            final boolean unavailable;
                            synchronized (lock) {
                                unavailable = released || !bound;
                            }
                            CameraErrorCode fallback =
                                    unavailable
                                            ? CameraErrorCode.CAMERA_UNAVAILABLE
                                            : CameraErrorCode.CAPTURE_FAILED;
                            callback.onCaptureError(
                                    CameraErrorMapper.classifyThrowable(error, fallback));
                        }
                    }
                };

        try {
            mainExecutor.execute(triggerCapture);
        } catch (RuntimeException rejected) {
            if (!cancelled.get() && settled.compareAndSet(false, true)) {
                callback.onCaptureError(CameraErrorCode.CAMERA_UNAVAILABLE);
            }
            return CaptureHandle.NOOP;
        }
        return handle;
    }

    boolean isBound() {
        synchronized (lock) {
            return bound;
        }
    }

    CameraSelector activeSelector() {
        synchronized (lock) {
            return activeSelector;
        }
    }

    @Override
    @NonNull
    public String toString() {
        synchronized (lock) {
            return "CameraXCaptureBackend{released="
                    + released
                    + ", previewDesired="
                    + previewDesired
                    + ", bound="
                    + bound
                    + ", targetRotationDegrees="
                    + targetRotationDegrees
                    + "}";
        }
    }

    private void requestCameraProvider() {
        final ListenableFuture<CameraProviderClient> future;
        try {
            future = providerFutureSupplier.getProviderFuture();
        } catch (RuntimeException error) {
            synchronized (lock) {
                providerRequestInFlight = false;
            }
            return;
        }
        if (future == null) {
            synchronized (lock) {
                providerRequestInFlight = false;
            }
            return;
        }
        try {
            future.addListener(() -> onProviderFutureResolvedOnMain(future), mainExecutor);
        } catch (RuntimeException error) {
            synchronized (lock) {
                providerRequestInFlight = false;
            }
        }
    }

    private void onProviderFutureResolvedOnMain(ListenableFuture<CameraProviderClient> future) {
        final CameraProviderClient resolved;
        try {
            resolved = future.get();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            clearInFlightProviderRequest();
            return;
        } catch (ExecutionException | RuntimeException failed) {
            clearInFlightProviderRequest();
            return;
        }

        if (resolved == null) {
            clearInFlightProviderRequest();
            return;
        }

        final boolean shouldBind;
        final long currentGeneration;
        synchronized (lock) {
            providerRequestInFlight = false;
            if (released) {
                cameraProvider = null;
                bound = false;
                activeDriver = null;
                activeSelector = null;
                shouldBind = false;
                currentGeneration = bindGeneration;
            } else {
                cameraProvider = resolved;
                currentGeneration = bindGeneration;
                shouldBind = previewDesired && !bound;
            }
        }

        // Never call unbindAll() when this backend never bound any use cases; doing so on the
        // process-wide ProcessCameraProvider singleton could tear down another active session.
        if (shouldBind) {
            bindIfDesiredOnMain(currentGeneration);
        }
    }

    private void clearInFlightProviderRequest() {
        synchronized (lock) {
            providerRequestInFlight = false;
        }
    }

    private void bindIfDesiredOnMain(long expectedGeneration) {
        final CameraProviderClient provider;
        final int rotationToApply;
        synchronized (lock) {
            if (released || !previewDesired || bound || bindGeneration != expectedGeneration) {
                return;
            }
            provider = cameraProvider;
            if (provider == null) {
                return;
            }
            rotationToApply = targetSurfaceRotation;
        }

        if (lifecycleOwner.getLifecycle().getCurrentState() == Lifecycle.State.DESTROYED) {
            return;
        }

        CameraSelector selected = selectCameraSelector(provider);
        if (selected == null) {
            synchronized (lock) {
                bound = false;
                activeDriver = null;
                activeSelector = null;
            }
            return;
        }

        final UseCaseDriver driver;
        try {
            driver = driverFactory.create(config, rotationToApply, captureExecutor);
        } catch (RuntimeException error) {
            synchronized (lock) {
                bound = false;
                activeDriver = null;
                activeSelector = null;
            }
            return;
        }
        if (driver == null) {
            return;
        }

        synchronized (lock) {
            if (released || !previewDesired || bindGeneration != expectedGeneration) {
                return;
            }
        }

        try {
            driver.attachSurfaceProvider(surfaceProvider);
            driver.setTargetRotation(rotationToApply);
            provider.bindToLifecycle(lifecycleOwner, selected, driver);
        } catch (RuntimeException error) {
            safeDetachDriver(driver);
            safeUnbindOnMain(provider, driver);
            synchronized (lock) {
                bound = false;
                activeDriver = null;
                activeSelector = null;
            }
            return;
        }

        final boolean mustUndoBind;
        final int latestRotation;
        synchronized (lock) {
            if (released || !previewDesired || bindGeneration != expectedGeneration) {
                mustUndoBind = true;
                bound = false;
                activeDriver = null;
                activeSelector = null;
                latestRotation = rotationToApply;
            } else {
                mustUndoBind = false;
                bound = true;
                activeDriver = driver;
                activeSelector = selected;
                latestRotation = targetSurfaceRotation;
            }
        }

        if (mustUndoBind) {
            safeDetachDriver(driver);
            safeUnbindOnMain(provider, driver);
            return;
        }

        if (latestRotation != rotationToApply) {
            try {
                driver.setTargetRotation(latestRotation);
            } catch (RuntimeException ignored) {
                // Ignore late rotation catch-up failure.
            }
        }
    }

    private void executeOnMain(Runnable task) {
        try {
            mainExecutor.execute(task);
        } catch (RuntimeException ignored) {
            // Keep lifecycle operations resilient if executor rejects tasks during shutdown.
        }
    }

    private static CameraSelector selectCameraSelector(CameraProviderClient provider) {
        if (hasCameraQuietly(provider, CameraSelector.DEFAULT_BACK_CAMERA)) {
            return CameraSelector.DEFAULT_BACK_CAMERA;
        }
        if (hasCameraQuietly(provider, CameraSelector.DEFAULT_FRONT_CAMERA)) {
            return CameraSelector.DEFAULT_FRONT_CAMERA;
        }
        return null;
    }

    private static boolean hasCameraQuietly(
            CameraProviderClient provider, CameraSelector selector) {
        try {
            return provider.hasCamera(selector);
        } catch (CameraInfoUnavailableException | RuntimeException ignored) {
            return false;
        }
    }

    private static void safeDetachDriver(UseCaseDriver driver) {
        try {
            driver.detachSurfaceProvider();
        } catch (RuntimeException ignored) {
            // Swallow secondary teardown errors.
        }
    }

    private static void safeUnbindOnMain(CameraProviderClient provider, UseCaseDriver driver) {
        try {
            provider.unbind(driver);
        } catch (RuntimeException ignored) {
            // Swallow secondary teardown errors.
        }
    }

    private static Context resolveAppContext(Context context) {
        Objects.requireNonNull(context, "context");
        Context appContext = context.getApplicationContext();
        return appContext != null ? appContext : context;
    }

    private static Executor resolveMainExecutor(Context context, Executor mainExecutor) {
        Context appContext = resolveAppContext(context);
        return mainExecutor != null ? mainExecutor : ContextCompat.getMainExecutor(appContext);
    }

    private static ProviderFutureSupplier createProcessProviderSupplier(final Context appContext) {
        return () -> new AdaptingProviderFuture(ProcessCameraProvider.getInstance(appContext));
    }

    static final class RealUseCaseDriver implements UseCaseDriver {
        private final Preview preview;
        private final ImageCapture imageCapture;

        RealUseCaseDriver(
                CameraCaptureConfig config, int initialSurfaceRotation, Executor captureExecutor) {
            this.preview =
                    new Preview.Builder().setTargetRotation(initialSurfaceRotation).build();
            this.imageCapture =
                    new ImageCapture.Builder()
                            .setCaptureMode(ImageCapture.CAPTURE_MODE_MAXIMIZE_QUALITY)
                            .setJpegQuality(config.jpegQuality())
                            .setTargetRotation(initialSurfaceRotation)
                            .setIoExecutor(captureExecutor)
                            .build();
        }

        Preview preview() {
            return preview;
        }

        ImageCapture imageCapture() {
            return imageCapture;
        }

        @Override
        public void attachSurfaceProvider(Preview.SurfaceProvider surfaceProvider) {
            preview.setSurfaceProvider(surfaceProvider);
        }

        @Override
        public void setTargetRotation(int surfaceRotation) {
            preview.setTargetRotation(surfaceRotation);
            imageCapture.setTargetRotation(surfaceRotation);
        }

        @Override
        public void setCaptureTargetRotation(int surfaceRotation) {
            imageCapture.setTargetRotation(surfaceRotation);
        }

        @Override
        public void takePicture(
                ImageCapture.OutputFileOptions outputFileOptions,
                Executor executor,
                ImageCapture.OnImageSavedCallback callback) {
            imageCapture.takePicture(outputFileOptions, executor, callback);
        }

        @Override
        public void detachSurfaceProvider() {
            preview.setSurfaceProvider(null);
        }
    }

    private static final class GuardedImageSavedCallback
            implements ImageCapture.OnImageSavedCallback {
        private final AtomicBoolean cancelled;
        private final AtomicBoolean settled;
        private final CaptureCallback callback;

        GuardedImageSavedCallback(
                AtomicBoolean cancelled, AtomicBoolean settled, CaptureCallback callback) {
            this.cancelled = cancelled;
            this.settled = settled;
            this.callback = callback;
        }

        @Override
        public void onImageSaved(@NonNull ImageCapture.OutputFileResults outputFileResults) {
            if (cancelled.get() || !settled.compareAndSet(false, true)) {
                return;
            }
            callback.onStreamWritten();
        }

        @Override
        public void onError(@NonNull ImageCaptureException exception) {
            if (cancelled.get() || !settled.compareAndSet(false, true)) {
                return;
            }
            callback.onCaptureError(mapImageCaptureException(exception));
        }
    }

    private static final class RealCameraProviderClient implements CameraProviderClient {
        private final ProcessCameraProvider provider;

        RealCameraProviderClient(ProcessCameraProvider provider) {
            this.provider = Objects.requireNonNull(provider, "provider");
        }

        @Override
        public boolean hasCamera(CameraSelector selector) throws CameraInfoUnavailableException {
            return provider.hasCamera(selector);
        }

        @Override
        public void bindToLifecycle(
                LifecycleOwner lifecycleOwner, CameraSelector selector, UseCaseDriver driver) {
            if (!(driver instanceof RealUseCaseDriver)) {
                throw new IllegalArgumentException("UNSUPPORTED_DRIVER");
            }
            RealUseCaseDriver realDriver = (RealUseCaseDriver) driver;
            provider.unbind(realDriver.preview(), realDriver.imageCapture());
            provider.bindToLifecycle(
                    lifecycleOwner, selector, realDriver.preview(), realDriver.imageCapture());
        }

        @Override
        public void unbind(UseCaseDriver driver) {
            if (driver instanceof RealUseCaseDriver) {
                RealUseCaseDriver realDriver = (RealUseCaseDriver) driver;
                provider.unbind(realDriver.preview(), realDriver.imageCapture());
            }
        }
    }

    private static final class AdaptingProviderFuture
            implements ListenableFuture<CameraProviderClient> {
        private final ListenableFuture<ProcessCameraProvider> delegate;
        private volatile CameraProviderClient cachedClient;

        AdaptingProviderFuture(ListenableFuture<ProcessCameraProvider> delegate) {
            this.delegate = Objects.requireNonNull(delegate, "delegate");
        }

        @Override
        public void addListener(@NonNull Runnable listener, @NonNull Executor executor) {
            delegate.addListener(listener, executor);
        }

        @Override
        public boolean cancel(boolean mayInterruptIfRunning) {
            return delegate.cancel(mayInterruptIfRunning);
        }

        @Override
        public boolean isCancelled() {
            return delegate.isCancelled();
        }

        @Override
        public boolean isDone() {
            return delegate.isDone();
        }

        @Override
        public CameraProviderClient get() throws InterruptedException, ExecutionException {
            CameraProviderClient existing = cachedClient;
            if (existing != null) {
                return existing;
            }
            return wrap(delegate.get());
        }

        @Override
        public CameraProviderClient get(long timeout, @NonNull TimeUnit unit)
                throws InterruptedException, ExecutionException, TimeoutException {
            CameraProviderClient existing = cachedClient;
            if (existing != null) {
                return existing;
            }
            return wrap(delegate.get(timeout, unit));
        }

        private CameraProviderClient wrap(ProcessCameraProvider provider) {
            if (provider == null) {
                return null;
            }
            CameraProviderClient client = new RealCameraProviderClient(provider);
            cachedClient = client;
            return client;
        }
    }
}
