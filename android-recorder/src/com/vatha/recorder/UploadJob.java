package com.vatha.recorder;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import java.io.File;
import java.io.FileInputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

public final class UploadJob extends JobService {
    private static final int JOB_ID = 1207;
    private static final ExecutorService QUEUE = Executors.newSingleThreadExecutor();
    private volatile JobParameters active;

    static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler.getPendingJob(JOB_ID) != null) return;
        scheduler.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(context, UploadJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setBackoffCriteria(10000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
                .setPersisted(true).build());
    }

    static int pending(Context context) {
        File[] pending = Archive.folder(context).listFiles(file -> new File(file, "recording.json").isFile());
        return pending == null ? 0 : pending.length;
    }

    @Override public boolean onStartJob(JobParameters params) {
        active = params;
        QUEUE.execute(() -> {
            boolean retry = uploadPending(params);
            if (active == params) {
                jobFinished(params, retry);
                // A recording may have finalized just before the previous job finished.
                if (!retry) {
                    new Handler(Looper.getMainLooper()).postDelayed(() -> {
                        if (!Archive.preferences(this).getBoolean("auth_required", false) && pending(this) > 0) {
                            schedule(this);
                        }
                    }, 1000);
                }
            }
        });
        return true;
    }

    private boolean uploadPending(JobParameters params) {
        Archive archive = new Archive(this);
        SharedPreferences preferences = Archive.preferences(this);
        File[] recordings = Archive.folder(this).listFiles();
        if (recordings == null) return false;
        for (File directory : recordings) {
            if (active != params) return true;
            File manifest = new File(directory, "recording.json");
            if (!manifest.isFile()) continue;
            try {
                JSONObject meta = new JSONObject(Archive.read(new FileInputStream(manifest)));
                archive.upload(directory, meta);
                // Remove the marker first. An interrupted cleanup won't retry a completed upload.
                if (!manifest.delete()) return true;
                for (String track : Archive.TRACKS) new File(directory, track).delete();
                directory.delete();
                preferences.edit().putBoolean("auth_required", false)
                        .putLong("last_upload", System.currentTimeMillis()).apply();
            } catch (Archive.LoginRequired error) {
                preferences.edit().putBoolean("auth_required", true).apply();
                return false;
            } catch (Exception error) {
                return true;
            }
        }
        return false;
    }

    @Override public boolean onStopJob(JobParameters params) {
        if (active == params) active = null;
        return true;
    }
}
