package com.vatha.recorder;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

public final class MainActivity extends Activity {
    private static final int BLUE = Color.rgb(0, 52, 211);
    private static final int INK = Color.rgb(14, 27, 67);
    private static final int MIC_PERMISSION = 1;
    private static final int NOTIFICATION_PERMISSION = 2;
    private static final int CAPTURE_PERMISSION = 3;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private SharedPreferences preferences;
    private TextView status;
    private LinearLayout login;
    private EditText email;
    private EditText password;
    private Button signIn;
    private Button record;
    private Button stop;
    private Button settings;
    private boolean starting;
    private boolean signingIn;
    private String actionNote;

    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            update();
            ui.postDelayed(this, 700);
        }
    };

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        preferences = Archive.preferences(this);
        if (saved != null) starting = saved.getBoolean("starting");
        getWindow().setStatusBarColor(Color.WHITE);
        getWindow().setNavigationBarColor(Color.WHITE);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        ScrollView page = new ScrollView(this);
        page.setBackgroundColor(Color.WHITE);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(24), dp(24), dp(24), dp(24));
        page.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets safe = insets.getInsets(android.view.WindowInsets.Type.systemBars()
                        | android.view.WindowInsets.Type.displayCutout() | android.view.WindowInsets.Type.ime());
                body.setPadding(dp(24) + safe.left, dp(24) + safe.top, dp(24) + safe.right, dp(24) + safe.bottom);
            }
            return insets;
        });
        page.addView(body);
        setContentView(page);

        TextView brand = text("Vatha", 19);
        brand.setTextColor(BLUE);
        brand.setTypeface(null, Typeface.BOLD);
        body.addView(brand);
        TextView title = text("บันทึกเสียงบน Android", 28);
        title.setTypeface(null, Typeface.BOLD);
        body.addView(title);
        body.addView(text("บันทึกไมค์และเสียงสื่อเป็นสองแทร็ก แล้วเปิดฟังย้อนหลังใน Vatha", 16));
        status = text("", 17);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        LinearLayout.LayoutParams statusLayout = new LinearLayout.LayoutParams(-1, -2);
        statusLayout.topMargin = dp(20);
        statusLayout.bottomMargin = dp(12);
        body.addView(status, statusLayout);
        login = new LinearLayout(this);
        login.setOrientation(LinearLayout.VERTICAL);
        body.addView(login);
        email = input("อีเมล Vatha", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        email.setText(preferences.getString("email", ""));
        password = input("รหัสผ่าน", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        login.addView(email);
        login.addView(password);
        signIn = button(login, "ลงชื่อเข้าใช้", true, this::signIn);
        record = button(body, "เริ่มบันทึก", true, () -> {
            actionNote = null;
            requestCapture();
        });
        stop = button(body, "หยุดและส่งเข้า Vatha", true, () ->
                startService(new Intent(this, RecordingService.class).setAction(RecordingService.STOP)));
        settings = button(body, "เปิดการตั้งค่าแจ้งเตือน", false, () ->
                startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())));
        button(body, "เปิดประวัติใน Vatha", false, () ->
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(Archive.HISTORY_URL))));
        body.addView(text("ระหว่างอัดสลับแอปได้ กดหยุดจากแจ้งเตือน Vatha เมื่อเสร็จ", 15));
    }

    private void signIn() {
        String address = email.getText().toString().trim();
        String secret = password.getText().toString();
        if (address.isEmpty() || secret.isEmpty()) {
            actionNote = "กรอกอีเมลและรหัสผ่าน Vatha";
            update();
            return;
        }
        signingIn = true;
        actionNote = null;
        password.setText("");
        update();
        new Thread(() -> {
            String result = null;
            try {
                Archive.signIn(this, address, secret);
                UploadJob.schedule(this);
            } catch (Archive.NoWorkspace error) {
                result = "บัญชีนี้ยังไม่มีสิทธิ์เข้าเวิร์กสเปซ Vatha";
            } catch (Archive.LoginRequired error) {
                result = "ใช้บัญชีเดิมเพื่อส่งไฟล์ที่ค้างในเครื่อง";
            } catch (Exception error) {
                result = "ลงชื่อเข้าใช้ไม่สำเร็จ ตรวจบัญชี Vatha และการเชื่อมต่อ";
            }
            String message = result;
            ui.post(() -> {
                signingIn = false;
                actionNote = message;
                if (!isDestroyed()) update();
            });
        }, "Vatha sign-in").start();
    }

    private void requestCapture() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, MIC_PERMISSION);
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATION_PERMISSION);
            return;
        }
        if (!notificationsEnabled()) {
            actionNote = "เปิดแจ้งเตือน Vatha เพื่อให้กดหยุดขณะอยู่ในแอปอื่นได้";
            update();
            return;
        }
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        Intent permission = Build.VERSION.SDK_INT >= 34
                ? manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
                : manager.createScreenCaptureIntent();
        starting = true;
        update();
        startActivityForResult(permission, CAPTURE_PERMISSION);
    }

    private boolean notificationsEnabled() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        android.app.NotificationChannel channel = manager.getNotificationChannel(RecordingService.CHANNEL);
        return manager.areNotificationsEnabled()
                && (channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE);
    }

    @Override public void onRequestPermissionsResult(int code, String[] names, int[] results) {
        super.onRequestPermissionsResult(code, names, results);
        if ((code == MIC_PERMISSION || code == NOTIFICATION_PERMISSION) && results.length > 0) {
            if (results[0] == PackageManager.PERMISSION_GRANTED) requestCapture();
            else {
                actionNote = code == MIC_PERMISSION ? "อนุญาตให้ Vatha ใช้ไมค์เพื่อเริ่มบันทึก"
                        : "อนุญาตแจ้งเตือนเพื่อกดหยุดจากแอปอื่น";
                update();
            }
        }
    }

    @Override protected void onActivityResult(int code, int result, Intent permission) {
        super.onActivityResult(code, result, permission);
        if (code != CAPTURE_PERMISSION) return;
        starting = false;
        if (result == RESULT_OK && permission != null) {
            try {
                Intent service = new Intent(this, RecordingService.class).setAction(RecordingService.START)
                        .putExtra(RecordingService.RESULT_DATA, permission);
                startForegroundService(service);
            } catch (RuntimeException error) {
                actionNote = "เริ่มบันทึกเบื้องหลังไม่ได้ ลองกดเริ่มอีกครั้ง";
            }
        } else actionNote = "รอบนี้ยังไม่ได้เริ่มบันทึก";
        update();
    }

    private void update() {
        boolean running = RecordingService.running;
        boolean expired = preferences.getBoolean("auth_required", false);
        boolean signed = !new Archive(this).account().isEmpty() && !expired;
        login.setVisibility(!signed && !running ? View.VISIBLE : View.GONE);
        signIn.setEnabled(!signingIn);
        record.setVisibility(signed && !running ? View.VISIBLE : View.GONE);
        record.setEnabled(!starting);
        stop.setVisibility(running ? View.VISIBLE : View.GONE);
        settings.setVisibility(signed && !running && !notificationsEnabled() ? View.VISIBLE : View.GONE);

        String message;
        if (actionNote != null && !running) message = actionNote;
        else if (starting) message = "รออนุญาตการบันทึกจาก Android";
        else if (running) message = "กำลังบันทึกไมค์และเสียงสื่อ";
        else if (signingIn) message = "กำลังลงชื่อเข้าใช้…";
        else if (expired) message = "ลงชื่อเข้าใช้บัญชีเดิมอีกครั้งเพื่อส่งไฟล์ที่ค้าง";
        else if (!signed) message = "ลงชื่อเข้าใช้ด้วยบัญชี Vatha";
        else {
            String note = preferences.getString("recording_note", "");
            if (UploadJob.pending(this) > 0) message = "บันทึกในเครื่องแล้ว · รอส่งหรือกำลังส่งเข้า Vatha";
            else if (preferences.getLong("last_upload", 0) > 0) message = "ส่งไฟล์เสียงเข้า Vatha แล้ว";
            else message = "พร้อมบันทึก";
            if (!note.isEmpty()) message += "\n" + note;
        }
        if (!message.contentEquals(status.getText())) status.setText(message);
    }

    private TextView text(String value, int size) {
        TextView label = new TextView(this);
        label.setText(value);
        label.setTextColor(INK);
        label.setTextSize(size);
        label.setLineSpacing(dp(4), 1);
        return label;
    }

    private EditText input(String title, int type) {
        EditText field = new EditText(this);
        field.setSingleLine(true);
        field.setHint(title);
        field.setInputType(type);
        return field;
    }

    private Button button(LinearLayout parent, String caption, boolean primary, Runnable listener) {
        Button button = new Button(this);
        button.setText(caption);
        button.setAllCaps(false);
        button.setMinHeight(dp(52));
        button.setTextColor(primary ? Color.WHITE : BLUE);
        button.setBackgroundTintList(ColorStateList.valueOf(primary ? BLUE : Color.rgb(230, 238, 255)));
        button.setOnClickListener(view -> listener.run());
        parent.addView(button, new LinearLayout.LayoutParams(-1, -2));
        return button;
    }

    private int dp(int pixels) {
        return Math.round(getResources().getDisplayMetrics().density * pixels);
    }

    @Override protected void onResume() {
        super.onResume();
        if (!preferences.getBoolean("auth_required", false) && UploadJob.pending(this) > 0) UploadJob.schedule(this);
        ui.post(refresh);
    }

    @Override protected void onPause() {
        ui.removeCallbacks(refresh);
        super.onPause();
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        state.putBoolean("starting", starting);
        super.onSaveInstanceState(state);
    }
}
