// Utilidades comunes de LarrysPiVideoOSC
import { t, locale } from './i18n.js';
import { ma3Text } from './filters.js';
import { isNative, nativeSave } from './native.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/** Crea un elemento: el('div', {class:'x', onclick: fn}, 'texto', otroNodo) */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'style' && typeof v === 'object') {
      for (const [sk, sv] of Object.entries(v)) {
        if (sk.startsWith('--')) node.style.setProperty(sk, sv);
        else node.style[sk] = sv;
      }
    }
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (k === 'html') node.innerHTML = v;
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
export const nowMs = () => performance.timeOrigin + performance.now();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pad = (n, w = 2) => String(Math.floor(n)).padStart(w, '0');

/** 75.4321 → "1:15.432"  (con horas si hace falta) */
export function fmtTime(sec, decimals = 3) {
  if (!Number.isFinite(sec)) return '--:--';
  const neg = sec < 0;
  sec = Math.abs(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const sStr = decimals > 0 ? s.toFixed(decimals).padStart(decimals + 3, '0') : pad(s);
  return (neg ? '-' : '') + (h ? `${h}:${pad(m)}:${sStr}` : `${pad(m)}:${sStr}`);
}

/** Timecode SMPTE sin drop-frame: HH:MM:SS:FF */
export function fmtTC(sec, fps = 30) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const f = Math.round(fps) || 30;
  const total = Math.floor(sec * f + 1e-6);
  const ff = total % f;
  const s = Math.floor(total / f);
  return `${pad(s / 3600)}:${pad((s % 3600) / 60)}:${pad(s % 60)}:${pad(ff)}`;
}

/** Acepta "1:15.432", "75.4", "00:01:15:12" (con fps), "1:02:03.5" → segundos */
export function parseTime(str, fps = 30) {
  if (typeof str === 'number') return str;
  const s = String(str).trim().replace(',', '.');
  if (!s) return NaN;
  const parts = s.split(':');
  if (parts.length === 4) {
    const [h, m, sec, f] = parts.map(Number);
    return h * 3600 + m * 60 + sec + f / fps;
  }
  let total = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isFinite(n)) return NaN;
    total = total * 60 + n;
  }
  return total;
}

export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

export function fmtDate(ms) {
  const d = new Date(ms);
  return d.toLocaleString(locale(), { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function fmtClock(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function download(blob, name) {
  if (isNative) {
    // Dins de l'APK: es desa a Baixades/LarrysPiVideoOSC
    if (blob.size > 20 * 1024 * 1024) toast(t('native.saving', { name }), 'info', 4000);
    nativeSave(blob, name)
      .then(() => toast(t('native.saved', { name }), 'ok', 6000))
      .catch((err) => toast(t('native.saveFail', { msg: err && err.message ? err.message : String(err) }), 'error', 8000));
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function safeFileName(s) {
  return String(s || 'video').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 ._-]+/g, '').trim().replace(/\s+/g, '_').slice(0, 80) || 'video';
}

export function extForMime(mime = '') {
  if (mime.includes('mp4')) return 'mp4';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('quicktime')) return 'mov';
  if (mime.includes('ogg')) return 'ogv';
  return 'webm';
}

/* ---------- Argumentos OSC ---------- */

function fmtValue(a) {
  if (a.t === '[') return `[${a.v.map(fmtValue).join(' ')}]`;
  if (a.t === 's' || a.t === 'c') return JSON.stringify(String(a.v));
  if (a.t === 'f' || a.t === 'd') return Number(a.v).toString();
  if (a.t === 'b') return `<blob ${Math.round((String(a.v).length * 3) / 4)}B>`;
  if (a.t === 't') return a.v && a.v.ms ? new Date(a.v.ms).toISOString() : t('osc.immediate');
  if (a.v === null) return 'nil';
  if (Array.isArray(a.v)) return `[${a.v.join(' ')}]`;
  return String(a.v);
}

/** [{t:'s',v:'Go'},{t:'i',v:1}] → '"Go" 1' */
export function formatArgs(args = []) {
  return args.map(fmtValue).join(' ');
}

/** Texto plano de los argumentos sin comillas (para las marcas de agua). */
export function plainArgs(args = []) {
  return args.map((a) => (a.t === 's' || a.t === 'c' ? String(a.v) : fmtValue(a))).join(' ');
}

/** '"Go+ Exec 1" 5 0.5 true' → [{t:'s',...},{t:'i',...},{t:'f',...},{t:'T',...}] */
export function parseArgsText(text) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    if (m[1] !== undefined || m[2] !== undefined) {
      out.push({ t: 's', v: (m[1] ?? m[2]).replace(/\\(.)/g, '$1') });
      continue;
    }
    const tok = m[3];
    if (/^-?\d+$/.test(tok) && Math.abs(Number(tok)) < 2 ** 31) out.push({ t: 'i', v: Number(tok) });
    else if (/^-?(\d+\.\d*|\.\d+|\d+)(e-?\d+)?$/i.test(tok)) out.push({ t: 'f', v: Number(tok) });
    else if (tok === 'true') out.push({ t: 'T', v: true });
    else if (tok === 'false') out.push({ t: 'F', v: false });
    else if (tok === 'nil' || tok === 'null') out.push({ t: 'N', v: null });
    else out.push({ t: 's', v: tok });
  }
  return out;
}

/** Texto de una orden según el formato elegido para la fuente. */
export function eventText(ev, format = 'full') {
  // Retorn de la MA3 (/14.14.1.7.X o /13.13.1.6.X): «Seq 201 · Go+ · Cue», sense l'adreça
  const ma = ma3Text(ev.address, ev.args, { short: format === 'address' });
  if (ma) return ma;
  if (format === 'args') return plainArgs(ev.args) || ev.address;
  if (format === 'address') return ev.address;
  const a = plainArgs(ev.args);
  return a ? `${ev.address}  ${a}` : ev.address;
}

/** Color de texto legible (negro o blanco) sobre un fondo. */
export function contrastText(hex) {
  const h = String(hex || '#888').replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.slice(0, 6);
  const n = parseInt(full, 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return lum > 0.55 ? '#14110A' : '#FFFFFF';
}

export function hexToRgba(hex, alpha = 1) {
  const h = String(hex || '#000').replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.slice(0, 6);
  const n = parseInt(full, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/* ---------- Avisos ---------- */
let toastBox;
export function toast(message, type = 'info', ms = 3800, action = null) {
  if (!toastBox) {
    toastBox = el('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(toastBox);
  }
  const box = el('div', { class: `toast toast-${type}` }, el('span', {}, message),
    action ? el('button', { class: 'btn btn-sm', type: 'button', onclick: () => { action.fn(); box.remove(); } }, action.label) : null);
  toastBox.append(box);
  setTimeout(() => { box.classList.add('out'); setTimeout(() => box.remove(), 300); }, ms);
}

/** Avís que es queda a la vista mentre dura una feina llarga: set(text) l'actualitza, done() el treu */
export function progressToast(message) {
  if (!toastBox) {
    toastBox = el('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(toastBox);
  }
  const text = el('span', {}, message);
  const box = el('div', { class: 'toast toast-info toast-progress' }, text);
  toastBox.append(box);
  return {
    set(m) { text.textContent = m; },
    done() { box.classList.add('out'); setTimeout(() => box.remove(), 300); },
  };
}

/* ---------- Diálogos ---------- */
export function confirmDialog(message, { ok = t('btn.ok'), cancel = t('btn.cancel'), danger = false } = {}) {
  return new Promise((resolve) => {
    const dlg = el('dialog', { class: 'dialog' },
      el('form', { method: 'dialog' },
        el('p', {}, message),
        el('div', { class: 'dialog-actions' },
          el('button', { value: 'cancel', class: 'btn' }, cancel),
          el('button', { value: 'ok', class: danger ? 'btn btn-danger' : 'btn btn-primary' }, ok))));
    document.body.append(dlg);
    dlg.addEventListener('close', () => { resolve(dlg.returnValue === 'ok'); dlg.remove(); });
    dlg.showModal();
  });
}

export function promptDialog(message, value = '', { ok = t('btn.save') } = {}) {
  return new Promise((resolve) => {
    const input = el('input', { type: 'text', value, class: 'input' });
    const dlg = el('dialog', { class: 'dialog' },
      el('form', { method: 'dialog' },
        el('label', { class: 'field' }, el('span', {}, message), input),
        el('div', { class: 'dialog-actions' },
          el('button', { value: 'cancel', class: 'btn' }, t('btn.cancel')),
          el('button', { value: 'ok', class: 'btn btn-primary' }, ok))));
    document.body.append(dlg);
    dlg.addEventListener('close', () => { resolve(dlg.returnValue === 'ok' ? input.value : null); dlg.remove(); });
    dlg.showModal();
    input.select();
  });
}

export function isPrivateHost(host) {
  return /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$)/.test(host) || host.endsWith('.local');
}

export const isTouch = () => matchMedia('(pointer: coarse)').matches;
