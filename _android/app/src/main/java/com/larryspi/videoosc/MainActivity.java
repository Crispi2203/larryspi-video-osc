package com.larryspi.videoosc;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * LarrysPiVideoOSC per a Android: la mateixa app web (assets/www) dins d'un WebView,
 * amb recepció OSC per UDP al propi mòbil (sense pont) i desat de fitxers a Baixades, a una carpeta
 * triada (també memòries USB) o a una altra app amb «Comparteix».
 */
public class MainActivity extends Activity {
    static final String HOST = "appassets.androidplatform.net";
    static final String START_URL = "https://" + HOST + "/www/index.html";
    private static final int REQ_MEDIA = 1;
    private static final int REQ_FILE = 2;
    private static final int REQ_LTC = 3;
    private static final int REQ_TREE = 4;

    private WebView web;
    private OscReceiver osc;
    private ArtNetTc artnet;
    private LtcReader ltc;
    private FileSaver saver;
    private RemoteServer hub;
    private JsQueue hubQueue;
    private Updater updater;
    private PermissionRequest pendingPermission;
    private ValueCallback<Uri[]> fileCallback;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF111111);
        web = new WebView(this);
        web.setBackgroundColor(0xFF0A0A0A);
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);
        edgeToEdge(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);

        osc = new OscReceiver(this, web);
        artnet = new ArtNetTc(this, web, osc);
        ltc = new LtcReader(this, web, osc);
        saver = new FileSaver(this);
        hubQueue = new JsQueue(web, "hub", 400);
        hub = new RemoteServer(path -> getAssets().open(path), new RemoteServer.Events() {
            @Override
            public void onOpen(int id, String ip) {
                hubQueue.add("{\"ev\":\"open\",\"id\":" + id + ",\"ip\":" + RemoteServer.quote(ip) + "}");
            }

            @Override
            public void onMessage(int id, String text) {
                hubQueue.add("{\"ev\":\"msg\",\"id\":" + id + ",\"text\":" + RemoteServer.quote(text) + "}");
            }

            @Override
            public void onClose(int id) {
                hubQueue.add("{\"ev\":\"close\",\"id\":" + id + "}");
            }
        });
        updater = new Updater(this, web);
        web.addJavascriptInterface(new NativeBridge(), "LarrysPiNative");
        web.setWebViewClient(new AssetClient());
        web.setWebChromeClient(new Chrome());
        web.loadUrl(START_URL);
    }

    /** Dibuixa sota les barres del sistema i deixa el contingut just entre elles. */
    private void edgeToEdge(View root) {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
        } else {
            root.setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            int left;
            int top;
            int right;
            int bottom;
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets i = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                left = i.left;
                top = i.top;
                right = i.right;
                bottom = i.bottom;
            } else {
                left = insets.getSystemWindowInsetLeft();
                top = insets.getSystemWindowInsetTop();
                right = insets.getSystemWindowInsetRight();
                bottom = insets.getSystemWindowInsetBottom();
            }
            v.setPadding(left, top, right, bottom);
            return insets;
        });
    }

    /* ------------------------------ Fitxers de l'app ------------------------------ */

    private WebResourceResponse asset(String path) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-cache");
        if (path == null || path.isEmpty() || "/".equals(path)) path = "/www/index.html";
        String p = path.startsWith("/") ? path.substring(1) : path;
        if (p.endsWith("/")) p += "index.html";
        if (p.contains("..")) return notFound(headers);
        try {
            InputStream in = getAssets().open(p);
            String mime = mimeOf(p);
            boolean text = mime.startsWith("text/") || mime.endsWith("json") || mime.endsWith("+xml");
            return new WebResourceResponse(mime, text ? "utf-8" : null, 200, "OK", headers, in);
        } catch (IOException e) {
            return notFound(headers);
        }
    }

    private static WebResourceResponse notFound(Map<String, String> headers) {
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers,
                new ByteArrayInputStream(new byte[0]));
    }

    private static String mimeOf(String path) {
        String n = path.toLowerCase(Locale.ROOT);
        if (n.endsWith(".html")) return "text/html";
        if (n.endsWith(".js") || n.endsWith(".mjs")) return "text/javascript";
        if (n.endsWith(".css")) return "text/css";
        if (n.endsWith(".json")) return "application/json";
        if (n.endsWith(".webmanifest")) return "application/manifest+json";
        if (n.endsWith(".svg")) return "image/svg+xml";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".ico")) return "image/x-icon";
        if (n.endsWith(".woff2")) return "font/woff2";
        return "application/octet-stream";
    }

    private final class AssetClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri u = request.getUrl();
            if (!HOST.equals(u.getHost())) return null;
            return asset(u.getPath());
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri u = request.getUrl();
            if (HOST.equals(u.getHost())) return false;
            // Enllaços externs: al navegador
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, u));
            } catch (Exception ignored) {
                // cap app pot obrir-lo
            }
            return true;
        }
    }

    /* ------------------------------ Càmera, micròfon i fitxers ------------------------------ */

    private final class Chrome extends WebChromeClient {
        @Override
        public void onPermissionRequest(final PermissionRequest request) {
            runOnUiThread(() -> handleMediaPermission(request));
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest request) {
            if (pendingPermission == request) pendingPermission = null;
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = callback;
            try {
                startActivityForResult(params.createIntent(), REQ_FILE);
                return true;
            } catch (Exception e) {
                fileCallback = null;
                return false;
            }
        }
    }

    private boolean granted(String permission) {
        return checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private void handleMediaPermission(PermissionRequest request) {
        List<String> needed = new ArrayList<>();
        for (String r : request.getResources()) {
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r) && !granted(Manifest.permission.CAMERA)) {
                needed.add(Manifest.permission.CAMERA);
            }
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r) && !granted(Manifest.permission.RECORD_AUDIO)) {
                needed.add(Manifest.permission.RECORD_AUDIO);
            }
        }
        if (needed.isEmpty()) {
            grantAllowed(request);
            return;
        }
        if (pendingPermission != null) pendingPermission.deny();
        pendingPermission = request;
        requestPermissions(needed.toArray(new String[0]), REQ_MEDIA);
    }

    private void grantAllowed(PermissionRequest request) {
        List<String> ok = new ArrayList<>();
        for (String r : request.getResources()) {
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r) && granted(Manifest.permission.CAMERA)) {
                ok.add(r);
            } else if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r) && granted(Manifest.permission.RECORD_AUDIO)) {
                ok.add(r);
            }
        }
        if (ok.isEmpty()) request.deny();
        else request.grant(ok.toArray(new String[0]));
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code == REQ_LTC) {
            ltc.permissionResult(granted(Manifest.permission.RECORD_AUDIO));
            return;
        }
        if (code != REQ_MEDIA || pendingPermission == null) return;
        PermissionRequest request = pendingPermission;
        pendingPermission = null;
        grantAllowed(request);
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        if (code == REQ_TREE) {
            String js;
            Uri uri = data != null ? data.getData() : null;
            if (result == RESULT_OK && uri != null) {
                try {
                    js = "{\"ok\":true,\"name\":" + jsString(saver.setTree(uri)) + "}";
                } catch (Exception e) {
                    js = "{\"ok\":false,\"error\":\"denied\"}";
                }
            } else {
                js = "{\"ok\":false,\"error\":\"cancel\"}";
            }
            web.evaluateJavascript("window.__lpFolderPicked && window.__lpFolderPicked(" + js + ")", null);
            return;
        }
        if (code == REQ_FILE) {
            if (fileCallback != null) {
                fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
            }
            fileCallback = null;
            return;
        }
        super.onActivityResult(code, result, data);
    }

    /* ------------------------------ Cicle de vida ------------------------------ */

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
    }

    @Override
    protected void onPause() {
        web.onPause();
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        osc.closeAll();
        artnet.close();
        ltc.stop();
        hub.stop();
        web.destroy();
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        // No es tanca per error enmig d'una gravació: l'app queda en segon pla
        moveTaskToBack(true);
    }

    /* ------------------------------ Pont JavaScript ------------------------------ */

    /** Text entre cometes per a JSON / JavaScript */
    static String jsString(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (char c : (s == null ? "" : s).toCharArray()) {
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c < 0x20 || c == 0x2028 || c == 0x2029) b.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
            else b.append(c);
        }
        return b.append('"').toString();
    }

    /** Obre «Comparteix» d'Android amb el fitxer que s'acaba de preparar */
    private void shareFile(FileSaver.Shared shared) {
        Uri uri = SharedFilesProvider.uriFor(this, shared.file);
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType(shared.mime);
        send.putExtra(Intent.EXTRA_STREAM, uri);
        send.putExtra(Intent.EXTRA_TITLE, shared.file.getName());
        send.setClipData(ClipData.newRawUri(shared.file.getName(), uri));
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        Intent chooser = Intent.createChooser(send, shared.file.getName());
        chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        startActivity(chooser);
    }

    private static int jsonInt(String json, String key, int fallback) {
        if (json == null) return fallback;
        Matcher m = Pattern.compile("\"" + key + "\"\\s*:\\s*(-?\\d+)").matcher(json);
        if (!m.find()) return fallback;
        try {
            return Integer.parseInt(m.group(1));
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    private final class NativeBridge {
        @JavascriptInterface
        public String info() {
            return osc.info();
        }

        /* Actualitzacions de l'app (respostes a window.__lpUpdate) */
        @JavascriptInterface
        public String updateInfo() {
            return updater.info();
        }

        @JavascriptInterface
        public void updateCheck() {
            updater.check();
        }

        @JavascriptInterface
        public boolean updateDownload(String url, String sha256, double versionCode) {
            return updater.download(url, sha256, (long) versionCode);
        }

        @JavascriptInterface
        public boolean updateInstall() {
            if (!updater.hasReady()) return false;
            runOnUiThread(updater::install);
            return true;
        }

        /** Mando remoto: engega el servidor /remoto al port demanat (o el següent lliure) */
        @JavascriptInterface
        public String hubStart(int port) {
            try {
                int p = hub.start(port > 0 ? port : 8080);
                return "{\"ok\":true,\"port\":" + p + "}";
            } catch (Exception e) {
                return "{\"ok\":false,\"error\":" + RemoteServer.quote(String.valueOf(e.getMessage())) + "}";
            }
        }

        @JavascriptInterface
        public void hubStop() {
            hub.stop();
        }

        @JavascriptInterface
        public boolean hubSend(int id, String text) {
            return text != null && hub.send(id, text);
        }

        @JavascriptInterface
        public void hubClose(int id) {
            hub.close(id);
        }

        @JavascriptInterface
        public double now() {
            return osc.now();
        }

        @JavascriptInterface
        public String listen(String portsJson) {
            return osc.listen(portsJson);
        }

        @JavascriptInterface
        public String sendUdp(String host, int port, String base64) {
            return osc.sendUdp(host, port, base64);
        }

        /** Timecode Art-Net: {"on":true,"port":6454} */
        @JavascriptInterface
        public String artnet(String json) {
            boolean on = json != null && json.matches("(?s).*\"on\"\\s*:\\s*true.*");
            return artnet.configure(on, jsonInt(json, "port", 6454));
        }

        /** Entrades d'àudio per al LTC */
        @JavascriptInterface
        public String audioInputs() {
            return LtcReader.inputsJson(MainActivity.this);
        }

        /** LTC: {"deviceId":0,"channel":"auto"} (deviceId 0 = automàtic, la targeta USB si n'hi ha) */
        @JavascriptInterface
        public String ltcStart(String json) {
            String channel = "auto";
            Matcher m = Pattern.compile("\"channel\"\\s*:\\s*\"?(\\w+)\"?").matcher(json == null ? "" : json);
            if (m.find()) channel = m.group(1);
            String st = ltc.start(jsonInt(json, "deviceId", 0), channel);
            if (ltc.needsPermission()) {
                runOnUiThread(() -> requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQ_LTC));
            }
            return st;
        }

        @JavascriptInterface
        public String ltcStop() {
            return ltc.stop();
        }

        @JavascriptInterface
        public String saveStart(String name, String mime) {
            return saver.start(name, mime);
        }

        @JavascriptInterface
        public boolean saveChunk(String id, String base64) {
            return saver.chunk(id, base64);
        }

        @JavascriptInterface
        public String saveStartTo(String name, String mime, String target) {
            return saver.startTo(name, mime, target);
        }

        @JavascriptInterface
        public String saveEnd(String id) {
            String where = saver.end(id);
            if (where.startsWith("share:")) {
                FileSaver.Shared shared = saver.takeShared();
                if (shared != null) runOnUiThread(() -> shareFile(shared));
                return "share";
            }
            return where;
        }

        /** Obre el selector de carpetes d'Android; la resposta arriba a window.__lpFolderPicked */
        @JavascriptInterface
        public void pickFolder() {
            runOnUiThread(() -> {
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                        | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION | Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);
                try {
                    startActivityForResult(i, REQ_TREE);
                } catch (Exception e) {
                    web.evaluateJavascript("window.__lpFolderPicked && window.__lpFolderPicked({\"ok\":false,\"error\":\"denied\"})", null);
                }
            });
        }

        /** {"name":"…"} de la carpeta triada, o "" si no n'hi ha (o s'ha perdut el permís) */
        @JavascriptInterface
        public String folderInfo() {
            Uri tree = saver.tree();
            return tree == null ? "" : "{\"name\":" + jsString(saver.treeName(tree)) + "}";
        }

        @JavascriptInterface
        public void saveAbort(String id) {
            saver.abort(id);
        }
    }
}
