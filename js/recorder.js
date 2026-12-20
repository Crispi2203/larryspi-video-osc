// Grabación de tomas: MediaRecorder (limpio + opcionalmente con marcas en directo), pausa y registro de órdenes OSC
import { storage } from './storage.js';
import { uid, nowMs } from './util.js';
import { fixWebmDuration } from './webm-fix.js';
import { t } from './i18n.js';
import { RATES, framesPerDay } from './tcmath.js';

// Orden de preferencia: MP4 H.264 (se abre en todas partes), luego WebM, y MP4 genérico al final
// (en algunos navegadores "video/mp4" sin códec graba VP9, que QuickTime y iPhone no abren).
export const MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.42E01F,mp4a.40.2',
  'video/mp4;codecs=avc1.640028,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=av01,opus',
  'video/webm',
  'video/mp4',
];

const MIME_KEYS = {
  'video/mp4;codecs=avc1.42E01F,mp4a.40.2': 'mime.avc-base',
  'video/mp4;codecs=avc1.640028,mp4a.40.2': 'mime.avc-high',
  'video/mp4;codecs=avc1,mp4a.40.2': 'mime.avc',
  'video/mp4': 'mime.mp4',
  'video/webm;codecs=vp9,opus': 'mime.vp9',
  'video/webm;codecs=vp8,opus': 'mime.vp8',
  'video/webm;codecs=av01,opus': 'mime.av1',
  'video/webm': 'mime.webm',
};

/** Nom llegible d'un format; short = sense l'explicació entre parèntesis */
export function mimeLabel(mime, short = false) {
  const key = MIME_KEYS[mime];
  const label = key ? t(key) : (mime || '');
  return short ? label.split(' (')[0] : label;
}

export function recorderSupported() {
  return typeof window.MediaRecorder === 'function';
}

export function supportedMimes() {
  if (!recorderSupported()) return [];
  return MIME_CANDIDATES.filter((m) => { try { return MediaRecorder.isTypeSupported(m); } catch { return false; } });
}

export function pickMime(pref) {
  if (!recorderSupported()) return '';
  if (pref && pref !== 'auto') {
    try { if (MediaRecorder.isTypeSupported(pref)) return pref; } catch { /* nada */ }
  }
  return supportedMimes()[0] || '';
}

/** Blob completo de una toma, con la duración corregida si es WebM. */
export async function loadTakeBlob(take, kind = 'clean') {
  const blob = await storage.getBlob(take, kind);
  if (!blob) return null;
  const dur = kind === 'render' ? take.renderDuration : take.duration;
  return dur ? fixWebmDuration(blob, dur * 1000) : blob;
}

function waitStop(rec) {
  return new Promise((resolve) => {
    if (!rec || rec.state === 'inactive') { resolve(); return; }
    rec.addEventListener('stop', () => resolve(), { once: true });
  });
}

export class TakeRecorder extends EventTarget {
  constructor() {
    super();
    this.state = 'idle'; // idle | recording | paused | stopping
    this.take = null;
    this.rec = null;
    this.recLive = null;
    this.segments = [];
    this.saveTimer = null;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  get active() { return this.state === 'recording' || this.state === 'paused'; }

  /** Tiempo de vídeo (s) que corresponde a una hora del reloj del dispositivo (ms). */
  videoTimeAt(c) {
    const segs = this.segments;
    if (!segs.length || c <= segs[0].c0) return 0;
    let seg = segs[0];
    for (const s of segs) { if (s.c0 <= c) seg = s; else break; }
    if (seg.c1 == null || c <= seg.c1) return seg.v0 + (c - seg.c0) / 1000;
    return seg.v0 + (seg.c1 - seg.c0) / 1000; // durante una pausa: punto de pausa
  }

  get currentTime() {
    return this.active ? this.videoTimeAt(nowMs()) : 0;
  }

  async start({ stream, liveStream = null, quality, name, project, sources, tags = [], width, height, fps, logDuringPause = true, tcSource = 'off' }) {
    if (this.active) return this.take;
    const mime = pickMime(quality.mimeType);
    const opts = {
      videoBitsPerSecond: Math.round((Number(quality.recBitrate) || 8) * 1e6),
      audioBitsPerSecond: Math.round((Number(quality.audioBitrate) || 160) * 1000),
    };
    if (mime) opts.mimeType = mime;
    this.logDuringPause = logDuringPause;
    this.rec = new MediaRecorder(stream, opts);
    this.recLive = liveStream ? new MediaRecorder(liveStream, opts) : null;
    this.take = {
      id: uid(),
      name,
      project,
      createdAt: Date.now(),
      status: 'recording',
      mimeType: this.rec.mimeType || mime || 'video/webm',
      liveMime: this.recLive ? (this.recLive.mimeType || mime) : null,
      hasLive: Boolean(this.recLive),
      width, height, fps,
      duration: 0,
      size: 0,
      events: [],
      sources: JSON.parse(JSON.stringify(sources)),
      // Etiquetas de las notas tal como eran al grabar (nombre y color)
      tags: JSON.parse(JSON.stringify(tags || [])),
      segments: [],
      startedAtWall: Date.now(),
      // Timecode extern: [[segon del vídeo, fotograma | null, velocitat], ...]
      tc: tcSource && tcSource !== 'off' ? { source: tcSource, track: [] } : null,
    };
    this.tcResume = false;
    this.seq = { clean: 0, live: 0 };
    this.mem = { clean: [], live: [] };
    this.pending = [];
    this.hook(this.rec, 'clean');
    if (this.recLive) this.hook(this.recLive, 'live');
    await storage.saveTake(this.take);

    const t0 = nowMs();
    this.segments = [{ c0: t0, c1: null, v0: 0 }];
    this.rec.addEventListener('start', () => {
      const c = nowMs();
      if (c - t0 < 1500 && this.segments.length === 1) {
        this.segments[0].c0 = c;
        this.take.startedAtWall = Date.now();
        // Els punts de timecode d'abans d'aquest instant s'havien calculat amb l'inici provisional
        if (this.take.tc) this.take.tc.track.length = 0;
      }
    }, { once: true });
    this.rec.start(1000);
    if (this.recLive) this.recLive.start(1000);
    this.state = 'recording';
    this.saveTimer = setInterval(() => this.flush(), 3000);
    this.emit('state', { state: this.state });
    return this.take;
  }

  hook(rec, kind) {
    rec.addEventListener('dataavailable', (e) => {
      if (!e.data || !e.data.size) return;
      const seq = this.seq[kind]++;
      this.mem[kind].push(e.data);
      if (kind === 'clean') this.take.size += e.data.size;
      const p = storage.addChunk(this.take.id, kind, seq, e.data).catch((err) => this.emit('storage-error', err));
      this.pending.push(p);
      if (this.pending.length > 50) this.pending = this.pending.slice(-50);
    });
    rec.addEventListener('error', (e) => this.emit('error', e.error || e));
  }

  pause() {
    if (this.state !== 'recording') return;
    this.rec.pause();
    if (this.recLive) this.recLive.pause();
    this.segments[this.segments.length - 1].c1 = nowMs();
    this.state = 'paused';
    this.emit('state', { state: this.state });
  }

  resume() {
    if (this.state !== 'paused') return;
    const v0 = this.videoTimeAt(nowMs());
    this.rec.resume();
    if (this.recLive) this.recLive.resume();
    this.segments.push({ c0: nowMs(), c1: null, v0 });
    this.tcResume = true;
    this.state = 'recording';
    this.emit('state', { state: this.state });
  }

  /** Registra una orden. evt.clientMs = hora de llegada (ya con el ajuste de la fuente). */
  addEvent(evt) {
    if (!this.active) return null;
    const paused = this.state === 'paused';
    // Las notas se guardan siempre, también en pausa
    if (paused && !this.logDuringPause && !evt.keep) return null;
    const ev = {
      id: uid(),
      t: Math.max(0, this.videoTimeAt(evt.clientMs)),
      sourceId: evt.sourceId || null,
      address: evt.address,
      args: evt.args || [],
      from: evt.from || '',
      port: evt.port || null,
      wall: Date.now(),
    };
    if (paused) ev.paused = true;
    if (evt.manual) ev.manual = true;
    if (evt.by) ev.by = String(evt.by).slice(0, 40);
    if (Array.isArray(evt.tags)) ev.tags = evt.tags.slice();
    this.take.events.push(ev);
    this.dirty = true;
    return ev;
  }

  /** Fotograma de timecode extern (atMs = inici del fotograma al rellotge de l'app). Només es desa quan cal. */
  addTc({ frames, rate, atMs }) {
    if (!this.active || !this.take || !this.take.tc) return;
    if (this.state === 'paused') { this.tcResume = true; return; }
    const R = RATES[rate];
    if (!R) return;
    const track = this.take.tc.track;
    const t = Math.round(Math.max(0, this.videoTimeAt(atMs)) * 1000) / 1000;
    const day = framesPerDay(rate);
    const last = track[track.length - 1];
    if (!last) {
      // El vídeo ja ha començat: el primer punt es porta a l'instant 0
      if (t > 0 && t < 2) track.push([0, (((frames - Math.round(t * R.fps)) % day) + day) % day, rate]);
      track.push([t, frames, rate]);
      this.dirty = true;
      return;
    }
    let need = this.tcResume || last[1] === null || last[2] !== rate || t - last[0] >= 1;
    if (!need) {
      let diff = (frames - (last[1] + Math.round((t - last[0]) * R.fps))) % day;
      if (diff > day / 2) diff -= day;
      if (diff < -day / 2) diff += day;
      need = Math.abs(diff) > 1;
    }
    if (!need) return;
    this.tcResume = false;
    if (t <= last[0] + 0.0005) track[track.length - 1] = [last[0], frames, rate];
    else track.push([t, frames, rate]);
    this.dirty = true;
  }

  /** El timecode s'ha aturat o s'ha perdut */
  tcLost(atMs) {
    if (!this.active || !this.take || !this.take.tc) return;
    const track = this.take.tc.track;
    const last = track[track.length - 1];
    if (!last || last[1] === null) return;
    const t = Math.round(Math.max(0, this.videoTimeAt(atMs)) * 1000) / 1000;
    if (t <= last[0] + 0.0005) return;
    track.push([t, null, null]);
    this.dirty = true;
  }

  async flush() {
    if (!this.take || !this.dirty) return;
    this.dirty = false;
    this.take.segments = this.segments;
    this.take.duration = this.videoTimeAt(nowMs());
    try { await storage.saveTake(this.take); } catch (err) { this.emit('storage-error', err); }
  }

  async stop() {
    if (!this.active) return null;
    this.state = 'stopping';
    this.emit('state', { state: this.state });
    const last = this.segments[this.segments.length - 1];
    if (last.c1 == null) last.c1 = nowMs();
    clearInterval(this.saveTimer);
    const stopped = Promise.all([waitStop(this.rec), waitStop(this.recLive)]);
    try { this.rec.stop(); } catch { /* nada */ }
    try { if (this.recLive) this.recLive.stop(); } catch { /* nada */ }
    await stopped;
    await Promise.allSettled(this.pending);

    const take = this.take;
    take.duration = this.segments.reduce((a, s) => a + ((s.c1 ?? s.c0) - s.c0) / 1000, 0);
    take.segments = this.segments;
    take.status = 'done';
    take.events.sort((a, b) => a.t - b.t);
    const clean = await fixWebmDuration(new Blob(this.mem.clean, { type: take.mimeType }), take.duration * 1000);
    const live = this.recLive ? await fixWebmDuration(new Blob(this.mem.live, { type: take.liveMime }), take.duration * 1000) : null;
    take.size = clean.size;
    await storage.saveTake(take);
    this.mem = { clean: [], live: [] };
    this.rec = null;
    this.recLive = null;
    this.state = 'idle';
    this.emit('state', { state: this.state });
    this.take = null;
    return { take, clean, live };
  }
}

/** Hora real (ms) del momento t de una toma, si se conoce. */
export function wallClockAt(take, t) {
  const segs = take && take.segments;
  if (!segs || !segs.length) return take && take.startedAtWall ? take.startedAtWall + t * 1000 : NaN;
  let seg = segs[0];
  for (const s of segs) { if (s.v0 <= t) seg = s; else break; }
  // segments están en el reloj de alta precisión (≈ Date.now()); se corrige con la hora de inicio
  const drift = take.startedAtWall ? take.startedAtWall - segs[0].c0 : 0;
  return seg.c0 + (t - seg.v0) * 1000 + drift;
}
