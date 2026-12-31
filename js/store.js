// Ajustes persistentes (localStorage) con notificación de cambios
import { uid, contrastText } from './util.js';
import { t } from './i18n.js';
import { defaultFilter, inferKind } from './filters.js';
import { IS_PLAYER } from './edition.js';

// El Player desa els seus ajustos a part, per si mai comparteix origen amb l'app que grava
const KEY = IS_PLAYER ? 'larryspi-videoosc-player-settings-v1' : 'larryspi-videoosc-settings-v1';

export const POSITION_KEYS = ['top-left', 'top-center', 'top-right', 'middle-left', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'];

/** { 'top-left': 'A dalt a l'esquerra', ... } en l'idioma actual */
export function positions() {
  return Object.fromEntries(POSITION_KEYS.map((k) => [k, t(`pos.${k}`)]));
}

export const SOURCE_PRESETS = {
  ma3: { name: 'MA3', color: '#FFC233', port: 8000, position: 'top-left', format: 'args' },
  qlab: { name: 'QLab', color: '#5CC8FF', port: 8001, position: 'top-right', format: 'full' },
  eos: { name: 'Eos', color: '#B48CFF', port: 8002, position: 'middle-left', format: 'full' },
  resolume: { name: 'Resolume', color: '#FF7AB6', port: 8003, position: 'middle-right', format: 'full' },
  any: { name: '', color: '#8F9BB0', port: '', position: 'bottom-left', format: 'full' },
};

/** Fuente fija para las marcas manuales de las tomas anteriores a la 1.11 (ya no hay botón Marca); no participa en la asignación de OSC. */
export const MANUAL_SOURCE = {
  id: 'manual', name: 'Marca', color: '#F2F2F2', textColor: '#111111', enabled: true, port: '', ipFilter: '', prefix: '',
  position: 'top-center', format: 'args', size: 1, opacity: 0.9, duration: 3, maxLines: 1, showTime: false, offsetMs: 0, builtin: true,
};

/**
 * Fuente fija de las notas de dirección. Nunca se dibuja en directo (ni en la grabación con marcas):
 * solo en la revisión y en el render, y solo las notas de las etiquetas elegidas.
 */
export const NOTES_SOURCE = {
  id: 'notes', name: 'Notes', color: '#ECE6D8', textColor: '#14110A', enabled: true, port: '', ipFilter: '', prefix: '',
  position: 'bottom-left', format: 'args', size: 1, opacity: 0.92, duration: 6, maxLines: 2, showTime: false, offsetMs: 0, builtin: true,
};

/** Fuente fija de las órdenes que llegan del mando remoto (otro móvil de la red). Se dibuja como el OSC. */
export const REMOTE_SOURCE = {
  id: 'remote', name: 'Remot', color: '#62E3C4', textColor: '#0B2A23', enabled: true, port: '', ipFilter: '', prefix: '',
  position: 'bottom-center', format: 'args', size: 1, opacity: 0.92, duration: 4, maxLines: 2, showTime: false, offsetMs: 0, builtin: true,
};

/** La fuente del mando remoto con el nombre en el idioma actual */
export function remoteSource() {
  return { ...REMOTE_SOURCE, name: t('rm.source') };
}

/** La fuente de notas con el nombre en el idioma actual y la posición y duración configuradas */
export function notesSource() {
  const n = store.get('notes') || {};
  return {
    ...NOTES_SOURCE,
    name: t('notes.source'),
    position: n.position || NOTES_SOURCE.position,
    duration: Number(n.duration) || NOTES_SOURCE.duration,
  };
}

/** Fuentes para revisar/renderizar una toma: estilo actual si la fuente sigue existiendo, si no la copia guardada. */
export function effectiveSources(take, current) {
  const cur = new Map((current || []).map((s) => [s.id, s]));
  const out = [];
  // Les fonts fixes (manual, remot i notes) s'afegeixen al final: un projecte importat ja les porta i sortirien dues vegades
  const builtin = new Set([MANUAL_SOURCE.id, REMOTE_SOURCE.id, NOTES_SOURCE.id]);
  for (const s of (take && take.sources) || []) {
    if (!builtin.has(s.id)) out.push({ ...s, ...(cur.get(s.id) || {}), enabled: true });
  }
  for (const s of cur.values()) if (!out.some((x) => x.id === s.id)) out.push({ ...s, enabled: true });
  out.push({ ...MANUAL_SOURCE });
  out.push(remoteSource());
  out.push(notesSource());
  return out;
}

/* ---------- Etiquetas de las notas ---------- */
// [clave del nombre por defecto, color]. El id es la misma clave, así las tomas viejas las reconocen.
const TAG_DEFAULTS = [
  ['utileria', '#F0913A'], ['maquinaria', '#4FB0E8'], ['regidoria', '#E85D75'], ['actoral', '#A98BF0'],
  ['llum', '#F2D649'], ['so', '#3FC79A'], ['vestuari', '#E27BD0'],
];
export const MAX_TAGS = 12;
/** Id para las notas sin etiqueta en los filtros */
export const NO_TAG = '_none';

export function defaultTags() {
  return TAG_DEFAULTS.map(([def, color]) => ({ id: def, def, name: '', color }));
}

/** Nombre visible: el que puso el usuario o el de ejemplo en el idioma actual */
export function tagName(tag) {
  if (!tag) return t('tag.unknown');
  const own = String(tag.name || '').trim();
  if (own) return own;
  return tag.def ? t(`tag.${tag.def}`) : t('tag.unnamed');
}

/** Etiquetas de una toma: nombre y color actuales si la etiqueta sigue existiendo; si no, la copia guardada con la toma */
export function effectiveTags(take, current) {
  const cur = new Map((current || []).map((g) => [g.id, g]));
  const out = [];
  for (const g of (take && take.tags) || []) out.push({ ...g, ...(cur.get(g.id) || {}) });
  for (const g of cur.values()) if (!out.some((x) => x.id === g.id)) out.push({ ...g });
  return out;
}

export function newSource(preset = 'any', overrides = {}) {
  const p = SOURCE_PRESETS[preset] || SOURCE_PRESETS.any;
  return {
    id: uid(),
    name: p.name || t('src.other'),
    color: p.color,
    textColor: contrastText(p.color),
    enabled: true,
    port: p.port,
    ipFilter: '',
    prefix: '',
    position: p.position,
    format: p.format,
    size: 1,
    opacity: 0.9,
    duration: 4,
    maxLines: 3,
    showTime: false,
    offsetMs: 0,
    // Tipus d'emissor i filtre: quins missatges es desen (1.9)
    kind: SOURCE_PRESETS[preset] ? preset : 'any',
    filter: defaultFilter(),
    ...overrides,
  };
}

export function defaults() {
  return {
    version: 1,
    project: { name: t('default.project') },
    camera: { mode: 'environment', deviceId: '', mirrorFront: true },
    audio: {
      mode: 'default', deviceId: '', mixDeviceId: '', mixGain: 1,
      echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      channels: 2, gain: 1, monitor: false,
    },
    quality: { resolution: '1080', customW: 1920, customH: 1080, fps: 30, recBitrate: 8, audioBitrate: 160, mimeType: 'auto', liveBurn: false },
    osc: {
      host: '', httpPort: 8080, httpsPort: 8443, protocol: 'auto', autoConnect: true,
      keepUnmatched: true, logDuringPause: true, ignore: '', demo: false, lastOk: false,
    },
    // El Player no rep OSC: cada presa porta les seves fonts (color i lloc de la gravació)
    sources: IS_PLAYER ? [] : [newSource('ma3'), newSource('qlab')],
    overlay: {
      timecode: true, tcPosition: 'bottom-right', clock: false, clockPosition: 'bottom-right', title: false, titlePosition: 'bottom-left',
      extTc: true, extTcPosition: 'bottom-center', font: 'condensed', scale: 1, margin: 3,
    },
    // Timecode extern: off | artnet | ltc
    tc: { source: 'off', artnetPort: 6454, artnetIp: '', ltcDeviceId: '', ltcChannel: 'auto', rate: 'auto', offsetMs: 0 },
    save: { autoTake: 'off', autoRender: 'off' },
    // Notas de dirección: etiquetas (nombre y color) y cómo salen en el render
    notes: { tags: defaultTags(), position: 'bottom-left', duration: 6 },
    // Mando remoto (1.10): otros dispositivos de la red anotan notas, órdenes y marcas con un código
    remote: { on: false, code: '' },
    // Actualitzacions de l'app d'Android (1.12.1): avisa quan a GitHub hi ha una APK més nova
    update: { auto: true },
    render: {
      preset: 'alta', resolution: '1080', fps: 'source', videoBitrate: 10, audioBitrate: 192, mimeType: 'auto',
      exclude: [], excludeTags: [], timecode: true, clock: false, title: false,
    },
    // jumpStep: segons que salten els botons − i + de Revisió (1.12.3; es canvia mantenint-los premuts)
    review: { preroll: 0, autoScroll: true, showOverlay: true, jumpStep: 1 },
    // Estat de la pantalla que es recorda: fonts OSC plegades (1.12.4, ids)
    ui: { foldedSources: [] },
  };
}

function merge(base, saved) {
  if (Array.isArray(base)) return Array.isArray(saved) ? saved : base;
  if (base && typeof base === 'object') {
    const out = { ...base };
    for (const k of Object.keys(saved || {})) {
      out[k] = k in base ? merge(base[k], saved[k]) : saved[k];
    }
    return out;
  }
  return saved === undefined ? base : saved;
}

class Store extends EventTarget {
  constructor() {
    super();
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { saved = null; }
    this.s = saved ? merge(defaults(), saved) : defaults();
    // Fonts d'abans de la 1.9: es dedueix el tipus pel nom i s'hi afegeix el filtre per defecte
    this.s.sources = (this.s.sources || []).map((src) => ({
      ...newSource('any'), ...src,
      kind: src.kind || inferKind(src),
      filter: { ...defaultFilter(), ...(src.filter || {}) },
    }));
  }

  get(path) {
    return path.split('.').reduce((o, k) => (o == null ? o : o[k]), this.s);
  }

  set(path, value, { silent = false } = {}) {
    const keys = path.split('.');
    let o = this.s;
    for (let i = 0; i < keys.length - 1; i++) {
      if (o[keys[i]] == null) o[keys[i]] = {};
      o = o[keys[i]];
    }
    o[keys[keys.length - 1]] = value;
    this.save();
    if (!silent) this.dispatchEvent(new CustomEvent('change', { detail: { path, value } }));
  }

  /** Notifica un cambio hecho directamente sobre el objeto (p. ej. arrays). */
  touch(path) {
    this.save();
    this.dispatchEvent(new CustomEvent('change', { detail: { path, value: this.get(path) } }));
  }

  save() {
    try { localStorage.setItem(KEY, JSON.stringify(this.s)); } catch { /* sin espacio o modo privado */ }
  }

  reset() {
    this.s = defaults();
    this.save();
    this.dispatchEvent(new CustomEvent('change', { detail: { path: '*', value: null } }));
  }

  on(prefix, fn) {
    this.addEventListener('change', (e) => {
      const p = e.detail.path;
      if (p === '*' || p === prefix || p.startsWith(prefix + '.') || prefix.startsWith(p + '.')) fn(e.detail);
    });
  }
}

export const store = new Store();
