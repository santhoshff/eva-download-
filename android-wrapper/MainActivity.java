package com.eva.download;

import android.Manifest;
import android.app.DownloadManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.BridgeActivity;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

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

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ensureLegacyStoragePermission();
        setupWebViewBridge();
        handleIncomingIntent(getIntent());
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

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent);
    }

    private void setupWebViewBridge() {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;

        webView.addJavascriptInterface(new EvaDownloadBridge(), "AndroidEvaBridge");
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

    private void handleIncomingIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        String shared = null;

        if (Intent.ACTION_SEND.equals(action)) {
            String text = intent.getStringExtra(Intent.EXTRA_TEXT);
            String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
            shared = (text != null && !text.trim().isEmpty()) ? text.trim() : subject;
        } else if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            String dataUrl = intent.getDataString();
            if (dataUrl != null && (dataUrl.startsWith("http://") || dataUrl.startsWith("https://"))) {
                shared = dataUrl;
            }
        }

        if (shared == null || shared.trim().isEmpty() || getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;

        try {
            String encoded = URLEncoder.encode(shared.trim(), StandardCharsets.UTF_8.name());
            String base = APP_BASE_URL.endsWith("/") ? APP_BASE_URL.substring(0, APP_BASE_URL.length() - 1) : APP_BASE_URL;
            String target = base + "/?text=" + encoded;
            webView.post(() -> webView.loadUrl(target));
        } catch (Exception ignored) {
        }
    }

    public class EvaDownloadBridge {
        @JavascriptInterface
        public String beginSave(String rawFileName, String rawMimeType) {
            String fileName = (rawFileName == null || rawFileName.trim().isEmpty())
                    ? "eva-download"
                    : rawFileName.replaceAll("[\\\\/:*?\"<>|]+", "_").trim();
            String mimeType = (rawMimeType == null || rawMimeType.trim().isEmpty())
                    ? "application/octet-stream"
                    : rawMimeType;
            String token = UUID.randomUUID().toString();

            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
                    values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Eva");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);

                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) return "";
                    OutputStream os = resolver.openOutputStream(uri);
                    if (os == null) return "";
                    activeSaves.put(token, new PendingSave(os, uri, null, fileName, mimeType));
                    return token;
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
                    activeSaves.put(token, new PendingSave(os, null, outFile, fileName, mimeType));
                    return token;
                }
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
                return pending.fileName;
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void abortSave(String token) {
            PendingSave pending = activeSaves.remove(token);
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
    }
}
