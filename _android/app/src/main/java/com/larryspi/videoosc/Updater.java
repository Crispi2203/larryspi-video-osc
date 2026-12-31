package com.larryspi.videoosc;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.File;
import java.io.IOException;

/**
 * Actualitzacions de l'app. Mira a GitHub quina APK hi ha publicada (apk-version.json, al costat de l'APK),
 * la baixa a la memòria cau, comprova que és d'aquesta app, més nova i sencera (SHA-256) i, quan l'app web
 * ho demana (mai mentre es grava), obre l'instal·lador d'Android. La signatura és la mateixa, així que les
 * dades (preses, notes, configuració) es conserven. Les respostes van a window.__lpUpdate.&lt;funció&gt;(json).
 */
final class Updater {
    static final String RELEASES = "https://github.com/Crispi2203/larryspi-video-osc/releases/download/";
    static final String DIR = "updates";
    static final String APK_MIME = "application/vnd.android.package-archive";

    private final Activity activity;
    private final WebView web;
    /** On es publica aquesta app: el Player (com.larryspi.videoosc.player) té la seva pròpia release, «apk-player» */
    private final String release;
    private final String infoUrl;
    private volatile boolean busy = false;
    private volatile File ready;

    Updater(Activity activity, WebView web) {
        this.activity = activity;
        this.web = web;
        this.release = RELEASES + (activity.getPackageName().endsWith(".player") ? "apk-player/" : "apk/");
        this.infoUrl = release + "apk-version.json";
        // Les APK d'abans ja no serveixen (si s'ha actualitzat, és la que hi ha instal·lada)
        new Thread(() -> {
            File[] old = dir().listFiles();
            if (old != null) for (File f : old) f.delete();
        }, "lp-update-clean").start();
    }

    private File dir() {
        return new File(activity.getCacheDir(), DIR);
    }

    private String agent() {
        return "LarrysPiVideoOSC-Android/" + versionName();
    }

    private PackageInfo installed() {
        try {
            return activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
        } catch (PackageManager.NameNotFoundException e) {
            return null;
        }
    }

    private long versionCode() {
        PackageInfo pi = installed();
        return pi == null ? 0 : pi.getLongVersionCode();
    }

    private String versionName() {
        PackageInfo pi = installed();
        return pi == null || pi.versionName == null ? "" : pi.versionName;
    }

    /** La versió instal·lada i si Android ja deixa que aquesta app instal·li actualitzacions */
    String info() {
        boolean canInstall = activity.getPackageManager().canRequestPackageInstalls();
        return "{\"versionCode\":" + versionCode() + ",\"versionName\":" + MainActivity.jsString(versionName())
                + ",\"canInstall\":" + canInstall + ",\"ready\":" + (ready != null && ready.isFile()) + "}";
    }

    private void reply(String fn, String json) {
        web.post(() -> web.evaluateJavascript("window.__lpUpdate&&window.__lpUpdate." + fn + "(" + json + ")", null));
    }

    /** Llegeix l'avís de versió de GitHub → checked({ok, info}) */
    void check() {
        new Thread(() -> {
            String out;
            try {
                String raw = UpdateFetch.text(infoUrl + "?t=" + System.currentTimeMillis(), agent(), 64 * 1024);
                out = "{\"ok\":true,\"info\":" + new JSONObject(raw) + "}";
            } catch (Exception e) {
                out = "{\"ok\":false,\"error\":" + MainActivity.jsString(UpdateFetch.reason(e)) + "}";
            }
            reply("checked", out);
        }, "lp-update-check").start();
    }

    /** Baixa l'APK nova i la comprova → progress({got, total}) i downloaded({ok, error}) */
    boolean download(final String url, final String sha256, final long code) {
        if (busy || url == null || !url.startsWith(release)) return false;
        busy = true;
        ready = null;
        new Thread(() -> {
            File d = dir();
            File part = new File(d, "LarrysPiVideoOSC.apk.part");
            File apk = new File(d, "LarrysPiVideoOSC-" + code + ".apk");
            String out;
            try {
                if (!d.isDirectory() && !d.mkdirs()) throw new IOException("network");
                File[] old = d.listFiles();
                if (old != null) for (File f : old) f.delete();
                String sum = UpdateFetch.download(url, part, agent(),
                        (got, total) -> reply("progress", "{\"got\":" + got + ",\"total\":" + total + "}"));
                if (sha256 != null && !sha256.isEmpty() && !sha256.equalsIgnoreCase(sum)) throw new IOException("mismatch");
                if (!part.renameTo(apk)) throw new IOException("network");
                // Ha de ser aquesta mateixa app i més nova que la instal·lada
                PackageInfo pi = activity.getPackageManager().getPackageArchiveInfo(apk.getPath(), 0);
                if (pi == null || !activity.getPackageName().equals(pi.packageName)) throw new IOException("invalid");
                if (pi.getLongVersionCode() <= versionCode()) throw new IOException("old");
                ready = apk;
                out = "{\"ok\":true,\"versionName\":" + MainActivity.jsString(pi.versionName) + "}";
            } catch (Exception e) {
                part.delete();
                apk.delete();
                out = "{\"ok\":false,\"error\":" + MainActivity.jsString(UpdateFetch.reason(e)) + "}";
            } finally {
                busy = false;
            }
            reply("downloaded", out);
        }, "lp-update-download").start();
        return true;
    }

    boolean hasReady() {
        File f = ready;
        return f != null && f.isFile();
    }

    /** Obre l'instal·lador d'Android amb l'APK baixada (fil principal). La primera vegada, Android demana el permís. */
    void install() {
        File f = ready;
        if (f == null || !f.isFile()) {
            reply("opened", "{\"ok\":false,\"error\":\"gone\"}");
            return;
        }
        Intent i = new Intent(Intent.ACTION_VIEW);
        i.setDataAndType(SharedFilesProvider.updateUri(activity, f), APK_MIME);
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            activity.startActivity(i);
            reply("opened", "{\"ok\":true}");
        } catch (Exception e) {
            reply("opened", "{\"ok\":false,\"error\":\"installer\"}");
        }
    }
}
