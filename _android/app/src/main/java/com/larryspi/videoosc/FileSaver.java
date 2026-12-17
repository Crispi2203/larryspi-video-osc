package com.larryspi.videoosc;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.MimeTypeMap;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * Desa els fitxers que l'app web vol guardar (vídeos, registres) per trossos:
 * - a Baixades/LarrysPiVideoOSC (MediaStore),
 * - a la carpeta que ha triat l'usuari amb el selector del sistema (també memòries USB per OTG),
 * - o a la memòria cau, per passar-lo a una altra app amb «Comparteix».
 */
final class FileSaver {
    private static final String FOLDER = Environment.DIRECTORY_DOWNLOADS + "/LarrysPiVideoOSC";
    private static final String PREFS = "larryspi";
    private static final String KEY_TREE = "saveTree";
    static final String SHARED_DIR = "shared";

    private static final int DOWNLOADS = 0;
    private static final int TREE = 1;
    private static final int SHARE = 2;

    private final Context context;
    private final Map<String, Target> open = new HashMap<>();

    private static final class Target {
        final int kind;
        final Uri uri;
        final File file;
        final OutputStream out;
        final String name;
        final String mime;

        Target(int kind, Uri uri, File file, OutputStream out, String name, String mime) {
            this.kind = kind;
            this.uri = uri;
            this.file = file;
            this.out = out;
            this.name = name;
            this.mime = mime;
        }
    }

    /** Resultat d'un fitxer acabat per compartir: el fitxer i el seu tipus */
    static final class Shared {
        final File file;
        final String mime;

        Shared(File file, String mime) {
            this.file = file;
            this.mime = mime;
        }
    }

    private Shared lastShared;

    FileSaver(Context context) {
        this.context = context.getApplicationContext();
    }

    private static String cleanName(String name) {
        String clean = (name == null || name.trim().isEmpty()) ? "LarrysPiVideoOSC" : name.replaceAll("[\\\\/:*?\"<>|\\u0000-\\u001f]", "_").trim();
        return clean.isEmpty() ? "LarrysPiVideoOSC" : clean;
    }

    /** El tipus surt de l'extensió perquè Android no hi afegeixi una altra extensió */
    private static String mimeFor(String name) {
        int dot = name.lastIndexOf('.');
        String ext = dot >= 0 ? name.substring(dot + 1).toLowerCase(Locale.ROOT) : "";
        String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return mime == null ? "application/octet-stream" : mime;
    }

    /* ------------------------------ Carpeta triada ------------------------------ */

    private SharedPreferences prefs() {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** La carpeta triada, si encara tenim permís per escriure-hi */
    Uri tree() {
        String s = prefs().getString(KEY_TREE, null);
        if (s == null) return null;
        Uri uri = Uri.parse(s);
        for (UriPermission p : context.getContentResolver().getPersistedUriPermissions()) {
            if (p.getUri().equals(uri) && p.isWritePermission()) return uri;
        }
        return null;
    }

    /** Desa la carpeta que l'usuari acaba de triar i en conserva el permís després de reiniciar */
    String setTree(Uri uri) {
        ContentResolver cr = context.getContentResolver();
        int flags = android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION | android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
        cr.takePersistableUriPermission(uri, flags);
        Uri old = tree();
        if (old != null && !old.equals(uri)) {
            try {
                cr.releasePersistableUriPermission(old, flags);
            } catch (Exception ignored) {
                // ja no hi era
            }
        }
        prefs().edit().putString(KEY_TREE, uri.toString()).apply();
        return treeName(uri);
    }

    /** Nom visible de la carpeta (en una memòria USB, el nom del volum) */
    String treeName(Uri tree) {
        if (tree == null) return "";
        try {
            Uri doc = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
            try (Cursor c = context.getContentResolver().query(doc, new String[] {DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    String n = c.getString(0);
                    if (n != null && !n.isEmpty()) return n;
                }
            }
        } catch (Exception ignored) {
            // es fa servir l'identificador
        }
        String id = DocumentsContract.getTreeDocumentId(tree);
        int colon = id.indexOf(':');
        return colon >= 0 && colon < id.length() - 1 ? id.substring(colon + 1) : id;
    }

    private String displayName(Uri doc, String fallback) {
        try (Cursor c = context.getContentResolver().query(doc, new String[] {DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && c.getString(0) != null) return c.getString(0);
        } catch (Exception ignored) {
            // el nom demanat
        }
        return fallback;
    }

    /* ------------------------------ Escriptura per trossos ------------------------------ */

    synchronized String start(String name, String mimeFromApp) {
        try {
            String clean = cleanName(name);
            String mime = mimeFor(clean);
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
            return keep(new Target(DOWNLOADS, uri, null, out, clean, mime));
        } catch (Exception e) {
            return "";
        }
    }

    /** target: "folder" (carpeta triada) o "share" (per compartir); qualsevol altre, Baixades */
    synchronized String startTo(String name, String mimeFromApp, String target) {
        if ("folder".equals(target)) return startTree(name);
        if ("share".equals(target)) return startShare(name);
        return start(name, mimeFromApp);
    }

    private String startTree(String name) {
        Uri tree = tree();
        if (tree == null) return "";
        try {
            String clean = cleanName(name);
            String mime = mimeFor(clean);
            ContentResolver cr = context.getContentResolver();
            Uri parent = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
            // Si ja hi ha un fitxer amb el mateix nom, el proveïdor en fa «nom (1).mp4»
            Uri doc = DocumentsContract.createDocument(cr, parent, mime, clean);
            if (doc == null) return "";
            OutputStream out = cr.openOutputStream(doc, "w");
            if (out == null) {
                DocumentsContract.deleteDocument(cr, doc);
                return "";
            }
            return keep(new Target(TREE, doc, null, out, clean, mime));
        } catch (Exception e) {
            return "";
        }
    }

    private String startShare(String name) {
        try {
            File dir = new File(context.getCacheDir(), SHARED_DIR);
            if (!dir.isDirectory() && !dir.mkdirs()) return "";
            // Esborra el que s'ha compartit fa més d'una hora (l'altra app ja l'ha llegit)
            File[] old = dir.listFiles();
            long limit = System.currentTimeMillis() - 3600_000L;
            if (old != null) {
                for (File f : old) {
                    if (f.lastModified() < limit) f.delete();
                }
            }
            String clean = cleanName(name);
            File file = new File(dir, clean);
            return keep(new Target(SHARE, null, file, new FileOutputStream(file), clean, mimeFor(clean)));
        } catch (Exception e) {
            return "";
        }
    }

    private String keep(Target t) {
        String id = UUID.randomUUID().toString();
        open.put(id, t);
        return id;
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

    /** Tanca el fitxer. Torna on ha quedat; per compartir, «share:» (l'activitat obre «Comparteix») */
    synchronized String end(String id) {
        Target t = open.remove(id);
        if (t == null) return "";
        try {
            t.out.close();
            switch (t.kind) {
                case TREE:
                    return treeName(tree()) + "/" + displayName(t.uri, t.name);
                case SHARE:
                    lastShared = new Shared(t.file, t.mime);
                    return "share:" + t.name;
                default:
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.MediaColumns.IS_PENDING, 0);
                    context.getContentResolver().update(t.uri, v, null, null);
                    return FOLDER + "/" + t.name;
            }
        } catch (Exception e) {
            return "";
        }
    }

    synchronized Shared takeShared() {
        Shared s = lastShared;
        lastShared = null;
        return s;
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
            if (t.kind == SHARE) {
                t.file.delete();
            } else if (t.kind == TREE) {
                DocumentsContract.deleteDocument(context.getContentResolver(), t.uri);
            } else {
                context.getContentResolver().delete(t.uri, null, null);
            }
        } catch (Exception ignored) {
            // no existeix
        }
    }
}
