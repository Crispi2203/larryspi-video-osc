// Filtres per font (què es desa i què no) i lectura dels missatges de retorn de la grandMA3.
//
// Amb «Send» activat a In & Out › OSC, la MA3 envia el retorn de les seqüències a /13.13.1.6.<seqüència>
// i el dels masters a /13.12.<x>.<y> (amb el prefix de la línia OSC al davant, si n'hi ha: /gma3/13.13.1.6.1):
//   sis  <funció de tecla>, 1 premuda | 0 deixada anar, "<Seqüència> <Cue> <Nom de la cue>"   («Off» no porta el tercer)
//   sif  <funció de fader>, 1 pantalla/ordre | 3 fader físic, 0…100 (%)
//   sii  <funció de fader>, 0 roda física | 1 roda de pantalla/ordre, −100…100 (%)
// Font: grandMA3 User Manual › OSC › Advanced Examples (Object Playback Feedback).
import { t, locale } from './i18n.js';

const MA_SEQ = /^(?:\/[^/]+)?\/13\.13\.1\.6\.(\d+)$/;
const MA_MASTER = /^(?:\/[^/]+)?\/13\.12\.(\d+)\.(\d+)$/;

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
  return { seqs: '', keys: true, releases: false, faders: false, masters: false, other: true, include: '', exclude: '' };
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
  let m = a.match(MA_SEQ);
  let master = null;
  if (!m) {
    m = a.match(MA_MASTER);
    if (!m) return null;
    master = `${m[1]}.${m[2]}`;
  }
  const list = args || [];
  const out = { seq: master ? null : Number(m[1]), master, kind: 'other', func: '', pressed: false, info: '', value: null };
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
  const label = ma.master ? t('ma.master', { n: ma.master }) : t('ma.seq', { n: ma.seq });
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

/** Amb * o ?: patró complet (* = qualsevol cosa). Sense: l'adreça comença així. */
export function matchPattern(address, pattern) {
  const a = String(address || '');
  const p = String(pattern || '').trim();
  if (!p) return false;
  if (!/[*?]/.test(p)) return a.startsWith(p);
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

/** Es desa aquest missatge d'aquesta font? Les proves de l'app (/larryspi/…) sempre passen. */
export function passesFilter(msg, src) {
  if (!src) return true;
  const addr = String(msg.address || '');
  if (addr.startsWith('/larryspi/')) return true;
  const f = { ...defaultFilter(), ...(src.filter || {}) };
  if (patternList(f.exclude).some((p) => matchPattern(addr, p))) return false;
  const inc = patternList(f.include);
  const listed = !inc.length || inc.some((p) => matchPattern(addr, p));
  if (src.kind !== 'ma3') return listed;
  const ma = parseMa3(addr, msg.args);
  // A la MA3, la llista d'adreces només afecta els «altres missatges» (p. ex. /cmd)
  if (!ma) return f.other !== false && listed;
  if (ma.master) return Boolean(f.masters);
  const ranges = parseSeqs(f.seqs);
  if (ranges && !ranges.some(([a, b]) => ma.seq >= a && ma.seq <= b)) return false;
  if (ma.kind === 'key') return ma.pressed ? f.keys !== false : Boolean(f.releases);
  if (ma.kind === 'fader' || ma.kind === 'rotary') return Boolean(f.faders);
  return f.keys !== false;
}
