// Exportación del registro OSC: JSON (proyecto), CSV, SRT, WebVTT y ASS (marcas con color para FFmpeg)
import { fmtTC, formatArgs, eventText, safeFileName } from './util.js';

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

function visibleEvents(events, sources, exclude = new Set()) {
  const map = sourceMap(sources);
  return events
    .filter((e) => e.sourceId && map.has(e.sourceId) && map.get(e.sourceId).enabled !== false && !exclude.has(e.sourceId) && !e.hidden)
    .sort((a, b) => a.t - b.t);
}

export function toProjectJSON(take, sources) {
  return JSON.stringify({
    app: 'LarrysPiVideoOSC',
    format: 1,
    exportedAt: new Date().toISOString(),
    take: {
      id: take.id, name: take.name, project: take.project, createdAt: take.createdAt,
      startedAtWall: take.startedAtWall, duration: take.duration, width: take.width, height: take.height,
      fps: take.fps, mimeType: take.mimeType, segments: take.segments,
    },
    sources,
    events: take.events,
  }, null, 2);
}

export function toCSV(take, sources) {
  const map = sourceMap(sources);
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['n', 'tiempo_s', 'timecode', 'fuente', 'direccion', 'argumentos', 'emisor', 'puerto', 'recibido', 'editado', 'nota']];
  take.events.slice().sort((a, b) => a.t - b.t).forEach((e, i) => {
    rows.push([
      i + 1, e.t.toFixed(3), fmtTC(e.t, take.fps || 30), (map.get(e.sourceId) || {}).name || 'Sin asignar',
      e.address, formatArgs(e.args), e.from || '', e.port || '',
      e.wall ? new Date(e.wall).toISOString() : '', e.edited ? 'sí' : '', e.note || '',
    ]);
  });
  return '﻿' + rows.map((r) => r.map(q).join(';')).join('\r\n');
}

function cueEnd(list, i, dur) {
  // La marca dura lo configurado, o hasta la siguiente de la misma fuente si llega antes
  const e = list[i];
  const next = list.slice(i + 1).find((x) => x.sourceId === e.sourceId);
  const end = e.t + dur;
  return next && next.t < end ? Math.max(e.t + 0.04, next.t) : end;
}

export function toSRT(take, sources, exclude) {
  const map = sourceMap(sources);
  const list = visibleEvents(take.events, sources, exclude);
  return list.map((e, i) => {
    const s = map.get(e.sourceId);
    const a = srtTime(e.t).srt;
    const b = srtTime(cueEnd(list, i, Number(s.duration) || 4)).srt;
    return `${i + 1}\r\n${a} --> ${b}\r\n[${s.name}] ${eventText(e, s.format)}\r\n`;
  }).join('\r\n');
}

const VTT_POS = {
  'top-left': 'line:5% position:3% align:start', 'top-center': 'line:5% align:center', 'top-right': 'line:5% position:97% align:end',
  'middle-left': 'line:45% position:3% align:start', 'middle-right': 'line:45% position:97% align:end',
  'bottom-left': 'line:85% position:3% align:start', 'bottom-center': 'line:85% align:center', 'bottom-right': 'line:85% position:97% align:end',
};

export function toVTT(take, sources, exclude) {
  const map = sourceMap(sources);
  const list = visibleEvents(take.events, sources, exclude);
  const cues = list.map((e, i) => {
    const s = map.get(e.sourceId);
    const a = srtTime(e.t).vtt;
    const b = srtTime(cueEnd(list, i, Number(s.duration) || 4)).vtt;
    const text = `[${s.name}] ${eventText(e, s.format)}`.replace(/</g, '&lt;');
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

export function toASS(take, sources, { exclude = new Set(), width, height, overlay = {}, timecode = false, fps = 30 } = {}) {
  const W = width || take.width || 1920;
  const H = height || take.height || 1080;
  const unit = Math.round(Math.min(W, H) * 0.04 * (Number(overlay.scale) || 1));
  const margin = Math.round(Math.min(W, H) * ((Number(overlay.margin) || 3) / 100));
  const map = sourceMap(sources);
  const list = visibleEvents(take.events, sources, exclude);
  const styles = sources.filter((s) => !exclude.has(s.id)).map((s) => {
    const fs = Math.round(unit * 0.85 * (Number(s.size) || 1));
    const back = assColor(s.color, 1 - (Number(s.opacity) || 0.9));
    return `Style: ${assText(s.name).replace(/,/g, ' ')}_${s.id.slice(0, 4)},Arial,${fs},${assColor(s.textColor || '#000000')},&H000000FF,${back},${back},1,0,0,0,100,100,0,0,3,${Math.round(fs * 0.25)},0,${ASS_ALIGN[s.position] || 7},${margin},${margin},${margin},1`;
  });
  styles.push(`Style: TC,Courier New,${Math.round(unit)},&H00E4EFF4,&H000000FF,&H59140C08,&H59140C08,1,0,0,0,100,100,0,0,3,${Math.round(unit * 0.25)},0,${ASS_ALIGN[overlay.tcPosition] || 3},${margin},${margin},${margin},1`);
  const lines = list.map((e, i) => {
    const s = map.get(e.sourceId);
    const st = `${assText(s.name).replace(/,/g, ' ')}_${s.id.slice(0, 4)}`;
    const a = srtTime(e.t).ass;
    const b = srtTime(cueEnd(list, i, Number(s.duration) || 4)).ass;
    return `Dialogue: 0,${a},${b},${st},,0,0,0,,${assText(s.name)}  ${assText(eventText(e, s.format))}`;
  });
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
; LarrysPiVideoOSC: marcas OSC para quemar con FFmpeg
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${styles.join('\n')}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join('\n')}
`;
}

export function ffmpegCommand(videoName, assName, outName, { crf = 20, audioKbps = 160 } = {}) {
  return `ffmpeg -i "${videoName}" -vf "ass=${assName}" -c:v libx264 -preset veryfast -crf ${crf} -pix_fmt yuv420p -c:a aac -b:a ${audioKbps}k -movflags +faststart "${outName}"`;
}

export function baseName(take) {
  return safeFileName(take.name || take.project || 'toma');
}
