// Miniatures del fotograma de cada ordre i nota (Revisió i Excel).
// Un vídeo amagat salta a cada instant i en fa una foto petita (JPEG). Es desen al dispositiu amb la presa,
// i només es fan les que es demanen: les files que es veuen, l'editor o una exportació.
import { storage } from './storage.js';
import { loadTakeBlob } from './recorder.js';
import { ensureFiniteDuration } from './webm-fix.js';

const LONG_SIDE = 256;
const QUALITY = 0.8;
const SEEK_TIMEOUT = 5000;

/** Clau d'una miniatura: el mil·lisegon del vídeo */
export const thumbKey = (t) => Math.max(0, Math.round((Number(t) || 0) * 1000));

/** Instant de la imatge d'una ordre o nota: el fotograma triat a mà o el de l'ordre */
export const thumbTime = (ev) => (Number.isFinite(ev.thumb) ? ev.thumb : ev.t);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sizeFor(w, h) {
  const W = w || 1280;
  const H = h || 720;
  const s = LONG_SIDE / Math.max(W, H);
  return { w: Math.max(2, Math.round(W * s)), h: Math.max(2, Math.round(H * s)) };
}

export class Thumbs {
  /** playing(): true mentre el vídeo principal es reprodueix (llavors es fan a poc a poc) */
  constructor({ playing = () => false, onFail = () => {} } = {}) {
    this.playing = playing;
    this.onFail = onFail;
    this.gen = 0;
    this.cache = new Map(); // ms → { blob, url }
    this.pending = new Map(); // ms → { t, waiters, at }
    this.video = null;
    this.busy = false;
    this.take = null;
    this.size = sizeFor(0, 0);
  }

  /** Prepara les miniatures d'una presa (i oblida les de l'anterior) */
  open(take) {
    this.close();
    const gen = ++this.gen;
    this.take = take;
    this.failed = false;
    this.size = sizeFor(take.width, take.height);
    const stored = storage.getThumbs(take.id).catch(() => new Map()).then((m) => {
      if (gen !== this.gen) return;
      for (const [ms, blob] of m) if (!this.cache.has(ms)) this.cache.set(ms, { blob, url: null });
    });
    this.ready = stored.then(() => this.prepare(take, gen)).catch(() => false);
    return this.ready;
  }

  close() {
    this.gen++;
    for (const w of this.pending.values()) for (const fn of w.waiters) fn(null);
    this.pending.clear();
    for (const c of this.cache.values()) if (c.url) URL.revokeObjectURL(c.url);
    this.cache.clear();
    if (this.video) {
      this.video.removeAttribute('src');
      try { this.video.load(); } catch { /* res */ }
      this.video.remove();
      this.video = null;
    }
    if (this.srcUrl) { URL.revokeObjectURL(this.srcUrl); this.srcUrl = null; }
    this.ready = null;
    this.take = null;
  }

  async prepare(take, gen) {
    // El vídeo net (sense marques); si no n'hi ha, el que hi hagi
    let blob = null;
    for (const kind of ['clean', 'live', 'render']) {
      blob = await loadTakeBlob(take, kind).catch(() => null);
      if (blob || gen !== this.gen) break;
    }
    if (gen !== this.gen) return false;
    if (!blob) return this.fail(gen);
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.className = 'thumb-source';
    v.setAttribute('aria-hidden', 'true');
    v.tabIndex = -1;
    this.srcUrl = URL.createObjectURL(blob);
    v.src = this.srcUrl;
    document.body.append(v);
    const ok = await new Promise((resolve) => {
      v.addEventListener('loadedmetadata', () => resolve(true), { once: true });
      v.addEventListener('error', () => resolve(false), { once: true });
    });
    if (gen !== this.gen) { v.remove(); return false; }
    if (!ok) { v.remove(); return this.fail(gen); }
    await ensureFiniteDuration(v);
    if (gen !== this.gen) { v.remove(); return false; }
    this.video = v;
    if (v.videoWidth) this.size = sizeFor(v.videoWidth, v.videoHeight);
    return true;
  }

  fail(gen) {
    if (gen === this.gen) {
      this.failed = true;
      // Sense vídeo, les miniatures ja desades encara es poden fer servir
      if (!this.cache.size) this.onFail();
    }
    return false;
  }

  /** URL de la miniatura si ja està feta (sense esperar) */
  peek(t) {
    const c = this.cache.get(thumbKey(t));
    if (!c) return null;
    if (!c.url) c.url = URL.createObjectURL(c.blob);
    return c.url;
  }

  /** Miniatura de l'instant t: { blob, url } o null si no es pot fer */
  get(t) {
    const ms = thumbKey(t);
    const hit = this.cache.get(ms);
    if (hit) {
      if (!hit.url) hit.url = URL.createObjectURL(hit.blob);
      return Promise.resolve(hit);
    }
    if (!this.take) return Promise.resolve(null);
    return new Promise((resolve) => {
      const w = this.pending.get(ms) || { t: ms / 1000, waiters: [] };
      w.waiters.push(resolve);
      // Les últimes que es demanen (les files que es veuen ara) passen davant
      w.at = performance.now();
      this.pending.set(ms, w);
      this.pump();
    });
  }

  next() {
    let pick = null;
    for (const entry of this.pending) if (!pick || entry[1].at > pick[1].at) pick = entry;
    return pick;
  }

  async pump() {
    if (this.busy) return;
    this.busy = true;
    const gen = this.gen;
    try {
      const ok = await this.ready;
      while (this.pending.size && gen === this.gen) {
        const [ms, w] = this.next();
        this.pending.delete(ms);
        let item = this.cache.get(ms) || null;
        if (!item && ok && this.video) {
          const blob = await this.grab(w.t).catch(() => null);
          if (gen !== this.gen) { for (const fn of w.waiters) fn(null); break; }
          if (blob) {
            item = { blob, url: null };
            this.cache.set(ms, item);
            storage.putThumb(this.take.id, ms, blob).catch(() => {});
          }
        }
        if (item && !item.url) item.url = URL.createObjectURL(item.blob);
        for (const fn of w.waiters) fn(item);
        // Mentre es mira el vídeo, sense presses: no li treu fluïdesa
        if (item && this.playing()) await sleep(300);
      }
    } finally {
      this.busy = false;
    }
    if (this.pending.size) this.pump();
  }

  /** Salta a t al vídeo amagat i en fa la foto */
  async grab(t) {
    const v = this.video;
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity;
    // +1 ms per caure dins del fotograma de l'ordre, com quan es salta a l'ordre
    const at = Math.max(0, Math.min(t + 0.001, dur - 0.02));
    await new Promise((resolve) => {
      let timer = null;
      const done = () => { clearTimeout(timer); v.removeEventListener('seeked', done); resolve(); };
      timer = setTimeout(done, SEEK_TIMEOUT);
      v.addEventListener('seeked', done);
      v.currentTime = at;
    });
    if (v.readyState < 2) {
      await Promise.race([sleep(2000), new Promise((r) => v.addEventListener('loadeddata', r, { once: true }))]);
    }
    if (!v.videoWidth || v.readyState < 2) return null;
    const c = this.canvas || (this.canvas = document.createElement('canvas'));
    c.width = this.size.w;
    c.height = this.size.h;
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    return new Promise((resolve) => c.toBlob((b) => resolve(b), 'image/jpeg', QUALITY));
  }
}
