package com.larryspi.videoosc;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTimestamp;
import android.media.MediaRecorder;
import android.webkit.WebView;

import java.util.Locale;

/**
 * LTC per una entrada d'àudio del mòbil: el micròfon o una targeta de so USB connectada per OTG.
 * Llegeix l'àudio amb AudioRecord (sense processament de veu), descodifica els dos canals
 * i passa cada fotograma a l'app amb l'instant exacte en què va començar.
 */
final class LtcReader implements Runnable {
    private static final int RATE = 48000;
    private static final double NEG_INF = Double.NEGATIVE_INFINITY;

    private final Activity activity;
    private final WebView web;
    private final OscReceiver clock;
    private final JsQueue frameQueue;
    private final Object lock = new Object();

    private AudioRecord rec;
    private Thread thread;
    private volatile boolean running = false;
    private volatile int channelSel = -1; // -1 = automàtic (els dos canals)
    private int wantDevice = 0;
    private boolean pendingPermission = false;

    private volatile String state = "off";
    private volatile String error = null;
    private volatile String message = null;
    private volatile String deviceName = "";
    private volatile String deviceType = "";
    private volatile int channels = 0;
    private volatile double level0 = NEG_INF;
    private volatile double level1 = NEG_INF;
    private volatile long lastFrameNano = 0;

    // Relació entre mostres i rellotge (les fa servir el fil d'àudio)
    private long curPosEnd;
    private long curReadNano;
    private long curTsFrame = -1;
    private long curTsNano;
    private double curSr = RATE;

    LtcReader(Activity activity, WebView web, OscReceiver clock) {
        this.activity = activity;
        this.web = web;
        this.clock = clock;
        this.frameQueue = new JsQueue(web, "tc", 300);
    }

    /* ------------------------------ Engegar i aturar ------------------------------ */

    /** deviceId 0 = automàtic (la targeta USB si n'hi ha). channel: "auto", "0" o "1". */
    String start(int deviceId, String channel) {
        synchronized (lock) {
            channelSel = "0".equals(channel) ? 0 : "1".equals(channel) ? 1 : -1;
            if (running && deviceId == wantDevice) return statusJson();
            stopLocked();
            wantDevice = deviceId;
            error = null;
            message = null;
            if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                pendingPermission = true;
                state = "permission";
                return statusJson();
            }
            return openLocked();
        }
    }

    boolean needsPermission() {
        synchronized (lock) {
            return pendingPermission;
        }
    }

    /** Resposta al permís de micròfon que ha demanat MainActivity */
    void permissionResult(boolean granted) {
        synchronized (lock) {
            if (!pendingPermission) return;
            pendingPermission = false;
            if (granted) {
                openLocked();
            } else {
                state = "error";
                error = "permission";
            }
        }
        pushState();
    }

    String stop() {
        synchronized (lock) {
            pendingPermission = false;
            stopLocked();
            state = "off";
            error = null;
            message = null;
        }
        return statusJson();
    }

    private String openLocked() {
        AudioManager am = (AudioManager) activity.getSystemService(Context.AUDIO_SERVICE);
        AudioDeviceInfo dev = pickDevice(am, wantDevice);
        if (wantDevice != 0 && dev == null) {
            state = "error";
            error = "nodevice";
            return statusJson();
        }
        int[] sources = unprocessed(am)
                ? new int[] {MediaRecorder.AudioSource.UNPROCESSED, MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC}
                : new int[] {MediaRecorder.AudioSource.VOICE_RECOGNITION, MediaRecorder.AudioSource.MIC};
        AudioRecord r = null;
        for (int src : sources) {
            r = build(src, AudioFormat.CHANNEL_IN_STEREO);
            if (r == null) r = build(src, AudioFormat.CHANNEL_IN_MONO);
            if (r != null) break;
        }
        if (r == null) {
            state = "error";
            error = "generic";
            message = "AudioRecord";
            return statusJson();
        }
        if (dev != null) r.setPreferredDevice(dev);
        try {
            r.startRecording();
        } catch (Exception e) {
            r.release();
            state = "error";
            error = "generic";
            message = String.valueOf(e.getMessage());
            return statusJson();
        }
        if (r.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
            r.release();
            state = "error";
            error = "busy";
            return statusJson();
        }
        rec = r;
        channels = r.getChannelCount();
        deviceName = dev != null ? label(dev) : "";
        deviceType = dev != null ? typeName(dev.getType()) : "";
        state = "waiting";
        running = true;
        Thread t = new Thread(this, "ltc");
        t.setPriority(Thread.MAX_PRIORITY);
        t.setDaemon(true);
        thread = t;
        t.start();
        return statusJson();
    }

    private static AudioRecord build(int source, int mask) {
        try {
            int min = AudioRecord.getMinBufferSize(RATE, mask, AudioFormat.ENCODING_PCM_16BIT);
            if (min <= 0) return null;
            AudioFormat fmt = new AudioFormat.Builder()
                    .setSampleRate(RATE)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setChannelMask(mask)
                    .build();
            AudioRecord r = new AudioRecord.Builder()
                    .setAudioSource(source)
                    .setAudioFormat(fmt)
                    .setBufferSizeInBytes(Math.max(min * 4, RATE / 5 * 4))
                    .build();
            if (r.getState() != AudioRecord.STATE_INITIALIZED) {
                r.release();
                return null;
            }
            return r;
        } catch (Exception e) {
            return null;
        }
    }

    private void stopLocked() {
        running = false;
        AudioRecord r = rec;
        if (r != null) {
            try {
                r.stop();
            } catch (Exception ignored) {
                // ja estava aturat
            }
        }
        Thread t = thread;
        if (t != null && t != Thread.currentThread()) {
            try {
                t.join(500);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        if (r != null) r.release();
        rec = null;
        thread = null;
        channels = 0;
        level0 = NEG_INF;
        level1 = NEG_INF;
    }

    /* ------------------------------ Lectura ------------------------------ */

    @Override
    public void run() {
        AudioRecord r = rec;
        if (r == null) return;
        final int ch = Math.max(1, r.getChannelCount());
        final double sr = r.getSampleRate();
        curSr = sr;
        final short[] buf = new short[960 * ch];
        final LtcDecoder[] dec = {decoder(0, sr), decoder(1, sr)};
        AudioTimestamp ts = new AudioTimestamp();
        long pos = 0;
        long nextTs = 0;
        long nextState = 0;
        double peak0 = 0;
        double peak1 = 0;
        while (running) {
            int n = r.read(buf, 0, buf.length);
            long readNano = System.nanoTime();
            if (n < 0) {
                if (n == AudioRecord.ERROR_DEAD_OBJECT) {
                    state = "error";
                    error = "ended";
                    pushState();
                    break;
                }
                try {
                    Thread.sleep(20);
                } catch (InterruptedException e) {
                    break;
                }
                continue;
            }
            if (n == 0) continue;
            int frames = n / ch;
            if (readNano >= nextTs) {
                nextTs = readNano + 500_000_000L;
                try {
                    if (r.getTimestamp(ts, AudioTimestamp.TIMEBASE_MONOTONIC) == AudioRecord.SUCCESS) {
                        curTsFrame = ts.framePosition;
                        curTsNano = ts.nanoTime;
                    }
                } catch (Exception ignored) {
                    // sense marca de temps: es calcula amb el moment de la lectura
                }
            }
            curPosEnd = pos + frames;
            curReadNano = readNano;
            for (int c = 0; c < Math.min(2, ch); c++) {
                int pk = 0;
                for (int i = 0; i < frames; i++) {
                    int v = buf[i * ch + c];
                    if (v < 0) v = -v;
                    if (v > pk) pk = v;
                }
                if (c == 0) peak0 = Math.max(peak0, pk / 32768.0);
                else peak1 = Math.max(peak1, pk / 32768.0);
                if (channelSel < 0 || channelSel == c) dec[c].process(buf, frames, ch, c, pos);
            }
            pos += frames;
            if (readNano >= nextState) {
                nextState = readNano + 200_000_000L;
                level0 = peak0 > 0 ? 20 * Math.log10(peak0) : NEG_INF;
                level1 = ch > 1 ? (peak1 > 0 ? 20 * Math.log10(peak1) : NEG_INF) : NEG_INF;
                peak0 = 0;
                peak1 = 0;
                if ("run".equals(state) && readNano - lastFrameNano > 400_000_000L) state = "waiting";
                try {
                    AudioDeviceInfo routed = r.getRoutedDevice();
                    if (routed != null) {
                        deviceName = label(routed);
                        deviceType = typeName(routed.getType());
                    }
                } catch (Exception ignored) {
                    // sense informació del dispositiu
                }
                pushState();
            }
        }
    }

    private LtcDecoder decoder(final int c, double sr) {
        return new LtcDecoder(sr, fr -> onFrame(c, fr));
    }

    private void onFrame(int c, LtcDecoder.Frame fr) {
        double ms;
        if (curTsFrame >= 0) {
            ms = clock.fromNano(curTsNano) + (fr.start - curTsFrame) * 1000.0 / curSr;
        } else {
            ms = clock.fromNano(curReadNano) - (curPosEnd - fr.start) * 1000.0 / curSr;
        }
        lastFrameNano = System.nanoTime();
        state = "run";
        error = null;
        frameQueue.add("{\"src\":\"ltc\",\"ts\":" + ms
                + ",\"h\":" + fr.h + ",\"m\":" + fr.m + ",\"s\":" + fr.s + ",\"f\":" + fr.f
                + ",\"df\":" + fr.df + ",\"nominal\":" + fr.nominal + ",\"ch\":" + c
                + ",\"fpsMeasured\":" + String.format(Locale.ROOT, "%.3f", fr.fpsMeasured) + "}");
    }

    /* ------------------------------ Estat ------------------------------ */

    String statusJson() {
        return "{\"state\":" + OscReceiver.quote(state)
                + ",\"levels\":[" + num(level0) + "," + num(level1) + "]"
                + ",\"channels\":" + channels
                + ",\"device\":" + OscReceiver.quote(deviceName)
                + ",\"deviceType\":" + OscReceiver.quote(deviceType)
                + ",\"error\":" + OscReceiver.quote(error)
                + ",\"message\":" + OscReceiver.quote(message) + "}";
    }

    private void pushState() {
        JsQueue.call(web, "ltcState", statusJson());
    }

    private static String num(double v) {
        return Double.isInfinite(v) || Double.isNaN(v) ? "null" : String.format(Locale.ROOT, "%.1f", v);
    }

    /* ------------------------------ Dispositius ------------------------------ */

    /** Entrades d'àudio: [{"id":12,"name":"USB Audio (USB)","type":"usb","channels":[1,2]}] */
    static String inputsJson(Context ctx) {
        AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        StringBuilder sb = new StringBuilder("[");
        if (am != null) {
            int n = 0;
            for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                int type = d.getType();
                if (type == AudioDeviceInfo.TYPE_TELEPHONY || type == AudioDeviceInfo.TYPE_REMOTE_SUBMIX
                        || type == AudioDeviceInfo.TYPE_FM_TUNER || type == AudioDeviceInfo.TYPE_TV_TUNER) continue;
                if (n++ > 0) sb.append(',');
                sb.append("{\"id\":").append(d.getId())
                        .append(",\"name\":").append(OscReceiver.quote(label(d)))
                        .append(",\"type\":").append(OscReceiver.quote(typeName(type)))
                        .append(",\"channels\":").append(intArray(d.getChannelCounts()))
                        .append('}');
            }
        }
        return sb.append(']').toString();
    }

    private static AudioDeviceInfo pickDevice(AudioManager am, int id) {
        if (am == null) return null;
        AudioDeviceInfo usb = null;
        for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (id != 0 && d.getId() == id) return d;
            if (id == 0 && usb == null && "usb".equals(typeName(d.getType()))) usb = d;
        }
        return id == 0 ? usb : null;
    }

    private static boolean unprocessed(AudioManager am) {
        try {
            return am != null && "true".equals(am.getProperty(AudioManager.PROPERTY_SUPPORT_AUDIO_SOURCE_UNPROCESSED));
        } catch (Exception e) {
            return false;
        }
    }

    static String typeName(int type) {
        switch (type) {
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_ACCESSORY:
                return "usb";
            case AudioDeviceInfo.TYPE_BUILTIN_MIC:
                return "builtin";
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
                return "wired";
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO:
                return "bluetooth";
            case AudioDeviceInfo.TYPE_LINE_ANALOG:
            case AudioDeviceInfo.TYPE_LINE_DIGITAL:
                return "line";
            default:
                return "other";
        }
    }

    static String label(AudioDeviceInfo d) {
        CharSequence pn = d.getProductName();
        String name = pn == null ? "" : pn.toString().trim();
        String kind;
        switch (typeName(d.getType())) {
            case "usb": kind = "USB"; break;
            case "builtin": kind = "Mic"; break;
            case "wired": kind = "Jack"; break;
            case "bluetooth": kind = "Bluetooth"; break;
            case "line": kind = "Line"; break;
            default: kind = "";
        }
        String addr = "";
        try {
            String a = d.getAddress();
            if (a != null && !a.isEmpty() && "builtin".equals(typeName(d.getType()))) addr = " " + a;
        } catch (Exception ignored) {
            // sense adreça
        }
        if (name.isEmpty()) return kind.isEmpty() ? "?" : kind + addr;
        return kind.isEmpty() ? name : name + " (" + kind + addr + ")";
    }

    private static String intArray(int[] a) {
        StringBuilder sb = new StringBuilder("[");
        if (a != null) {
            for (int i = 0; i < a.length; i++) {
                if (i > 0) sb.append(',');
                sb.append(a[i]);
            }
        }
        return sb.append(']').toString();
    }
}
