package com.larryspi.videoosc;

/**
 * Paquets ArtTimeCode (Art-Net 4, OpCode 0x9700): «Art-Net\0», OpCode en little-endian, versió,
 * filler, StreamId, Frames, Seconds, Minutes, Hours i Type (0 = 24, 1 = 25, 2 = 29,97 DF, 3 = 30).
 * No fa servir res d'Android: es pot provar amb Java normal.
 */
final class ArtTimeCode {
    private static final byte[] ID = {'A', 'r', 't', '-', 'N', 'e', 't', 0};

    private ArtTimeCode() {
    }

    /** {hores, minuts, segons, fotogrames, tipus, stream} o null si no és un ArtTimeCode vàlid */
    static int[] parse(byte[] d, int off, int len) {
        if (d == null || len < 19 || off < 0 || off + len > d.length) return null;
        for (int i = 0; i < 8; i++) if (d[off + i] != ID[i]) return null;
        int op = (d[off + 8] & 0xff) | ((d[off + 9] & 0xff) << 8);
        if (op != 0x9700) return null;
        int stream = d[off + 13] & 0xff;
        int f = d[off + 14] & 0xff;
        int s = d[off + 15] & 0xff;
        int m = d[off + 16] & 0xff;
        int h = d[off + 17] & 0xff;
        int type = d[off + 18] & 3;
        if (f > 29 || s > 59 || m > 59 || h > 23) return null;
        return new int[] {h, m, s, f, type, stream};
    }

    static byte[] build(int h, int m, int s, int f, int type, int stream) {
        byte[] b = new byte[19];
        System.arraycopy(ID, 0, b, 0, 8);
        b[8] = 0x00;
        b[9] = (byte) 0x97;
        b[10] = 0;
        b[11] = 14;
        b[13] = (byte) stream;
        b[14] = (byte) f;
        b[15] = (byte) s;
        b[16] = (byte) m;
        b[17] = (byte) h;
        b[18] = (byte) type;
        return b;
    }
}
