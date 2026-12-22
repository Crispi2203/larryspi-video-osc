// Exportación del registro OSC: JSON (proyecto), CSV, Excel con imágenes, SRT, WebVTT y ASS (marcas con color para FFmpeg),
// y el informe de notas de dirección (por orden y por departamento)
import { fmtTC, fmtTime, formatArgs, eventText, safeFileName, fmtDate } from './util.js';
import { buildXlsx } from './xlsx.js';
import { t } from './i18n.js';
import { tcAt, fmtFrames, rateLabel } from './tcmath.js';
import { tagName, NO_TAG } from './store.js';
import { isNote, noteText, noteTags, noteShown, tagMap } from './notes.js';

/** Timecode extern d'un instant de la presa, en text (o '' si no n'hi havia) */
export function extTcText(take, sec) {
  const track = take && take.tc && take.tc.track;
  const tc = tcAt(track, sec);
  return tc ? fmtFrames(tc.frames, tc.rate) : '';
}

/** Etiqueta del timecode extern d'una presa: «LTC 25», «ART-NET 30»… */
export function extTcTag(take, sec = 0) {
  const tc = tcAt(take && take.tc && take.tc.track, sec);
  const src = take && take.tc && take.tc.source === 'ltc' ? 'LTC' : 'ART-NET';
  return tc ? `${src} ${rateLabel(tc.rate)}` : src;
}

const srtTime = (s) => {
  const ms = Math.max(0, Math.round(s * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const sec = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return { h, m, sec, r, srt: `${p(h)}:${p(m)}:${p(sec)},${p(r, 3)}`, vtt: `${p(h)}:${p(m)}:${p(sec)}.${p(r, 3)}`, ass: `${h}:${p(m)}:${p(sec)}.${p(Math.floor(r / 10))}` };
};

function sourceMap(sources) {
  return new Map((sources || []).map((s) => [s.id, s]));
}

/** hide(ev): notes que no surten al render (amagades o d'etiquetes desmarcades) */
function visibleEvents(events, sources, exclude = new Set(), hide = null) {
  const map = sourceMap(sources);
  return events
    .filter((e) => e.sourceId && map.has(e.sourceId) && map.get(e.sourceId).enabled !== false && !exclude.has(e.sourceId) && !e.hidden)
    .filter((e) => !(hide && hide(e)))
    .sort((a, b) => a.t - b.t);
}

/** Text d'una marca als subtítols: textOf(ev) per a les notes (etiquetes + text), si no el de l'ordre */
const markText = (e, s, textOf) => (textOf && textOf(e, s)) || eventText(e, s.format);

export function toProjectJSON(take, sources, tags = take.tags || []) {
  return JSON.stringify({
    app: 'LarrysPiVideoOSC',
    format: 1,
    exportedAt: new Date().toISOString(),
    take: {
      id: take.id, name: take.name, project: take.project, createdAt: take.createdAt,
      startedAtWall: take.startedAtWall, duration: take.duration, width: take.width, height: take.height,
      fps: take.fps, mimeType: take.mimeType, segments: take.segments, tc: take.tc || null,
    },
    sources,
    tags,
    events: take.events,
  }, null, 2);
}

export function toCSV(take, sources, tags = take.tags || []) {
  const map = sourceMap(sources);
  const tmap = tagMap(tags);
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [t('csv.header').split(';')];
  take.events.slice().sort((a, b) => a.t - b.t).forEach((e, i) => {
    rows.push([
      i + 1, e.t.toFixed(3), fmtTC(e.t, take.fps || 30), extTcText(take, e.t), (map.get(e.sourceId) || {}).name || t('rev.unassigned'),
      e.address, formatArgs(e.args), e.from || '', e.port || '',
      e.wall ? new Date(e.wall).toISOString() : '', e.edited ? t('csv.yes') : '', e.note || '',
      isNote(e) ? noteTags(e, tmap).map(tagName).join(', ') : '',
    ]);
  });
  return '﻿' + rows.map((r) => r.map(q).join(';')).join('\r\n');
}

/** Hora local llegible per a l'Excel: «2026-12-22 13:47:05.123» */
function localStamp(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** Columnes d'un full: títols de la capçalera traduïda + amplada i tipus de cada una */
function sheetColumns(header, spec) {
  return t(header).split(';').map((title, i) => ({ title, width: spec[i][0], kind: spec[i][1] }));
}

/** images: Map(id de l'ordre → { bytes, w, h }): la miniatura del fotograma de cada fila */
function rowImages(list, images) {
  const out = new Map();
  list.forEach((e, i) => { const im = images && images.get(e.id); if (im) out.set(i, { ...im, descr: fmtTime(e.t, 3) }); });
  return out;
}

/** Taula completa en Excel (.xlsx), amb la miniatura del fotograma de cada ordre a la columna «Imatge» */
export function toXLSX(take, sources, tags = take.tags || [], images = new Map()) {
  const map = sourceMap(sources);
  const tmap = tagMap(tags);
  const list = take.events.slice().sort((a, b) => a.t - b.t);
  const rows = list.map((e, i) => [
    i + 1, e.t, fmtTC(e.t, take.fps || 30), extTcText(take, e.t), '', (map.get(e.sourceId) || {}).name || t('rev.unassigned'),
    e.address, formatArgs(e.args), e.from || '', e.port || '', localStamp(e.wall), e.edited ? t('csv.yes') : '', e.note || '',
    isNote(e) ? noteTags(e, tmap).map(tagName).join(', ') : '',
  ]);
  const spec = [[6, 'int'], [11, 'sec'], [14, 'text'], [14, 'text'], [25, 'image'], [16, 'text'], [22, 'text'], [30, 'text'],
    [16, 'text'], [8, 'int'], [23, 'text'], [9, 'text'], [26, 'text'], [20, 'text']];
  return buildXlsx({ sheet: t('xlsx.sheet'), title: take.name, columns: sheetColumns('xlsx.header', spec), rows, images: rowImages(list, images) });
}

/** Notes en Excel (.xlsx): una fila per nota amb la miniatura del seu fotograma */
export function toNotesXLSX(take, tags = take.tags || [], excludeTags = new Set(), images = new Map()) {
  const tmap = tagMap(tags);
  const list = notesOf(take);
  const rows = list.map((e, i) => [
    i + 1, e.t, fmtTC(e.t, take.fps || 30), extTcText(take, e.t), '',
    noteTags(e, tmap).map(tagName).join(', '), noteText(e), noteShown(e, excludeTags) ? t('csv.yes') : t('csv.no'), e.by || '',
  ]);
  const spec = [[6, 'int'], [11, 'sec'], [14, 'text'], [14, 'text'], [25, 'image'], [20, 'text'], [48, 'text'], [11, 'text'], [16, 'text']];
  return buildXlsx({ sheet: t('xlsx.notesSheet'), title: take.name, columns: sheetColumns('notesxlsx.header', spec), rows, images: rowImages(list, images) });
}

function cueEnd(list, i, dur, placeOf = null) {
  // La marca dura lo configurado, o hasta la siguiente de la misma fuente (y del mismo sitio, si se indica) si llega antes
  const e = list[i];
  const next = list.slice(i + 1).find((x) => x.sourceId === e.sourceId && (!placeOf || placeOf(x) === placeOf(e)));
  const end = e.t + dur;
  return next && next.t < end ? Math.max(e.t + 0.04, next.t) : end;
}

export function toSRT(take, sources, exclude, { hide = null, textOf = null } = {}) {
  const map = sourceMap(sources);
  const list = visibleEvents(take.events, sources, exclude, hide);
  return list.map((e, i) => {
    const s = map.get(e.sourceId);
    const a = srtTime(e.t).srt;
    const b = srtTime(cueEnd(list, i, Number(s.duration) || 4)).srt;
    return `${i + 1}\r\n${a} --> ${b}\r\n[${s.name}] ${markText(e, s, textOf)}\r\n`;
  }).join('\r\n');
}

const VTT_POS = {
  'top-left': 'line:5% position:3% align:start', 'top-center': 'line:5% align:center', 'top-right': 'line:5% position:97% align:end',
  'middle-left': 'line:45% position:3% align:start', 'middle-right': 'line:45% position:97% align:end',
  'bottom-left': 'line:85% position:3% align:start', 'bottom-center': 'line:85% align:center', 'bottom-right': 'line:85% position:97% align:end',
};

export function toVTT(take, sources, exclude, { hide = null, textOf = null } = {}) {
  const map = sourceMap(sources);
  const list = visibleEvents(take.events, sources, exclude, hide);
  const cues = list.map((e, i) => {
    const s = map.get(e.sourceId);
    const a = srtTime(e.t).vtt;
    const b = srtTime(cueEnd(list, i, Number(s.duration) || 4)).vtt;
    const text = `[${s.name}] ${markText(e, s, textOf)}`.replace(/</g, '&lt;');
    return `${a} --> ${b} ${VTT_POS[s.position] || ''}\n${text}\n`;
  });
  return `WEBVTT\n\n${cues.join('\n')}`;
}

/* ---- ASS: cada fuente es un estilo con su color y posición ---- */
const ASS_ALIGN = { 'bottom-left': 1, 'bottom-center': 2, 'bottom-right': 3, 'middle-left': 4, 'middle-right': 6, 'top-left': 7, 'top-center': 8, 'top-right': 9 };

function assColor(hex, alpha = 0) {
  const h = String(hex || '#ffffff').replace('#', '').padEnd(6, '0');
  const r = h.slice(0, 2), g = h.slice(2, 4), b = h.slice(4, 6);
  const a = Math.round(alpha * 255).toString(16).padStart(2, '0');
  return `&H${a}${b}${g}${r}`.toUpperCase();
}

const assText = (s) => String(s).replace(/\\/g, '/').replace(/[{}]/g, (c) => (c === '{' ? '(' : ')')).replace(/\r?\n/g, ' ');

export function toASS(take, sources, { exclude = new Set(), width, height, overlay = {}, timecode = false, fps = 30, hide = null, textOf = null, positionOf = null } = {}) {
  const W = width || take.width || 1920;
  const H = height || take.height || 1080;
  const unit = Math.round(Math.min(W, H) * 0.04 * (Number(overlay.scale) || 1));
  const margin = Math.round(Math.min(W, H) * ((Number(overlay.margin) || 3) / 100));
  const map = sourceMap(sources);
  const list = visibleEvents(take.events, sources, exclude, hide);
  // Marges laterals: les marques dels costats ocupen com a molt la meitat de la imatge i el text llarg salta de línia
  const sideMargins = (pos) => {
    const far = Math.round(W * 0.53);
    if (String(pos).endsWith('left')) return [margin, far];
    if (String(pos).endsWith('right')) return [far, margin];
    return [Math.max(margin, Math.round(W * 0.05)), Math.max(margin, Math.round(W * 0.05))];
  };
  const styles = sources.filter((s) => !exclude.has(s.id)).map((s) => {
    const fs = Math.round(unit * 0.85 * (Number(s.size) || 1));
    const back = assColor(s.color, 1 - (Number(s.opacity) || 0.9));
    const [ml, mr] = sideMargins(s.position);
    return `Style: ${assText(s.name).replace(/,/g, ' ')}_${s.id.slice(0, 4)},Arial Narrow,${fs},${assColor(s.textColor || '#000000')},&H000000FF,${back},${back},1,0,0,0,100,100,0,0,3,${Math.round(fs * 0.25)},0,${ASS_ALIGN[s.position] || 7},${ml},${mr},${margin},1`;
  });
  styles.push(`Style: TC,Courier New,${Math.round(unit)},&H00E4EFF4,&H000000FF,&H59140C08,&H59140C08,1,0,0,0,100,100,0,0,3,${Math.round(unit * 0.25)},0,${ASS_ALIGN[overlay.tcPosition] || 3},${margin},${margin},${margin},1`);
  styles.push(`Style: TCX,Courier New,${Math.round(unit * 1.05)},&H00E4EFF4,&H000000FF,&H40140C08,&H40140C08,1,0,0,0,100,100,0,0,3,${Math.round(unit * 0.25)},0,${ASS_ALIGN[overlay.extTcPosition] || 2},${margin},${margin},${margin},1`);
  // Lloc de cada marca: el de la font, o el propi de l'etiqueta de la nota
  const placeOf = (e) => (positionOf && positionOf(e)) || (map.get(e.sourceId) || {}).position;
  const lines = list.map((e, i) => {
    const s = map.get(e.sourceId);
    const st = `${assText(s.name).replace(/,/g, ' ')}_${s.id.slice(0, 4)}`;
    const a = srtTime(e.t).ass;
    const b = srtTime(cueEnd(list, i, Number(s.duration) || 4, placeOf)).ass;
    // Una nota amb el lloc propi de la seva etiqueta: alineació i marges només per a aquesta línia
    const own = positionOf && positionOf(e);
    if (own && own !== s.position && ASS_ALIGN[own]) {
      const [ml, mr] = sideMargins(own);
      return `Dialogue: 0,${a},${b},${st},,${ml},${mr},${margin},,{\\an${ASS_ALIGN[own]}}${assText(s.name)}  ${assText(markText(e, s, textOf))}`;
    }
    return `Dialogue: 0,${a},${b},${st},,0,0,0,,${assText(s.name)}  ${assText(markText(e, s, textOf))}`;
  });
  const track = take.tc && take.tc.track;
  if (overlay.extTc && Array.isArray(track) && track.length) {
    // Timecode extern: un text per fotograma (es fusionen els iguals)
    const dur = take.duration || 0;
    const step = 1 / (Number(fps) || 30);
    let cur = null;
    let from = 0;
    const flush = (to) => { if (cur) lines.push(`Dialogue: 2,${srtTime(from).ass},${srtTime(to).ass},TCX,,0,0,0,,${cur}`); };
    for (let x = 0; x < dur; x += step) {
      const txt = extTcText(take, x);
      const tag = txt ? `${extTcTag(take, x)}  ${txt}` : null;
      if (tag !== cur) { flush(x); cur = tag; from = x; }
    }
    flush(dur);
  }
  if (timecode) {
    const dur = take.duration || 0;
    for (let sec = 0; sec < dur; sec++) {
      for (let f = 0; f < fps; f += Math.max(1, Math.round(fps / 10))) {
        const t = sec + f / fps;
        if (t >= dur) break;
        const step = Math.max(1, Math.round(fps / 10)) / fps;
        lines.push(`Dialogue: 1,${srtTime(t).ass},${srtTime(Math.min(dur, t + step)).ass},TC,,0,0,0,,${fmtTC(t, fps)}`);
      }
    }
  }
  return `[Script Info]
${t('ass.comment')}
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${styles.join('\n')}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join('\n')}
`;
}

/* ---- Notes de direcció ---- */
export function notesOf(take) {
  return (take.events || []).filter(isNote).slice().sort((a, b) => a.t - b.t);
}

/** Taula només amb les notes: una fila per nota */
export function toNotesCSV(take, tags = take.tags || [], excludeTags = new Set()) {
  const tmap = tagMap(tags);
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [t('notescsv.header').split(';')];
  notesOf(take).forEach((e, i) => {
    rows.push([
      i + 1, e.t.toFixed(3), fmtTC(e.t, take.fps || 30), extTcText(take, e.t),
      noteTags(e, tmap).map(tagName).join(', '), noteText(e), noteShown(e, excludeTags) ? t('csv.yes') : t('csv.no'), e.by || '',
    ]);
  });
  return '\ufeff' + rows.map((r) => r.map(q).join(';')).join('\r\n');
}

/**
 * Informe en text per enviar als departaments: primer totes per ordre i després agrupades per etiqueta
 * (una nota amb dues etiquetes surt a tots dos departaments).
 */
export function toNotesTXT(take, tags = take.tags || []) {
  const tmap = tagMap(tags);
  const notes = notesOf(take);
  const when = (e) => {
    const ext = extTcText(take, e.t);
    return ext ? `${fmtTime(e.t, 1)}  TC ${ext}` : fmtTime(e.t, 1);
  };
  const line = (e, skip = null) => {
    const names = noteTags(e, tmap).filter((g) => g.id !== skip).map(tagName);
    const text = (noteText(e) || t('notes.empty')) + (e.by ? `  — ${e.by}` : '');
    if (skip !== null) return `  ${when(e)}   ${text}${names.length ? `   (+ ${names.join(', ')})` : ''}`;
    return `  ${when(e)}   ${names.length ? `[${names.join(' · ')}] ` : ''}${text}`;
  };
  const head = [
    t('notesrep.title', { name: take.name || '', project: take.project || '' }),
    t('notesrep.meta', { date: take.createdAt ? fmtDate(take.createdAt) : '', dur: fmtTime(take.duration || 0, 0), n: notes.length }),
  ];
  const out = [...head, ''];
  if (!notes.length) { out.push(t('notesrep.none')); return out.join('\r\n') + '\r\n'; }
  out.push(t('notesrep.byTime'), ...notes.map((e) => line(e)), '');
  out.push(t('notesrep.byTag'));
  const groups = [];
  for (const g of tags) {
    const list = notes.filter((e) => (e.tags || []).includes(g.id));
    if (list.length) groups.push([tagName(g), list, g.id]);
  }
  const untagged = notes.filter((e) => !noteTags(e, tmap).length);
  if (untagged.length) groups.push([t('notes.noTag'), untagged, NO_TAG]);
  for (const [name, list, id] of groups) {
    out.push('', `== ${name} (${list.length}) ==`, ...list.map((e) => line(e, id)));
  }
  return out.join('\r\n') + '\r\n';
}

export function ffmpegCommand(videoName, assName, outName, { crf = 20, audioKbps = 160 } = {}) {
  return `ffmpeg -i "${videoName}" -vf "ass=${assName}" -c:v libx264 -preset veryfast -crf ${crf} -pix_fmt yuv420p -c:a aac -b:a ${audioKbps}k -movflags +faststart "${outName}"`;
}

export function baseName(take) {
  return safeFileName(take.name || take.project || 'video');
}
