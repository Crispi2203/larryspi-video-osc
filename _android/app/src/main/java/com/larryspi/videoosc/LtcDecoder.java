package com.larryspi.videoosc;

/**
 * Descodificador de LTC (timecode SMPTE lineal). Mateix algorisme que app/js/ltc.js.
 * LTC: 80 bits per fotograma en codi bifase; cada bit comença amb un canvi de nivell i un «1»
 * en té un altre a la meitat. Els bits 64-79 són la paraula de sincronia 0011 1111 1111 1101.
 * No fa servir res d'Android: es pot provar amb Java normal.
 */
final class LtcDecoder {
    interface Listener {
        void onFrame(Frame frame);
    }

    static final class Frame {
        int h;
        int m;
        int s;
        int f;
        boolean df;
        boolean cf;
        int nominal;
        double start;
        double end;
        double fpsMeasured;
        final int[] ub = new int[8];
    }

    private static final int[] SYNC = {0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1};

    private final double sr;
    private final Listener listener;
    private final double minT;
    private final double maxT;
    private final double decay;

    private double bitT;
    private boolean half;
    private double halfStart;
    private double halfLen;
    private final int[] bits = new int[80];
    private final double[] starts = new double[80];
    private int idx;
    private int count;
    private final double[] ints = new double[256];
    private int nInts;
    private int sinceGood;

    private double hi;
    private double lo;
    private int level;
    private double prev;
    private boolean hasEdge;
    private double lastEdge;

    private boolean hasLastStart;
    private double lastStart;
    private final double[] durs = new double[25];
    private int nDurs;
    private int durPos;
    private final int[] recent = new int[90];
    private int nRecent;
    private int recentPos;

    long frames;
    long errors;

    LtcDecoder(double sampleRate, Listener listener) {
        this.sr = sampleRate;
        this.listener = listener;
        this.minT = sampleRate / (80.0 * 38);
        this.maxT = sampleRate / (80.0 * 18);
        this.decay = 1.0 / (0.02 * sampleRate);
        reset();
    }

    void reset() {
        bitT = sr / 2000.0;
        half = false;
        idx = 0;
        count = 0;
        nInts = 0;
        sinceGood = 0;
        hi = 0;
        lo = 0;
        level = 0;
        prev = 0;
        hasEdge = false;
        hasLastStart = false;
        nDurs = 0;
        durPos = 0;
        nRecent = 0;
        recentPos = 0;
        frames = 0;
        errors = 0;
    }

    /** Mostres de 16 bits entrellaçades: el canal ch de n fotogrames d'àudio. start = índex absolut del primer. */
    void process(short[] buf, int nFrames, int channels, int ch, long start) {
        for (int i = 0; i < nFrames; i++) sample(buf[i * channels + ch] / 32768.0, start + i);
    }

    /** Mostres en coma flotant (−1…1). */
    void process(float[] x, int n, long start) {
        for (int i = 0; i < n; i++) sample(x[i], start + i);
    }

    private void sample(double x, long index) {
        if (x > hi) hi = x; else hi -= (hi - x) * decay;
        if (x < lo) lo = x; else lo += (x - lo) * decay;
        double span = hi - lo;
        if (span < 0.002) {
            prev = x;
            return;
        }
        double mid = (hi + lo) / 2;
        double hyst = span * 0.15;
        boolean edge = false;
        if (level >= 0 && x < mid - hyst) {
            level = -1;
            edge = true;
        } else if (level <= 0 && x > mid + hyst) {
            level = 1;
            edge = true;
        }
        if (edge) {
            double p = prev;
            double frac = 1;
            if ((p - mid) * (x - mid) < 0 && x != p) frac = (mid - p) / (x - p);
            edge(index - 1 + Math.min(1, Math.max(0, frac)));
        }
        prev = x;
    }

    private void edge(double pos) {
        if (!hasEdge) {
            hasEdge = true;
            lastEdge = pos;
            return;
        }
        double d = pos - lastEdge;
        lastEdge = pos;
        ints[nInts++ & 255] = d;
        if (++sinceGood > 480) relock();
        double t = bitT;
        if (d < t * 0.28 || d > t * 1.6) {
            half = false;
            count = 0;
            return;
        }
        if (d > t * 0.75) {
            if (half) {
                half = false;
                errors++;
            }
            bitT = Math.min(maxT, Math.max(minT, t * 0.85 + d * 0.15));
            push(0, pos - d, pos);
        } else if (!half) {
            half = true;
            halfStart = pos - d;
            halfLen = d;
        } else {
            half = false;
            double full = halfLen + d;
            bitT = Math.min(maxT, Math.max(minT, t * 0.85 + full * 0.15));
            push(1, halfStart, pos);
        }
    }

    /** Sense fotogrames bons durant una estona: es busca de nou la durada del bit. */
    private void relock() {
        sinceGood = 0;
        half = false;
        count = 0;
        int n = Math.min(nInts, 256);
        if (n < 64) return;
        double best = bitT;
        int bestScore = -1;
        for (double c = minT; c <= maxT; c *= 1.02) {
            int score = 0;
            for (int i = 0; i < n; i++) {
                double d = ints[i];
                if (Math.abs(d - c) < c * 0.2 || Math.abs(d - c / 2) < c * 0.1) score++;
            }
            if (score > bestScore) {
                bestScore = score;
                best = c;
            }
        }
        bitT = best;
    }

    private int bitAt(int k) {
        return bits[(idx + k) % 80];
    }

    private void push(int bit, double startPos, double endPos) {
        bits[idx] = bit;
        starts[idx] = startPos;
        idx = (idx + 1) % 80;
        if (count < 80) count++;
        if (count < 80) return;
        for (int k = 0; k < 16; k++) if (bitAt(64 + k) != SYNC[k]) return;
        decode(endPos);
    }

    private int field(int from, int len) {
        int r = 0;
        for (int i = 0; i < len; i++) r |= bitAt(from + i) << i;
        return r;
    }

    private void decode(double endPos) {
        int fu = field(0, 4), ft = field(8, 2), su = field(16, 4), st = field(24, 3);
        int mu = field(32, 4), mt = field(40, 3), hu = field(48, 4), ht = field(56, 2);
        if (fu > 9 || su > 9 || mu > 9 || hu > 9) {
            errors++;
            return;
        }
        int f = ft * 10 + fu, s = st * 10 + su, m = mt * 10 + mu, h = ht * 10 + hu;
        if (f > 29 || s > 59 || m > 59 || h > 23) {
            errors++;
            return;
        }
        sinceGood = 0;
        boolean df = bitAt(10) == 1;
        double start = starts[idx];
        if (hasLastStart) {
            double dur = start - lastStart;
            if (dur > 80 * minT && dur < 80 * maxT) {
                durs[durPos] = dur;
                durPos = (durPos + 1) % durs.length;
                if (nDurs < durs.length) nDurs++;
            }
        }
        hasLastStart = true;
        lastStart = start;
        double fpsMeasured;
        if (nDurs > 0) {
            double sum = 0;
            for (int i = 0; i < nDurs; i++) sum += durs[i];
            fpsMeasured = sr / (sum / nDurs);
        } else {
            fpsMeasured = sr / (80 * bitT);
        }
        recent[recentPos] = f;
        recentPos = (recentPos + 1) % recent.length;
        if (nRecent < recent.length) nRecent++;
        int maxF = 0;
        for (int i = 0; i < nRecent; i++) if (recent[i] > maxF) maxF = recent[i];
        int nominal = fpsMeasured < 24.5 ? 24 : fpsMeasured < 27.5 ? 25 : 30;
        if (maxF >= 25) nominal = 30;
        else if (maxF == 24 && nominal == 24) nominal = 25;
        if (df) nominal = 30;
        frames++;
        Frame fr = new Frame();
        fr.h = h;
        fr.m = m;
        fr.s = s;
        fr.f = f;
        fr.df = df;
        fr.cf = bitAt(11) == 1;
        fr.nominal = nominal;
        fr.start = start;
        fr.end = endPos;
        fr.fpsMeasured = fpsMeasured;
        for (int i = 0; i < 8; i++) fr.ub[i] = field(4 + i * 8, 4);
        if (listener != null) listener.onFrame(fr);
    }
}
