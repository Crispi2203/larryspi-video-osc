// Dibujo de las marcas de agua (en directo, en la revisión y en el render final)
import { fmtTC, fmtClock, eventText, hexToRgba, clamp } from './util.js';

const LABEL_FONT = '"DIN Alternate","Bahnschrift","Roboto Condensed","Arial Narrow",system-ui,sans-serif';
// Lletra estreta per al text de les ordres: hi cap més text per línia (Android: sans-serif-condensed)
const TEXT_FONT = '"Roboto Condensed","sans-serif-condensed","Bahnschrift SemiCondensed","Bahnschrift","DIN Alternate","Arial Narrow","Liberation Sans Narrow",system-ui,sans-serif';
const MONO_FONT = 'ui-monospace,"SF Mono",Menlo,Consolas,"Roboto Mono","Liberation Mono",monospace';
const INK = '#F4EFE4';
const PANEL = '12,12,12';
const TC_YELLOW = '#FFC400';

/** Índice de órdenes por fuente, ordenadas por tiempo (`at`, en segundos). */
export class OverlayModel {
  constructor() {
    this.bySource = new Map();
  }

  setEvents(events, timeOf = (e) => e.t) {
    this.bySource.clear();
    for (const ev of events) {
      if (!ev.sourceId || ev.hidden) continue;
      const item = { at: timeOf(ev), ev };
      if (!Number.isFinite(item.at)) continue;
      if (!this.bySource.has(ev.sourceId)) this.bySource.set(ev.sourceId, []);
      this.bySource.get(ev.sourceId).push(item);
    }
    for (const list of this.bySource.values()) list.sort((a, b) => a.at - b.at);
  }

  add(ev, at) {
    if (!ev.sourceId) return;
    if (!this.bySource.has(ev.sourceId)) this.bySource.set(ev.sourceId, []);
    const list = this.bySource.get(ev.sourceId);
    const item = { at, ev };
    let i = list.length;
    while (i > 0 && list[i - 1].at > at) i--;
    list.splice(i, 0, item);
    if (list.length > 400) list.splice(0, list.length - 400);
  }

  clear() { this.bySource.clear(); }
}

function upperBound(list, time) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].at <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Tall d'una sola línia amb «…» (només per a l'etiqueta de la font). */
function fit(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + '…').width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + '…';
}

/** Parteix una paraula més llarga que la línia: millor després de «/», «.», «_» o «-». */
function breakWord(ctx, word, maxW) {
  const parts = [];
  let rest = word;
  while (rest && ctx.measureText(rest).width > maxW) {
    let lo = 1;
    let hi = rest.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(rest.slice(0, mid)).width <= maxW) lo = mid;
      else hi = mid - 1;
    }
    let cut = Math.max(1, lo);
    const soft = Math.max(rest.lastIndexOf('/', cut - 1), rest.lastIndexOf('.', cut - 1), rest.lastIndexOf('_', cut - 1), rest.lastIndexOf('-', cut - 1));
    if (soft > cut * 0.5) cut = soft + (rest[soft] === '/' ? 0 : 1);
    if (cut <= 0) cut = Math.max(1, lo);
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Text → línies que caben a maxW. No es perd mai cap caràcter. */
export function wrapText(ctx, text, maxW) {
  const out = [];
  for (const para of String(text ?? '').split(/\r?\n/)) {
    const words = para.split(/ +/).filter((w, i, a) => w || a.length === 1);
    let line = '';
    for (const word of words) {
      const cand = line ? `${line} ${word}` : word;
      if (ctx.measureText(cand).width <= maxW) { line = cand; continue; }
      if (line) out.push(line);
      if (ctx.measureText(word).width <= maxW) { line = word; continue; }
      const parts = breakWord(ctx, word, maxW);
      line = parts.pop();
      out.push(...parts);
    }
    out.push(line);
  }
  return out.length ? out : [''];
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else {
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
}

function maxWidthFor(position, W) {
  return position.endsWith('center') ? W * 0.9 : W * 0.47;
}

/** Alçada màxima d'un bloc: dalt i baix poden conviure; al centre, menys. */
function maxHeightFor(position, H, margin) {
  return (position.startsWith('middle') ? H * 0.46 : H * 0.5) - margin;
}

/** Bloc d'una font: etiqueta tipus cinta + les darreres ordres, cadascuna sencera en les línies que calguin */
function sourceBlock(ctx, src, items, o, unit, W, H, margin) {
  const ov = o.overlay || {};
  const fontFamily = ov.font === 'mono' ? MONO_FONT : TEXT_FONT;
  const position = src.position || 'top-left';
  const baseSize = clamp(Number(src.size) || 1, 0.4, 3);
  const maxW = maxWidthFor(position, W);
  const maxH = maxHeightFor(position, H, margin);
  const newest = items[items.length - 1];
  const age = o.time - newest.at;
  const dur = Math.max(0.3, Number(src.duration) || 4);
  const alpha = clamp((dur - age) / 0.4, 0, 1) * clamp(Number(src.opacity) || 0.9, 0.1, 1);
  const label = String(src.name || 'OSC');
  // o.textOf / o.colorOf: les notes porten les etiquetes al text i una barra del color de la primera etiqueta
  const texts = items.map((it) => (o.textOf && o.textOf(it.ev, src)) || eventText(it.ev, src.format));
  const bars = items.map((it) => (o.colorOf ? o.colorOf(it.ev, src) : null));

  // Primer es redueixen les ordres antigues; si la més nova encara no hi cap, es fa la lletra més petita
  let layout = null;
  for (let k = 1; k >= 0.499; k -= 0.1) {
    const size = baseSize * k;
    const pad = unit * 0.45 * size;
    const labelPx = unit * 0.92 * size;
    const linePx = unit * 0.78 * size;
    const lineH = linePx * 1.32;
    const labelH = labelPx * 1.3;
    const gapMsg = linePx * 0.28;
    const indent = linePx * 0.5;
    ctx.font = `600 ${linePx}px ${fontFamily}`;
    const textW = maxW - pad * 2 - indent;
    const wrapped = texts.map((tx) => wrapText(ctx, tx, textW));
    const heightOf = (from) => pad + labelH + pad * 0.35
      + wrapped.slice(from).reduce((n, l) => n + l.length * lineH, 0)
      + Math.max(0, wrapped.length - from - 1) * gapMsg + pad * 0.6;
    let from = 0;
    while (from < wrapped.length - 1 && heightOf(from) > maxH) from++;
    layout = { size, pad, labelPx, linePx, lineH, labelH, gapMsg, indent, wrapped: wrapped.slice(from), h: heightOf(from) };
    if (layout.h <= maxH) break;
  }
  const { pad, labelPx, linePx, lineH, labelH, gapMsg, indent, wrapped, h } = layout;
  const barsShown = bars.slice(bars.length - wrapped.length);

  ctx.font = `700 ${labelPx}px ${LABEL_FONT}`;
  const labelW = Math.min(ctx.measureText(label).width + labelPx * 0.7, maxW - pad * 2);
  let timeText = '';
  let timeW = 0;
  if (src.showTime) {
    timeText = o.timeLabel ? o.timeLabel(newest.at) : '';
    ctx.font = `500 ${linePx * 0.9}px ${MONO_FONT}`;
    timeW = timeText ? ctx.measureText(timeText).width + pad : 0;
  }
  ctx.font = `600 ${linePx}px ${fontFamily}`;
  let contentW = labelW + timeW;
  for (const lines of wrapped) for (const l of lines) contentW = Math.max(contentW, ctx.measureText(l).width + indent);
  const w = Math.min(maxW, contentW + pad * 2);

  return {
    position,
    w, h,
    draw(x, y) {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = `rgba(${PANEL},0.66)`;
      roundRect(ctx, x, y, w, h, unit * 0.3);
      ctx.fill();
      // Etiqueta tipo cinta de consola
      ctx.fillStyle = src.color || '#888';
      ctx.fillRect(x + pad, y + pad, labelW, labelH);
      ctx.fillStyle = src.textColor || '#000';
      ctx.font = `700 ${labelPx}px ${LABEL_FONT}`;
      ctx.textBaseline = 'middle';
      ctx.fillText(fit(ctx, label, labelW - labelPx * 0.5), x + pad + labelPx * 0.35, y + pad + labelH / 2 + labelPx * 0.04);
      if (timeText) {
        ctx.fillStyle = 'rgba(244,239,228,0.75)';
        ctx.font = `500 ${linePx * 0.9}px ${MONO_FONT}`;
        ctx.fillText(timeText, x + pad + labelW + pad, y + pad + labelH / 2);
      }
      // Órdenes: la más reciente abajo, con barra de color a lo largo de todas sus líneas
      ctx.font = `600 ${linePx}px ${fontFamily}`;
      let ly = y + pad + labelH + pad * 0.35;
      wrapped.forEach((lines, i) => {
        const isNewest = i === wrapped.length - 1;
        ctx.globalAlpha = alpha * (isNewest ? 1 : 0.62);
        if (isNewest || barsShown[i]) {
          ctx.fillStyle = barsShown[i] || src.color || '#888';
          ctx.fillRect(x + pad, ly + lineH * 0.14, Math.max(2, linePx * 0.16), lines.length * lineH - lineH * 0.28);
        }
        ctx.fillStyle = INK;
        for (const text of lines) {
          ctx.fillText(text, x + pad + indent, ly + lineH / 2);
          ly += lineH;
        }
        ly += gapMsg;
      });
      ctx.restore();
    },
  };
}

function textBlock(ctx, text, position, unit, W, H, margin, { big = false, mono = false } = {}) {
  const px = unit * (big ? 1.05 : 0.85);
  const pad = unit * 0.4;
  const font = `${big ? 700 : 600} ${px}px ${mono ? MONO_FONT : LABEL_FONT}`;
  ctx.font = font;
  const lines = wrapText(ctx, text, maxWidthFor(position, W) - pad * 2);
  const lineH = px * 1.25;
  const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + pad * 2;
  const h = lineH * lines.length + pad * 1.1;
  return {
    position, w, h,
    draw(x, y) {
      ctx.save();
      ctx.fillStyle = `rgba(${PANEL},0.66)`;
      roundRect(ctx, x, y, w, h, unit * 0.3);
      ctx.fill();
      ctx.fillStyle = INK;
      ctx.font = font;
      ctx.textBaseline = 'middle';
      lines.forEach((l, i) => ctx.fillText(l, x + pad, y + pad * 0.55 + lineH * (i + 0.5) + px * 0.03));
      ctx.restore();
    },
  };
}

/** Timecode extern (LTC o Art-Net): cinta groga amb l'origen + xifres grans. tc = { text, tag, state } */
function extTcBlock(ctx, tc, position, unit) {
  const px = unit * 1.1;
  const tagPx = unit * 0.62;
  const pad = unit * 0.4;
  const digitsFont = `700 ${px}px ${MONO_FONT}`;
  const tagFont = `800 ${tagPx}px ${LABEL_FONT}`;
  ctx.font = tagFont;
  const tag = String(tc.tag || 'TC');
  const tagW = ctx.measureText(tag).width + tagPx * 0.8;
  ctx.font = digitsFont;
  const digitsW = ctx.measureText(tc.text).width;
  const w = pad * 2 + tagW + pad * 0.8 + digitsW;
  const h = px * 1.25 + pad * 1.1;
  const lost = tc.state === 'lost';
  return {
    position, w, h,
    draw(x, y) {
      ctx.save();
      ctx.fillStyle = `rgba(${PANEL},0.7)`;
      roundRect(ctx, x, y, w, h, unit * 0.3);
      ctx.fill();
      const tagH = tagPx * 1.45;
      ctx.fillStyle = lost ? '#8A8A8A' : TC_YELLOW;
      ctx.fillRect(x + pad, y + (h - tagH) / 2, tagW, tagH);
      ctx.fillStyle = '#111111';
      ctx.font = tagFont;
      ctx.textBaseline = 'middle';
      ctx.fillText(tag, x + pad + tagPx * 0.4, y + h / 2 + tagPx * 0.05);
      ctx.globalAlpha = lost ? 0.55 : 1;
      ctx.fillStyle = INK;
      ctx.font = digitsFont;
      ctx.fillText(tc.text, x + pad + tagW + pad * 0.8, y + h / 2 + px * 0.03);
      ctx.restore();
    },
  };
}

/**
 * Dibuja todas las marcas.
 * o = { time, model, sources, overlay, fps, exclude:Set, clockMs(time)→ms|null, title, timecode, clock, showTitle, timeLabel(at),
 *       extTc: { text, tag, state } | null,
 *       hide(ev)→bool, textOf(ev, src)→text|null, colorOf(ev, src)→color|null, positionOf(ev)→posició|null }   (les quatre últimes, per a les notes)
 */
export function drawOverlay(ctx, W, H, o) {
  const ov = o.overlay || {};
  const unit = Math.max(9, Math.min(W, H) * 0.04 * (Number(ov.scale) || 1));
  const margin = Math.round(Math.min(W, H) * (Number(ov.margin ?? 3) / 100));
  const blocks = [];

  for (const src of o.sources || []) {
    if (!src.enabled || (o.exclude && o.exclude.has(src.id))) continue;
    const list = o.model.bySource.get(src.id);
    if (!list || !list.length) continue;
    const end = upperBound(list, o.time);
    const dur = Math.max(0.3, Number(src.duration) || 4);
    const maxLines = clamp(Number(src.maxLines) || 3, 1, 12);
    // Les notes poden anar a llocs diferents segons l'etiqueta: un bloc per lloc
    const byPos = new Map();
    for (let i = end - 1; i >= 0; i--) {
      if (o.time - list[i].at > dur) break;
      if (o.hide && o.hide(list[i].ev)) continue;
      const pos = (o.positionOf && o.positionOf(list[i].ev)) || src.position;
      const items = byPos.get(pos) || [];
      if (items.length >= maxLines) continue;
      items.unshift(list[i]);
      byPos.set(pos, items);
    }
    for (const [pos, items] of byPos) {
      blocks.push(sourceBlock(ctx, pos === src.position ? src : { ...src, position: pos }, items, o, unit, W, H, margin));
    }
  }

  if (o.extTc && o.extTc.text) blocks.push(extTcBlock(ctx, o.extTc, ov.extTcPosition || 'bottom-center', unit));
  if (o.timecode) blocks.push(textBlock(ctx, fmtTC(o.tcTime ?? o.time, o.fps || 30), ov.tcPosition || 'bottom-right', unit, W, H, margin, { big: true, mono: true }));
  if (o.clock && o.clockMs) {
    const ms = o.clockMs(o.time);
    if (Number.isFinite(ms)) blocks.push(textBlock(ctx, fmtClock(ms), ov.clockPosition || 'bottom-right', unit, W, H, margin, { mono: true }));
  }
  if (o.showTitle && o.title) blocks.push(textBlock(ctx, o.title, ov.titlePosition || 'bottom-left', unit, W, H, margin));

  const gap = unit * 0.35;
  const stack = {};
  const mid = {};
  for (const b of blocks) if (b.position.startsWith('middle')) mid[b.position] = (mid[b.position] || 0) + b.h + gap;
  for (const b of blocks) {
    const p = b.position;
    const used = stack[p] || 0;
    let x;
    if (p.endsWith('left')) x = margin;
    else if (p.endsWith('right')) x = W - margin - b.w;
    else x = (W - b.w) / 2;
    let y;
    if (p.startsWith('top')) y = margin + used;
    else if (p.startsWith('bottom')) y = H - margin - used - b.h;
    else y = H / 2 - (mid[p] - gap) / 2 + used;
    stack[p] = used + b.h + gap;
    b.draw(Math.round(x), Math.round(y));
  }
}

export { hexToRgba };
