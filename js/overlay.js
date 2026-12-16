// Dibujo de las marcas de agua (en directo, en la revisión y en el render final)
import { fmtTC, fmtClock, eventText, hexToRgba, clamp } from './util.js';

const LABEL_FONT = '"DIN Alternate","Bahnschrift","Roboto Condensed","Arial Narrow",system-ui,sans-serif';
const MONO_FONT = 'ui-monospace,"SF Mono",Menlo,Consolas,"Roboto Mono","Liberation Mono",monospace';
const INK = '#F4EFE4';
const PANEL = '12,12,12';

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

/** Bloque de una fuente: etiqueta tipo cinta + últimas órdenes */
function sourceBlock(ctx, src, items, o, unit, W) {
  const size = clamp(Number(src.size) || 1, 0.4, 3);
  const pad = unit * 0.45 * size;
  const labelPx = unit * 0.92 * size;
  const linePx = unit * 0.78 * size;
  const lineH = linePx * 1.42;
  const labelH = labelPx * 1.3;
  const maxW = maxWidthFor(src.position, W);
  const newest = items[items.length - 1];
  const age = o.time - newest.at;
  const dur = Math.max(0.3, Number(src.duration) || 4);
  const alpha = clamp((dur - age) / 0.4, 0, 1) * clamp(Number(src.opacity) || 0.9, 0.1, 1);

  ctx.font = `700 ${labelPx}px ${LABEL_FONT}`;
  const label = String(src.name || 'OSC');
  const labelW = ctx.measureText(label).width + labelPx * 0.7;
  let timeText = '';
  let timeW = 0;
  if (src.showTime) {
    timeText = o.timeLabel ? o.timeLabel(newest.at) : '';
    ctx.font = `500 ${linePx * 0.9}px ${MONO_FONT}`;
    timeW = timeText ? ctx.measureText(timeText).width + pad : 0;
  }
  ctx.font = `500 ${linePx}px ${MONO_FONT}`;
  const lines = items.map((it) => eventText(it.ev, src.format));
  let contentW = Math.max(labelW + timeW, ...lines.map((l) => ctx.measureText(l).width + linePx * 0.6));
  const w = Math.min(maxW, contentW + pad * 2);
  const h = pad + labelH + pad * 0.35 + lines.length * lineH + pad * 0.6;

  return {
    position: src.position || 'top-left',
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
      ctx.fillText(fit(ctx, label, w - pad * 2), x + pad + labelPx * 0.35, y + pad + labelH / 2 + labelPx * 0.04);
      if (timeText) {
        ctx.fillStyle = 'rgba(244,239,228,0.75)';
        ctx.font = `500 ${linePx * 0.9}px ${MONO_FONT}`;
        ctx.fillText(timeText, x + pad + labelW + pad, y + pad + labelH / 2);
      }
      // Órdenes: la más reciente abajo, con barra de color
      ctx.font = `500 ${linePx}px ${MONO_FONT}`;
      let ly = y + pad + labelH + pad * 0.35;
      lines.forEach((text, i) => {
        const isNewest = i === lines.length - 1;
        ctx.globalAlpha = alpha * (isNewest ? 1 : 0.62);
        if (isNewest) {
          ctx.fillStyle = src.color || '#888';
          ctx.fillRect(x + pad, ly + lineH * 0.14, Math.max(2, linePx * 0.16), lineH * 0.72);
        }
        ctx.fillStyle = INK;
        ctx.fillText(fit(ctx, text, w - pad * 2 - linePx * 0.5), x + pad + linePx * 0.5, ly + lineH / 2);
        ly += lineH;
      });
      ctx.restore();
    },
  };
}

function textBlock(ctx, text, position, unit, W, { big = false, mono = false } = {}) {
  const px = unit * (big ? 1.05 : 0.85);
  const pad = unit * 0.4;
  const font = `${big ? 700 : 600} ${px}px ${mono ? MONO_FONT : LABEL_FONT}`;
  ctx.font = font;
  const shown = fit(ctx, text, maxWidthFor(position, W) - pad * 2);
  const w = ctx.measureText(shown).width + pad * 2;
  const h = px * 1.25 + pad * 1.1;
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
      ctx.fillText(shown, x + pad, y + h / 2 + px * 0.03);
      ctx.restore();
    },
  };
}

/**
 * Dibuja todas las marcas.
 * o = { time, model, sources, overlay, fps, exclude:Set, clockMs(time)→ms|null, title, timecode, clock, showTitle, timeLabel(at) }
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
    const visible = [];
    for (let i = end - 1; i >= 0 && visible.length < maxLines; i--) {
      if (o.time - list[i].at > dur) break;
      visible.unshift(list[i]);
    }
    if (visible.length) blocks.push(sourceBlock(ctx, src, visible, o, unit, W));
  }

  if (o.timecode) blocks.push(textBlock(ctx, fmtTC(o.tcTime ?? o.time, o.fps || 30), ov.tcPosition || 'bottom-right', unit, W, { big: true, mono: true }));
  if (o.clock && o.clockMs) {
    const ms = o.clockMs(o.time);
    if (Number.isFinite(ms)) blocks.push(textBlock(ctx, fmtClock(ms), ov.clockPosition || 'bottom-right', unit, W, { mono: true }));
  }
  if (o.showTitle && o.title) blocks.push(textBlock(ctx, o.title, ov.titlePosition || 'bottom-left', unit, W));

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
