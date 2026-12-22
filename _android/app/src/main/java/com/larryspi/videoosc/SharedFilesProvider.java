package com.larryspi.videoosc;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.List;
import java.util.Locale;

/**
 * Dona a l'app que l'usuari tria a «Comparteix» (Drive, Dropbox, WhatsApp…) accés de només lectura
 * al vídeo que s'acaba de preparar a la memòria cau, i a l'instal·lador d'Android l'APK d'una actualització.
 * Només serveix fitxers de cache/shared i de cache/updates.
 */
public final class SharedFilesProvider extends ContentProvider {
    private static final String UPDATE = "update";

    static String authority(Context c) {
        return c.getPackageName() + ".files";
    }

    static Uri uriFor(Context c, File f) {
        return new Uri.Builder().scheme("content").authority(authority(c)).appendPath(f.getName()).build();
    }

    static Uri updateUri(Context c, File f) {
        return new Uri.Builder().scheme("content").authority(authority(c)).appendPath(UPDATE).appendPath(f.getName()).build();
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    private File fileFor(Uri uri) throws FileNotFoundException {
        Context c = getContext();
        List<String> seg = uri.getPathSegments();
        String sub;
        String name;
        if (seg.size() == 1) {
            sub = FileSaver.SHARED_DIR;
            name = seg.get(0);
        } else if (seg.size() == 2 && UPDATE.equals(seg.get(0))) {
            sub = Updater.DIR;
            name = seg.get(1);
        } else {
            throw new FileNotFoundException();
        }
        if (c == null || name == null) throw new FileNotFoundException();
        try {
            File dir = new File(c.getCacheDir(), sub).getCanonicalFile();
            File f = new File(dir, name).getCanonicalFile();
            if (!dir.equals(f.getParentFile()) || !f.isFile()) throw new FileNotFoundException(name);
            return f;
        } catch (IOException e) {
            throw new FileNotFoundException(name);
        }
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (mode != null && !"r".equals(mode)) throw new SecurityException("només lectura");
        return ParcelFileDescriptor.open(fileFor(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        String name = uri.getLastPathSegment();
        if (name == null) return null;
        int dot = name.lastIndexOf('.');
        String ext = dot >= 0 ? name.substring(dot + 1).toLowerCase(Locale.ROOT) : "";
        if ("apk".equals(ext)) return Updater.APK_MIME;
        String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return mime == null ? "application/octet-stream" : mime;
    }

    /** Nom i mida, que és el que pregunten les apps que reben el fitxer */
    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File f;
        try {
            f = fileFor(uri);
        } catch (FileNotFoundException e) {
            return null;
        }
        String[] cols = projection != null ? projection : new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor c = new MatrixCursor(cols, 1);
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) row[i] = f.getName();
            else if (OpenableColumns.SIZE.equals(cols[i])) row[i] = f.length();
        }
        c.addRow(row);
        return c;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException();
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException();
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException();
    }
}
