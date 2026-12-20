package com.larryspi.videoosc;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Mando remoto a l'APK: un servidor HTTP i WebSocket petit al mateix mòbil.
 * Serveix la pàgina /remoto (assets/www/remote.html i els fitxers que carrega) i passa a l'app web
 * els missatges dels mòbils connectats a /remote. No interpreta res: la lògica de la sessió
 * (codi, notes, confirmacions) és a l'app (native.js), amb el mateix protocol que el pont.
 * Java pur, sense dependències d'Android, perquè es pugui provar fora del mòbil.
 */
final class RemoteServer {
    interface Assets {
        InputStream open(String path) throws IOException;
    }

    interface Events {
        void onOpen(int id, String ip);
        void onMessage(int id, String text);
        void onClose(int id);
    }

    private static final String GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final int MAX_HEAD = 16 * 1024;
    private static final int MAX_MESSAGE = 64 * 1024;
    private static final long IDLE_MS = 45000;

    private final Assets assets;
    private final Events events;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final Map<Integer, Conn> conns = new ConcurrentHashMap<>();
    private final AtomicInteger seq = new AtomicInteger();
    private ServerSocket server;
    private Thread acceptThread;
    private Thread pingThread;
    private volatile boolean running = false;
    private int port = 0;

    RemoteServer(Assets assets, Events events) {
        this.assets = assets;
        this.events = events;
    }

    /** Engega al port demanat o, si està ocupat, a un dels 9 següents. Torna el port, o llança l'error. */
    synchronized int start(int wanted) throws IOException {
        if (running) return port;
        IOException last = null;
        for (int p = wanted; p < wanted + 10; p++) {
            try {
                ServerSocket s = new ServerSocket();
                s.setReuseAddress(true);
                s.bind(new InetSocketAddress(p));
                server = s;
                port = p;
                last = null;
                break;
            } catch (IOException e) {
                last = e;
            }
        }
        if (last != null) throw last;
        running = true;
        acceptThread = new Thread(this::acceptLoop, "remote-accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
        pingThread = new Thread(this::pingLoop, "remote-ping");
        pingThread.setDaemon(true);
        pingThread.start();
        return port;
    }

    synchronized void stop() {
        running = false;
        try {
            if (server != null) server.close();
        } catch (IOException ignored) {
            // res
        }
        server = null;
        for (Conn c : conns.values()) c.close();
        conns.clear();
        if (pingThread != null) pingThread.interrupt();
    }

    boolean isRunning() {
        return running;
    }

    int port() {
        return port;
    }

    /** Envia un missatge de text a un mòbil connectat. Fals si ja no hi és. */
    boolean send(int id, String text) {
        Conn c = conns.get(id);
        if (c == null) return false;
        return c.sendFrame(0x1, text.getBytes(StandardCharsets.UTF_8));
    }

    void close(int id) {
        Conn c = conns.get(id);
        if (c != null) c.close();
    }

    private void acceptLoop() {
        while (running) {
            try {
                Socket s = server.accept();
                pool.execute(() -> handle(s));
            } catch (IOException e) {
                if (!running) return;
            }
        }
    }

    private void pingLoop() {
        while (running) {
            try {
                Thread.sleep(15000);
            } catch (InterruptedException e) {
                return;
            }
            long limit = System.currentTimeMillis() - IDLE_MS;
            for (Conn c : conns.values()) {
                if (c.lastSeen < limit) c.close();
                else c.sendFrame(0x9, new byte[0]);
            }
        }
    }

    /* ------------------------------ HTTP ------------------------------ */

    private void handle(Socket s) {
        try {
            s.setSoTimeout(20000);
            s.setTcpNoDelay(true);
            InputStream in = s.getInputStream();
            String head = readHead(in);
            if (head == null) {
                s.close();
                return;
            }
            String[] lines = head.split("\r\n");
            String[] req = lines[0].split(" ");
            if (req.length < 2) {
                s.close();
                return;
            }
            Map<String, String> h = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int k = lines[i].indexOf(':');
                if (k > 0) h.put(lines[i].substring(0, k).trim().toLowerCase(Locale.ROOT), lines[i].substring(k + 1).trim());
            }
            String path = req[1];
            int q = path.indexOf('?');
            if (q >= 0) path = path.substring(0, q);
            int hash = path.indexOf('#');
            if (hash >= 0) path = path.substring(0, hash);
            String upgrade = h.get("upgrade");
            if (upgrade != null && "websocket".equalsIgnoreCase(upgrade) && ("/remote".equals(path) || "/osc".equals(path))) {
                websocket(s, in, h.get("sec-websocket-key"));
                return;
            }
            serveFile(s, req[0], path);
        } catch (IOException e) {
            try {
                s.close();
            } catch (IOException ignored) {
                // res
            }
        }
    }

    private static String readHead(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int state = 0;
        while (buf.size() < MAX_HEAD) {
            int b = in.read();
            if (b < 0) return null;
            buf.write(b);
            if (b == '\r' && (state == 0 || state == 2)) state++;
            else if (b == '\n' && (state == 1 || state == 3)) state++;
            else state = 0;
            if (state == 4) return new String(buf.toByteArray(), StandardCharsets.ISO_8859_1);
        }
        return null;
    }

    private void serveFile(Socket s, String method, String path) throws IOException {
        OutputStream out = s.getOutputStream();
        if (!"GET".equals(method) && !"HEAD".equals(method)) {
            out.write(status(405, "text/plain; charset=utf-8", 0));
            s.close();
            return;
        }
        String p;
        try {
            p = java.net.URLDecoder.decode(path, "UTF-8");
        } catch (IllegalArgumentException e) {
            p = path;
        }
        if ("/".equals(p) || "/remoto".equals(p) || "/remoto/".equals(p) || "/remote".equals(p)) p = "/remote.html";
        byte[] body = null;
        if (!p.contains("..") && !p.contains("\\") && p.startsWith("/")) {
            try (InputStream f = assets.open("www" + p)) {
                ByteArrayOutputStream b = new ByteArrayOutputStream();
                byte[] chunk = new byte[16384];
                int n;
                while ((n = f.read(chunk)) > 0) b.write(chunk, 0, n);
                body = b.toByteArray();
            } catch (IOException e) {
                body = null;
            }
        }
        if (body == null) {
            byte[] msg = "No encontrado".getBytes(StandardCharsets.UTF_8);
            out.write(status(404, "text/plain; charset=utf-8", msg.length));
            if (!"HEAD".equals(method)) out.write(msg);
        } else {
            out.write(status(200, mime(p), body.length));
            if (!"HEAD".equals(method)) out.write(body);
        }
        out.flush();
        s.close();
    }

    private static byte[] status(int code, String type, int length) {
        String text = code == 200 ? "OK" : code == 404 ? "Not Found" : "Method Not Allowed";
        String head = "HTTP/1.1 " + code + " " + text + "\r\n"
                + "Content-Type: " + type + "\r\n"
                + "Content-Length: " + length + "\r\n"
                + "Cache-Control: no-cache\r\n"
                + "X-Served-By: LarrysPiVideoOSC-Android\r\n"
                + "Connection: close\r\n\r\n";
        return head.getBytes(StandardCharsets.ISO_8859_1);
    }

    static String mime(String p) {
        String l = p.toLowerCase(Locale.ROOT);
        if (l.endsWith(".html")) return "text/html; charset=utf-8";
        if (l.endsWith(".js") || l.endsWith(".mjs")) return "text/javascript; charset=utf-8";
        if (l.endsWith(".css")) return "text/css; charset=utf-8";
        if (l.endsWith(".json") || l.endsWith(".webmanifest")) return "application/json; charset=utf-8";
        if (l.endsWith(".svg")) return "image/svg+xml";
        if (l.endsWith(".png")) return "image/png";
        if (l.endsWith(".jpg") || l.endsWith(".jpeg")) return "image/jpeg";
        if (l.endsWith(".ico")) return "image/x-icon";
        return "application/octet-stream";
    }

    /* ------------------------------ WebSocket ------------------------------ */

    private void websocket(Socket s, InputStream in, String key) throws IOException {
        OutputStream out = s.getOutputStream();
        if (key == null || key.isEmpty()) {
            out.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
            s.close();
            return;
        }
        String accept;
        try {
            MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
            accept = Base64.getEncoder().encodeToString(sha1.digest((key + GUID).getBytes(StandardCharsets.ISO_8859_1)));
        } catch (Exception e) {
            s.close();
            return;
        }
        out.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
        s.setSoTimeout(0);
        int id = seq.incrementAndGet();
        Conn c = new Conn(id, s, out);
        conns.put(id, c);
        String ip = s.getInetAddress() != null ? s.getInetAddress().getHostAddress() : "";
        events.onOpen(id, ip);
        ByteArrayOutputStream msg = new ByteArrayOutputStream();
        try {
            while (running) {
                int b0 = in.read();
                int b1 = in.read();
                if (b0 < 0 || b1 < 0) break;
                boolean fin = (b0 & 0x80) != 0;
                int op = b0 & 0x0f;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7f;
                if (len == 126) len = ((long) readByte(in) << 8) | readByte(in);
                else if (len == 127) {
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | readByte(in);
                }
                if (len > MAX_MESSAGE) break;
                byte[] mask = new byte[4];
                if (masked) readFully(in, mask);
                byte[] data = new byte[(int) len];
                readFully(in, data);
                if (masked) for (int i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
                c.lastSeen = System.currentTimeMillis();
                if (op == 0x8) {
                    c.sendFrame(0x8, new byte[0]);
                    break;
                } else if (op == 0x9) {
                    c.sendFrame(0xA, data);
                } else if (op == 0xA) {
                    // pong: només manté viva la connexió
                } else if (op == 0x1 || op == 0x0) {
                    if (msg.size() + data.length > MAX_MESSAGE) break;
                    msg.write(data);
                    if (fin) {
                        String text = new String(msg.toByteArray(), StandardCharsets.UTF_8);
                        msg.reset();
                        events.onMessage(id, text);
                    }
                }
            }
        } catch (SocketTimeoutException ignored) {
            // res
        } catch (IOException ignored) {
            // connexió tallada
        } finally {
            c.close();
        }
    }

    private static int readByte(InputStream in) throws IOException {
        int b = in.read();
        if (b < 0) throw new IOException("eof");
        return b;
    }

    private static void readFully(InputStream in, byte[] buf) throws IOException {
        int off = 0;
        while (off < buf.length) {
            int n = in.read(buf, off, buf.length - off);
            if (n < 0) throw new IOException("eof");
            off += n;
        }
    }

    private final class Conn {
        final int id;
        final Socket socket;
        final OutputStream out;
        volatile long lastSeen = System.currentTimeMillis();
        private boolean closed = false;

        Conn(int id, Socket socket, OutputStream out) {
            this.id = id;
            this.socket = socket;
            this.out = out;
        }

        synchronized boolean sendFrame(int op, byte[] data) {
            if (closed) return false;
            try {
                ByteArrayOutputStream f = new ByteArrayOutputStream(data.length + 10);
                f.write(0x80 | op);
                if (data.length < 126) f.write(data.length);
                else if (data.length < 65536) {
                    f.write(126);
                    f.write((data.length >>> 8) & 0xff);
                    f.write(data.length & 0xff);
                } else {
                    f.write(127);
                    for (int i = 7; i >= 0; i--) f.write((int) (((long) data.length >>> (8 * i)) & 0xff));
                }
                f.write(data);
                out.write(f.toByteArray());
                out.flush();
                return true;
            } catch (IOException e) {
                pool.execute(this::close);
                return false;
            }
        }

        void close() {
            synchronized (this) {
                if (closed) return;
                closed = true;
            }
            try {
                socket.close();
            } catch (IOException ignored) {
                // res
            }
            if (conns.remove(id) != null) events.onClose(id);
        }
    }

    /** Text JSON escapat (per als esdeveniments cap a l'app web) */
    static String quote(String s) {
        StringBuilder b = new StringBuilder(s.length() + 2).append('"');
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            switch (ch) {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                default:
                    if (ch < 0x20 || ch == 0x2028 || ch == 0x2029) b.append(String.format(Locale.ROOT, "\\u%04x", (int) ch));
                    else b.append(ch);
            }
        }
        return b.append('"').toString();
    }
}
