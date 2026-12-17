package com.larryspi.videoosc;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.MimeTypeMap;

import java.io.OutputStream;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/** Desa a Baixades/LarrysPiVideoOSC els fitxers que l'app vol descarregar (vídeos, registres). */
final class FileSaver {
    private static final String FOLDER = Environment.DIRECTORY_DOWNLOADS + "/LarrysPiVideoOSC";

    private final Context context;
    private final Map<String, Target> open = new HashMap<>();

    private static final class Target {
        final Uri uri;
        final OutputStream out;
        final String name;

        Target(Uri uri, OutputStream out, String name) {
            this.uri = uri;
            this.out = out;
            this.name = name;
        }
    }

    FileSaver(Context context) {
        this.context = context.getApplicationContext();
    }

    synchronized String start(String name, String mimeFromApp) {
        try {
            String clean = (name == null || name.trim().isEmpty()) ? "LarrysPiVideoOSC" : name.replaceAll("[\\\\/:*?\"<>|]", "_");
            // El tipus surt de l'extensió perquè Android no hi afegeixi una altra extensió
            int dot = clean.lastIndexOf('.');
            String ext = dot >= 0 ? clean.substring(dot + 1).toLowerCase(Locale.ROOT) : "";
            String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (mime == null) mime = "application/octet-stream";

            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.DISPLAY_NAME, clean);
            v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            v.put(MediaStore.MediaColumns.RELATIVE_PATH, FOLDER);
            v.put(MediaStore.MediaColumns.IS_PENDING, 1);
            ContentResolver cr = context.getContentResolver();
            Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (uri == null) return "";
            OutputStream out = cr.openOutputStream(uri);
            if (out == null) {
                cr.delete(uri, null, null);
                return "";
            }
            String id = UUID.randomUUID().toString();
            open.put(id, new Target(uri, out, clean));
            return id;
        } catch (Exception e) {
            return "";
        }
    }

    synchronized boolean chunk(String id, String base64) {
        Target t = open.get(id);
        if (t == null) return false;
        try {
            t.out.write(Base64.decode(base64, Base64.DEFAULT));
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    synchronized String end(String id) {
        Target t = open.remove(id);
        if (t == null) return "";
        try {
            t.out.close();
            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.IS_PENDING, 0);
            context.getContentResolver().update(t.uri, v, null, null);
            return FOLDER + "/" + t.name;
        } catch (Exception e) {
            return "";
        }
    }

    synchronized void abort(String id) {
        Target t = open.remove(id);
        if (t == null) return;
        try {
            t.out.close();
        } catch (Exception ignored) {
            // ja estava tancat
        }
        try {
            context.getContentResolver().delete(t.uri, null, null);
        } catch (Exception ignored) {
            // no existeix
        }
    }
}
