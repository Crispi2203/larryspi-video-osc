// Añade la duración a los WebM de MediaRecorder (Chrome los guarda sin ella y no se puede avanzar/retroceder bien).
// Solo reescribe el bloque "Info" de la cabecera; el resto del archivo no se toca.

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMECODESCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_CLUSTER = 0x1f43b675;

function readVint(buf, pos, keepMarker) {
  const first = buf[pos];
  if (first === undefined || first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (!(first & mask)) { len++; mask >>= 1; }
  if (pos + len > buf.length) return null;
  let value = keepMarker ? first : first & (mask - 1);
  for (let i = 1; i < len; i++) value = value * 256 + buf[pos + i];
  const unknown = !keepMarker && value === 2 ** (7 * len) - 1;
  return { value, length: len, unknown };
}

function readUInt(buf, start, len) {
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + buf[start + i];
  return v;
}

function size8(n) {
  const out = new Uint8Array(8);
  out[0] = 0x01;
  let v = n;
  for (let i = 7; i >= 1; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  return out;
}

/** Devuelve un Blob nuevo con la duración escrita (o el mismo si no hace falta / no se puede). */
export async function fixWebmDuration(blob, durationMs) {
  if (!blob || !/webm|matroska/i.test(blob.type || '') || !(durationMs > 0)) return blob;
  const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, 512 * 1024)).arrayBuffer());
  let pos = 0;
  const ebml = readVint(head, pos, true);
  if (!ebml || ebml.value !== ID_EBML) return blob;
  pos += ebml.length;
  const ebmlSize = readVint(head, pos, false);
  if (!ebmlSize) return blob;
  pos += ebmlSize.length + ebmlSize.value;
  const seg = readVint(head, pos, true);
  if (!seg || seg.value !== ID_SEGMENT) return blob;
  pos += seg.length;
  const segSize = readVint(head, pos, false);
  if (!segSize) return blob;
  pos += segSize.length;

  while (pos < head.length) {
    const id = readVint(head, pos, true);
    if (!id) break;
    const sz = readVint(head, pos + id.length, false);
    if (!sz) break;
    const dataStart = pos + id.length + sz.length;
    if (id.value === ID_INFO) {
      if (sz.unknown || dataStart + sz.value > head.length) return blob;
      const infoEnd = dataStart + sz.value;
      let p = dataStart;
      let scale = 1000000;
      const kept = [];
      while (p < infoEnd) {
        const cid = readVint(head, p, true);
        const csz = cid && readVint(head, p + cid.length, false);
        if (!cid || !csz) return blob;
        const cStart = p + cid.length + csz.length;
        const cEnd = cStart + csz.value;
        if (cid.value === ID_TIMECODESCALE) scale = readUInt(head, cStart, csz.value) || 1000000;
        if (cid.value !== ID_DURATION) kept.push(head.subarray(p, cEnd));
        p = cEnd;
      }
      const dur = new Uint8Array(11);
      dur[0] = 0x44; dur[1] = 0x89; dur[2] = 0x88;
      new DataView(dur.buffer).setFloat64(3, (durationMs * 1e6) / scale);
      const bodyLen = kept.reduce((a, b) => a + b.length, 0) + dur.length;
      const parts = [head.subarray(pos, pos + id.length), size8(bodyLen), ...kept, dur];
      return new Blob([blob.slice(0, pos), ...parts, blob.slice(infoEnd)], { type: blob.type });
    }
    if (id.value === ID_CLUSTER || sz.unknown) break;
    pos = dataStart + sz.value;
  }
  return blob;
}

/** Si el navegador no sabe la duración (Infinity), la calcula saltando al final. */
export function ensureFiniteDuration(video) {
  return new Promise((resolve) => {
    if (Number.isFinite(video.duration) && video.duration > 0) { resolve(video.duration); return; }
    const done = () => {
      video.removeEventListener('durationchange', onChange);
      video.currentTime = 0;
      resolve(video.duration);
    };
    const onChange = () => { if (Number.isFinite(video.duration)) done(); };
    video.addEventListener('durationchange', onChange);
    try { video.currentTime = 1e101; } catch { resolve(video.duration); }
    setTimeout(() => { video.removeEventListener('durationchange', onChange); resolve(video.duration); }, 8000);
  });
}
