package com.larryspi.videoosc;

import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.util.Base64;
import android.webkit.WebView;

import java.net.BindException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Escolta OSC per UDP als ports que demana l'app i li passa els paquets en brut (base64);
 * l'app els descodifica igual que fa amb el pont.
 */
final class OscReceiver {
    private static final int MAX_QUEUE = 5000;

    private final Activity activity;
    private final WebView web;
    private final Map<Integer, Listener> listeners = new TreeMap<>();
    private final List<String> queue = new ArrayList<>();
    private boolean flushPosted = false;
    private final long baseWall = System.currentTimeMillis();
    private final long baseNano = System.nanoTime();
    private WifiManager.MulticastLock multicastLock;
    private WifiManager.WifiLock wifiLock;

    OscReceiver(Activity activity, WebView web) {
        this.activity = activity;
        this.web = web;
    }

    /** Rellotge en mil·lisegons (hora real + precisió del rellotge monotònic) */
    double now() {
        return baseWall + (System.nanoTime() - baseNano) / 1e6;
    }

    /* ------------------------------ Ports ------------------------------ */

    synchronized String listen(String portsJson) {
        Set<Integer> wanted = parsePorts(portsJson);
        Iterator<Map.Entry<Integer, Listener>> it = listeners.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<Integer, Listener> e = it.next();
            if (!wanted.contains(e.getKey())) {
                e.getValue().close();
                it.remove();
            }
        }
        for (Integer port : wanted) {
            Listener l = listeners.get(port);
            if (l != null && l.ok) continue;
            if (l != null) l.close();
            l = new Listener(port);
            listeners.put(port, l);
            l.open();
        }
        updateLocks();
        return statusJson();
    }

    synchronized void closeAll() {
        for (Listener l : listeners.values()) l.close();
        listeners.clear();
        updateLocks();
    }

    synchronized String statusJson() {
        StringBuilder sb = new StringBuilder("[");
        boolean first = true;
        for (Listener l : listeners.values()) {
            if (!first) sb.append(',');
            first = false;
            sb.append("{\"port\":").append(l.port)
                    .append(",\"udp\":").append(l.ok)
                    .append(",\"tcp\":false")
                    .append(",\"error\":").append(l.error == null ? "null" : quote(l.error))
                    .append(",\"code\":").append(l.code == null ? "null" : quote(l.code))
                    .append('}');
        }
        return sb.append(']').toString();
    }

    private static Set<Integer> parsePorts(String json) {
        Set<Integer> out = new LinkedHashSet<>();
        if (json == null) return out;
        Matcher m = Pattern.compile("\\d+").matcher(json);
        while (m.find()) {
            try {
                int p = Integer.parseInt(m.group());
                if (p > 0 && p < 65536) out.add(p);
            } catch (NumberFormatException ignored) {
                // número massa llarg
            }
        }
        return out;
    }

    private final class Listener implements Runnable {
        final int port;
        volatile boolean ok = false;
        volatile boolean closed = false;
        String error;
        String code;
        private DatagramSocket socket;

        Listener(int port) {
            this.port = port;
        }

        void open() {
            try {
                DatagramSocket s = new DatagramSocket(null);
                s.setReuseAddress(true);
                s.setBroadcast(true);
                s.setReceiveBufferSize(1 << 20);
                s.bind(new InetSocketAddress(port));
                socket = s;
                ok = true;
                Thread t = new Thread(this, "osc-" + port);
                t.setDaemon(true);
                t.start();
            } catch (BindException e) {
                error = "Port " + port + " in use";
                code = "EADDRINUSE";
            } catch (Exception e) {
                error = String.valueOf(e.getMessage());
                code = "EOPEN";
            }
        }

        @Override
        public void run() {
            byte[] buf = new byte[65535];
            while (!closed) {
                DatagramPacket pk = new DatagramPacket(buf, buf.length);
                try {
                    socket.receive(pk);
                } catch (Exception e) {
                    if (closed) break;
                    try {
                        Thread.sleep(50);
                    } catch (InterruptedException ie) {
                        break;
                    }
                    continue;
                }
                double ts = now();
                InetAddress a = pk.getAddress();
                String ip = a == null ? "?" : a.getHostAddress();
                String b64 = Base64.encodeToString(pk.getData(), pk.getOffset(), pk.getLength(), Base64.NO_WRAP);
                enqueue("[" + port + "," + quote(ip) + "," + pk.getPort() + "," + ts + "," + quote(b64) + "]");
            }
        }

        void close() {
            closed = true;
            ok = false;
            if (socket != null) socket.close();
        }
    }

    /* ------------------------------ Cap a l'app ------------------------------ */

    private void enqueue(String item) {
        boolean post;
        synchronized (queue) {
            if (queue.size() >= MAX_QUEUE) queue.remove(0);
            queue.add(item);
            post = !flushPosted;
            flushPosted = true;
        }
        if (post) web.post(this::flush);
    }

    private void flush() {
        String js;
        synchronized (queue) {
            flushPosted = false;
            if (queue.isEmpty()) return;
            StringBuilder sb = new StringBuilder("window.__lpNative&&window.__lpNative.packets([");
            for (int i = 0; i < queue.size(); i++) {
                if (i > 0) sb.append(',');
                sb.append(queue.get(i));
            }
            sb.append("])");
            queue.clear();
            js = sb.toString();
        }
        web.evaluateJavascript(js, null);
    }

    /* ------------------------------ Prova de port ------------------------------ */

    String sendUdp(String host, int port, String base64) {
        DatagramSocket s = null;
        try {
            byte[] data = Base64.decode(base64, Base64.DEFAULT);
            s = new DatagramSocket();
            s.send(new DatagramPacket(data, data.length, InetAddress.getByName(host), port));
            return "";
        } catch (Exception e) {
            return String.valueOf(e.getMessage());
        } finally {
            if (s != null) s.close();
        }
    }

    /* ------------------------------ Informació ------------------------------ */

    String info() {
        StringBuilder ips = new StringBuilder("[");
        int n = 0;
        for (String[] a : addresses()) {
            if (n++ > 0) ips.append(',');
            ips.append("{\"iface\":").append(quote(a[0])).append(",\"address\":").append(quote(a[1])).append('}');
        }
        ips.append(']');
        return "{\"version\":" + quote(version())
                + ",\"hostname\":" + quote(Build.MANUFACTURER + " " + Build.MODEL)
                + ",\"platform\":" + quote("Android " + Build.VERSION.RELEASE)
                + ",\"ips\":" + ips + "}";
    }

    private String version() {
        try {
            PackageInfo pi = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
            return pi.versionName == null ? "" : pi.versionName;
        } catch (Exception e) {
            return "";
        }
    }

    private List<String[]> addresses() {
        List<String[]> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        try {
            ConnectivityManager cm = (ConnectivityManager) activity.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                for (Network net : cm.getAllNetworks()) {
                    LinkProperties lp = cm.getLinkProperties(net);
                    if (lp == null) continue;
                    for (LinkAddress la : lp.getLinkAddresses()) {
                        InetAddress a = la.getAddress();
                        if (a instanceof Inet4Address && !a.isLoopbackAddress() && seen.add(a.getHostAddress())) {
                            out.add(new String[] { String.valueOf(lp.getInterfaceName()), a.getHostAddress() });
                        }
                    }
                }
            }
        } catch (Exception ignored) {
            // es prova l'altre mètode
        }
        if (out.isEmpty()) {
            try {
                for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                    for (InetAddress a : Collections.list(ni.getInetAddresses())) {
                        if (a instanceof Inet4Address && !a.isLoopbackAddress() && seen.add(a.getHostAddress())) {
                            out.add(new String[] { ni.getName(), a.getHostAddress() });
                        }
                    }
                }
            } catch (Exception ignored) {
                // sense xarxa
            }
        }
        return out;
    }

    /* ------------------------------ Wi-Fi ------------------------------ */

    /** Mentre s'escolta: la wifi no s'adorm i accepta difusió (broadcast) */
    private void updateLocks() {
        boolean any = false;
        for (Listener l : listeners.values()) {
            if (l.ok) {
                any = true;
                break;
            }
        }
        try {
            WifiManager wm = (WifiManager) activity.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return;
            if (any) {
                if (multicastLock == null) {
                    multicastLock = wm.createMulticastLock("larryspi-osc");
                    multicastLock.setReferenceCounted(false);
                }
                if (!multicastLock.isHeld()) multicastLock.acquire();
                if (wifiLock == null) {
                    wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "larryspi-osc");
                    wifiLock.setReferenceCounted(false);
                }
                if (!wifiLock.isHeld()) wifiLock.acquire();
            } else {
                if (multicastLock != null && multicastLock.isHeld()) multicastLock.release();
                if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
            }
        } catch (Exception ignored) {
            // sense permís o sense wifi: segueix funcionant igualment
        }
    }

    static String quote(String s) {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder(s.length() + 2).append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20 || c == 0x2028 || c == 0x2029) {
                        sb.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        return sb.append('"').toString();
    }
}
