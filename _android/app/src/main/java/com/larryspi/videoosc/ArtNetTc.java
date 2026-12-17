package com.larryspi.videoosc;

import android.app.Activity;
import android.webkit.WebView;

import java.net.BindException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;

/**
 * Timecode Art-Net: escolta el port UDP (6454 per defecte) i passa a l'app només els paquets
 * ArtTimeCode. La resta de trànsit Art-Net (ArtDmx, ArtPoll…) es descarta aquí mateix.
 */
final class ArtNetTc implements Runnable {
    private final Activity activity;
    private final OscReceiver clock;
    private final JsQueue queue;
    private DatagramSocket socket;
    private volatile boolean running = false;
    private int port = 0;
    private boolean ok = false;
    private String error;
    private String code;

    ArtNetTc(Activity activity, WebView web, OscReceiver clock) {
        this.activity = activity;
        this.clock = clock;
        this.queue = new JsQueue(web, "tc", 600);
    }

    synchronized String configure(boolean on, int wantPort) {
        if (!on || wantPort <= 0 || wantPort > 65535) {
            close();
            return status();
        }
        if (running && ok && wantPort == port) return status();
        close();
        port = wantPort;
        error = null;
        code = null;
        try {
            DatagramSocket s = new DatagramSocket(null);
            s.setReuseAddress(true);
            s.setBroadcast(true);
            s.setReceiveBufferSize(1 << 18);
            s.bind(new InetSocketAddress(port));
            socket = s;
            ok = true;
            running = true;
            Thread t = new Thread(this, "artnet-" + port);
            t.setDaemon(true);
            t.start();
        } catch (BindException e) {
            error = "Port " + port + " in use";
            code = "EADDRINUSE";
        } catch (Exception e) {
            error = String.valueOf(e.getMessage());
            code = "EOPEN";
        }
        NetLocks.set(activity, "artnet", ok);
        return status();
    }

    synchronized String status() {
        return "{\"listening\":" + ok
                + ",\"port\":" + (port > 0 ? String.valueOf(port) : "null")
                + ",\"error\":" + OscReceiver.quote(error)
                + ",\"code\":" + OscReceiver.quote(code) + "}";
    }

    @Override
    public void run() {
        DatagramSocket s = socket;
        byte[] buf = new byte[2048];
        while (running && s != null) {
            DatagramPacket pk = new DatagramPacket(buf, buf.length);
            try {
                s.receive(pk);
            } catch (Exception e) {
                if (!running) break;
                try {
                    Thread.sleep(50);
                } catch (InterruptedException ie) {
                    break;
                }
                continue;
            }
            int[] tc = ArtTimeCode.parse(pk.getData(), pk.getOffset(), pk.getLength());
            if (tc == null) continue;
            double ts = clock.now();
            InetAddress a = pk.getAddress();
            String ip = a == null ? "?" : a.getHostAddress();
            queue.add("{\"src\":\"artnet\",\"ts\":" + ts
                    + ",\"ip\":" + OscReceiver.quote(ip)
                    + ",\"h\":" + tc[0] + ",\"m\":" + tc[1] + ",\"s\":" + tc[2] + ",\"f\":" + tc[3]
                    + ",\"rate\":" + tc[4] + ",\"stream\":" + tc[5] + "}");
        }
    }

    synchronized void close() {
        running = false;
        ok = false;
        if (socket != null) socket.close();
        socket = null;
        NetLocks.set(activity, "artnet", false);
    }
}
