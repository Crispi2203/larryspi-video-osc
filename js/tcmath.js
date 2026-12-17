// Càlculs de timecode SMPTE (sense res del navegador, per poder-ho provar amb Node).
// Un timecode es guarda com a número de fotograma des de 00:00:00:00 + la clau de velocitat.

export const RATES = {
  24: { key: '24', fps: 24, nominal: 24, df: false, artnet: 0 },
  25: { key: '25', fps: 25, nominal: 25, df: false, artnet: 1 },
  29.97: { key: '29.97', fps: 30000 / 1001, nominal: 30, df: true, artnet: 2 },
  30: { key: '30', fps: 30, nominal: 30, df: false, artnet: 3 },
};

/** Tipus d'Art-Net (0 Film, 1 EBU, 2 DF, 3 SMPTE) → clau */
export const ARTNET_RATES = ['24', '25', '29.97', '30'];

/** 25, '25', 29.97, 'df'… → '24' | '25' | '29.97' | '30' | null */
export function rateKey(x) {
  if (x === null || x === undefined || x === '' || x === 'auto') return null;
  const s = String(x).toLowerCase();
  if (s === 'df' || s.startsWith('29.97') || s.startsWith('29,97')) return '29.97';
  const n = Math.round(Number(s));
  return n === 24 || n === 25 || n === 30 ? String(n) : null;
}

export function rateInfo(key) { return RATES[key] || null; }

/** Text curt de la velocitat: 24, 25, 29.97 DF, 30 */
export function rateLabel(key) { return key === '29.97' ? '29.97 DF' : String(key || ''); }

export function framesPerDay(key) {
  const R = RATES[key];
  if (!R) return 0;
  return R.df ? 2589408 : R.nominal * 86400;
}

/** HH, MM, SS, FF → número de fotograma */
export function tcToFrames(h, m, s, f, key) {
  const R = RATES[key];
  if (!R) return NaN;
  let n = ((h * 60 + m) * 60 + s) * R.nominal + f;
  if (R.df) {
    const mins = h * 60 + m;
    n -= 2 * (mins - Math.floor(mins / 10));
  }
  return n;
}

/** Número de fotograma → { h, m, s, f } (amb drop frame si cal) */
export function framesToTc(frames, key) {
  const R = RATES[key];
  if (!R) return null;
  const day = framesPerDay(key);
  let n = ((Math.floor(frames) % day) + day) % day;
  if (R.df) {
    const d = Math.floor(n / 17982);
    const m = n % 17982;
    n += 18 * d + (m > 2 ? 2 * Math.floor((m - 2) / 1798) : 0);
  }
  const nom = R.nominal;
  return {
    h: Math.floor(n / (nom * 3600)) % 24,
    m: Math.floor(n / (nom * 60)) % 60,
    s: Math.floor(n / nom) % 60,
    f: n % nom,
  };
}

const p2 = (n) => String(n).padStart(2, '0');

export function fmtParts({ h, m, s, f }, df = false) {
  return `${p2(h)}:${p2(m)}:${p2(s)}${df ? ';' : ':'}${p2(f)}`;
}

/** Número de fotograma → «HH:MM:SS:FF» (amb «;» abans dels fotogrames si és drop frame) */
export function fmtFrames(frames, key) {
  const tc = framesToTc(frames, key);
  return tc ? fmtParts(tc, RATES[key].df) : '--:--:--:--';
}

/** «01:02:03:04», «01:02:03;04», «1.2.3.4» o «01020304» → número de fotograma (NaN si no és vàlid) */
export function parseTc(str, key) {
  const R = RATES[key];
  if (!R) return NaN;
  let s = String(str || '').trim();
  if (/^\d{8}$/.test(s)) s = `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}:${s.slice(6)}`;
  const parts = s.split(/[:;.,\s]+/).filter(Boolean).map(Number);
  if (parts.length < 2 || parts.length > 4 || parts.some((x) => !Number.isInteger(x) || x < 0)) return NaN;
  while (parts.length < 4) parts.unshift(0);
  const [h, m, sec, f] = parts;
  if (h > 23 || m > 59 || sec > 59 || f >= R.nominal) return NaN;
  if (R.df && f < 2 && sec === 0 && m % 10 !== 0) return NaN; // fotogrames que no existeixen en drop frame
  return tcToFrames(h, m, sec, f, key);
}

/* ------------------------------ Pista de timecode d'una presa ------------------------------ */
// track = [[t (s de vídeo), fotograma | null, clau], ...] ordenada per t.
// Cada punt diu quin fotograma hi havia en aquell instant; entre punts el timecode avança sol.
// Un punt amb fotograma null vol dir que a partir d'aquí no hi havia timecode.

const MAX_FREE = 3; // segons que es compten després del darrer punt

function lastIndexAtOrBefore(track, t) {
  let lo = 0;
  let hi = track.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (track[mid][0] <= t + 1e-6) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Timecode en el segon t del vídeo → { frames, rate } o null */
export function tcAt(track, t) {
  if (!Array.isArray(track) || !track.length || !Number.isFinite(t)) return null;
  const i = lastIndexAtOrBefore(track, t);
  if (i < 0) return null;
  const [t0, f0, key] = track[i];
  const R = RATES[key];
  if (f0 === null || f0 === undefined || !R) return null;
  const dt = t - t0;
  if (i === track.length - 1 && dt > MAX_FREE) return null;
  const day = framesPerDay(key);
  return { frames: (f0 + Math.floor(dt * R.fps + 1e-6)) % day, rate: key };
}

/** Instants del vídeo (s) on el timecode valia `frames` (pot passar més d'un cop si es repeteix un tros) */
export function findTc(track, frames, key = null) {
  const out = [];
  if (!Array.isArray(track) || !Number.isFinite(frames)) return out;
  for (let i = 0; i < track.length; i++) {
    const [t0, f0, k] = track[i];
    const R = RATES[k];
    if (f0 === null || f0 === undefined || !R || (key && k !== key)) continue;
    const end = i + 1 < track.length ? track[i + 1][0] : t0 + MAX_FREE;
    const n = Math.max(1, Math.floor((end - t0) * R.fps + 1e-6));
    if (frames >= f0 && frames < f0 + n) out.push(t0 + (frames - f0) / R.fps);
  }
  return out;
}

/** Primer i darrer timecode d'una pista (per mostrar-ho a la fitxa de la presa) */
export function trackRange(track, duration) {
  if (!Array.isArray(track) || !track.length) return null;
  const first = track.find((p) => p[1] !== null && p[1] !== undefined);
  if (!first) return null;
  let lastT = first[0];
  for (let i = track.length - 1; i >= 0; i--) {
    if (track[i][1] !== null && track[i][1] !== undefined) { lastT = Math.min(Number.isFinite(duration) ? duration : Infinity, i + 1 < track.length ? track[i + 1][0] : track[i][0] + MAX_FREE); break; }
  }
  const a = tcAt(track, first[0]);
  const b = tcAt(track, Math.max(first[0], lastT - 0.001));
  return a && b ? { from: a, to: b, rate: first[2] } : null;
}
