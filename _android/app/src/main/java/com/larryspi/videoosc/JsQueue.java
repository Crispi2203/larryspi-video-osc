package com.larryspi.videoosc;

import android.webkit.WebView;

import java.util.ArrayList;
import java.util.List;

/**
 * Agrupa missatges JSON i els passa a l'app web d'un sol cop:
 * window.__lpNative.&lt;funció&gt;([...]). Es pot cridar des de qualsevol fil.
 */
final class JsQueue {
    private final WebView web;
    private final String fn;
    private final int max;
    private final List<String> items = new ArrayList<>();
    private boolean posted = false;

    JsQueue(WebView web, String fn, int max) {
        this.web = web;
        this.fn = fn;
        this.max = max;
    }

    void add(String json) {
        boolean post;
        synchronized (items) {
            if (items.size() >= max) items.remove(0);
            items.add(json);
            post = !posted;
            posted = true;
        }
        if (post) web.post(this::flush);
    }

    private void flush() {
        String js;
        synchronized (items) {
            posted = false;
            if (items.isEmpty()) return;
            StringBuilder sb = new StringBuilder("window.__lpNative&&window.__lpNative.").append(fn).append("([");
            for (int i = 0; i < items.size(); i++) {
                if (i > 0) sb.append(',');
                sb.append(items.get(i));
            }
            sb.append("])");
            items.clear();
            js = sb.toString();
        }
        web.evaluateJavascript(js, null);
    }

    /** Una sola crida: window.__lpNative.&lt;funció&gt;(json) */
    static void call(final WebView web, final String fn, final String json) {
        web.post(() -> web.evaluateJavascript("window.__lpNative&&window.__lpNative." + fn + "(" + json + ")", null));
    }
}
