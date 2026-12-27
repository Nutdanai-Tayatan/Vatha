package com.vatha.recorder;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import org.json.JSONArray;
import org.json.JSONObject;

final class Archive {
    static final String HISTORY_URL = "https://vatha.vercel.app/history";
    static final String[] TRACKS = {"mic.wav", "media.wav"};
    static final int MAX_SECONDS = 25 * 60;
    private final Context context;
    private final SharedPreferences preferences;

    Archive(Context context) {
        this.context = context;
        preferences = preferences(context);
    }

    static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("vatha", Context.MODE_PRIVATE);
    }

    static File folder(Context context) {
        return new File(context.getFilesDir(), "recordings");
    }

    String account() {
        return preferences.getString("owner", "");
    }

    String workspace() {
        return preferences.getString("workspace", "");
    }

    static synchronized void signIn(Context context, String email, String password) throws Exception {
        Archive archive = new Archive(context);
        JSONObject token = new JSONObject(archive.request("/auth/v1/token?grant_type=password", "POST",
                new JSONObject().put("email", email).put("password", password), null, null));
        JSONObject user = token.getJSONObject("user");
        String owner = user.getString("id");
        if (!archive.account().isEmpty() && !archive.account().equals(owner) && UploadJob.pending(context) > 0) {
            throw new LoginRequired();
        }
        JSONArray workspaces = new JSONArray(archive.request(
                "/rest/v1/vatha_members?select=workspace_id&user_id=eq." + owner + "&order=workspace_id",
                "GET", null, null, token.getString("access_token")));
        if (workspaces.length() == 0) throw new NoWorkspace();
        String workspace = workspaces.getJSONObject(0).getString("workspace_id");
        archive.saveToken(token, archive.preferences.edit().putString("owner", owner)
                .putString("workspace", workspace).putString("email", email));
        archive.preferences.edit().remove("auth_required").apply();
    }

    private void saveToken(JSONObject token, SharedPreferences.Editor edit) throws Exception {
        edit.putString("access_token", token.getString("access_token"))
                .putString("refresh_token", token.getString("refresh_token"))
                .putLong("expires_at", token.optLong("expires_at",
                        System.currentTimeMillis() / 1000 + token.optLong("expires_in", 3600))).commit();
    }

    private String token(boolean force) throws Exception {
        if (!force && preferences.getLong("expires_at", 0) > System.currentTimeMillis() / 1000 + 90) {
            return preferences.getString("access_token", "");
        }
        String refresh = preferences.getString("refresh_token", "");
        if (refresh.isEmpty()) throw new LoginRequired();
        try {
            JSONObject token = new JSONObject(request("/auth/v1/token?grant_type=refresh_token", "POST",
                    new JSONObject().put("refresh_token", refresh), null, null));
            saveToken(token, preferences.edit());
            return token.getString("access_token");
        } catch (HttpError error) {
            if (error.code != 400 && error.code != 401 && error.code != 403) throw error;
            throw new LoginRequired();
        }
    }

    void upload(File directory, JSONObject meta) throws Exception {
        // Keep account selection and token rotation atomic against a fresh sign-in.
        synchronized (Archive.class) {
            if (!account().equals(meta.getString("owner"))) throw new LoginRequired();
            try {
                uploadWithToken(directory, meta, token(false));
            } catch (HttpError error) {
                if (error.code != 401) throw error;
                uploadWithToken(directory, meta, token(true));
            }
        }
    }

    private void uploadWithToken(File directory, JSONObject meta, String accessToken) throws Exception {
        String id = directory.getName();
        String workspace = meta.getString("workspace");
        String statePath = "/rest/v1/vatha_calls?select=id&id=eq." + id + "&source=eq.android&status=eq.ready";
        if (new JSONArray(request(statePath, "GET", null, null, accessToken)).length() != 0) return;
        request("/rest/v1/rpc/vatha_begin_android_recording", "POST",
                new JSONObject().put("p_id", id).put("p_workspace_id", workspace)
                        .put("p_started_at", Instant.ofEpochMilli(meta.getLong("started")).toString())
                        .put("p_duration_ms", meta.getInt("duration")), null, accessToken);
        String prefix = "/storage/v1/object/vatha-call-audio/" + workspace + "/" + account() + "/" + id + "/";
        for (String track : TRACKS) {
            try {
                request(prefix + track, "POST", null, new File(directory, track), accessToken);
            } catch (HttpError error) {
                if (!error.objectExists()) throw error;
            }
        }
        request("/rest/v1/rpc/vatha_complete_call", "POST", new JSONObject().put("p_id", id), null, accessToken);
    }

    private String request(String path, String method, JSONObject json, File file, String token) throws Exception {
        URL url = new URL(context.getString(R.string.supabase_url) + path);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(20000);
            connection.setRequestMethod(method);
            connection.setRequestProperty("apikey", context.getString(R.string.supabase_key));
            if (token != null) connection.setRequestProperty("Authorization", "Bearer " + token);
            if (file != null || json != null) {
                byte[] body = file == null ? json.toString().getBytes(StandardCharsets.UTF_8) : null;
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", file == null ? "application/json" : "audio/wav");
                connection.setFixedLengthStreamingMode(file == null ? body.length : file.length());
                try (OutputStream output = connection.getOutputStream()) {
                    if (file == null) output.write(body);
                    else try (FileInputStream input = new FileInputStream(file)) {
                        byte[] buffer = new byte[65536];
                        for (int count; (count = input.read(buffer)) != -1;) output.write(buffer, 0, count);
                    }
                }
            }
            int code = connection.getResponseCode();
            boolean success = code >= 200 && code < 300;
            String response = read(success ? connection.getInputStream() : connection.getErrorStream());
            if (!success) throw new HttpError(code, response);
            return response;
        } finally {
            connection.disconnect();
        }
    }

    static String read(InputStream stream) throws IOException {
        if (stream == null) return "";
        try (InputStream input = stream; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            for (int count; (count = input.read(buffer)) != -1;) output.write(buffer, 0, count);
            return new String(output.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    static final class NoWorkspace extends Exception {}
    static final class LoginRequired extends Exception {}
    static final class HttpError extends IOException {
        final int code;
        private final String response;

        HttpError(int code, String response) {
            super("HTTP " + code);
            this.code = code;
            this.response = response;
        }

        boolean objectExists() {
            if (code == 409) return true;
            try {
                JSONObject error = new JSONObject(response);
                return code == 400 && ("409".equals(error.optString("statusCode")) ||
                        "Duplicate".equals(error.optString("error")));
            } catch (Exception ignored) {
                return false;
            }
        }
    }
}
