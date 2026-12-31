// Almacenamiento local de tomas (IndexedDB): vídeo por trozos + órdenes OSC.
// Si la página se recarga o el móvil se queda sin batería, lo grabado sigue aquí.
import { IS_PLAYER } from './edition.js';

// El Player guarda les seves preses a part (les obre important el vídeo i el registre)
const DB_NAME = IS_PLAYER ? 'larryspi-videoosc-player' : 'larryspi-videoosc';
const DB_VERSION = 1;
let dbPromise = null;
let memoryOnly = false;
const mem = { takes: new Map(), chunks: new Map() };

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (!('indexedDB' in window)) { memoryOnly = true; resolve(null); return; }
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch { memoryOnly = true; resolve(null); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('takes')) db.createObjectStore('takes', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: ['take', 'kind', 'seq'] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { memoryOnly = true; resolve(null); };
    req.onblocked = () => { memoryOnly = true; resolve(null); };
  });
  return dbPromise;
}

function tx(db, stores, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transacción cancelada'));
    result = fn(t);
  });
}

const reqP = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

export const storage = {
  get memoryOnly() { return memoryOnly; },

  async init() {
    await open();
    try {
      if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
    } catch { /* nada */ }
    return !memoryOnly;
  },

  async saveTake(take) {
    const db = await open();
    const copy = JSON.parse(JSON.stringify(take));
    if (!db) { mem.takes.set(copy.id, copy); return; }
    await tx(db, ['takes'], 'readwrite', (t) => t.objectStore('takes').put(copy));
  },

  async getTake(id) {
    const db = await open();
    if (!db) return mem.takes.get(id) || null;
    return tx(db, ['takes'], 'readonly', (t) => reqP(t.objectStore('takes').get(id))).then(async (r) => r);
  },

  async listTakes() {
    const db = await open();
    let list;
    if (!db) list = [...mem.takes.values()];
    else {
      list = await new Promise((resolve, reject) => {
        const t = db.transaction(['takes'], 'readonly');
        const r = t.objectStore('takes').getAll();
        r.onsuccess = () => resolve(r.result || []);
        r.onerror = () => reject(r.error);
      });
    }
    return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  },

  async addChunk(takeId, kind, seq, blob) {
    const db = await open();
    if (!db) {
      const key = `${takeId}|${kind}`;
      if (!mem.chunks.has(key)) mem.chunks.set(key, []);
      mem.chunks.get(key)[seq] = blob;
      return;
    }
    await tx(db, ['chunks'], 'readwrite', (t) => t.objectStore('chunks').put({ take: takeId, kind, seq, blob }));
  },

  async getChunks(takeId, kind) {
    const db = await open();
    if (!db) return (mem.chunks.get(`${takeId}|${kind}`) || []).filter(Boolean);
    return new Promise((resolve, reject) => {
      const t = db.transaction(['chunks'], 'readonly');
      const range = IDBKeyRange.bound([takeId, kind, 0], [takeId, kind, Number.MAX_SAFE_INTEGER]);
      const r = t.objectStore('chunks').getAll(range);
      r.onsuccess = () => resolve((r.result || []).sort((a, b) => a.seq - b.seq).map((c) => c.blob));
      r.onerror = () => reject(r.error);
    });
  },

  async getBlob(take, kind = 'clean') {
    const parts = await this.getChunks(take.id, kind);
    if (!parts.length) return null;
    const type = (kind === 'live' ? take.liveMime : kind === 'render' ? take.renderMime : take.mimeType) || parts[0].type || 'video/webm';
    return new Blob(parts, { type });
  },

  async putBlob(takeId, kind, blob) {
    await this.deleteChunks(takeId, kind);
    await this.addChunk(takeId, kind, 0, blob);
  },

  async deleteChunks(takeId, kind) {
    const db = await open();
    if (!db) { mem.chunks.delete(`${takeId}|${kind}`); return; }
    await tx(db, ['chunks'], 'readwrite', (t) => {
      t.objectStore('chunks').delete(IDBKeyRange.bound([takeId, kind, 0], [takeId, kind, Number.MAX_SAFE_INTEGER]));
    });
  },

  /** Miniatures de la presa (Revisió): Map(mil·lisegon del vídeo → JPEG) */
  async getThumbs(takeId) {
    const out = new Map();
    const db = await open();
    if (!db) {
      (mem.chunks.get(`${takeId}|thumb`) || []).forEach((blob, ms) => { if (blob) out.set(ms, blob); });
      return out;
    }
    return new Promise((resolve, reject) => {
      const t = db.transaction(['chunks'], 'readonly');
      const range = IDBKeyRange.bound([takeId, 'thumb', 0], [takeId, 'thumb', Number.MAX_SAFE_INTEGER]);
      const r = t.objectStore('chunks').getAll(range);
      r.onsuccess = () => { for (const c of r.result || []) out.set(c.seq, c.blob); resolve(out); };
      r.onerror = () => reject(r.error);
    });
  },

  async putThumb(takeId, ms, blob) {
    await this.addChunk(takeId, 'thumb', ms, blob);
  },

  async deleteTake(take) {
    for (const kind of ['clean', 'live', 'render', 'thumb']) await this.deleteChunks(take.id, kind);
    const db = await open();
    if (!db) { mem.takes.delete(take.id); return; }
    await tx(db, ['takes'], 'readwrite', (t) => t.objectStore('takes').delete(take.id));
  },

  async estimate() {
    try {
      if (navigator.storage && navigator.storage.estimate) return await navigator.storage.estimate();
    } catch { /* nada */ }
    return null;
  },
};
