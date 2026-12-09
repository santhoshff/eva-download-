package com.eva.download;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Foreground overlay service that shows a small draggable round Eva Download icon
 * over other apps so users can download copied links in one tap from anywhere.
 */
public class FloatingBubbleService extends Service {
    public static final String ACTION_START = "com.eva.download.FLOATING_START";
    public static final String ACTION_STOP = "com.eva.download.FLOATING_STOP";
    public static final String EXTRA_FROM_BUBBLE = "eva_from_bubble";
    public static final String EXTRA_COPIED_URL = "eva_copied_url";

    public static volatile boolean isRunning = false;

    private static final String CHANNEL_ID = "eva_floating_bubble";
    private static final int NOTIFICATION_ID = 4207;
    private static final Pattern URL_PATTERN = Pattern.compile(
            "https?://[^\\s\"'<>()]+",
            Pattern.CASE_INSENSITIVE
    );

    private WindowManager windowManager;
    private BubbleView bubbleView;
    private DismissTargetView dismissView;
    private WindowManager.LayoutParams bubbleParams;
    private WindowManager.LayoutParams dismissParams;
    private ClipboardManager clipboardManager;
    private ClipboardManager.OnPrimaryClipChangedListener clipListener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private int screenWidth = 1080;
    private int screenHeight = 2200;
    private String pendingCopiedUrl = null;
    private boolean hasHighlight = false;

    @Override
    public void onCreate() {
        super.onCreate();
        windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        updateScreenMetrics();
        createNotificationChannel();
        startBubbleForeground();

        if (canDrawOverlaysCompat()) {
            setupOverlayViews();
        }
        setupLegacyClipboardListener();
        isRunning = true;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (bubbleView == null && canDrawOverlaysCompat()) {
            setupOverlayViews();
        }
        isRunning = true;
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        isRunning = false;
        if (clipboardManager != null && clipListener != null) {
            try {
                clipboardManager.removePrimaryClipChangedListener(clipListener);
            } catch (Exception ignored) {
            }
        }
        if (windowManager != null) {
            if (bubbleView != null) {
                try {
                    windowManager.removeView(bubbleView);
                } catch (Exception ignored) {
                }
                bubbleView = null;
            }
            if (dismissView != null) {
                try {
                    windowManager.removeView(dismissView);
                } catch (Exception ignored) {
                }
                dismissView = null;
            }
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private boolean canDrawOverlaysCompat() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(this);
    }

    private void updateScreenMetrics() {
        if (windowManager != null && getResources() != null) {
            DisplayMetrics dm = getResources().getDisplayMetrics();
            screenWidth = dm.widthPixels;
            screenHeight = dm.heightPixels;
        }
    }

    private int dp(float val) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP,
                val,
                getResources().getDisplayMetrics()
        ));
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "Quick Download Bubble",
                    NotificationManager.IMPORTANCE_LOW
            );
            ch.setDescription("Keeps the round Eva Download button ready over other apps");
            ch.setShowBadge(false);
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.createNotificationChannel(ch);
            }
        }
    }

    private void startBubbleForeground() {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        openIntent.putExtra(EXTRA_FROM_BUBBLE, true);

        int piFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                ? (PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
                : PendingIntent.FLAG_UPDATE_CURRENT;

        PendingIntent contentPi = PendingIntent.getActivity(this, 10, openIntent, piFlags);

        Intent stopIntent = new Intent(this, FloatingBubbleService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 11, stopIntent, piFlags);

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);

        builder.setContentTitle("Eva Quick Bubble active")
                .setContentText("Copy any video link, then tap the round Eva icon to save.")
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setOngoing(true)
                .setContentIntent(contentPi);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            builder.addAction(new Notification.Action.Builder(
                    android.R.drawable.ic_menu_close_clear_cancel,
                    "Hide",
                    stopPi
            ).build());
        }

        Notification notif = builder.build();

        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(
                    NOTIFICATION_ID,
                    notif,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            );
        } else {
            startForeground(NOTIFICATION_ID, notif);
        }
    }

    private int overlayType() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
    }

    private void setupOverlayViews() {
        int bubbleSize = dp(56);
        int dismissSize = dp(54);

        dismissParams = new WindowManager.LayoutParams(
                dismissSize,
                dismissSize,
                overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT
        );
        dismissParams.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        dismissParams.y = dp(44);

        dismissView = new DismissTargetView(this);
        dismissView.setVisibility(View.GONE);
        windowManager.addView(dismissView, dismissParams);

        bubbleParams = new WindowManager.LayoutParams(
                bubbleSize,
                bubbleSize,
                overlayType(),
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT
        );
        bubbleParams.gravity = Gravity.TOP | Gravity.START;
        bubbleParams.x = Math.max(0, screenWidth - bubbleSize - dp(8));
        bubbleParams.y = Math.round(screenHeight * 0.38f);

        bubbleView = new BubbleView(this);
        bubbleView.setOnTouchListener(new BubbleTouchListener(bubbleSize, dismissSize));
        windowManager.addView(bubbleView, bubbleParams);
    }

    private void setupLegacyClipboardListener() {
        // Android < 10 allows direct background clip detection when the user copies a link anywhere
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return;
        }
        try {
            clipboardManager = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (clipboardManager == null) return;
            clipListener = () -> {
                try {
                    ClipData clip = clipboardManager.getPrimaryClip();
                    if (clip == null || clip.getItemCount() == 0) return;
                    CharSequence cs = clip.getItemAt(0).coerceToText(FloatingBubbleService.this);
                    if (cs == null) return;
                    String found = extractFirstHttpUrl(cs.toString());
                    if (found != null) {
                        pendingCopiedUrl = found;
                        hasHighlight = true;
                        mainHandler.post(() -> {
                            if (bubbleView != null) {
                                bubbleView.setBadgeActive(true);
                                bubbleView.animate().scaleX(1.18f).scaleY(1.18f).setDuration(140)
                                        .withEndAction(() -> bubbleView.animate().scaleX(1f).scaleY(1f).setDuration(140).start())
                                        .start();
                            }
                        });
                    }
                } catch (Exception ignored) {
                }
            };
            clipboardManager.addPrimaryClipChangedListener(clipListener);
        } catch (Exception ignored) {
        }
    }

    public static String extractFirstHttpUrl(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        Matcher m = URL_PATTERN.matcher(raw);
        if (!m.find()) return null;
        String url = m.group();
        while (url.endsWith(".") || url.endsWith(",") || url.endsWith(")")) {
            url = url.substring(0, url.length() - 1);
        }
        return url;
    }

    private void openEvaFromBubble() {
        hasHighlight = false;
        if (bubbleView != null) {
            bubbleView.setBadgeActive(false);
        }
        Intent launch = new Intent(this, MainActivity.class);
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        launch.putExtra(EXTRA_FROM_BUBBLE, true);
        if (pendingCopiedUrl != null) {
            launch.putExtra(EXTRA_COPIED_URL, pendingCopiedUrl);
            pendingCopiedUrl = null;
        }
        startActivity(launch);
    }

    private class BubbleTouchListener implements View.OnTouchListener {
        private final int bubbleSize;
        private final int dismissSize;
        private int initialX;
        private int initialY;
        private float initialTouchX;
        private float initialTouchY;
        private boolean moved;

        BubbleTouchListener(int bubbleSize, int dismissSize) {
            this.bubbleSize = bubbleSize;
            this.dismissSize = dismissSize;
        }

        private boolean isOverDismissTarget(int x, int y) {
            int centerX = x + bubbleSize / 2;
            int centerY = y + bubbleSize / 2;
            int targetX = screenWidth / 2;
            int targetY = screenHeight - dp(44) - dismissSize / 2;
            double dist = Math.hypot(centerX - targetX, centerY - targetY);
            return dist < dp(68);
        }

        @Override
        public boolean onTouch(View v, MotionEvent event) {
            if (bubbleParams == null || windowManager == null) return false;
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    initialX = bubbleParams.x;
                    initialY = bubbleParams.y;
                    initialTouchX = event.getRawX();
                    initialTouchY = event.getRawY();
                    moved = false;
                    return true;

                case MotionEvent.ACTION_MOVE: {
                    float dx = event.getRawX() - initialTouchX;
                    float dy = event.getRawY() - initialTouchY;
                    if (!moved && Math.hypot(dx, dy) > dp(8)) {
                        moved = true;
                        if (dismissView != null) dismissView.setVisibility(View.VISIBLE);
                    }
                    if (moved) {
                        bubbleParams.x = Math.max(0, Math.min(screenWidth - bubbleSize, initialX + Math.round(dx)));
                        bubbleParams.y = Math.max(dp(24), Math.min(screenHeight - bubbleSize - dp(24), initialY + Math.round(dy)));
                        windowManager.updateViewLayout(bubbleView, bubbleParams);
                        if (dismissView != null) {
                            dismissView.setHot(isOverDismissTarget(bubbleParams.x, bubbleParams.y));
                        }
                    }
                    return true;
                }

                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    if (dismissView != null) {
                        dismissView.setVisibility(View.GONE);
                        dismissView.setHot(false);
                    }
                    if (!moved) {
                        openEvaFromBubble();
                    } else if (isOverDismissTarget(bubbleParams.x, bubbleParams.y)) {
                        stopSelf();
                    } else {
                        // Snap cleanly to left or right screen edge
                        int margin = dp(8);
                        boolean snapLeft = (bubbleParams.x + bubbleSize / 2) < (screenWidth / 2);
                        bubbleParams.x = snapLeft ? margin : Math.max(margin, screenWidth - bubbleSize - margin);
                        windowManager.updateViewLayout(bubbleView, bubbleParams);
                    }
                    return true;
                default:
                    return false;
            }
        }
    }

    private class BubbleView extends View {
        private final Paint shadowPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint bgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint ringPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint arrowPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint badgePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path arrowPath = new Path();
        private boolean badgeActive = hasHighlight;

        BubbleView(Context context) {
            super(context);
            shadowPaint.setColor(Color.argb(65, 0, 0, 0));
            bgPaint.setColor(Color.parseColor("#FF5B14"));
            ringPaint.setStyle(Paint.Style.STROKE);
            ringPaint.setColor(Color.parseColor("#FFF8F2"));
            ringPaint.setStrokeWidth(dp(2.5f));
            arrowPaint.setColor(Color.WHITE);
            arrowPaint.setStyle(Paint.Style.STROKE);
            arrowPaint.setStrokeWidth(dp(2.6f));
            arrowPaint.setStrokeCap(Paint.Cap.ROUND);
            arrowPaint.setStrokeJoin(Paint.Join.ROUND);
            badgePaint.setColor(Color.parseColor("#16A34A"));
        }

        void setBadgeActive(boolean active) {
            badgeActive = active;
            invalidate();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float w = getWidth();
            float h = getHeight();
            float cx = w / 2f;
            float cy = h / 2f;
            float r = Math.min(w, h) * 0.43f;

            canvas.drawCircle(cx, cy + dp(2), r, shadowPaint);
            canvas.drawCircle(cx, cy, r, bgPaint);
            canvas.drawCircle(cx, cy, r - dp(1.5f), ringPaint);

            // Crisp download arrow + base tray
            float s = r * 0.42f;
            arrowPath.reset();
            arrowPath.moveTo(cx, cy - s);
            arrowPath.lineTo(cx, cy + s * 0.55f);
            arrowPath.moveTo(cx - s * 0.55f, cy + s * 0.05f);
            arrowPath.lineTo(cx, cy + s * 0.62f);
            arrowPath.lineTo(cx + s * 0.55f, cy + s * 0.05f);
            arrowPath.moveTo(cx - s * 0.68f, cy + s * 0.95f);
            arrowPath.lineTo(cx + s * 0.68f, cy + s * 0.95f);
            canvas.drawPath(arrowPath, arrowPaint);

            if (badgeActive) {
                canvas.drawCircle(cx + r * 0.65f, cy - r * 0.65f, dp(6), badgePaint);
            }
        }
    }

    private class DismissTargetView extends View {
        private final Paint circlePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint xPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private boolean hot = false;

        DismissTargetView(Context context) {
            super(context);
            circlePaint.setColor(Color.argb(185, 24, 24, 24));
            xPaint.setColor(Color.WHITE);
            xPaint.setStyle(Paint.Style.STROKE);
            xPaint.setStrokeWidth(dp(2.4f));
            xPaint.setStrokeCap(Paint.Cap.ROUND);
        }

        void setHot(boolean isHot) {
            if (hot != isHot) {
                hot = isHot;
                circlePaint.setColor(isHot ? Color.parseColor("#DC2626") : Color.argb(185, 24, 24, 24));
                invalidate();
            }
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float cx = getWidth() / 2f;
            float cy = getHeight() / 2f;
            float r = Math.min(cx, cy) - dp(2);
            canvas.drawCircle(cx, cy, r, circlePaint);
            float arm = r * 0.34f;
            canvas.drawLine(cx - arm, cy - arm, cx + arm, cy + arm, xPaint);
            canvas.drawLine(cx + arm, cy - arm, cx - arm, cy + arm, xPaint);
        }
    }
}
