package com.higroces.app;

import android.content.Context;

import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

public class OfferSyncWorker extends Worker {

    private static final String FEED_URL = "https://higroces.amorelotofficial.workers.dev/api/notifications/feed";

    public OfferSyncWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(FEED_URL);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);

            if (conn.getResponseCode() == 200) {
                BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream()));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line);
                }
                reader.close();

                JSONObject root = new JSONObject(sb.toString());
                if (root.has("latest_offer") && !root.isNull("latest_offer")) {
                    JSONObject offer = root.getJSONObject("latest_offer");
                    String id = offer.optString("id", "");
                    String title = offer.optString("title", "");
                    String body = offer.optString("body", "");
                    String targetUrl = offer.optString("url", "index.html");

                    if (!title.isEmpty() && !body.isEmpty()) {
                        AmorelotNotificationHelper.showNotificationIfNew(
                            getApplicationContext(),
                            id,
                            title,
                            body,
                            targetUrl,
                            false
                        );
                    }
                }
            }
            return Result.success();
        } catch (Exception e) {
            return Result.retry();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
