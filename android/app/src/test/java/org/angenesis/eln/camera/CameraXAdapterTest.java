package org.angenesis.eln.camera;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.Manifest;
import android.app.Application;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.provider.Settings;
import android.view.OrientationEventListener;
import android.view.Surface;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.camera.core.CameraSelector;
import androidx.camera.core.CameraUnavailableException;
import androidx.camera.core.ImageCapture;
import androidx.camera.core.ImageCaptureException;
import androidx.camera.core.Preview;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;
import androidx.lifecycle.LifecycleRegistry;

import com.google.common.util.concurrent.ListenableFuture;

import org.angenesis.eln.intake.IntakeSink;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowApplication;
import org.robolectric.shadows.ShadowPackageManager;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Deque;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class CameraXAdapterTest {
    private static final Executor DIRECT = Runnable::run;
    private static final Preview.SurfaceProvider NOOP_SURFACE_PROVIDER = request -> {};

    @Test
    public void rotationMapperMapsSurfaceRotationsBidirectionallyAndRejectsInvalidDegrees() {
        assertEquals(0, CameraRotationMapper.surfaceRotationToDegrees(Surface.ROTATION_0));
        assertEquals(90, CameraRotationMapper.surfaceRotationToDegrees(Surface.ROTATION_90));
        assertEquals(180, CameraRotationMapper.surfaceRotationToDegrees(Surface.ROTATION_180));
        assertEquals(270, CameraRotationMapper.surfaceRotationToDegrees(Surface.ROTATION_270));
        assertEquals(0, CameraRotationMapper.surfaceRotationToDegrees(-1));
        assertEquals(0, CameraRotationMapper.surfaceRotationToDegrees(99));

        assertEquals(Surface.ROTATION_0, CameraRotationMapper.degreesToSurfaceRotation(0));
        assertEquals(Surface.ROTATION_90, CameraRotationMapper.degreesToSurfaceRotation(90));
        assertEquals(Surface.ROTATION_180, CameraRotationMapper.degreesToSurfaceRotation(180));
        assertEquals(Surface.ROTATION_270, CameraRotationMapper.degreesToSurfaceRotation(270));

        int[] invalidDegrees = new int[] {-90, -1, 45, 135, 360, 720};
        for (int bad : invalidDegrees) {
            try {
                CameraRotationMapper.degreesToSurfaceRotation(bad);
                fail("Expected IllegalArgumentException for invalid degrees: " + bad);
            } catch (IllegalArgumentException expected) {
                assertEquals("INVALID_ROTATION", expected.getMessage());
            }
        }
    }

    @Test
    public void rotationMapperHandlesOrientationZonesUnknownAndWrapAroundAngles() {
        assertEquals(0, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(0, 90));
        assertEquals(0, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(44, 90));
        assertEquals(0, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(315, 90));
        assertEquals(0, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(359, 90));

        assertEquals(270, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(45, 0));
        assertEquals(270, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(90, 0));
        assertEquals(270, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(134, 0));

        assertEquals(180, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(135, 0));
        assertEquals(180, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(180, 0));
        assertEquals(180, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(224, 0));

        assertEquals(90, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(225, 0));
        assertEquals(90, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(270, 0));
        assertEquals(90, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(314, 0));

        assertEquals(
                90,
                CameraRotationMapper.orientationDegreesToTargetRotationDegrees(
                        OrientationEventListener.ORIENTATION_UNKNOWN, 90));
        assertEquals(
                270,
                CameraRotationMapper.orientationDegreesToTargetRotationDegrees(
                        OrientationEventListener.ORIENTATION_UNKNOWN, -90));
        assertEquals(
                0,
                CameraRotationMapper.orientationDegreesToTargetRotationDegrees(
                        OrientationEventListener.ORIENTATION_UNKNOWN, 45));

        assertEquals(0, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(360, 90));
        assertEquals(270, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(405, 0));
        assertEquals(0, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(720, 90));
        assertEquals(90, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(-90, 0));
        assertEquals(0, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(-45, 90));
        assertEquals(180, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(-180, 0));
        assertEquals(270, CameraRotationMapper.orientationDegreesToTargetRotationDegrees(-270, 0));

        assertEquals(0, CameraRotationMapper.normalizeDegrees(0));
        assertEquals(90, CameraRotationMapper.normalizeDegrees(90));
        assertEquals(180, CameraRotationMapper.normalizeDegrees(180));
        assertEquals(270, CameraRotationMapper.normalizeDegrees(270));
        assertEquals(0, CameraRotationMapper.normalizeDegrees(360));
        assertEquals(90, CameraRotationMapper.normalizeDegrees(450));
        assertEquals(270, CameraRotationMapper.normalizeDegrees(-90));
        assertEquals(180, CameraRotationMapper.normalizeDegrees(-180));
        assertEquals(90, CameraRotationMapper.normalizeDegrees(-270));
        assertEquals(0, CameraRotationMapper.normalizeDegrees(45));
        assertEquals(0, CameraRotationMapper.normalizeDegrees(Integer.MIN_VALUE));
    }

    @Test
    public void permissionBridgeEvaluatesHardwarePermissionsAndBuildsSafeSettingsIntent() {
        Application app = RuntimeEnvironment.getApplication();
        ShadowPackageManager shadowPm = Shadows.shadowOf(app.getPackageManager());
        ShadowApplication shadowApp = Shadows.shadowOf(app);

        assertEquals(
                Collections.singletonList(Manifest.permission.CAMERA),
                CameraPermissionBridge.requiredPermissions());

        shadowPm.setSystemFeature(PackageManager.FEATURE_CAMERA_ANY, false);
        shadowPm.setSystemFeature(PackageManager.FEATURE_CAMERA, false);
        shadowApp.grantPermissions(Manifest.permission.CAMERA);
        assertFalse(CameraPermissionBridge.hasCameraHardware(app));
        assertTrue(CameraPermissionBridge.isCameraPermissionGranted(app));
        assertEquals(
                CameraPermissionState.HARDWARE_UNAVAILABLE,
                CameraPermissionBridge.evaluate(app, false, false));

        shadowPm.setSystemFeature(PackageManager.FEATURE_CAMERA, true);
        assertTrue(CameraPermissionBridge.hasCameraHardware(app));
        assertEquals(
                CameraPermissionState.GRANTED,
                CameraPermissionBridge.evaluate(app, false, false));

        shadowPm.setSystemFeature(PackageManager.FEATURE_CAMERA, false);
        shadowPm.setSystemFeature(PackageManager.FEATURE_CAMERA_ANY, true);
        shadowApp.denyPermissions(Manifest.permission.CAMERA);
        assertTrue(CameraPermissionBridge.hasCameraHardware(app));
        assertFalse(CameraPermissionBridge.isCameraPermissionGranted(app));

        assertEquals(
                CameraPermissionState.DENIED_RETRYABLE,
                CameraPermissionBridge.evaluate(app, false, false));
        assertEquals(
                CameraPermissionState.DENIED_RETRYABLE,
                CameraPermissionBridge.evaluate(app, true, true));
        assertEquals(
                CameraPermissionState.DENIED_PERMANENTLY,
                CameraPermissionBridge.evaluate(app, false, true));

        try (ActivityController<AppCompatActivity> controller =
                Robolectric.buildActivity(AppCompatActivity.class).setup()) {
            AppCompatActivity activity = controller.get();
            assertEquals(
                    CameraPermissionState.DENIED_RETRYABLE,
                    CameraPermissionBridge.evaluate(activity, false));
            assertEquals(
                    CameraPermissionState.DENIED_PERMANENTLY,
                    CameraPermissionBridge.evaluate(activity, true));
            shadowApp.grantPermissions(Manifest.permission.CAMERA);
            assertEquals(
                    CameraPermissionState.GRANTED,
                    CameraPermissionBridge.evaluate(activity, true));

            Intent activityIntent = CameraPermissionBridge.createAppSettingsIntent(activity);
            assertTrue((activityIntent.getFlags() & Intent.FLAG_ACTIVITY_NO_HISTORY) != 0);
            assertEquals(0, activityIntent.getFlags() & Intent.FLAG_ACTIVITY_NEW_TASK);
        }

        Intent settingsIntent = CameraPermissionBridge.createAppSettingsIntent(app);
        assertEquals(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, settingsIntent.getAction());
        assertNotNull(settingsIntent.getData());
        assertEquals("package", settingsIntent.getData().getScheme());
        assertEquals(app.getPackageName(), settingsIntent.getData().getSchemeSpecificPart());
        assertEquals("package:" + app.getPackageName(), settingsIntent.getData().toString());
        assertTrue((settingsIntent.getFlags() & Intent.FLAG_ACTIVITY_NO_HISTORY) != 0);
        assertTrue((settingsIntent.getFlags() & Intent.FLAG_ACTIVITY_NEW_TASK) != 0);
    }

    @Test
    public void mapImageCaptureExceptionMapsAllCameraXCodesWithoutLeakingRawMessages() {
        String sensitiveToken = "content://private/user/42/secret-path.jpg";

        assertEquals(
                CameraErrorCode.CAMERA_UNAVAILABLE,
                CameraXCaptureBackend.mapImageCaptureException(
                        new ImageCaptureException(
                                ImageCapture.ERROR_CAMERA_CLOSED, sensitiveToken, null)));
        assertEquals(
                CameraErrorCode.CAMERA_UNAVAILABLE,
                CameraXCaptureBackend.mapImageCaptureException(
                        new ImageCaptureException(
                                ImageCapture.ERROR_INVALID_CAMERA, sensitiveToken, null)));
        assertEquals(
                CameraErrorCode.SINK_WRITE_FAILED,
                CameraXCaptureBackend.mapImageCaptureException(
                        new ImageCaptureException(
                                ImageCapture.ERROR_FILE_IO,
                                sensitiveToken,
                                new IOException(sensitiveToken))));
        assertEquals(
                CameraErrorCode.FILE_TOO_LARGE,
                CameraXCaptureBackend.mapImageCaptureException(
                        new ImageCaptureException(
                                ImageCapture.ERROR_FILE_IO,
                                sensitiveToken,
                                new IOException("FILE_TOO_LARGE"))));
        assertEquals(
                CameraErrorCode.STORAGE_FULL,
                CameraXCaptureBackend.mapImageCaptureException(
                        new ImageCaptureException(
                                ImageCapture.ERROR_FILE_IO,
                                sensitiveToken,
                                new IOException("No space left on device"))));
        assertEquals(
                CameraErrorCode.CANCELLED,
                CameraXCaptureBackend.mapImageCaptureException(
                        new ImageCaptureException(
                                ImageCapture.ERROR_FILE_IO,
                                sensitiveToken,
                                new CameraCaptureCancelledIOException())));
        assertEquals(
                CameraErrorCode.CAPTURE_FAILED,
                CameraXCaptureBackend.mapImageCaptureException(
                        new ImageCaptureException(
                                ImageCapture.ERROR_CAPTURE_FAILED, sensitiveToken, null)));
        assertEquals(
                CameraErrorCode.CAPTURE_FAILED,
                CameraXCaptureBackend.mapImageCaptureException(
                        new ImageCaptureException(
                                ImageCapture.ERROR_UNKNOWN, sensitiveToken, null)));
        assertEquals(
                CameraErrorCode.CAPTURE_FAILED,
                CameraXCaptureBackend.mapImageCaptureException(null));

        for (CameraErrorCode code : CameraErrorCode.values()) {
            String userMessage = CameraErrorMapper.messageFor(code);
            assertFalse(userMessage.contains(sensitiveToken));
            assertFalse(userMessage.contains("content://"));
        }
    }

    @Test
    public void backendSelectsBackThenFrontCameraAndReportsUnavailableWhenNoneExists() {
        TestLifecycleOwner owner = new TestLifecycleOwner();
        owner.moveTo(Lifecycle.State.RESUMED);

        FakeCameraProviderClient backAndFront = new FakeCameraProviderClient(true, true);
        FakeUseCaseDriver driver1 = new FakeUseCaseDriver();
        CameraXCaptureBackend backBackend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(backAndFront),
                        (cfg, rot, exec) -> driver1);
        backBackend.resumePreview();
        assertTrue(backBackend.isBound());
        assertSame(CameraSelector.DEFAULT_BACK_CAMERA, backAndFront.lastBoundSelector);
        assertEquals(1, driver1.attachCount);

        FakeCameraProviderClient frontOnly = new FakeCameraProviderClient(false, true);
        FakeUseCaseDriver driver2 = new FakeUseCaseDriver();
        CameraXCaptureBackend frontBackend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(frontOnly),
                        (cfg, rot, exec) -> driver2);
        frontBackend.resumePreview();
        assertTrue(frontBackend.isBound());
        assertSame(CameraSelector.DEFAULT_FRONT_CAMERA, frontOnly.lastBoundSelector);

        FakeCameraProviderClient noCamera = new FakeCameraProviderClient(false, false);
        FakeUseCaseDriver driver3 = new FakeUseCaseDriver();
        CameraXCaptureBackend emptyBackend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(noCamera),
                        (cfg, rot, exec) -> driver3);
        emptyBackend.resumePreview();
        assertFalse(emptyBackend.isBound());
        assertEquals(0, noCamera.bindCount);

        RecordingCaptureCallback errorCallback = new RecordingCaptureCallback();
        emptyBackend.takePictureToStream(new ByteArrayOutputStream(), 0, errorCallback);
        assertEquals(0, errorCallback.successCount.get());
        assertEquals(
                Collections.singletonList(CameraErrorCode.CAMERA_UNAVAILABLE),
                errorCallback.errors);
    }

    @Test
    public void backendUpdatesLiveTargetRotationOnRealCameraXPreviewAndImageCapture() {
        TestLifecycleOwner owner = new TestLifecycleOwner();
        owner.moveTo(Lifecycle.State.RESUMED);

        FakeCameraProviderClient provider = new FakeCameraProviderClient(true, false);
        AtomicReference<CameraXCaptureBackend.RealUseCaseDriver> createdDriver =
                new AtomicReference<>();
        CameraXCaptureBackend backend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(provider),
                        (cfg, initialRotation, exec) -> {
                            CameraXCaptureBackend.RealUseCaseDriver realDriver =
                                    new CameraXCaptureBackend.RealUseCaseDriver(
                                            cfg, initialRotation, exec);
                            createdDriver.set(realDriver);
                            return realDriver;
                        });

        backend.setTargetRotationDegrees(90);
        backend.resumePreview();
        assertTrue(backend.isBound());
        assertNotNull(createdDriver.get());
        assertEquals(Surface.ROTATION_90, createdDriver.get().preview().getTargetRotation());
        assertEquals(Surface.ROTATION_90, createdDriver.get().imageCapture().getTargetRotation());

        backend.setTargetRotationDegrees(180);
        assertEquals(Surface.ROTATION_180, createdDriver.get().preview().getTargetRotation());
        assertEquals(Surface.ROTATION_180, createdDriver.get().imageCapture().getTargetRotation());

        backend.setTargetRotationDegrees(270);
        assertEquals(Surface.ROTATION_270, createdDriver.get().preview().getTargetRotation());
        assertEquals(Surface.ROTATION_270, createdDriver.get().imageCapture().getTargetRotation());

        backend.setTargetRotationDegrees(45);
        assertEquals(Surface.ROTATION_270, createdDriver.get().preview().getTargetRotation());
        assertEquals(Surface.ROTATION_270, createdDriver.get().imageCapture().getTargetRotation());

        backend.release();
        assertFalse(backend.isBound());
        assertEquals(1, provider.unbindCount);
        backend.release();
        assertEquals(1, provider.unbindCount);
    }

    @Test
    public void backendStreamsDirectlyToOutputStreamGuardsSingleShotAndBlocksCancelledDelivery()
            throws Exception {
        TestLifecycleOwner owner = new TestLifecycleOwner();
        owner.moveTo(Lifecycle.State.RESUMED);

        FakeCameraProviderClient provider = new FakeCameraProviderClient(true, true);
        FakeUseCaseDriver driver = new FakeUseCaseDriver();
        CameraXCaptureBackend backend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(provider),
                        (cfg, rot, exec) -> driver);
        backend.resumePreview();

        byte[] payload = "direct-stream-jpeg-bytes".getBytes(StandardCharsets.UTF_8);
        ByteArrayOutputStream target1 = new ByteArrayOutputStream();
        RecordingCaptureCallback cb1 = new RecordingCaptureCallback();
        backend.takePictureToStream(target1, 90, cb1);

        PendingCapture pending1 = driver.pollCapture();
        assertNotNull(pending1);
        assertSame(target1, pending1.options.getOutputStream());
        assertNull(pending1.options.getFile());
        assertNull(pending1.options.getContentResolver());
        assertNull(pending1.options.getSaveCollection());
        assertNull(pending1.options.getContentValues());
        assertEquals(Surface.ROTATION_90, driver.captureRotationAtTakePicture);
        assertEquals(Surface.ROTATION_0, driver.lastCaptureSurfaceRotation);
        assertEquals(Surface.ROTATION_0, driver.lastSurfaceRotation);

        pending1.options.getOutputStream().write(payload);
        pending1.callback.onImageSaved(new ImageCapture.OutputFileResults(null));
        // Duplicate callbacks from CameraX must be ignored by single-shot guard.
        pending1.callback.onImageSaved(new ImageCapture.OutputFileResults(null));
        pending1.callback.onError(
                new ImageCaptureException(ImageCapture.ERROR_CAPTURE_FAILED, "late", null));

        assertEquals(1, cb1.successCount.get());
        assertTrue(cb1.errors.isEmpty());
        assertTrue(Arrays.equals(payload, target1.toByteArray()));

        // Error path maps ImageCaptureException and suppresses subsequent callbacks.
        ByteArrayOutputStream target2 = new ByteArrayOutputStream();
        RecordingCaptureCallback cb2 = new RecordingCaptureCallback();
        backend.takePictureToStream(target2, 90, cb2);
        PendingCapture pending2 = driver.pollCapture();
        assertNotNull(pending2);
        pending2.callback.onError(
                new ImageCaptureException(
                        ImageCapture.ERROR_FILE_IO,
                        "/private/secret/temp.jpg",
                        new IOException("write failed")));
        pending2.callback.onImageSaved(new ImageCapture.OutputFileResults(null));
        assertEquals(0, cb2.successCount.get());
        assertEquals(
                Collections.singletonList(CameraErrorCode.SINK_WRITE_FAILED), cb2.errors);

        // CaptureHandle.cancel() blocks late success and late error delivery.
        ByteArrayOutputStream target3 = new ByteArrayOutputStream();
        RecordingCaptureCallback cb3 = new RecordingCaptureCallback();
        CameraCaptureBackend.CaptureHandle handle3 =
                backend.takePictureToStream(target3, 90, cb3);
        PendingCapture pending3 = driver.pollCapture();
        assertNotNull(pending3);
        handle3.cancel();
        pending3.callback.onImageSaved(new ImageCapture.OutputFileResults(null));
        pending3.callback.onError(
                new ImageCaptureException(ImageCapture.ERROR_CAPTURE_FAILED, "late", null));
        assertEquals(0, cb3.successCount.get());
        assertTrue(cb3.errors.isEmpty());

        // Capture while paused immediately invokes CAMERA_UNAVAILABLE without hanging.
        backend.pausePreview();
        RecordingCaptureCallback pausedCb = new RecordingCaptureCallback();
        backend.takePictureToStream(new ByteArrayOutputStream(), 0, pausedCb);
        assertEquals(
                Collections.singletonList(CameraErrorCode.CAMERA_UNAVAILABLE), pausedCb.errors);

        // Capture after release immediately invokes CAMERA_UNAVAILABLE.
        backend.release();
        RecordingCaptureCallback releasedCb = new RecordingCaptureCallback();
        backend.takePictureToStream(new ByteArrayOutputStream(), 0, releasedCb);
        assertEquals(
                Collections.singletonList(CameraErrorCode.CAMERA_UNAVAILABLE), releasedCb.errors);
    }

    @Test
    public void backendPreventsLateBindWhenPauseOrReleaseRacesWithAsyncProviderFuture() {
        TestLifecycleOwner owner = new TestLifecycleOwner();
        owner.moveTo(Lifecycle.State.RESUMED);

        // Case 1: pausePreview() occurs before async provider future resolves.
        ManualListenableFuture<CameraXCaptureBackend.CameraProviderClient> pauseFuture =
                new ManualListenableFuture<>();
        FakeCameraProviderClient provider1 = new FakeCameraProviderClient(true, true);
        FakeUseCaseDriver driver1 = new FakeUseCaseDriver();
        CameraXCaptureBackend pauseBackend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> pauseFuture,
                        (cfg, rot, exec) -> driver1);

        pauseBackend.resumePreview();
        pauseBackend.pausePreview();
        pauseFuture.complete(provider1);

        assertFalse(pauseBackend.isBound());
        assertEquals(0, provider1.bindCount);
        assertEquals(0, provider1.unbindCount);

        // Resuming after late resolution binds cleanly using cached provider.
        pauseBackend.resumePreview();
        assertTrue(pauseBackend.isBound());
        assertEquals(1, provider1.bindCount);

        // Case 2: release() occurs before async provider future resolves.
        ManualListenableFuture<CameraXCaptureBackend.CameraProviderClient> releaseFuture =
                new ManualListenableFuture<>();
        FakeCameraProviderClient provider2 = new FakeCameraProviderClient(true, true);
        FakeUseCaseDriver driver2 = new FakeUseCaseDriver();
        CameraXCaptureBackend releaseBackend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> releaseFuture,
                        (cfg, rot, exec) -> driver2);

        releaseBackend.resumePreview();
        releaseBackend.release();
        releaseFuture.complete(provider2);

        assertFalse(releaseBackend.isBound());
        assertEquals(0, provider2.bindCount);
        assertEquals(0, provider2.unbindCount);

        // Subsequent resume after release is ignored.
        releaseBackend.resumePreview();
        assertFalse(releaseBackend.isBound());
        assertEquals(0, provider2.bindCount);

        // Case 3: failed provider future does not throw and keeps backend safely unbound.
        ManualListenableFuture<CameraXCaptureBackend.CameraProviderClient> failedFuture =
                new ManualListenableFuture<>();
        CameraXCaptureBackend failedBackend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> failedFuture,
                        (cfg, rot, exec) -> new FakeUseCaseDriver());
        failedBackend.resumePreview();
        failedFuture.fail(new IllegalStateException("/secret/camera-init-failed"));
        assertFalse(failedBackend.isBound());
        assertFalse(failedBackend.toString().contains("/secret/"));

        RecordingCaptureCallback cb = new RecordingCaptureCallback();
        failedBackend.takePictureToStream(new ByteArrayOutputStream(), 0, cb);
        assertEquals(Collections.singletonList(CameraErrorCode.CAMERA_UNAVAILABLE), cb.errors);
    }

    @Test
    public void coordinatorHandlesFullLifecyclePauseResumeRotationAndThreePageCapture()
            throws Exception {
        Application app = RuntimeEnvironment.getApplication();
        ShadowPackageManager shadowPm = Shadows.shadowOf(app.getPackageManager());
        ShadowApplication shadowApp = Shadows.shadowOf(app);
        shadowPm.setSystemFeature(PackageManager.FEATURE_CAMERA_ANY, true);
        shadowApp.grantPermissions(Manifest.permission.CAMERA);

        TestLifecycleOwner owner = new TestLifecycleOwner();
        owner.moveTo(Lifecycle.State.STARTED);

        FakeCameraProviderClient provider = new FakeCameraProviderClient(true, true);
        FakeUseCaseDriver driver = new FakeUseCaseDriver();
        CameraXCaptureBackend backend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(provider),
                        (cfg, rot, exec) -> driver);

        InMemoryIntakeSink sink = new InMemoryIntakeSink();
        RecordingSessionListener listener = new RecordingSessionListener();
        CameraSessionController controller =
                new CameraSessionController(
                        sink,
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionBridge.evaluate(app, false, false),
                        0,
                        DIRECT,
                        DIRECT,
                        listener);
        CameraSessionCoordinator coordinator = new CameraSessionCoordinator(app, owner, controller);

        // STARTED -> start() attaches observer once and binds preview.
        CameraSessionSummary started = coordinator.start();
        assertEquals(CameraSessionPhase.READY, started.phase());
        assertEquals(1, owner.registry.getObserverCount());
        assertTrue(coordinator.isObserverAttached());
        assertTrue(backend.isBound());

        // STARTED -> RESUMED stays READY cleanly.
        owner.handleEvent(Lifecycle.Event.ON_RESUME);
        assertEquals(CameraSessionPhase.READY, coordinator.snapshot().phase());

        // Page 1 commits end-to-end via OutputFileOptions -> CameraSinkOutputStream -> IntakeSink.
        byte[] page1 = "eln-lab-notebook-page-01".getBytes(StandardCharsets.UTF_8);
        assertTrue(coordinator.captureNext());
        PendingCapture shot1 = driver.pollCapture();
        assertNotNull(shot1);
        shot1.options.getOutputStream().write(page1);
        shot1.callback.onImageSaved(new ImageCapture.OutputFileResults(null));
        assertEquals(1, coordinator.snapshot().committedCount());
        assertEquals(sha256Hex(page1), coordinator.snapshot().committedReceipts().get(0).sha256());

        // Start page 2 (in-flight), write partial bytes, then ON_PAUSE cancels it and preserves page 1.
        assertTrue(coordinator.captureNext());
        PendingCapture shot2InFlight = driver.pollCapture();
        assertNotNull(shot2InFlight);
        shot2InFlight.options.getOutputStream().write("partial-bytes".getBytes(StandardCharsets.UTF_8));

        owner.handleEvent(Lifecycle.Event.ON_PAUSE);
        assertEquals(CameraSessionPhase.PAUSED, coordinator.snapshot().phase());
        assertFalse(backend.isBound());
        assertEquals(1, coordinator.snapshot().committedCount());
        assertEquals(CameraErrorCode.SESSION_PAUSED, listener.lastShot().errorCode());

        // Late callback from cancelled in-flight shot must be dropped cleanly.
        shot2InFlight.callback.onImageSaved(new ImageCapture.OutputFileResults(null));
        assertEquals(1, coordinator.snapshot().committedCount());

        // ON_RESUME re-binds camera and preserves committed slot 0.
        owner.handleEvent(Lifecycle.Event.ON_RESUME);
        assertEquals(CameraSessionPhase.READY, coordinator.snapshot().phase());
        assertTrue(backend.isBound());
        assertEquals(1, coordinator.snapshot().committedCount());

        // Update rotation from Surface.ROTATION_*, direct degrees, and orientation sensor.
        assertTrue(coordinator.onSurfaceRotationChanged(Surface.ROTATION_90));
        assertEquals(90, coordinator.snapshot().targetRotationDegrees());
        assertEquals(Surface.ROTATION_90, driver.lastSurfaceRotation);

        assertTrue(coordinator.onRotationDegreesChanged(180));
        assertEquals(180, coordinator.snapshot().targetRotationDegrees());
        assertEquals(Surface.ROTATION_180, driver.lastSurfaceRotation);

        assertTrue(coordinator.onOrientationSensorChanged(90));
        assertEquals(270, coordinator.snapshot().targetRotationDegrees());
        assertEquals(Surface.ROTATION_270, driver.lastSurfaceRotation);

        int rotationEventsBeforeUnknown = listener.rotations.size();
        assertTrue(
                coordinator.onOrientationSensorChanged(
                        OrientationEventListener.ORIENTATION_UNKNOWN));
        assertEquals(270, coordinator.snapshot().targetRotationDegrees());
        assertEquals(rotationEventsBeforeUnknown, listener.rotations.size());

        // Start a capture and cancel it cleanly via coordinator before completing pages 2 and 3.
        assertTrue(coordinator.captureNext());
        PendingCapture cancelledShot = driver.pollCapture();
        assertNotNull(cancelledShot);
        assertTrue(coordinator.cancelActiveCapture());
        assertEquals(CameraErrorCode.CANCELLED, listener.lastShot().errorCode());
        assertEquals(CameraSessionPhase.READY, coordinator.snapshot().phase());

        // Complete pages 2 and 3 to reach 3-page continuous capture.
        byte[] page2 = "eln-lab-notebook-page-02-chromatography".getBytes(StandardCharsets.UTF_8);
        byte[] page2Retake =
                "eln-lab-notebook-page-02-chromatography-retake".getBytes(StandardCharsets.UTF_8);
        byte[] page3 = "eln-lab-notebook-page-03-spectrum".getBytes(StandardCharsets.UTF_8);

        assertTrue(coordinator.captureNext());
        PendingCapture shot2 = driver.pollCapture();
        assertNotNull(shot2);
        shot2.options.getOutputStream().write(page2);
        shot2.callback.onImageSaved(new ImageCapture.OutputFileResults(null));

        // Retake slot 1 through coordinator and verify in-place replacement with distinct file ID.
        String oldSlot1Id = coordinator.snapshot().committedReceipts().get(1).localFileId();
        assertTrue(coordinator.retakeSlot(1));
        PendingCapture retake2 = driver.pollCapture();
        assertNotNull(retake2);
        retake2.options.getOutputStream().write(page2Retake);
        retake2.callback.onImageSaved(new ImageCapture.OutputFileResults(null));
        assertNotEquals(
                oldSlot1Id, coordinator.snapshot().committedReceipts().get(1).localFileId());

        assertTrue(coordinator.captureNext());
        PendingCapture shot3 = driver.pollCapture();
        assertNotNull(shot3);
        shot3.options.getOutputStream().write(page3);
        shot3.callback.onImageSaved(new ImageCapture.OutputFileResults(null));

        // finish() detaches observer cleanly, releases backend, and delivers 3 verified receipts.
        CameraSessionSummary finished = coordinator.finish();
        assertEquals(CameraSessionPhase.FINISHED, finished.phase());
        assertEquals(0, owner.registry.getObserverCount());
        assertFalse(coordinator.isObserverAttached());
        assertFalse(backend.isBound());
        assertEquals(3, finished.committedCount());
        assertEquals(270, finished.slots().get(1).rotationDegrees());
        assertEquals(270, finished.slots().get(2).rotationDegrees());

        List<IntakeSink.Receipt> receipts = finished.committedReceipts();
        assertNotEquals(receipts.get(0).localFileId(), receipts.get(1).localFileId());
        assertNotEquals(receipts.get(1).localFileId(), receipts.get(2).localFileId());
        assertEquals(sha256Hex(page1), receipts.get(0).sha256());
        assertEquals(sha256Hex(page2Retake), receipts.get(1).sha256());
        assertEquals(sha256Hex(page3), receipts.get(2).sha256());

        // Subsequent ON_DESTROY does not disturb finished summary.
        owner.handleEvent(Lifecycle.Event.ON_DESTROY);
        assertEquals(CameraSessionPhase.FINISHED, coordinator.snapshot().phase());
        assertEquals(0, owner.registry.getObserverCount());
    }

    @Test
    public void coordinatorDetachesOnDestroyCancelSessionAndRefreshesPermissionState() {
        Application app = RuntimeEnvironment.getApplication();
        ShadowPackageManager shadowPm = Shadows.shadowOf(app.getPackageManager());
        ShadowApplication shadowApp = Shadows.shadowOf(app);
        shadowPm.setSystemFeature(PackageManager.FEATURE_CAMERA_ANY, true);
        shadowApp.denyPermissions(Manifest.permission.CAMERA);

        TestLifecycleOwner owner = new TestLifecycleOwner();
        owner.moveTo(Lifecycle.State.RESUMED);

        FakeCameraProviderClient provider = new FakeCameraProviderClient(true, false);
        FakeUseCaseDriver driver = new FakeUseCaseDriver();
        CameraXCaptureBackend backend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(provider),
                        (cfg, rot, exec) -> driver);

        CameraSessionController controller =
                new CameraSessionController(
                        new InMemoryIntakeSink(),
                        backend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionBridge.evaluate(app, false, false),
                        0,
                        DIRECT,
                        DIRECT,
                        CameraSessionListener.noop());
        CameraSessionCoordinator coordinator = new CameraSessionCoordinator(app, owner, controller);

        CameraSessionSummary blocked = coordinator.start();
        assertEquals(CameraSessionPhase.PERMISSION_BLOCKED, blocked.phase());
        assertEquals(1, owner.registry.getObserverCount());
        assertFalse(backend.isBound());

        // Grant permission dynamically and refresh via Activity overload -> binds and enters READY.
        try (ActivityController<AppCompatActivity> activityController =
                Robolectric.buildActivity(AppCompatActivity.class).setup()) {
            shadowApp.grantPermissions(Manifest.permission.CAMERA);
            CameraSessionSummary ready =
                    coordinator.refreshPermissionState(activityController.get(), true);
            assertEquals(CameraSessionPhase.READY, ready.phase());
            assertEquals(CameraPermissionState.GRANTED, ready.permissionState());
            assertTrue(backend.isBound());
        }

        // Deny permission dynamically and refresh via boolean overload -> pauses preview.
        shadowApp.denyPermissions(Manifest.permission.CAMERA);
        CameraSessionSummary reblocked = coordinator.refreshPermissionState(false, true);
        assertEquals(CameraSessionPhase.PERMISSION_BLOCKED, reblocked.phase());
        assertEquals(CameraPermissionState.DENIED_PERMANENTLY, reblocked.permissionState());
        assertFalse(backend.isBound());

        // ON_DESTROY detaches observer, cancels session, and releases backend.
        owner.handleEvent(Lifecycle.Event.ON_DESTROY);
        assertEquals(0, owner.registry.getObserverCount());
        assertFalse(coordinator.isObserverAttached());
        assertEquals(CameraSessionPhase.CANCELLED, coordinator.snapshot().phase());
        assertFalse(backend.isBound());

        // Explicit cancelSession() also detaches observer cleanly.
        TestLifecycleOwner cancelOwner = new TestLifecycleOwner();
        cancelOwner.moveTo(Lifecycle.State.RESUMED);
        shadowApp.grantPermissions(Manifest.permission.CAMERA);
        FakeCameraProviderClient cancelProvider = new FakeCameraProviderClient(true, false);
        CameraXCaptureBackend cancelBackend =
                new CameraXCaptureBackend(
                        cancelOwner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(cancelProvider),
                        (cfg, rot, exec) -> new FakeUseCaseDriver());
        CameraSessionController cancelController =
                new CameraSessionController(
                        new InMemoryIntakeSink(),
                        cancelBackend,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        CameraSessionListener.noop());
        CameraSessionCoordinator cancelCoordinator =
                new CameraSessionCoordinator(app, cancelOwner, cancelController);
        cancelCoordinator.start();
        assertEquals(1, cancelOwner.registry.getObserverCount());
        assertTrue(cancelBackend.isBound());

        CameraSessionSummary cancelled = cancelCoordinator.cancelSession();
        assertEquals(CameraSessionPhase.CANCELLED, cancelled.phase());
        assertEquals(0, cancelOwner.registry.getObserverCount());
        assertFalse(cancelCoordinator.isObserverAttached());
        assertFalse(cancelBackend.isBound());
    }

    @Test
    public void backendMapsCameraInUsePreservesPreviewRotationAndGuardsAsyncAndDestroyedBindRaces() {
        // P2-8: CameraUnavailableException(CAMERA_IN_USE) maps to CAMERA_IN_USE.
        assertEquals(
                CameraErrorCode.CAMERA_IN_USE,
                CameraXCaptureBackend.mapImageCaptureException(
                        new ImageCaptureException(
                                ImageCapture.ERROR_CAPTURE_FAILED,
                                "in use",
                                new CameraUnavailableException(
                                        CameraUnavailableException.CAMERA_IN_USE))));

        // P1-4: Stale shot rotation (0) does NOT clobber live preview rotation (90) and restores ImageCapture rotation.
        TestLifecycleOwner owner = new TestLifecycleOwner();
        owner.moveTo(Lifecycle.State.RESUMED);
        FakeCameraProviderClient provider = new FakeCameraProviderClient(true, false);
        FakeUseCaseDriver driver = new FakeUseCaseDriver();
        CameraXCaptureBackend backend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(provider),
                        (cfg, rot, exec) -> driver);
        backend.resumePreview();
        backend.setTargetRotationDegrees(90);
        assertEquals(Surface.ROTATION_90, driver.lastSurfaceRotation);

        RecordingCaptureCallback cb = new RecordingCaptureCallback();
        backend.takePictureToStream(new ByteArrayOutputStream(), 0, cb);
        PendingCapture shot = driver.pollCapture();
        assertNotNull(shot);
        assertEquals(Surface.ROTATION_90, driver.lastSurfaceRotation);
        assertEquals(Surface.ROTATION_0, driver.captureRotationAtTakePicture);
        assertEquals(Surface.ROTATION_90, driver.lastCaptureSurfaceRotation);

        // P2-5: Destroyed lifecycle is rejected before creating or binding use cases.
        TestLifecycleOwner destroyedOwner = new TestLifecycleOwner();
        destroyedOwner.moveTo(Lifecycle.State.CREATED);
        destroyedOwner.moveTo(Lifecycle.State.DESTROYED);
        FakeCameraProviderClient destroyedProvider = new FakeCameraProviderClient(true, false);
        AtomicInteger createdDrivers = new AtomicInteger(0);
        CameraXCaptureBackend destroyedBackend =
                new CameraXCaptureBackend(
                        destroyedOwner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(destroyedProvider),
                        (cfg, rot, exec) -> {
                            createdDrivers.incrementAndGet();
                            return new FakeUseCaseDriver();
                        });
        destroyedBackend.resumePreview();
        assertFalse(destroyedBackend.isBound());
        assertEquals(0, createdDrivers.get());
        assertEquals(0, destroyedProvider.bindCount);

        // bindToLifecycle throwing IllegalStateException cleans up safely without crashing.
        FakeCameraProviderClient throwingProvider = new FakeCameraProviderClient(true, false);
        throwingProvider.throwOnBind = new IllegalStateException("camera busy");
        FakeUseCaseDriver throwingDriver = new FakeUseCaseDriver();
        CameraXCaptureBackend throwingBackend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(throwingProvider),
                        (cfg, rot, exec) -> throwingDriver);
        throwingBackend.resumePreview();
        assertFalse(throwingBackend.isBound());
        assertEquals(1, throwingDriver.detachCount);
        assertEquals(1, throwingProvider.unbindCount);

        // Queued async mainExecutor: release() before queued bind runs prevents binding cleanly.
        Deque<Runnable> queuedMain = new ArrayDeque<>();
        FakeCameraProviderClient asyncProvider = new FakeCameraProviderClient(true, false);
        ManualListenableFuture<CameraXCaptureBackend.CameraProviderClient> pendingFuture =
                new ManualListenableFuture<>();
        CameraXCaptureBackend asyncBackend =
                new CameraXCaptureBackend(
                        owner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        queuedMain::addLast,
                        DIRECT,
                        () -> pendingFuture,
                        (cfg, rot, exec) -> new FakeUseCaseDriver());
        asyncBackend.resumePreview();
        // Capture while provider future is still pending returns CAMERA_UNAVAILABLE immediately.
        RecordingCaptureCallback pendingCb = new RecordingCaptureCallback();
        asyncBackend.takePictureToStream(new ByteArrayOutputStream(), 0, pendingCb);
        assertEquals(
                Collections.singletonList(CameraErrorCode.CAMERA_UNAVAILABLE), pendingCb.errors);

        pendingFuture.complete(asyncProvider);
        asyncBackend.release();
        while (!queuedMain.isEmpty()) {
            queuedMain.pollFirst().run();
        }
        assertFalse(asyncBackend.isBound());
        assertEquals(0, asyncProvider.bindCount);
        assertEquals(0, asyncProvider.unbindCount);
    }

    @Test
    public void coordinatorHandlesDestroyedStartOffMainThreadFinishAndUnchangedOrientationShortCircuit()
            throws Exception {
        Application app = RuntimeEnvironment.getApplication();
        ShadowPackageManager shadowPm = Shadows.shadowOf(app.getPackageManager());
        ShadowApplication shadowApp = Shadows.shadowOf(app);
        shadowPm.setSystemFeature(PackageManager.FEATURE_CAMERA_ANY, true);
        shadowApp.grantPermissions(Manifest.permission.CAMERA);

        // Starting coordinator on already-DESTROYED LifecycleOwner immediately cancels session.
        TestLifecycleOwner destroyedOwner = new TestLifecycleOwner();
        destroyedOwner.moveTo(Lifecycle.State.CREATED);
        destroyedOwner.moveTo(Lifecycle.State.DESTROYED);
        FakeCameraProviderClient provider1 = new FakeCameraProviderClient(true, false);
        CameraXCaptureBackend backend1 =
                new CameraXCaptureBackend(
                        destroyedOwner,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(provider1),
                        (cfg, rot, exec) -> new FakeUseCaseDriver());
        CameraSessionController controller1 =
                new CameraSessionController(
                        new InMemoryIntakeSink(),
                        backend1,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        CameraSessionListener.noop());
        CameraSessionCoordinator destroyedCoordinator =
                new CameraSessionCoordinator(app, destroyedOwner, controller1);
        CameraSessionSummary destroyedSummary = destroyedCoordinator.start();
        assertEquals(CameraSessionPhase.CANCELLED, destroyedSummary.phase());
        assertFalse(destroyedCoordinator.isObserverAttached());
        assertEquals(0, destroyedOwner.registry.getObserverCount());

        // P1-1 & P2-7: Off-main-thread finish() terminates controller without crashing and schedules main-thread detach;
        // repeated unchanged orientation ticks do not spam backend setTargetRotation.
        TestLifecycleOwner owner2 = new TestLifecycleOwner();
        owner2.moveTo(Lifecycle.State.RESUMED);
        FakeCameraProviderClient provider2 = new FakeCameraProviderClient(true, false);
        FakeUseCaseDriver driver2 = new FakeUseCaseDriver();
        CameraXCaptureBackend backend2 =
                new CameraXCaptureBackend(
                        owner2,
                        NOOP_SURFACE_PROVIDER,
                        CameraCaptureConfig.defaults(),
                        DIRECT,
                        DIRECT,
                        () -> ManualListenableFuture.completed(provider2),
                        (cfg, rot, exec) -> driver2);
        CameraSessionController controller2 =
                new CameraSessionController(
                        new InMemoryIntakeSink(),
                        backend2,
                        CameraCaptureConfig.defaults(),
                        CameraPermissionState.GRANTED,
                        0,
                        DIRECT,
                        DIRECT,
                        CameraSessionListener.noop());
        Deque<Runnable> mainQueue = new ArrayDeque<>();
        CameraSessionCoordinator coordinator2 =
                new CameraSessionCoordinator(app, owner2, controller2, mainQueue::addLast);
        coordinator2.start();
        assertEquals(1, owner2.registry.getObserverCount());

        int rotSetCallsAfterStart = driver2.setTargetRotationCalls;
        for (int i = 0; i < 10; i++) {
            assertTrue(coordinator2.onOrientationSensorChanged(5));
            assertTrue(
                    coordinator2.onOrientationSensorChanged(
                            OrientationEventListener.ORIENTATION_UNKNOWN));
        }
        assertEquals(rotSetCallsAfterStart, driver2.setTargetRotationCalls);

        AtomicReference<Throwable> bgError = new AtomicReference<>();
        AtomicReference<CameraSessionSummary> bgResult = new AtomicReference<>();
        Thread bgThread =
                new Thread(
                        () -> {
                            try {
                                bgResult.set(coordinator2.finish());
                            } catch (Throwable error) {
                                bgError.set(error);
                            }
                        },
                        "n06-bg-finish-test");
        bgThread.start();
        bgThread.join(5000);
        assertNull(bgError.get());
        assertNotNull(bgResult.get());
        assertEquals(CameraSessionPhase.FINISHED, bgResult.get().phase());
        assertFalse(backend2.isBound());
        assertFalse(mainQueue.isEmpty());
        while (!mainQueue.isEmpty()) {
            mainQueue.pollFirst().run();
        }
        assertEquals(0, owner2.registry.getObserverCount());
        assertFalse(coordinator2.isObserverAttached());
    }

    private static String sha256Hex(byte[] data) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] hash = md.digest(data);
            char[] hex = "0123456789abcdef".toCharArray();
            char[] out = new char[hash.length * 2];
            for (int i = 0; i < hash.length; i++) {
                int v = hash[i] & 0xFF;
                out[i * 2] = hex[v >>> 4];
                out[i * 2 + 1] = hex[v & 0x0F];
            }
            return new String(out);
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private static final class TestLifecycleOwner implements LifecycleOwner {
        final LifecycleRegistry registry = new LifecycleRegistry(this);

        @Override
        @NonNull
        public Lifecycle getLifecycle() {
            return registry;
        }

        void moveTo(Lifecycle.State state) {
            registry.setCurrentState(state);
        }

        void handleEvent(Lifecycle.Event event) {
            registry.handleLifecycleEvent(event);
        }
    }

    private static final class FakeCameraProviderClient
            implements CameraXCaptureBackend.CameraProviderClient {
        private final boolean hasBack;
        private final boolean hasFront;
        int bindCount = 0;
        int unbindCount = 0;
        CameraSelector lastBoundSelector = null;
        RuntimeException throwOnBind = null;

        FakeCameraProviderClient(boolean hasBack, boolean hasFront) {
            this.hasBack = hasBack;
            this.hasFront = hasFront;
        }

        @Override
        public boolean hasCamera(CameraSelector selector) {
            if (selector == CameraSelector.DEFAULT_BACK_CAMERA) {
                return hasBack;
            }
            if (selector == CameraSelector.DEFAULT_FRONT_CAMERA) {
                return hasFront;
            }
            return false;
        }

        @Override
        public void bindToLifecycle(
                LifecycleOwner lifecycleOwner,
                CameraSelector selector,
                CameraXCaptureBackend.UseCaseDriver driver) {
            if (throwOnBind != null) {
                throw throwOnBind;
            }
            bindCount++;
            lastBoundSelector = selector;
        }

        @Override
        public void unbind(CameraXCaptureBackend.UseCaseDriver driver) {
            unbindCount++;
        }
    }

    private static final class PendingCapture {
        final ImageCapture.OutputFileOptions options;
        final ImageCapture.OnImageSavedCallback callback;

        PendingCapture(
                ImageCapture.OutputFileOptions options,
                ImageCapture.OnImageSavedCallback callback) {
            this.options = options;
            this.callback = callback;
        }
    }

    private static final class FakeUseCaseDriver implements CameraXCaptureBackend.UseCaseDriver {
        int attachCount = 0;
        int detachCount = 0;
        int setTargetRotationCalls = 0;
        int lastSurfaceRotation = Surface.ROTATION_0;
        int lastCaptureSurfaceRotation = Surface.ROTATION_0;
        int captureRotationAtTakePicture = Surface.ROTATION_0;
        final Deque<PendingCapture> pendingCaptures = new ArrayDeque<>();

        @Override
        public void attachSurfaceProvider(Preview.SurfaceProvider surfaceProvider) {
            attachCount++;
        }

        @Override
        public void setTargetRotation(int surfaceRotation) {
            setTargetRotationCalls++;
            lastSurfaceRotation = surfaceRotation;
            lastCaptureSurfaceRotation = surfaceRotation;
        }

        @Override
        public void setCaptureTargetRotation(int surfaceRotation) {
            lastCaptureSurfaceRotation = surfaceRotation;
        }

        @Override
        public void takePicture(
                ImageCapture.OutputFileOptions outputFileOptions,
                Executor executor,
                ImageCapture.OnImageSavedCallback callback) {
            captureRotationAtTakePicture = lastCaptureSurfaceRotation;
            pendingCaptures.addLast(new PendingCapture(outputFileOptions, callback));
        }

        @Override
        public void detachSurfaceProvider() {
            detachCount++;
        }

        PendingCapture pollCapture() {
            return pendingCaptures.pollFirst();
        }
    }

    private static final class RecordingCaptureCallback
            implements CameraCaptureBackend.CaptureCallback {
        final AtomicInteger successCount = new AtomicInteger(0);
        final List<CameraErrorCode> errors = new ArrayList<>();

        @Override
        public void onStreamWritten() {
            successCount.incrementAndGet();
        }

        @Override
        public void onCaptureError(CameraErrorCode errorCode) {
            errors.add(errorCode);
        }
    }

    private static final class RecordingSessionListener implements CameraSessionListener {
        final List<CameraShotResult> shots = new ArrayList<>();
        final List<Integer> rotations = new ArrayList<>();

        @Override
        public void onShotCompleted(CameraShotResult result, CameraSessionSummary summary) {
            shots.add(result);
        }

        @Override
        public void onRotationChanged(int rotationDegrees) {
            rotations.add(rotationDegrees);
        }

        CameraShotResult lastShot() {
            return shots.isEmpty() ? null : shots.get(shots.size() - 1);
        }
    }

    private static final class InMemoryIntakeSink implements IntakeSink {
        @Override
        public Slot begin(int position, String displayName, String mediaType) {
            return new MemorySlot(displayName, mediaType);
        }

        private static final class MemorySlot implements Slot {
            private final String displayName;
            private final String mediaType;
            private final ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            private boolean outputClosed = false;

            MemorySlot(String displayName, String mediaType) {
                this.displayName = displayName;
                this.mediaType = mediaType;
            }

            @Override
            public OutputStream openOutput() {
                return new OutputStream() {
                    @Override
                    public void write(int b) {
                        buffer.write(b);
                    }

                    @Override
                    public void write(byte[] b, int off, int len) {
                        buffer.write(b, off, len);
                    }

                    @Override
                    public void close() {
                        outputClosed = true;
                    }
                };
            }

            @Override
            public Receipt commit() throws IOException {
                if (!outputClosed) {
                    throw new IOException("OUTPUT_NOT_CLOSED");
                }
                byte[] bytes = buffer.toByteArray();
                return new Receipt(
                        "file-" + UUID.randomUUID(),
                        displayName,
                        bytes.length,
                        sha256Hex(bytes),
                        mediaType);
            }

            @Override
            public void close() {
                outputClosed = true;
            }
        }
    }

    private static final class ManualListenableFuture<T> implements ListenableFuture<T> {
        private final List<ListenerEntry> listeners = new ArrayList<>();
        private boolean done = false;
        private T value = null;
        private Throwable failure = null;

        static <T> ManualListenableFuture<T> completed(T result) {
            ManualListenableFuture<T> future = new ManualListenableFuture<>();
            future.complete(result);
            return future;
        }

        void complete(T result) {
            List<ListenerEntry> toNotify;
            synchronized (this) {
                if (done) {
                    return;
                }
                done = true;
                value = result;
                toNotify = new ArrayList<>(listeners);
                listeners.clear();
            }
            for (ListenerEntry entry : toNotify) {
                entry.executor.execute(entry.listener);
            }
        }

        void fail(Throwable error) {
            List<ListenerEntry> toNotify;
            synchronized (this) {
                if (done) {
                    return;
                }
                done = true;
                failure = error;
                toNotify = new ArrayList<>(listeners);
                listeners.clear();
            }
            for (ListenerEntry entry : toNotify) {
                entry.executor.execute(entry.listener);
            }
        }

        @Override
        public void addListener(@NonNull Runnable listener, @NonNull Executor executor) {
            boolean notifyNow;
            synchronized (this) {
                if (done) {
                    notifyNow = true;
                } else {
                    listeners.add(new ListenerEntry(listener, executor));
                    notifyNow = false;
                }
            }
            if (notifyNow) {
                executor.execute(listener);
            }
        }

        @Override
        public boolean cancel(boolean mayInterruptIfRunning) {
            return false;
        }

        @Override
        public boolean isCancelled() {
            return false;
        }

        @Override
        public boolean isDone() {
            synchronized (this) {
                return done;
            }
        }

        @Override
        public T get() throws ExecutionException {
            synchronized (this) {
                if (!done) {
                    throw new IllegalStateException("FUTURE_NOT_COMPLETED");
                }
                if (failure != null) {
                    throw new ExecutionException(failure);
                }
                return value;
            }
        }

        @Override
        public T get(long timeout, @NonNull TimeUnit unit)
                throws ExecutionException, TimeoutException {
            if (!isDone()) {
                throw new TimeoutException("FUTURE_NOT_COMPLETED");
            }
            return get();
        }

        private static final class ListenerEntry {
            final Runnable listener;
            final Executor executor;

            ListenerEntry(Runnable listener, Executor executor) {
                this.listener = listener;
                this.executor = executor;
            }
        }
    }
}
