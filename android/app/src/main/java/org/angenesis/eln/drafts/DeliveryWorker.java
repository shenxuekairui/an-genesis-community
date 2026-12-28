package org.angenesis.eln.drafts;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.IOException;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.angenesis.eln.session.DeviceChannel;
import org.angenesis.eln.session.DeviceSessionPlugin;
import org.angenesis.eln.session.SessionFence;

/** Room is the source of truth. WorkManager holds only random identifiers for a wakeup. */
public final class DeliveryWorker extends Worker {
    private static final String RUN = "run";
    private static final String OPERATION = "operation";
    private static volatile Run active;

    record Run(UUID generation, UUID wake, boolean verified) {
        String tag() { return "eln-delivery-" + wake; }
        boolean allows(SessionFence.Lease lease) { return generation.equals(lease.generation()); }
        @Override public String toString() { return "Run[redacted]"; }
    }

    public DeliveryWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    /** Cold jobs cannot choose an account. After explicit unlock only previously approved
     * revisions are eligible. Every send still begins with an authenticated K1 preflight. */
    public static void activated(SessionFence.Lease session, boolean verified) {
        active = new Run(session.generation(), UUID.randomUUID(), verified);
    }

    /** Retire work by its random run tag. The session fence remains authoritative
     * even if Android cannot service the cancellation until later. */
    public static void retire(Context app) {
        Run run = active;
        active = null;
        if (run == null) return;
        try {
            WorkManager.getInstance(app).cancelAllWorkByTag(run.tag());
        } catch (RuntimeException unavailable) {
            // Stale runs cannot pass selected().
        }
    }

    public static void recover(Context app, SessionFence.Lease session) {
        try {
            if (!allowed(session)) return;
            var queue = DeviceDraftsPlugin.store(app, session).outbox();
            for (String key : queue.pending()) {
                try {
                    if (queue.automatic(key)) schedule(app, session, key, false);
                } catch (IOException damaged) {
                    // A corrupt item must not prevent recovery of other drafts.
                }
            }
        } catch (IOException | RuntimeException unavailable) {
            // A scheduler failure is never a failed login. The durable queue remains available.
        }
    }

    static boolean allowed(SessionFence.Lease lease) {
        Run run = active;
        return run != null && run.allows(lease);
    }

    static boolean accepts(SessionFence.Lease lease, boolean enqueueOnly) {
        Run run = active;
        return run != null && run.allows(lease) && (enqueueOnly || run.verified());
    }

    static OneTimeWorkRequest request(Run run, String key, boolean foregroundAttempt) {
        Data identifiers = new Data.Builder().putString(RUN, run.wake().toString())
            .putString(OPERATION, key).build();
        return new OneTimeWorkRequest.Builder(DeliveryWorker.class)
            .addTag(run.tag())
            .setInputData(identifiers)
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setInitialDelay(foregroundAttempt ? 20 : 0, TimeUnit.SECONDS)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
            .build();
    }

    static String enqueue(WorkManager manager, Run run, String key, boolean foregroundAttempt) {
        String name = "eln-send-" + run.wake() + "-" + key;
        manager.enqueueUniqueWork(name, ExistingWorkPolicy.KEEP, request(run, key, foregroundAttempt));
        return name;
    }

    static void schedule(Context app, SessionFence.Lease lease, String key, boolean foregroundAttempt) {
        var run = active;
        if (run == null || !run.allows(lease)) return;
        try {
            enqueue(WorkManager.getInstance(app), run, key, foregroundAttempt);
        } catch (RuntimeException unavailable) {
            // The explicit foreground send and next online scan remain available.
        }
    }

    static String selected(Data data, Run run, SessionFence.Lease session) throws IOException {
        if (run == null || !run.allows(session) || !run.wake().toString().equals(data.getString(RUN))) {
            throw new IOException("STALE_SESSION");
        }
        return ReceiptJson.id(data.getString(OPERATION));
    }

    static Result dispatch(String key, DeliveryQueue queue, DeliverySender sender) throws IOException {
        try {
            sender.send(key, false);
        } catch (IOException refusal) {
            String code = refusal.getMessage();
            if (!"NETWORK_INTERRUPTED".equals(code) && !"RATE_LIMITED".equals(code) &&
                !"TEMPORARY_FAILURE".equals(code) && !"STALE_DELIVERY".equals(code) &&
                !"WORK_PAUSED".equals(code)) return Result.failure();
        }
        // Busy lease, minimum delay and bounded automatic retries all share this wakeup.
        // Acquiring the Room lease rechecks the actual deadline on every attempt.
        return queue.automatic(key) ? Result.retry() : Result.success();
    }

    @NonNull @Override public Result doWork() {
        try {
            if (isStopped()) return Result.success();
            var fence = DeviceSessionPlugin.sessionFence();
            var session = fence.current(System.currentTimeMillis());
            String key = selected(getInputData(), active, session);
            Context app = getApplicationContext();
            var store = DeviceDraftsPlugin.store(app, session);
            var queue = store.outbox();
            if (!queue.automatic(key)) return Result.success();
            var channel = DeviceChannel.open(app, session);
            return dispatch(key, queue, new DeliverySender(store, channel, this::isStopped));
        } catch (IOException | RuntimeException stopped) {
            return Result.failure();
        }
    }
}
