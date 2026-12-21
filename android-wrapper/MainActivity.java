package com.eva.download;

import android.Manifest;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.BridgeActivity;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Map;
import java.util.Queue;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends BridgeActivity {
    private static final String APP_BASE_URL = "__EVA_APP_URL__";

    private static final class PendingSave {
        final OutputStream stream;
        final Uri mediaUri;
        final File legacyFile;
        final String fileName;
        final String mimeType;

        PendingSave(OutputStream stream, Uri mediaUri, File legacyFile, String fileName, String mimeType) {
            this.stream = stream;
            this.mediaUri = mediaUri;
            this.legacyFile = legacyFile;
            this.fileName = fileName;
            this.mimeType = mimeType;
        }
    }

    private final Map<String, PendingSave> activeSaves = new ConcurrentHashMap<>();
    private final Map<String, AtomicBoolean> activeDownloadCancels = new ConcurrentHashMap<>();
    private final Queue<String> pendingNativeEvents = new ConcurrentLinkedQueue<>();
    private final ExecutorService bgExecutor = Executors.newFixedThreadPool(4);
    private boolean bridgeReady = false;
    private volatile boolean jsDispatcherReady = false;
    private boolean pendingBubbleCheck = false;
    private String lastEmittedClipUrl = null;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ensureLegacyStoragePermission();
        if (getIntent() != null && getIntent().getBooleanExtra(FloatingBubbleService.EXTRA_FROM_BUBBLE, false)) {
            pendingBubbleCheck = true;
        }
    }

    /**
     * Override Capacitor's load() so AndroidEvaBridge is attached BEFORE the initial page runs JS.
     */
    @Override
    protected void load() {
        super.load();
        setupWebViewBridge();
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            jsDispatcherReady = false;
            String shareTarget = resolveShareTargetUrl(getIntent());
            String base = APP_BASE_URL.endsWith("/")
                    ? APP_BASE_URL.substring(0, APP_BASE_URL.length() - 1)
                    : APP_BASE_URL;
            String initialUrl = (shareTarget != null) ? shareTarget : base;
            webView.stopLoading();
            webView.loadUrl(initialUrl);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (!bridgeReady) return;
        boolean fromBubble = intent != null && intent.getBooleanExtra(FloatingBubbleService.EXTRA_FROM_BUBBLE, false);
        if (fromBubble) {
            pendingBubbleCheck = true;
        }
        String target = resolveShareTargetUrl(intent);
        if (target != null && getBridge() != null) {
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                pendingBubbleCheck = false;
                jsDispatcherReady = false;
                webView.post(() -> webView.loadUrl(target));
            }
            return;
        }
        if (fromBubble) {
            pendingBubbleCheck = false;
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView != null) {
                webView.postDelayed(() -> dispatchNativeClipboardUrl(true), 120);
            }
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (!hasFocus || !bridgeReady) return;
        boolean fromBubble = pendingBubbleCheck;
        pendingBubbleCheck = false;
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            webView.postDelayed(() -> dispatchNativeClipboardUrl(fromBubble), 100);
        }
    }

    @Override
    public void onDestroy() {
        bgExecutor.shutdownNow();
        super.onDestroy();
    }

    private void ensureLegacyStoragePermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                    != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(
                        this,
                        new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE},
                        1001
                );
            }
        }
    }

    private void setupWebViewBridge() {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;

        webView.addJavascriptInterface(new EvaDownloadBridge(), "AndroidEvaBridge");
        bridgeReady = true;

        webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            if (url == null || url.startsWith("blob:") || url.startsWith("data:")) {
                return;
            }
            try {
                String fileName = URLUtil.guessFileName(url, contentDisposition, mimetype);
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                req.setMimeType(mimetype);
                req.addRequestHeader("User-Agent", userAgent);
                req.setTitle(fileName);
                req.setDescription("Downloading via Eva Download");
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "Eva/" + fileName);
                DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                if (dm != null) {
                    dm.enqueue(req);
                    Toast.makeText(this, "Downloading " + fileName, Toast.LENGTH_SHORT).show();
                }
            } catch (Exception ignored) {
            }
        });
    }

    private void emitJsEvent(JSONObject payload) {
        String raw = payload.toString();
        if (!jsDispatcherReady) {
            if (pendingNativeEvents.size() >= 16) {
                pendingNativeEvents.poll();
            }
            pendingNativeEvents.offer(raw);
            return;
        }
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;
        String quoted = JSONObject.quote(raw);
        webView.post(() ->
                webView.evaluateJavascript(
                        "window.__evaNativeEvent && window.__evaNativeEvent(" + quoted + ");",
                        null
                )
        );
    }

    private String readClipboardTextSafe() {
        try {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm == null) return "";
            ClipData clip = cm.getPrimaryClip();
            if (clip == null || clip.getItemCount() == 0) return "";
            CharSequence cs = clip.getItemAt(0).coerceToText(this);
            return cs != null ? cs.toString() : "";
        } catch (Exception ignored) {
            return "";
        }
    }

    private void dispatchNativeClipboardUrl(boolean force) {
        String raw = readClipboardTextSafe();
        String url = FloatingBubbleService.extractFirstHttpUrl(raw);
        if (url == null) return;
        if (!force && url.equals(lastEmittedClipUrl)) return;
        lastEmittedClipUrl = url;
        try {
            JSONObject ev = new JSONObject();
            ev.put("type", "clipboard_url");
            ev.put("url", url);
            ev.put("fromBubble", force);
            emitJsEvent(ev);
        } catch (Exception ignored) {
        }
    }

    private String resolveShareTargetUrl(Intent intent) {
        if (intent == null) return null;
        String action = intent.getAction();
        String shared = intent.getStringExtra(FloatingBubbleService.EXTRA_COPIED_URL);

        if (shared == null && Intent.ACTION_SEND.equals(action)) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
            shared = (text != null && !text.trim().isEmpty()) ? text.trim() : subject;
        } else if (shared == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && Intent.ACTION_PROCESS_TEXT.equals(action)) {
            CharSequence selectedText = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT);
            if (selectedText != null) {
                shared = selectedText.toString().trim();
            }
        } else if (shared == null && Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            String dataUrl = intent.getDataString();
            if (dataUrl != null && (dataUrl.startsWith("http://") || dataUrl.startsWith("https://"))) {
                shared = dataUrl;
            }
        }

        if (shared == null || shared.trim().isEmpty()) return null;
        try {
            String encoded = URLEncoder.encode(shared.trim(), StandardCharsets.UTF_8.name());
            String base = APP_BASE_URL.endsWith("/")
                    ? APP_BASE_URL.substring(0, APP_BASE_URL.length() - 1)
                    : APP_BASE_URL;
            return base + "/?text=" + encoded;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static HttpURLConnection openWithRedirects(
            String urlStr,
            String method,
            String headersJson,
            String body,
            int connectTimeout,
            int readTimeout
    ) throws Exception {
        String currentUrl = urlStr;
        String currentMethod = (method != null && !method.isEmpty()) ? method : "GET";
        String currentBody = body;

        for (int hop = 0; hop < 6; hop++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(currentUrl).openConnection();
            conn.setRequestMethod(currentMethod);
            conn.setConnectTimeout(connectTimeout);
            conn.setReadTimeout(readTimeout);
            conn.setInstanceFollowRedirects(false);

            if (headersJson != null && !headersJson.isEmpty()) {
                JSONObject hdrs = new JSONObject(headersJson);
                Iterator<String> keys = hdrs.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    conn.setRequestProperty(k, hdrs.optString(k, ""));
                }
            }

            if ("POST".equalsIgnoreCase(currentMethod) && currentBody != null) {
                conn.setDoOutput(true);
                byte[] raw = currentBody.getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(raw.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(raw);
                }
            }

            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) {
                    throw new Exception("Redirect without Location header");
                }
                currentUrl = new URL(new URL(currentUrl), loc).toString();
                if (code == 301 || code == 302 || code == 303) {
                    currentMethod = "GET";
                    currentBody = null;
                }
                continue;
            }
            return conn;
        }
        throw new Exception("Too many redirects");
    }

    private static String withRangeHeader(String headersJson, long start, long end) {
        try {
            JSONObject obj = (headersJson != null && !headersJson.isEmpty())
                    ? new JSONObject(headersJson)
                    : new JSONObject();
            obj.put("Range", "bytes=" + start + "-" + end);
            return obj.toString();
        } catch (Exception e) {
            return headersJson;
        }
    }

    private static long parseTotalFromContentRange(HttpURLConnection conn) {
        try {
            String cr = conn.getHeaderField("Content-Range");
            if (cr != null) {
                int slash = cr.lastIndexOf('/');
                if (slash > 0 && slash < cr.length() - 1) {
                    String totalStr = cr.substring(slash + 1).trim();
                    if (!"*".equals(totalStr)) {
                        return Long.parseLong(totalStr);
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return -1L;
    }

    private static long parseContentLength(HttpURLConnection conn) {
        try {
            String cl = conn.getHeaderField("Content-Length");
            if (cl != null && !cl.trim().isEmpty()) {
                return Long.parseLong(cl.trim());
            }
        } catch (Exception ignored) {
        }
        return -1L;
    }

    private PendingSave createDownloadTarget(String rawFileName, String rawMimeType) throws Exception {
        String fileName = (rawFileName == null || rawFileName.trim().isEmpty())
                ? "eva-download"
                : rawFileName.replaceAll("[\\\\/:*?\"<>|]+", "_").trim();
        String mimeType = (rawMimeType == null || rawMimeType.trim().isEmpty())
                ? "application/octet-stream"
                : rawMimeType;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver resolver = getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
            values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Eva");
            values.put(MediaStore.Downloads.IS_PENDING, 1);

            Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) return null;
            OutputStream os = resolver.openOutputStream(uri);
            if (os == null) return null;
            return new PendingSave(os, uri, null, fileName, mimeType);
        } else {
            File dir = new File(
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                    "Eva"
            );
            if (!dir.exists()) {
                dir.mkdirs();
            }
            File outFile = new File(dir, fileName);
            OutputStream os = new FileOutputStream(outFile);
            return new PendingSave(os, null, outFile, fileName, mimeType);
        }
    }

    private void finalizeDownloadTarget(PendingSave pending) throws Exception {
        pending.stream.flush();
        pending.stream.close();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && pending.mediaUri != null) {
            ContentValues done = new ContentValues();
            done.put(MediaStore.Downloads.IS_PENDING, 0);
            getContentResolver().update(pending.mediaUri, done, null, null);
        } else if (pending.legacyFile != null) {
            MediaScannerConnection.scanFile(
                    MainActivity.this,
                    new String[]{pending.legacyFile.getAbsolutePath()},
                    new String[]{pending.mimeType},
                    null
            );
        }
        runOnUiThread(() ->
                Toast.makeText(MainActivity.this, "Saved to Downloads/Eva/" + pending.fileName, Toast.LENGTH_SHORT).show()
        );
    }

    private void discardDownloadTarget(PendingSave pending) {
        if (pending == null) return;
        try {
            pending.stream.close();
        } catch (Exception ignored) {
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && pending.mediaUri != null) {
            try {
                getContentResolver().delete(pending.mediaUri, null, null);
            } catch (Exception ignored) {
            }
        } else if (pending.legacyFile != null && pending.legacyFile.exists()) {
            pending.legacyFile.delete();
        }
    }

    private interface StreamProgressListener {
        void onChunk(long receivedBytes, long expectedTotalBytes);
    }

    private long streamUrlToOutput(
            String urlStr,
            String headersJson,
            OutputStream out,
            AtomicBoolean cancelled,
            StreamProgressListener listener
    ) throws Exception {
        HttpURLConnection conn = null;
        try {
            boolean isGoogleVideo = urlStr != null && urlStr.contains("googlevideo.com");
            long chunkBytes = 2L * 1024L * 1024L;
            String firstHeaders = isGoogleVideo
                    ? withRangeHeader(headersJson, 0L, chunkBytes - 1L)
                    : headersJson;

            conn = openWithRedirects(urlStr, "GET", firstHeaders, null, 15_000, 30_000);

            int status = conn.getResponseCode();
            if (isGoogleVideo && status == 403) {
                conn.disconnect();
                conn = openWithRedirects(urlStr, "GET", headersJson, null, 15_000, 30_000);
                status = conn.getResponseCode();
            }
            if (status < 200 || status >= 300) {
                throw new Exception("CDN returned HTTP " + status);
            }

            long crTotal = parseTotalFromContentRange(conn);
            long total = crTotal > 0 ? crTotal : parseContentLength(conn);
            byte[] buf = new byte[64 * 1024];
            long received = 0L;

            if (isGoogleVideo && status == 206 && crTotal > 0) {
                // Stream 2 MB Range chunks so adaptive YouTube CDN streams never throttle or stall
                while (true) {
                    long chunkRead = 0L;
                    try (InputStream is = conn.getInputStream()) {
                        int n;
                        while ((n = is.read(buf)) != -1) {
                            if (cancelled.get()) {
                                throw new Exception("ABORTED");
                            }
                            out.write(buf, 0, n);
                            received += n;
                            chunkRead += n;
                            if (listener != null) {
                                listener.onChunk(received, total);
                            }
                        }
                    }
                    conn.disconnect();
                    conn = null;

                    if (received >= crTotal) {
                        break;
                    }
                    if (chunkRead <= 0L) {
                        throw new Exception("CDN chunk stalled before completion");
                    }
                    if (cancelled.get()) {
                        throw new Exception("ABORTED");
                    }
                    long nextEnd = Math.min(crTotal - 1L, received + chunkBytes - 1L);
                    conn = openWithRedirects(
                            urlStr,
                            "GET",
                            withRangeHeader(headersJson, received, nextEnd),
                            null,
                            15_000,
                            30_000
                    );
                    int chunkCode = conn.getResponseCode();
                    if (chunkCode != 206) {
                        throw new Exception("CDN chunk returned HTTP " + chunkCode);
                    }
                }
            } else {
                try (InputStream is = conn.getInputStream()) {
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        if (cancelled.get()) {
                            throw new Exception("ABORTED");
                        }
                        out.write(buf, 0, n);
                        received += n;
                        if (listener != null) {
                            listener.onChunk(received, total);
                        }
                    }
                }
            }

            if (cancelled.get()) {
                throw new Exception("ABORTED");
            }
            out.flush();
            return received;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static int selectFirstTrack(MediaExtractor extractor, String mimePrefix) {
        int count = extractor.getTrackCount();
        for (int i = 0; i < count; i++) {
            MediaFormat fmt = extractor.getTrackFormat(i);
            String mime = fmt.getString(MediaFormat.KEY_MIME);
            if (mime != null && mime.startsWith(mimePrefix)) {
                extractor.selectTrack(i);
                return i;
            }
        }
        return -1;
    }

    private static void copyTrackSamples(
            MediaExtractor extractor,
            MediaMuxer muxer,
            int outTrackIndex,
            ByteBuffer buffer,
            AtomicBoolean cancelled
    ) throws Exception {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long lastPts = -1L;
        while (true) {
            if (cancelled.get()) {
                throw new Exception("ABORTED");
            }
            int sampleSize = extractor.readSampleData(buffer, 0);
            if (sampleSize < 0) {
                break;
            }
            long sampleTime = extractor.getSampleTime();
            if (sampleTime <= lastPts) {
                sampleTime = lastPts + 1L;
            }
            lastPts = sampleTime;
            info.offset = 0;
            info.size = sampleSize;
            info.presentationTimeUs = sampleTime;
            int rawFlags = extractor.getSampleFlags();
            info.flags = (rawFlags & MediaExtractor.SAMPLE_FLAG_SYNC) != 0
                    ? MediaCodec.BUFFER_FLAG_KEY_FRAME
                    : 0;
            muxer.writeSampleData(outTrackIndex, buffer, info);
            extractor.advance();
        }
    }

    private static void muxVideoAndAudioMp4(
            File videoFile,
            File audioFile,
            File outFile,
            AtomicBoolean cancelled
    ) throws Exception {
        MediaExtractor vExtractor = new MediaExtractor();
        MediaExtractor aExtractor = new MediaExtractor();
        MediaMuxer muxer = null;
        boolean muxerStarted = false;
        try {
            vExtractor.setDataSource(videoFile.getAbsolutePath());
            aExtractor.setDataSource(audioFile.getAbsolutePath());

            int vIdx = selectFirstTrack(vExtractor, "video/");
            int aIdx = selectFirstTrack(aExtractor, "audio/");
            if (vIdx < 0) {
                throw new Exception("No video track found in stream");
            }
            if (aIdx < 0) {
                throw new Exception("No audio track found in stream");
            }

            MediaFormat vFmt = vExtractor.getTrackFormat(vIdx);
            MediaFormat aFmt = aExtractor.getTrackFormat(aIdx);
            muxer = new MediaMuxer(outFile.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            int outVTrack;
            int outATrack;
            try {
                outVTrack = muxer.addTrack(vFmt);
                outATrack = muxer.addTrack(aFmt);
            } catch (Exception codecErr) {
                String vMime = vFmt.getString(MediaFormat.KEY_MIME);
                throw new Exception("Unsupported device mux codec (" + vMime + "); try 1080p or 720p");
            }
            muxer.start();
            muxerStarted = true;

            ByteBuffer buf = ByteBuffer.allocateDirect(4 * 1024 * 1024);
            copyTrackSamples(vExtractor, muxer, outVTrack, buf, cancelled);
            copyTrackSamples(aExtractor, muxer, outATrack, buf, cancelled);
        } finally {
            try {
                vExtractor.release();
            } catch (Exception ignored) {
            }
            try {
                aExtractor.release();
            } catch (Exception ignored) {
            }
            if (muxer != null) {
                try {
                    if (muxerStarted) {
                        muxer.stop();
                    }
                } catch (Exception ignored) {
                }
                try {
                    muxer.release();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private void emitDownloadProgress(String jobId, long received, long total, long startNs) {
        try {
            double elapsedSec = Math.max(0.15, (System.nanoTime() - startNs) / 1e9);
            JSONObject prog = new JSONObject();
            prog.put("type", "dl_progress");
            prog.put("jobId", jobId);
            prog.put("received", received);
            prog.put("total", total > 0 ? total : 0);
            prog.put("speedBps", received / elapsedSec);
            emitJsEvent(prog);
        } catch (Exception ignored) {
        }
    }

    public class EvaDownloadBridge {
        @JavascriptInterface
        public boolean isEvaNative() {
            return true;
        }

        @JavascriptInterface
        public boolean hasNativeMuxer() {
            return true;
        }

        @JavascriptInterface
        public int getAndroidSdkInt() {
            return Build.VERSION.SDK_INT;
        }

        @JavascriptInterface
        public boolean canDrawOverlays() {
            return Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(MainActivity.this);
        }

        @JavascriptInterface
        public void requestOverlayPermission() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(MainActivity.this)) {
                runOnUiThread(() -> {
                    Intent intent = new Intent(
                            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                            Uri.parse("package:" + getPackageName())
                    );
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                });
            }
        }

        @JavascriptInterface
        public boolean isFloatingBubbleActive() {
            return FloatingBubbleService.isRunning;
        }

        @JavascriptInterface
        public String startFloatingBubble() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(MainActivity.this)) {
                requestOverlayPermission();
                return "needs_overlay_permission";
            }
            if (Build.VERSION.SDK_INT >= 33) {
                if (ContextCompat.checkSelfPermission(MainActivity.this, "android.permission.POST_NOTIFICATIONS")
                        != PackageManager.PERMISSION_GRANTED) {
                    ActivityCompat.requestPermissions(
                            MainActivity.this,
                            new String[]{"android.permission.POST_NOTIFICATIONS"},
                            1002
                    );
                }
            }
            Intent svc = new Intent(MainActivity.this, FloatingBubbleService.class);
            svc.setAction(FloatingBubbleService.ACTION_START);
            ContextCompat.startForegroundService(MainActivity.this, svc);
            return "started";
        }

        @JavascriptInterface
        public void stopFloatingBubble() {
            Intent svc = new Intent(MainActivity.this, FloatingBubbleService.class);
            stopService(svc);
        }

        @JavascriptInterface
        public String readNativeClipboard() {
            return readClipboardTextSafe();
        }

        @JavascriptInterface
        public String consumePendingNativeEvents() {
            jsDispatcherReady = true;
            JSONArray arr = new JSONArray();
            String item;
            while ((item = pendingNativeEvents.poll()) != null) {
                arr.put(item);
            }
            return arr.toString();
        }

        @JavascriptInterface
        public void httpRequestAsync(String reqId, String urlStr, String method, String headersJson, String body) {
            bgExecutor.execute(() -> {
                HttpURLConnection conn = null;
                JSONObject out = new JSONObject();
                try {
                    out.put("type", "http");
                    out.put("reqId", reqId);
                    conn = openWithRedirects(urlStr, method, headersJson, body, 12_000, 15_000);

                    int code = conn.getResponseCode();
                    InputStream is = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    if (is != null) {
                        byte[] buf = new byte[16 * 1024];
                        int n;
                        int total = 0;
                        while ((n = is.read(buf)) != -1 && total < 4 * 1024 * 1024) {
                            baos.write(buf, 0, n);
                            total += n;
                        }
                        is.close();
                    }
                    out.put("ok", code >= 200 && code < 300);
                    out.put("status", code);
                    out.put("url", conn.getURL().toString());
                    java.util.List<String> sc = conn.getHeaderFields().get("Set-Cookie");
                    if (sc != null && !sc.isEmpty()) {
                        out.put("setCookies", new JSONArray(sc));
                    }
                    out.put("body", baos.toString(StandardCharsets.UTF_8.name()));
                } catch (Exception e) {
                    try {
                        out.put("ok", false);
                        out.put("status", 0);
                        out.put("error", e.getMessage() != null ? e.getMessage() : "Network error");
                    } catch (Exception ignored) {
                    }
                } finally {
                    if (conn != null) conn.disconnect();
                }
                emitJsEvent(out);
            });
        }

        @JavascriptInterface
        public void downloadUrlDirect(String jobId, String urlStr, String headersJson, String fileName, String mimeType) {
            AtomicBoolean cancelled = new AtomicBoolean(false);
            activeDownloadCancels.put(jobId, cancelled);
            bgExecutor.execute(() -> {
                PendingSave target = null;
                try {
                    target = createDownloadTarget(fileName, mimeType);
                    if (target == null) {
                        throw new Exception("Could not create file in Downloads/Eva");
                    }

                    long startNs = System.nanoTime();
                    long[] lastEmitMs = new long[]{0L};
                    long received = streamUrlToOutput(
                            urlStr,
                            headersJson,
                            target.stream,
                            cancelled,
                            (got, total) -> {
                                long nowMs = System.currentTimeMillis();
                                if (nowMs - lastEmitMs[0] >= 140) {
                                    lastEmitMs[0] = nowMs;
                                    emitDownloadProgress(jobId, got, total, startNs);
                                }
                            }
                    );

                    finalizeDownloadTarget(target);
                    JSONObject done = new JSONObject();
                    done.put("type", "dl_done");
                    done.put("jobId", jobId);
                    done.put("fileName", target.fileName);
                    done.put("sizeBytes", received);
                    emitJsEvent(done);
                } catch (Exception e) {
                    discardDownloadTarget(target);
                    try {
                        JSONObject err = new JSONObject();
                        err.put("type", "dl_error");
                        err.put("jobId", jobId);
                        err.put("aborted", cancelled.get());
                        err.put("error", e.getMessage() != null ? e.getMessage() : "Download failed");
                        emitJsEvent(err);
                    } catch (Exception ignored) {
                    }
                } finally {
                    activeDownloadCancels.remove(jobId);
                }
            });
        }

        @JavascriptInterface
        public void downloadMuxedDirect(
                String jobId,
                String videoUrl,
                String videoHeadersJson,
                String audioUrl,
                String audioHeadersJson,
                String fileName,
                String mimeType
        ) {
            AtomicBoolean cancelled = new AtomicBoolean(false);
            activeDownloadCancels.put(jobId, cancelled);
            bgExecutor.execute(() -> {
                PendingSave target = null;
                File cacheDir = getCacheDir();
                File videoTmp = new File(cacheDir, "eva-v-" + jobId + ".mp4");
                File audioTmp = new File(cacheDir, "eva-a-" + jobId + ".m4a");
                File muxedTmp = new File(cacheDir, "eva-m-" + jobId + ".mp4");
                try {
                    long startNs = System.nanoTime();
                    long[] lastEmitMs = new long[]{0L};
                    long[] videoExpected = new long[]{0L};

                    long videoBytes;
                    try (FileOutputStream vos = new FileOutputStream(videoTmp)) {
                        videoBytes = streamUrlToOutput(
                                videoUrl,
                                videoHeadersJson,
                                vos,
                                cancelled,
                                (got, total) -> {
                                    if (total > 0) videoExpected[0] = total;
                                    long nowMs = System.currentTimeMillis();
                                    if (nowMs - lastEmitMs[0] >= 140) {
                                        lastEmitMs[0] = nowMs;
                                        long estTotal = videoExpected[0] > 0 ? Math.round(videoExpected[0] * 1.12) : 0L;
                                        emitDownloadProgress(jobId, got, estTotal, startNs);
                                    }
                                }
                        );
                    }

                    long audioBytes;
                    try (FileOutputStream aos = new FileOutputStream(audioTmp)) {
                        audioBytes = streamUrlToOutput(
                                audioUrl,
                                audioHeadersJson,
                                aos,
                                cancelled,
                                (got, aTotal) -> {
                                    long nowMs = System.currentTimeMillis();
                                    if (nowMs - lastEmitMs[0] >= 140) {
                                        lastEmitMs[0] = nowMs;
                                        long combinedTotal = (aTotal > 0) ? (videoBytes + aTotal) : 0L;
                                        emitDownloadProgress(jobId, videoBytes + got, combinedTotal, startNs);
                                    }
                                }
                        );
                    }

                    long combined = videoBytes + audioBytes;
                    emitDownloadProgress(jobId, Math.round(combined * 0.96), combined, startNs);

                    muxVideoAndAudioMp4(videoTmp, audioTmp, muxedTmp, cancelled);

                    target = createDownloadTarget(fileName, mimeType);
                    if (target == null) {
                        throw new Exception("Could not create file in Downloads/Eva");
                    }

                    long savedSize = 0L;
                    byte[] copyBuf = new byte[64 * 1024];
                    try (FileInputStream fis = new FileInputStream(muxedTmp)) {
                        int n;
                        while ((n = fis.read(copyBuf)) != -1) {
                            if (cancelled.get()) {
                                throw new Exception("ABORTED");
                            }
                            target.stream.write(copyBuf, 0, n);
                            savedSize += n;
                        }
                    }

                    finalizeDownloadTarget(target);
                    JSONObject done = new JSONObject();
                    done.put("type", "dl_done");
                    done.put("jobId", jobId);
                    done.put("fileName", target.fileName);
                    done.put("sizeBytes", savedSize);
                    emitJsEvent(done);
                } catch (Exception e) {
                    discardDownloadTarget(target);
                    try {
                        JSONObject err = new JSONObject();
                        err.put("type", "dl_error");
                        err.put("jobId", jobId);
                        err.put("aborted", cancelled.get());
                        err.put("error", e.getMessage() != null ? e.getMessage() : "HD muxing failed");
                        emitJsEvent(err);
                    } catch (Exception ignored) {
                    }
                } finally {
                    activeDownloadCancels.remove(jobId);
                    videoTmp.delete();
                    audioTmp.delete();
                    muxedTmp.delete();
                }
            });
        }

        @JavascriptInterface
        public void cancelNativeDownload(String jobId) {
            AtomicBoolean flag = activeDownloadCancels.get(jobId);
            if (flag != null) flag.set(true);
        }

        @JavascriptInterface
        public String beginSave(String rawFileName, String rawMimeType) {
            String token = UUID.randomUUID().toString();
            try {
                PendingSave target = createDownloadTarget(rawFileName, rawMimeType);
                if (target == null) return "";
                activeSaves.put(token, target);
                return token;
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public boolean appendSaveChunk(String token, String base64Chunk) {
            PendingSave pending = activeSaves.get(token);
            if (pending == null || base64Chunk == null) return false;
            try {
                byte[] bytes = Base64.decode(base64Chunk, Base64.DEFAULT);
                pending.stream.write(bytes);
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String finishSave(String token) {
            PendingSave pending = activeSaves.remove(token);
            if (pending == null) return "";
            try {
                finalizeDownloadTarget(pending);
                return pending.fileName;
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void abortSave(String token) {
            PendingSave pending = activeSaves.remove(token);
            discardDownloadTarget(pending);
        }
    }
}
