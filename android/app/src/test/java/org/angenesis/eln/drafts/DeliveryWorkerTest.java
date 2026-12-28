package org.angenesis.eln.drafts;

import static org.junit.Assert.*;

import android.content.Context;
import androidx.work.Configuration;
import androidx.work.Data;
import androidx.work.ListenableWorker;
import androidx.work.WorkInfo;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerFactory;
import androidx.work.WorkerParameters;
import androidx.work.testing.SynchronousExecutor;
import androidx.work.testing.WorkManagerTestInitHelper;
import java.io.IOException;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.angenesis.eln.session.SessionFence;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class DeliveryWorkerTest {
    private final SessionFence fence = new SessionFence();
    private final SessionFence.Partition partition = new SessionFence.Partition("synthetic", "alice", "private");
    private final String key = UUID.randomUUID().toString();

    private SessionFence.Lease activate() throws IOException {
        return fence.activate(fence.lock(), partition, Long.MAX_VALUE, System.currentTimeMillis());
    }

    @Test public void queuePreservesOnlyRandomIdsAndWaitsForNetworkAndInitialDelay() throws Exception {
        Context app = RuntimeEnvironment.getApplication();
        var executions = new AtomicInteger();
        var observed = new AtomicReference<Data>();
        var config = new Configuration.Builder().setExecutor(new SynchronousExecutor())
            .setWorkerFactory(new WorkerFactory() {
                @Override public ListenableWorker createWorker(Context context, String type, WorkerParameters params) {
                    if (!DeliveryWorker.class.getName().equals(type)) return null;
                    return new Worker(context, params) {
                        @Override public Result doWork() {
                            executions.incrementAndGet();
                            observed.set(getInputData());
                            return Result.success();
                        }
                    };
                }
            }).build();
        WorkManagerTestInitHelper.initializeTestWorkManager(app, config);
        try {
            var manager = WorkManager.getInstance(app);
            var driver = WorkManagerTestInitHelper.getTestDriver(app);
            assertNotNull(driver);
            var lease = activate();
            var run = new DeliveryWorker.Run(lease.generation(), UUID.randomUUID(), true);
            var name = DeliveryWorker.enqueue(manager, run, key, true);
            var first = manager.getWorkInfosForUniqueWork(name).get(10, TimeUnit.SECONDS).get(0);
            assertEquals(name, DeliveryWorker.enqueue(manager, run, key, false));
            var jobs = manager.getWorkInfosForUniqueWork(name).get(10, TimeUnit.SECONDS);
            assertEquals(1, jobs.size());
            assertEquals(first.getId(), jobs.get(0).getId());
            assertEquals(WorkInfo.State.ENQUEUED, first.getState());
            assertEquals(0, executions.get());
            driver.setInitialDelayMet(first.getId());
            assertEquals(0, executions.get());
            driver.setAllConstraintsMet(first.getId());
            assertEquals(1, executions.get());
            assertEquals(WorkInfo.State.SUCCEEDED,
                manager.getWorkInfoById(first.getId()).get(10, TimeUnit.SECONDS).getState());
            var data = observed.get();
            assertEquals(Set.of("operation", "run"), data.getKeyValueMap().keySet());
            assertEquals(key, DeliveryWorker.selected(data, run, lease));
            assertEquals(run.wake().toString(), data.getString("run"));
            assertFalse(name.contains(lease.generation().toString()));
            // Cancel only this activation. A newly approved wakeup for another run survives.
            var nextRun = new DeliveryWorker.Run(activate().generation(), UUID.randomUUID(), false);
            var oldName = DeliveryWorker.enqueue(manager, run, UUID.randomUUID().toString(), true);
            var nextName = DeliveryWorker.enqueue(manager, nextRun, key, true);
            manager.cancelAllWorkByTag(run.tag()).getResult().get(10, TimeUnit.SECONDS);
            assertEquals(WorkInfo.State.CANCELLED,
                manager.getWorkInfosForUniqueWork(oldName).get(10, TimeUnit.SECONDS).get(0).getState());
            assertEquals(WorkInfo.State.ENQUEUED,
                manager.getWorkInfosForUniqueWork(nextName).get(10, TimeUnit.SECONDS).get(0).getState());
            assertEquals(1, executions.get());
        } finally {
            WorkManagerTestInitHelper.closeWorkDatabase();
        }
    }

    @Test public void offlineUnlockCanQueueButNotSendThroughTheInteractiveBridge() throws Exception {
        var lease = activate();
        DeliveryWorker.activated(lease, false);
        assertFalse(DeliveryWorker.accepts(lease, false));
        assertTrue(DeliveryWorker.accepts(lease, true));
        var next = activate();
        assertFalse(DeliveryWorker.accepts(next, true));
        DeliveryWorker.activated(next, true);
        assertTrue(DeliveryWorker.accepts(next, false));
        assertFalse(DeliveryWorker.accepts(lease, true));
        DeliveryWorker.retire(RuntimeEnvironment.getApplication());
        assertFalse(DeliveryWorker.accepts(next, true));
        assertFalse(DeliveryWorker.accepts(next, false));
    }

    @Test public void staleJobCannotSelectAnAccountOrResumeAfterColdStart() throws Exception {
        var lease = activate();
        var run = new DeliveryWorker.Run(lease.generation(), UUID.randomUUID(), true);
        var data = new Data.Builder().putString("run", run.wake().toString()).putString("operation", key).build();
        assertEquals(key, DeliveryWorker.selected(data, run, lease));
        assertThrows(IOException.class, () -> DeliveryWorker.selected(data, null, lease));
        assertThrows(IOException.class, () -> DeliveryWorker.selected(data,
            new DeliveryWorker.Run(lease.generation(), UUID.randomUUID(), true), lease));
        assertThrows(IOException.class, () -> DeliveryWorker.selected(data, run, activate()));
        var malformed = new Data.Builder().putString("run", run.wake().toString())
            .putString("operation", "private").build();
        assertThrows(IOException.class, () -> DeliveryWorker.selected(malformed, run, lease));
    }
}
