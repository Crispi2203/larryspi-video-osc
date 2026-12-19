// Filtres per font (què es desa i què no) i lectura dels missatges de retorn de la grandMA3.
//
// Amb «Send» activat a In & Out › OSC, la MA3 envia el retorn de cada seqüència a l'adreça de l'objecte, que canvia
// segons la versió del programari: /14.14.<DataPool>.7.<seqüència> en les versions recents (comprovat en una consola)
// i /13.13.<DataPool>.6.<seqüència> segons el manual 2.1–2.2. El manual avisa que aquestes adreces poden canviar:
// per això una font MA3 pot fixar-ne una altra (filter.seqBase). Els masters del manual són /13.12.<x>.<y>.
// Amb el prefix de la línia OSC al davant, si n'hi ha (/gma3/14.14.1.7.1).
// Amb «Send Command», a més, reenvia la seva línia d'ordres per /cmd («Go+ Sequence 5»).
//   sis  <funció de tecla>, 1 premuda | 0 deixada anar, "<Seqüència> <Cue> <Nom de la cue>"   («Off» no porta el tercer)
//   sif  <funció de fader>, 1 pantalla/ordre | 3 fader físic, 0…100 (%)
//   sii  <funció de fader>, 0 roda física | 1 roda de pantalla/ordre, −100…100 (%)
// Font: grandMA3 User Manual › OSC › Advanced Examples (Object Playback Feedback).
import { t, locale } from './i18n.js';

const MA_SEQ = [/^(?:\/[^/]+)?\/14\.14\.(\d+)\.7\.(\d+)$/, /^(?:\/[^/]+)?\/13\.13\.(\d+)\.6\.(\d+)$/];
const MA_MASTER = /^(?:\/[^/]+)?\/13\.12\.(\d+)\.(\d+)$/;
/** Qualsevol altre objecte de la consola (grups, presets, masters…): adreça feta només de números */
const MA_OBJECT = /^(?:\/[^/]+)?\/\d+(?:\.\d+)+$/;

/** Adreces de seqüència que han fixat les fonts MA3 («14.14.1.7»), per a les versions que en facin servir una altra */
let customSeq = [];

/** «/14.14.1.7.» → «14.14.1.7»; buit si no és una adreça de números */
export function normBase(text) {
  const b = String(text || '').trim().replace(/^\/+/, '').replace(/\.+$/, '');
  return /^\d+(?:\.\d+)*$/.test(b) ? b : '';
}

const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Les adreces de seqüència de totes les fonts MA3 (ho crida l'app quan canvien) */
export function setSeqBases(list) {
  customSeq = [...new Set((list || []).map(normBase).filter(Boolean))]
    .map((b) => new RegExp(`^(?:/[^/]+)?/${escapeRe(b)}\\.(\\d+)$`));
}

/** Tipus d'emissor d'una font: decideix quins filtres es mostren */
export const KINDS = ['ma3', 'qlab', 'eos', 'resolume', 'any'];

/** Exemples d'adreces per al camp «Només aquestes adreces» de cada tipus */
export const INCLUDE_EXAMPLES = {
  ma3: '/cmd',
  qlab: '/cue/*/start',
  eos: '/eos/out/event/cue/*',
  resolume: '/composition/layers/*/clips/*/connect',
  any: '/cue/*',
};

export function defaultFilter() {
  return { seqs: '', seqBase: '', keys: true, releases: false, faders: false, masters: false, other: true, include: '', exclude: '' };
}

/** Per a les fonts guardades abans de la 1.9: el tipus es dedueix del nom */
export function inferKind(src) {
  const name = String((src && src.name) || '');
  if (/ma\s*3|grand\s*ma/i.test(name)) return 'ma3';
  if (/qlab/i.test(name)) return 'qlab';
  if (/eos|\bion\b|element|\betc\b/i.test(name)) return 'eos';
  if (/resolume|arena|avenue/i.test(name)) return 'resolume';
  return 'any';
}

const val = (a) => (a && typeof a === 'object' && 'v' in a ? a.v : a);
const typ = (a) => (a && typeof a === 'object' && 't' in a ? a.t : typeof a === 'string' ? 's' : 'f');

/**
 * Llegeix un missatge de retorn de la MA3. Torna null si l'adreça no és de seqüència ni de master.
 * { seq, master, kind: 'key'|'fader'|'rotary'|'other', func, pressed, info, value }
 */
export function parseMa3(address, args) {
  const a = String(address || '');
  let seq = null;
  let dp = null;
  let master = null;
  for (const re of customSeq) {
    const m = a.match(re);
    if (m) { seq = Number(m[1]); break; }
  }
  if (seq === null) {
    for (const re of MA_SEQ) {
      const m = a.match(re);
      if (m) { dp = Number(m[1]); seq = Number(m[2]); break; }
    }
  }
  if (seq === null) {
    const m = a.match(MA_MASTER);
    if (!m) return null;
    master = `${m[1]}.${m[2]}`;
  }
  const list = args || [];
  const out = { seq, dp, master, kind: 'other', func: '', pressed: false, info: '', value: null };
  if (!list.length || typ(list[0]) !== 's') return out;
  out.func = String(val(list[0]));
  const second = list[1];
  const third = list[2];
  if (second === undefined || typeof val(second) !== 'number') return out;
  if (third === undefined || typ(third) === 's' || typ(third) === 'S') {
    out.kind = 'key';
    out.pressed = Number(val(second)) !== 0;
    out.info = third === undefined ? '' : String(val(third)).trim();
  } else if (typ(third) === 'i' || typ(third) === 'h') {
    out.kind = 'rotary';
    out.value = Number(val(third));
  } else {
    out.kind = 'fader';
    out.value = Number(val(third));
  }
  return out;
}

const pct = (v, signed = false) => {
  const s = new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(v);
  return `${signed && v > 0 ? '+' : ''}${s} %`;
};

/** «Seq 201 · Go+ · Main 3 Intro»; amb short, sense el nom de la cue. Null si no és un retorn de la MA3. */
export function ma3Text(address, args, { short = false } = {}) {
  const ma = parseMa3(address, args);
  if (!ma) return null;
  const label = ma.master ? t('ma.master', { n: ma.master }) : ma.dp && ma.dp !== 1 ? t('ma.seqDp', { n: ma.seq, dp: ma.dp }) : t('ma.seq', { n: ma.seq });
  if (ma.kind === 'key') {
    const fn = ma.pressed ? ma.func : t('ma.released', { f: ma.func });
    return short || !ma.info ? `${label} · ${fn}` : `${label} · ${fn} · ${ma.info}`;
  }
  if (ma.kind === 'fader') return `${label} · ${ma.func} ${pct(ma.value)}`;
  if (ma.kind === 'rotary') return `${label} · ${ma.func} ${pct(ma.value, true)}`;
  const rest = (args || []).map((x) => String(val(x))).join(' ');
  return rest ? `${label} · ${rest}` : label;
}

/** «1, 5, 201-210» → [[1,1],[5,5],[201,210]]; en blanc o sense cap número vàlid → null (totes) */
export function parseSeqs(text) {
  const out = [];
  for (const part of String(text || '').split(/[\s,;]+/)) {
    const m = part.match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
    if (!m) continue;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    out.push([Math.min(a, b), Math.max(a, b)]);
  }
  return out.length ? out : null;
}

export function patternList(text) {
  return String(text || '').split(/[\n,]+/).map((p) => p.trim()).filter(Boolean);
}

/**
 * Amb * o ?: patró complet (* = qualsevol cosa). Sense: aquesta adreça i tot el que penja d'ella
 * (/cue/12 inclou /cue/12/start, però /14.14.1.7.1 no inclou /14.14.1.7.17).
 */
export function matchPattern(address, pattern) {
  const a = String(address || '');
  const p = String(pattern || '').trim();
  if (!p) return false;
  if (!/[*?]/.test(p)) {
    const base = p.replace(/\/+$/, '');
    return a === base || a.startsWith(`${base}/`);
  }
  const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  return re.test(a);
}

/** Té algun filtre que deixi fora missatges? (per marcar-ho a la targeta) */
export function filterActive(src) {
  const f = { ...defaultFilter(), ...((src && src.filter) || {}) };
  if (patternList(f.include).length || patternList(f.exclude).length) return true;
  if (src && src.kind === 'ma3') return Boolean(parseSeqs(f.seqs)) || !f.keys || !f.other || !f.releases || !f.faders || !f.masters;
  return false;
}

/** Números de seqüència que nomena una ordre de la línia d'ordres de la MA3 (/cmd «Go+ Sequence 5»); null si no és /cmd o no en nomena cap */
export function cmdSeqs(address, args) {
  if (!/(?:^|\/)cmd$/i.test(String(address || ''))) return null;
  const text = (args || []).filter((a) => typ(a) === 's').map((a) => String(val(a))).join(' ');
  const out = [...text.matchAll(/\b(?:sequence|sequ|seq)\s*(\d+)/gi)].map((m) => Number(m[1]));
  return out.length ? out : null;
}

const inRanges = (n, ranges) => ranges.some(([a, b]) => n >= a && n <= b);

/**
 * Es desa aquest missatge d'aquesta font, i per què. Les proves de l'app (/larryspi/…) sempre passen.
 * → { pass, reason }: reason diu per què es filtra (seq, keys, releases, faders, objects, other, include, exclude)
 *   o, si es desa, si era un «altre missatge» ('other') o un altre objecte de la consola ('object').
 */
export function filterVerdict(msg, src) {
  const keep = (reason = '') => ({ pass: true, reason });
  const drop = (reason) => ({ pass: false, reason });
  if (!src) return keep();
  const addr = String(msg.address || '');
  if (addr.startsWith('/larryspi/')) return keep('test');
  const f = { ...defaultFilter(), ...(src.filter || {}) };
  if (patternList(f.exclude).some((p) => matchPattern(addr, p))) return drop('exclude');
  const inc = patternList(f.include);
  const listed = !inc.length || inc.some((p) => matchPattern(addr, p));
  if (src.kind !== 'ma3') return listed ? keep() : drop('include');
  const ranges = parseSeqs(f.seqs);
  const ma = parseMa3(addr, msg.args);
  if (!ma) {
    // Altres objectes de la consola (grups, presets, masters de versions noves…)
    if (MA_OBJECT.test(addr)) return f.masters ? keep('object') : drop('objects');
    // A la MA3, la llista d'adreces només afecta els «altres missatges» (p. ex. /cmd)
    if (f.other === false) return drop('other');
    if (!listed) return drop('include');
    const named = ranges && cmdSeqs(addr, msg.args);
    if (named && !named.some((n) => inRanges(n, ranges))) return drop('seq');
    return keep('other');
  }
  if (ma.master) return f.masters ? keep() : drop('objects');
  if (ranges && !inRanges(ma.seq, ranges)) return drop('seq');
  if (ma.kind === 'key') {
    if (ma.pressed) return f.keys !== false ? keep() : drop('keys');
    return f.releases ? keep() : drop('releases');
  }
  if (ma.kind === 'fader' || ma.kind === 'rotary') return f.faders ? keep() : drop('faders');
  return f.keys !== false ? keep() : drop('keys');
}

/** Es desa aquest missatge d'aquesta font? */
export function passesFilter(msg, src) {
  return filterVerdict(msg, src).pass;
}

/**
 * Font anterior de la llista que ja recull tots els missatges d'aquesta (mateix port, o qualsevol port,
 * sense filtre d'IP ni prefix): els missatges van a aquella i el filtre d'aquesta no s'aplica mai.
 */
export function shadowedBy(sources, i) {
  const s = sources[i];
  if (!s || !s.enabled) return null;
  const sp = Number(s.port) > 0 ? Number(s.port) : 0;
  for (let j = 0; j < i; j++) {
    const o = sources[j];
    if (!o || !o.enabled) continue;
    if (String(o.ipFilter || '').trim() || String(o.prefix || '').trim()) continue;
    const op = Number(o.port) > 0 ? Number(o.port) : 0;
    if (op === 0 || (sp !== 0 && op === sp)) return o;
  }
  return null;
}
