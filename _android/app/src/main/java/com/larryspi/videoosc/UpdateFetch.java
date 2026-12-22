package com.larryspi.videoosc;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;

/**
 * La part de xarxa de les actualitzacions, sense res d'Android (es prova fora del mòbil):
 * llegir un fitxer petit i baixar-ne un de gran tot calculant-ne el SHA-256.
 * Segueix les redireccions de GitHub (github.com → release-assets.githubusercontent.com).
 */
final class UpdateFetch {
    static final int CONNECT_TIMEOUT = 10000;
    static final int READ_TIMEOUT = 20000;
    static final long MAX_APK = 200L * 1024 * 1024;

    interface Progress {
        void on(long got, long total);
    }

    private UpdateFetch() {
    }

    static HttpURLConnection open(String url, String agent) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setInstanceFollowRedirects(true);
        c.setConnectTimeout(CONNECT_TIMEOUT);
        c.setReadTimeout(READ_TIMEOUT);
        c.setUseCaches(false);
        c.setRequestProperty("Cache-Control", "no-cache");
        c.setRequestProperty("User-Agent", agent);
        return c;
    }

    /** Un fitxer petit (l'avís de versió), com a text */
    static String text(String url, String agent, int maxBytes) throws IOException {
        HttpURLConnection c = open(url, agent);
        try {
            int code = c.getResponseCode();
            if (code != 200) throw new IOException("http " + code);
            try (InputStream in = c.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    if (out.size() > maxBytes) throw new IOException("too big");
                }
                return new String(out.toByteArray(), StandardCharsets.UTF_8);
            }
        } finally {
            c.disconnect();
        }
    }

    /** Baixa url a «to» i en torna el SHA-256 (hex en minúscules) */
    static String download(String url, File to, String agent, Progress progress) throws IOException {
        HttpURLConnection c = open(url, agent);
        try {
            int code = c.getResponseCode();
            if (code != 200) throw new IOException("http " + code);
            long total = c.getContentLengthLong();
            if (total > MAX_APK) throw new IOException("too big");
            MessageDigest md = sha256();
            try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(to)) {
                byte[] buf = new byte[64 * 1024];
                long got = 0;
                long told = 0;
                long toldAt = 0;
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    md.update(buf, 0, n);
                    got += n;
                    if (got > MAX_APK) throw new IOException("too big");
                    long now = System.currentTimeMillis();
                    if (progress != null && now - toldAt >= 150) {
                        progress.on(got, total);
                        told = got;
                        toldAt = now;
                    }
                }
                if (total >= 0 && got != total) throw new IOException("short");
                if (progress != null && told != got) progress.on(got, total);
            }
            return hex(md.digest());
        } finally {
            c.disconnect();
        }
    }

    static MessageDigest sha256() throws IOException {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
    }

    static String hex(byte[] b) {
        StringBuilder s = new StringBuilder(b.length * 2);
        for (byte x : b) s.append(String.format(Locale.ROOT, "%02x", x & 0xff));
        return s.toString();
    }

    /** Motiu curt d'un error, per a l'app web */
    static String reason(Exception e) {
        if (e instanceof UnknownHostException) return "offline";
        if (e instanceof SocketTimeoutException) return "timeout";
        String m = e.getMessage() == null ? "" : e.getMessage();
        if (m.equals("mismatch") || m.equals("invalid") || m.equals("old") || m.equals("too big") || m.equals("short")) {
            return m.replace(' ', '-');
        }
        if (m.startsWith("http ")) return m.replace(' ', '-');
        return "network";
    }
}
