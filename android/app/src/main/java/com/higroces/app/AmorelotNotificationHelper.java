package com.higroces.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import androidx.core.app.NotificationCompat;

public class AmorelotNotificationHelper {

    public static final String CHANNEL_OFFERS = "amorelot_offers";
    public static final String CHANNEL_ORDERS = "amorelot_orders";
    private static final String PREFS_NAME = "amorelot_notif_prefs";
    private static final String KEY_LAST_ID = "last_seen_notif_id";

    public static void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;

            NotificationChannel offersChannel = new NotificationChannel(
                CHANNEL_OFFERS,
                "Offers & Fresh Deals",
                NotificationManager.IMPORTANCE_DEFAULT
            );
            offersChannel.setDescription("Daily deals, fresh stock alerts & snack offers");
            nm.createNotificationChannel(offersChannel);

            NotificationChannel ordersChannel = new NotificationChannel(
                CHANNEL_ORDERS,
                "Order Status Updates",
                NotificationManager.IMPORTANCE_HIGH
            );
            ordersChannel.setDescription("Live 15-min order preparation & rider delivery alerts");
            nm.createNotificationChannel(ordersChannel);
        }
    }

    public static void showNotificationIfNew(Context context, String id, String title, String body, String targetUrl, boolean isOrder) {
        if (id != null && !id.isEmpty()) {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String lastId = prefs.getString(KEY_LAST_ID, "");
            if (id.equals(lastId)) {
                return; // Already shown (deduplicates FCM + WorkManager)
            }
            prefs.edit().putString(KEY_LAST_ID, id).apply();
        }

        ensureChannels(context);

        Intent intent = new Intent(context, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (targetUrl != null && !targetUrl.isEmpty()) {
            intent.putExtra("extra_url", targetUrl);
        }

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(
            context,
            (int) (System.currentTimeMillis() & 0x7fffffff),
            intent,
            flags
        );

        String channelId = isOrder ? CHANNEL_ORDERS : CHANNEL_OFFERS;
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(isOrder ? NotificationCompat.PRIORITY_HIGH : NotificationCompat.PRIORITY_DEFAULT)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent);

        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.notify((int) (System.currentTimeMillis() & 0x7fffffff), builder.build());
        }
    }
}
