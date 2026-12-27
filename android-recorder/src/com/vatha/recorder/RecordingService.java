package com.vatha.recorder;

import android.app.Notification;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Handler;
import android.os.Build;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.json.JSONObject;

public final class RecordingService extends Service {
    static final String START = "com.vatha.recorder.START";
    static final String STOP = "com.vatha.recorder.STOP";
    static final String RESULT_DATA = "projection";
    static final String CHANNEL = "recording";
    static volatile boolean running;
    private static final int NOTIFICATION_ID = 101;
    private static final int RATE = 16000;
    private static final int MAX_BYTES = Archive.MAX_SECONDS * RATE * 2;
    private HandlerThread thread;
    private Handler worker;
    private MediaProjection projection;
    private PowerManager.WakeLock wakeLock;
    private Track mic;
    private Track media;
    private File directory;
    private String owner;
    private String workspace;
    private long started;
    private boolean stopping;
    private boolean startedBoth;

    @Override public void onCreate() {
        super.onCreate();
        thread = new HandlerThread("Vatha recording");
        thread.start();
        worker = new Handler(thread.getLooper());
        NotificationChannel channel = new NotificationChannel(CHANNEL, "การบันทึกเสียง Vatha",
                NotificationManager.IMPORTANCE_LOW);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && STOP.equals(intent.getAction())) {
            worker.post(() -> finish("ผู้ใช้กดหยุด"));
            return START_NOT_STICKY;
        }
        if (intent == null || !START.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (running) return START_NOT_STICKY;
        try {
            startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                    | ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } catch (RuntimeException error) {
            Archive.preferences(this).edit().putString("recording_note", "Android เริ่มบันทึกเบื้องหลังไม่ได้ ลองเปิดแอปแล้วเริ่มใหม่").apply();
            stopSelf();
            return START_NOT_STICKY;
        }
        running = true;
        Intent permission = intent.getParcelableExtra(RESULT_DATA);
        worker.post(() -> begin(permission));
        return START_NOT_STICKY;
    }

    private Notification notification() {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent stop = PendingIntent.getService(this, 2, new Intent(this, RecordingService.class).setAction(STOP), flags);
        PendingIntent open = PendingIntent.getActivity(this, 3, new Intent(this, MainActivity.class), flags);
        Notification.Builder builder = new Notification.Builder(this, CHANNEL).setContentTitle("Vatha กำลังบันทึกเสียง")
                .setContentText("ไมค์และเสียงสื่อในเครื่อง").setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentIntent(open).setOngoing(true).setVisibility(Notification.VISIBILITY_PUBLIC)
                .setUsesChronometer(true)
                .addAction(new Notification.Action.Builder(null, "หยุดและส่งเข้า Vatha", stop).build());
        if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        return builder.build();
    }

    private void begin(Intent permission) {
        try {
            Archive archive = new Archive(this);
            owner = archive.account();
            workspace = archive.workspace();
            if (owner.isEmpty() || workspace.isEmpty() || permission == null) throw new IllegalStateException();
            directory = new File(Archive.folder(this), UUID.randomUUID().toString());
            if (!directory.mkdirs()) throw new IOException("Can't create recording directory");
            if (directory.getUsableSpace() < MAX_BYTES * 2L + 5_000_000L) throw new IOException("Not enough space");
            wakeLock = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Vatha:AudioCapture");
            wakeLock.acquire((Archive.MAX_SECONDS + 10) * 1000L);
            projection = getSystemService(MediaProjectionManager.class).getMediaProjection(Activity.RESULT_OK, permission);
            projection.registerCallback(new MediaProjection.Callback() {
                @Override public void onStop() {
                    finish("Android หยุดการเข้าถึงเสียงสื่อ");
                }
            }, worker);
            AudioPlaybackCaptureConfiguration capture = new AudioPlaybackCaptureConfiguration.Builder(projection)
                    .addMatchingUsage(AudioAttributes.USAGE_MEDIA).addMatchingUsage(AudioAttributes.USAGE_GAME)
                    .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN).excludeUid(android.os.Process.myUid()).build();
            AudioFormat format = new AudioFormat.Builder().setSampleRate(RATE)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build();
            int buffer = Math.max(RATE / 5, AudioRecord.getMinBufferSize(RATE,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT));
            mic = new Track(new File(directory, Archive.TRACKS[0]),
                    new AudioRecord.Builder().setAudioFormat(format).setBufferSizeInBytes(buffer * 2)
                            .setAudioSource(MediaRecorder.AudioSource.MIC).build());
            media = new Track(new File(directory, Archive.TRACKS[1]),
                    new AudioRecord.Builder().setAudioFormat(format).setBufferSizeInBytes(buffer * 2)
                            .setAudioPlaybackCaptureConfig(capture).build());
            started = System.currentTimeMillis();
            mic.start();
            media.start();
            startedBoth = true;
            Archive.preferences(this).edit().remove("recording_note").apply();
            worker.postDelayed(() -> finish("ครบเวลาสูงสุด 25 นาที"), Archive.MAX_SECONDS * 1000L);
        } catch (Exception error) {
            finish("เริ่มอัดสองแทร็กไม่ได้ ตรวจสิทธิ์ไมค์ การแชร์เสียง และพื้นที่ว่าง");
        }
    }

    private void finish(String reason) {
        if (stopping) return;
        stopping = true;
        worker.removeCallbacksAndMessages(null);
        String note = reason;
        try {
            if (mic != null) mic.stop();
            if (media != null) media.stop();
            if (mic != null) mic.close();
            if (media != null) media.close();
            int bytes = Math.max(mic == null ? 0 : mic.bytes, media == null ? 0 : media.bytes);
            if (startedBoth && bytes > 0) {
                mic.finalizeFile(bytes);
                media.finalizeFile(bytes);
                JSONObject meta = new JSONObject().put("owner", owner).put("workspace", workspace)
                        .put("started", started).put("duration", Math.max(1, bytes * 1000L / (RATE * 2)));
                File temp = new File(directory, "recording.tmp");
                try (FileOutputStream output = new FileOutputStream(temp)) {
                    output.write(meta.toString().getBytes(StandardCharsets.UTF_8));
                    output.getFD().sync();
                }
                if (!temp.renameTo(new File(directory, "recording.json"))) throw new IOException("Recording marker");
                SharedPreferences preferences = Archive.preferences(this);
                preferences.edit().putLong("last_queued", System.currentTimeMillis()).apply();
                UploadJob.schedule(this);
                if (!mic.signal) note += " · ไม่พบสัญญาณไมค์";
                if (!media.signal) note += " · ไม่พบสัญญาณเสียงสื่อ";
                if (mic.failed || media.failed) note += " · แทร็กหนึ่งหยุดส่งเสียงระหว่างบันทึก";
            } else if (directory != null) {
                if (mic != null) mic.file.delete();
                if (media != null) media.file.delete();
                directory.delete();
                if (startedBoth) note += " · ยังไม่มีข้อมูลเสียง";
            }
        } catch (Exception error) {
            note = "จัดเก็บไฟล์บันทึกไม่สำเร็จ ตรวจพื้นที่ว่างแล้วลองอีกครั้ง";
        } finally {
            if (projection != null) projection.stop();
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
            Archive.preferences(this).edit().putString("recording_note", note).apply();
            running = false;
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
        }
    }

    private final class Track {
        final File file;
        final AudioRecord recorder;
        private Thread reader;
        private volatile boolean recording;
        boolean signal;
        boolean failed;
        int bytes;

        Track(File file, AudioRecord recorder) {
            this.file = file;
            this.recorder = recorder;
        }

        void start() {
            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IllegalStateException();
            recording = true;
            reader = new Thread(this::capture, "Vatha " + file.getName());
            reader.start();
        }

        private void capture() {
            try (RandomAccessFile output = new RandomAccessFile(file, "rw")) {
                output.seek(44);
                byte[] buffer = new byte[3200];
                while (recording && bytes < MAX_BYTES) {
                    int count = recorder.read(buffer, 0, Math.min(buffer.length, MAX_BYTES - bytes));
                    if (count <= 0) {
                        failed = recording;
                        break;
                    }
                    count &= ~1;
                    output.write(buffer, 0, count);
                    bytes += count;
                    for (int i = 0; !signal && i < count; i += 2) {
                        signal = Math.abs((short) ((buffer[i] & 255) | buffer[i + 1] << 8)) >= 64;
                    }
                }
            } catch (IOException error) {
                failed = true;
            }
        }

        void stop() {
            recording = false;
            try {
                if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) recorder.stop();
            } catch (IllegalStateException error) {
                failed = true;
            }
        }

        void close() throws InterruptedException {
            if (reader != null) reader.join();
            recorder.release();
        }

        void finalizeFile(int length) throws IOException {
            ByteBuffer header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
            header.put(new byte[]{'R', 'I', 'F', 'F'}).putInt(length + 36);
            header.put(new byte[]{'W', 'A', 'V', 'E', 'f', 'm', 't', ' '}).putInt(16);
            header.putShort((short) 1).putShort((short) 1).putInt(RATE).putInt(RATE * 2);
            header.putShort((short) 2).putShort((short) 16);
            header.put(new byte[]{'d', 'a', 't', 'a'}).putInt(length);
            try (RandomAccessFile output = new RandomAccessFile(file, "rw")) {
                output.write(header.array());
                output.setLength(length + 44L);
                output.getFD().sync();
            }
        }
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }

    @Override public void onDestroy() {
        worker.post(() -> {
            if (running && !stopping) finish("การบันทึกสิ้นสุด");
            thread.quitSafely();
        });
        super.onDestroy();
    }
}
