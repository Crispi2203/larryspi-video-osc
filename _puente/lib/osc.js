'use strict';
/**
 * OSC 1.0 / 1.1 — decodificador y codificador mínimo, sin dependencias.
 * Soporta mensajes y bundles (anidados), tipos i f s S b h d t c r m T F N I y arrays [ ].
 */

const OSC_EPOCH_OFFSET = 2208988800; // segundos entre 1900 y 1970

function pad4(n) {
  return (n + 3) & ~3;
}

function readString(buf, off) {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  if (end >= buf.length) throw new Error('OSC: cadena sin terminar');
  const str = buf.toString('utf8', off, end);
  return [str, off + pad4(end - off + 1)];
}

function readTimetag(buf, off) {
  const secs = buf.readUInt32BE(off);
  const frac = buf.readUInt32BE(off + 4);
  if (secs === 0 && frac === 1) return { immediate: true };
  const ms = (secs - OSC_EPOCH_OFFSET) * 1000 + Math.round((frac / 4294967296) * 1000);
  return { ms };
}

function decodeMessage(buf, from = 0, to = buf.length) {
  const slice = buf.subarray(from, to);
  let [address, off] = readString(slice, 0);
  if (!address.startsWith('/')) throw new Error('OSC: dirección no válida');
  const args = [];
  if (off >= slice.length) return { address, args };
  if (slice[off] !== 0x2c /* , */) {
    // Mensaje antiguo sin type-tag: se entrega el resto como blob
    args.push({ t: 'b', v: slice.subarray(off).toString('base64') });
    return { address, args };
  }
  let tags;
  [tags, off] = readString(slice, off);
  const stack = [args];
  for (let i = 1; i < tags.length; i++) {
    const t = tags[i];
    const cur = stack[stack.length - 1];
    switch (t) {
      case 'i': cur.push({ t, v: slice.readInt32BE(off) }); off += 4; break;
      case 'f': cur.push({ t, v: Number(slice.readFloatBE(off).toPrecision(7)) }); off += 4; break;
      case 'd': cur.push({ t, v: slice.readDoubleBE(off) }); off += 8; break;
      case 'h': {
        const big = slice.readBigInt64BE(off); off += 8;
        const v = (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) ? Number(big) : big.toString();
        cur.push({ t, v });
        break;
      }
      case 's': case 'S': { let s; [s, off] = readString(slice, off); cur.push({ t: 's', v: s }); break; }
      case 'c': cur.push({ t, v: String.fromCharCode(slice.readInt32BE(off)) }); off += 4; break;
      case 'b': {
        const len = slice.readInt32BE(off); off += 4;
        cur.push({ t, v: slice.subarray(off, off + len).toString('base64') });
        off += pad4(len);
        break;
      }
      case 't': cur.push({ t, v: readTimetag(slice, off) }); off += 8; break;
      case 'r': {
        const v = slice.readUInt32BE(off); off += 4;
        cur.push({ t, v: '#' + v.toString(16).padStart(8, '0') });
        break;
      }
      case 'm': cur.push({ t, v: Array.from(slice.subarray(off, off + 4)) }); off += 4; break;
      case 'T': cur.push({ t, v: true }); break;
      case 'F': cur.push({ t, v: false }); break;
      case 'N': cur.push({ t, v: null }); break;
      case 'I': cur.push({ t, v: 'Infinitum' }); break;
      case '[': { const arr = []; cur.push({ t: '[', v: arr }); stack.push(arr); break; }
      case ']': if (stack.length > 1) stack.pop(); break;
      default:
        // Tipo desconocido: se para aquí para no desalinear el resto
        cur.push({ t: '?', v: `tipo '${t}' no soportado` });
        return { address, args };
    }
  }
  return { address, args };
}

/**
 * Decodifica un paquete (mensaje o bundle) y devuelve una lista plana de mensajes.
 * Cada mensaje de un bundle lleva `timetag`.
 */
function decodePacket(buf, out = [], timetag = null) {
  if (buf.length >= 8 && buf.toString('ascii', 0, 7) === '#bundle' && buf[7] === 0) {
    const tt = readTimetag(buf, 8);
    let off = 16;
    while (off + 4 <= buf.length) {
      const size = buf.readInt32BE(off); off += 4;
      if (size <= 0 || off + size > buf.length) break;
      decodePacket(buf.subarray(off, off + size), out, tt);
      off += size;
    }
    return out;
  }
  const msg = decodeMessage(buf);
  if (timetag) msg.timetag = timetag;
  out.push(msg);
  return out;
}

/* ---------- Codificación (para pruebas y para el modo autotest) ---------- */

function encString(s) {
  const b = Buffer.from(String(s), 'utf8');
  const out = Buffer.alloc(pad4(b.length + 1));
  b.copy(out);
  return out;
}

function guessType(v) {
  if (typeof v === 'boolean') return v ? 'T' : 'F';
  if (v === null) return 'N';
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < 2 ** 31 ? 'i' : 'f';
  return 's';
}

/** args: array de valores JS o de {t, v} */
function encodeMessage(address, args = []) {
  const norm = args.map((a) => (a && typeof a === 'object' && 't' in a ? a : { t: guessType(a), v: a }));
  let tags = ',';
  const parts = [];
  for (const { t, v } of norm) {
    tags += t;
    switch (t) {
      case 'i': { const b = Buffer.alloc(4); b.writeInt32BE(v | 0); parts.push(b); break; }
      case 'f': { const b = Buffer.alloc(4); b.writeFloatBE(Number(v)); parts.push(b); break; }
      case 'd': { const b = Buffer.alloc(8); b.writeDoubleBE(Number(v)); parts.push(b); break; }
      case 's': parts.push(encString(v)); break;
      case 'b': {
        const data = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'base64');
        const head = Buffer.alloc(4); head.writeInt32BE(data.length);
        const body = Buffer.alloc(pad4(data.length)); data.copy(body);
        parts.push(head, body);
        break;
      }
      case 'T': case 'F': case 'N': case 'I': break;
      default: throw new Error('Tipo no soportado al codificar: ' + t);
    }
  }
  return Buffer.concat([encString(address), encString(tags), ...parts]);
}

function encodeBundle(elements, timetagMs = null) {
  const head = encString('#bundle');
  const tt = Buffer.alloc(8);
  if (timetagMs == null) { tt.writeUInt32BE(0, 0); tt.writeUInt32BE(1, 4); }
  else {
    const secs = Math.floor(timetagMs / 1000) + OSC_EPOCH_OFFSET;
    tt.writeUInt32BE(secs >>> 0, 0);
    tt.writeUInt32BE(Math.round(((timetagMs % 1000) / 1000) * 4294967296) >>> 0, 4);
  }
  const parts = [head, tt];
  for (const el of elements) {
    const size = Buffer.alloc(4); size.writeInt32BE(el.length);
    parts.push(size, el);
  }
  return Buffer.concat(parts);
}

/* ---------- Encapsulado TCP: SLIP (OSC 1.1) y prefijo de longitud (OSC 1.0) ---------- */

const SLIP_END = 0xc0, SLIP_ESC = 0xdb, SLIP_ESC_END = 0xdc, SLIP_ESC_ESC = 0xdd;

/** Devuelve un lector incremental para un flujo TCP; detecta el formato con el primer byte. */
function createTcpReader(onPacket) {
  let mode = null; // 'slip' | 'len'
  let pending = Buffer.alloc(0);
  let slipBytes = [];
  let escaping = false;
  return function feed(chunk) {
    if (mode === null && chunk.length) mode = chunk[0] === SLIP_END ? 'slip' : 'len';
    if (mode === 'slip') {
      for (const byte of chunk) {
        if (escaping) {
          slipBytes.push(byte === SLIP_ESC_END ? SLIP_END : byte === SLIP_ESC_ESC ? SLIP_ESC : byte);
          escaping = false;
        } else if (byte === SLIP_ESC) escaping = true;
        else if (byte === SLIP_END) {
          if (slipBytes.length) { onPacket(Buffer.from(slipBytes)); slipBytes = []; }
        } else slipBytes.push(byte);
        if (slipBytes.length > 1 << 20) slipBytes = []; // protección
      }
      return;
    }
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const size = pending.readInt32BE(0);
      if (size <= 0 || size > 1 << 20) { pending = Buffer.alloc(0); return; }
      if (pending.length < 4 + size) return;
      onPacket(pending.subarray(4, 4 + size));
      pending = pending.subarray(4 + size);
    }
  };
}

function slipEncode(packet) {
  const out = [SLIP_END];
  for (const b of packet) {
    if (b === SLIP_END) out.push(SLIP_ESC, SLIP_ESC_END);
    else if (b === SLIP_ESC) out.push(SLIP_ESC, SLIP_ESC_ESC);
    else out.push(b);
  }
  out.push(SLIP_END);
  return Buffer.from(out);
}

module.exports = { decodePacket, decodeMessage, encodeMessage, encodeBundle, createTcpReader, slipEncode };
