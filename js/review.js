// Revisión: reproductor con marcas sincronizadas, lista de órdenes (Todas / por fuente), salto al instante exacto y edición
import {
  $, $$, el, fmtTime, fmtTC, formatArgs, parseArgsText, parseTime, escapeHtml, toast, confirmDialog,
  promptDialog, fmtBytes, fmtDate, debounce, clamp, uid, extForMime, contrastText, progressToast,
} from './util.js';
import { Thumbs, thumbKey, thumbTime } from './thumbs.js';
import { store, effectiveSources, effectiveTags, tagName, NO_TAG, MAX_TAGS } from './store.js';
import { IS_PLAYER } from './edition.js';
import { NOTE_SOURCE, isNote, noteText, noteTags, noteLine, noteShown, tagMap, overlayHooks } from './notes.js';
import { ma3Text } from './filters.js';
import { storage } from './storage.js';
import { loadTakeBlob, wallClockAt } from './recorder.js';
import { OverlayModel, drawOverlay } from './overlay.js';
import { ensureFiniteDuration } from './webm-fix.js';
import * as X from './exporters.js';
import { t as tr, tn } from './i18n.js';
import { tcAt, findTc, parseTc, fmtFrames, trackRange } from './tcmath.js';

const NONE_COLOR = '#6A6A6A';

const ROW_H = 76;
const EDIT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>';

/** Lista virtual: solo pinta las filas visibles (miles de órdenes sin atascos). */
class VirtualList {
  constructor(container, rowH, render) {
    this.c = container;
    this.rowH = rowH;
    this.render = render;
    this.items = [];
    this.pool = [];
    this.spacer = el('div', { class: 'vl-spacer' });
    this.empty = el('div', { class: 'list-empty' });
    this.c.append(this.spacer, this.empty);
    this.c.addEventListener('scroll', () => this.update(), { passive: true });
    if ('ResizeObserver' in window) new ResizeObserver(() => this.update()).observe(this.c);
  }

  setItems(items, emptyText = '') {
    this.items = items;
    this.spacer.style.height = `${items.length * this.rowH}px`;
    this.empty.textContent = emptyText;
    this.empty.hidden = items.length > 0 || !emptyText;
    this.update(true);
  }

  update(force = false) {
    const top = this.c.scrollTop;
    const h = this.c.clientHeight || 400;
    const first = Math.max(0, Math.floor(top / this.rowH) - 4);
    const last = Math.min(this.items.length, Math.ceil((top + h) / this.rowH) + 4);
    while (this.pool.length < last - first) {
      const r = el('div', { class: 'vl-row' });
      this.spacer.append(r);
      this.pool.push(r);
    }
    this.pool.forEach((row, i) => {
      const idx = first + i;
      if (idx < last) {
        row.hidden = false;
        row.style.transform = `translateY(${idx * this.rowH}px)`;
        if (force || row._idx !== idx || row._item !== this.items[idx]) {
          this.render(row, this.items[idx], idx);
          row._idx = idx;
          row._item = this.items[idx];
        }
      } else {
        row.hidden = true;
        row._idx = -1;
      }
    });
  }

  scrollToIndex(i) {
    const target = i * this.rowH - this.c.clientHeight / 2 + this.rowH / 2;
    this.c.scrollTop = Math.max(0, target);
  }
}

/** Segons per als botons de salt: «1», «0,5», «10» */
function fmtSeconds(n) {
  return String(Math.round(n * 10) / 10).replace('.', ',');
}

/** 3723.4 → «01:02:03» */
function hms(sec) {
  const s = Math.max(0, Math.floor(sec));
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, '0')).join(':');
}

/**
 * Temps escrit al rellotge → segons. «1:02:03», «2:03», «45», «1:02:03:12» (amb fotogrames)
 * o només xifres, llegides des de la dreta: «13045» = 1:30:45, «130» = 1:30.
 */
export function parseClock(text, fps = 30) {
  const s = String(text || '').trim().replace(/[.,]/g, ':').replace(/\s+/g, ':').replace(/:+/g, ':').replace(/^:|:$/g, '');
  if (!s) return NaN;
  if (/^\d+$/.test(s)) {
    if (s.length > 6) return NaN;
    const d = s.padStart(6, '0');
    const h = Number(d.slice(0, 2));
    const m = Number(d.slice(2, 4));
    const sec = Number(d.slice(4, 6));
    if (m > 59 || sec > 59) return NaN;
    return h * 3600 + m * 60 + sec;
  }
  const parts = s.split(':');
  if (parts.length > 4 || parts.some((x) => !/^\d+$/.test(x))) return NaN;
  const n = parts.map(Number);
  if (n.length === 4) {
    const [h, m, sec, f] = n;
    if (m > 59 || sec > 59 || f >= Math.max(1, Math.round(fps))) return NaN;
    return h * 3600 + m * 60 + sec + f / fps;
  }
  if (n.slice(1).some((x) => x > 59)) return NaN;
  return n.reduce((acc, x) => acc * 60 + x, 0);
}

/** Player: les etiquetes d'un projecte importat (nom, color, lloc i segons) i el lloc i els segons generals de les notes
 *  passen als ajustos. Així es veuen com es van gravar i es poden canviar a Marques › Etiquetes. */
function adoptProject(meta) {
  const cur = (store.get('notes.tags') || []).map((g) => ({ ...g }));
  for (const g of Array.isArray(meta.tags) ? meta.tags : []) {
    if (!g || !g.id) continue;
    const i = cur.findIndex((x) => x.id === g.id);
    if (i >= 0) cur[i] = { ...cur[i], ...g };
    else if (cur.length < MAX_TAGS) cur.push({ ...g });
  }
  store.set('notes.tags', cur);
  const ns = (Array.isArray(meta.sources) ? meta.sources : []).find((s) => s && s.id === NOTE_SOURCE);
  if (ns && typeof ns.position === 'string') store.set('notes.position', ns.position);
  if (ns && Number(ns.duration) > 0) store.set('notes.duration', Number(ns.duration));
}

export class Review extends EventTarget {
  constructor() {
    super();
    this.takes = [];
    this.take = null;
    this.version = 'clean';
    this.sources = [];
    this.srcMap = new Map();
    this.filter = 'all';
    this.tagFilter = null; // amb el filtre «Notes»: només les d'aquesta etiqueta
    this.query = '';
    this.filtered = [];
    this.tags = [];
    this.tagMap = new Map();
    this.editTags = new Set();
    this.fps = 30;
    this.duration = 0;
    this.activeTakeId = null;
    this.model = new OverlayModel();
    this.video = $('#reviewVideo');
    this.overlay = $('#reviewOverlay');
    this.octx = this.overlay.getContext('2d');
    this.timeline = $('#timeline');
    this.tlCache = document.createElement('canvas');
    this.list = new VirtualList($('#eventList'), ROW_H, (row, ev) => this.renderRow(row, ev));
    this.currentId = null;
    this.selectedId = null;
    this.editing = null;
    this.userScrollAt = 0;
    this.persist = debounce(() => this.saveNow(), 500);
    // Miniatura del fotograma de cada ordre: es fan del vídeo net, a mesura que es veuen les files
    this.thumbs = new Thumbs({
      playing: () => !this.video.paused,
      onFail: () => $('#eventList').classList.add('no-thumbs'),
    });
    this.editThumb = null;
    this.renderEditThumbSoon = debounce(() => this.renderEditThumb(), 200);
    this.bind();
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  /* ------------------------------ Tomas ------------------------------ */
  async refresh(selectId = null) {
    this.takes = await storage.listTakes();
    for (const t of this.takes) {
      if (t.status === 'recording' && t.id !== this.activeTakeId) {
        t.status = 'recovered';
        t.name = `${t.name}${tr('take.recovered')}`;
        (t.events || []).sort((a, b) => a.t - b.t);
        await storage.saveTake(t);
      }
    }
    const usable = this.takes.filter((t) => t.id !== this.activeTakeId);
    $('#reviewEmpty').hidden = usable.length > 0;
    $('#review').hidden = usable.length === 0;
    this.usable = usable;
    this.renderTakeOptions();
    this.emit('takes', usable);
    if (!usable.length) { this.take = null; this.emit('take', null); return; }
    const id = selectId && usable.some((t) => t.id === selectId) ? selectId
      : this.take && usable.some((t) => t.id === this.take.id) ? this.take.id : usable[0].id;
    $('#takeSelect').value = id;
    if (!this.take || this.take.id !== id || selectId) await this.loadTake(id);
  }

  renderTakeOptions() {
    const sel = $('#takeSelect');
    const keep = sel.value;
    sel.replaceChildren(...(this.usable || []).map((t) => el('option', { value: t.id },
      `${t.name} (${fmtTime(t.duration || 0, 0)}, ${fmtDate(t.createdAt)})`)));
    if (keep) sel.value = keep;
  }

  /** Torna a escriure els textos després de canviar d'idioma */
  relocalize() {
    this.renderTakeOptions();
    this.renderJump();
    if (!this.take) return;
    this.refreshSources(); // el nom de la font «Notes» i els de les etiquetes d'exemple canvien d'idioma
    this.model.setEvents(this.take.events, (e) => e.t);
    this.drawFrame();
    this.renderVersions();
    this.renderMeta();
    this.renderFilterTabs();
    this.applyFilter();
    if (this.editing) {
      const ev = this.editing;
      $('#editFlag').textContent = this.editIsNew ? tr('edit.new') : ev.edited ? tr('edit.edited') : '';
      $('#editTitle').textContent = this.editTitle();
      if (isNote(ev)) this.renderEditTags();
      const none = $('#editSource option[value=""]');
      if (none) none.textContent = tr('edit.unassigned');
      this.renderOriginal(ev);
      this.updateEditTc();
      this.renderEditThumb();
    }
  }

  async loadTake(id, version = 'clean') {
    const take = this.takes.find((t) => t.id === id) || (await storage.getTake(id));
    if (!take) return;
    this.closeEdit();
    this.take = take;
    take.events = take.events || [];
    $('#eventList').classList.remove('no-thumbs');
    this.thumbs.open(take);
    this.version = version;
    this.fps = Number(take.fps) || 30;
    this.tcTrack = take.tc && Array.isArray(take.tc.track) && take.tc.track.some((p) => p[1] !== null) ? take.tc.track : null;
    $('#tcTools').hidden = !this.tcTrack;
    this.refreshSources();
    take.events.sort((a, b) => a.t - b.t);
    this.filter = 'all';
    this.tagFilter = null;
    this.renderVersions();
    this.renderMeta();
    this.rebuild();
    await this.loadVideo();
    this.emit('take', take);
  }

  refreshSources() {
    if (!this.take) return;
    this.sources = effectiveSources(this.take, store.get('sources'));
    this.srcMap = new Map(this.sources.map((s) => [s.id, s]));
    this.tags = effectiveTags(this.take, store.get('notes.tags'));
    this.tagMap = tagMap(this.tags);
  }

  /** Notes que no surten al render: per etiqueta (pestanya Render), una a una (l'ull) o totes (font Notes desmarcada) */
  noteHooks() {
    return overlayHooks(this.tagMap, new Set(store.get('render.excludeTags') || []));
  }

  noteRendered(ev) {
    if ((store.get('render.exclude') || []).includes(NOTE_SOURCE)) return false;
    return noteShown(ev, new Set(store.get('render.excludeTags') || []));
  }

  renderVersions() {
    const t = this.take;
    const opts = [el('option', { value: 'clean' }, tr('rev.v.clean'))];
    if (t.hasLive) opts.push(el('option', { value: 'live' }, tr('rev.v.live')));
    if (t.hasRender) opts.push(el('option', { value: 'render' }, tr('rev.v.render')));
    const sel = $('#versionSelect');
    sel.replaceChildren(...opts);
    sel.value = this.version;
    sel.disabled = opts.length === 1;
  }

  renderMeta() {
    const t = this.take;
    const notes = t.events.filter(isNote).length;
    const n = t.events.length - notes;
    const res = t.width && t.height ? `${t.width}×${t.height}` : '';
    const range = this.tcTrack ? trackRange(this.tcTrack, t.duration) : null;
    $('#takeMeta').replaceChildren(...[
      [tr('rev.meta.dur'), fmtTime(t.duration || 0, 1)],
      [tr('rev.meta.image'), [res, t.fps ? `${Math.round(t.fps)} fps` : ''].filter(Boolean).join(', ')],
      [tr('rev.meta.orders'), String(n)],
      [tr('rev.meta.notes'), notes ? String(notes) : ''],
      [tr('rev.meta.tc'), range ? `${fmtFrames(range.from.frames, range.from.rate)} – ${fmtFrames(range.to.frames, range.to.rate)}` : ''],
      [tr('rev.meta.size'), t.size ? fmtBytes(t.size) : ''],
    ].filter(([, v]) => v).map(([k, v]) => el('span', {}, `${k} `, el('b', {}, v))));
  }

  async loadVideo() {
    const blob = await loadTakeBlob(this.take, this.version);
    if (!blob) {
      toast(tr('rev.noVideo'), 'error');
      return;
    }
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(blob);
    const v = this.video;
    v.src = this.url;
    await new Promise((resolve) => {
      const ok = () => { v.removeEventListener('error', bad); resolve(); };
      const bad = () => { v.removeEventListener('loadedmetadata', ok); toast(tr('rev.badFormat'), 'error', 7000); resolve(); };
      v.addEventListener('loadedmetadata', ok, { once: true });
      v.addEventListener('error', bad, { once: true });
    });
    await ensureFiniteDuration(v);
    this.duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : this.take.duration || 0;
    const w = v.videoWidth || this.take.width || 1280;
    const h = v.videoHeight || this.take.height || 720;
    this.overlay.width = w;
    this.overlay.height = h;
    $('#player').style.setProperty('--ar', `${w} / ${h}`);
    // Les miniatures tenen la forma del vídeo (horitzontal o vertical)
    for (const box of [$('#eventList'), $('#editView')]) box.style.setProperty('--thumb-ar', String(w / h));
    let changed = false;
    if (!this.take.width) { this.take.width = w; this.take.height = h; changed = true; }
    if (!this.take.duration && this.duration) { this.take.duration = this.duration; changed = true; }
    if (changed) { this.renderMeta(); this.persist(); }
    this.tlDirty = true;
    this.drawFrame();
  }

  /* ------------------------------ Lista ------------------------------ */
  rebuild() {
    this.take.events.sort((a, b) => a.t - b.t);
    this.model.setEvents(this.take.events, (e) => e.t);
    this.renderFilterTabs();
    this.applyFilter();
    this.tlDirty = true;
    this.drawTimeline();
  }

  sourceOf(ev) {
    return ev.sourceId ? this.srcMap.get(ev.sourceId) : null;
  }

  renderFilterTabs() {
    const counts = new Map();
    let unassigned = 0;
    for (const e of this.take.events) {
      if (this.sourceOf(e)) counts.set(e.sourceId, (counts.get(e.sourceId) || 0) + 1);
      else unassigned++;
    }
    const tabs = [{ id: 'all', label: tr('rev.all'), n: this.take.events.length }];
    for (const s of this.sources) {
      const n = counts.get(s.id) || 0;
      if (s.builtin && !n) continue;
      tabs.push({ id: s.id, label: s.name, n, color: s.color });
    }
    if (unassigned) tabs.push({ id: 'none', label: tr('rev.unassigned'), n: unassigned, color: NONE_COLOR });
    if (!tabs.some((t) => t.id === this.filter)) this.filter = 'all';
    $('#filterTabs').replaceChildren(...tabs.map((t) => el('button', {
      type: 'button', role: 'tab', 'aria-selected': String(t.id === this.filter), dataset: { filter: t.id },
      style: t.color ? { '--c': t.color } : null,
    }, t.color ? el('span', { class: 'sw' }) : null, t.label, el('span', { class: 'n' }, String(t.n)))));
    this.renderTagFilter();
  }

  /** Amb el filtre «Notes»: una fila d'etiquetes per veure només les d'un departament */
  renderTagFilter() {
    const box = $('#tagFilter');
    const notes = this.take ? this.take.events.filter(isNote) : [];
    if (this.filter !== NOTE_SOURCE || !notes.length) { box.hidden = true; this.tagFilter = null; return; }
    const counts = new Map();
    let none = 0;
    for (const e of notes) {
      const tg = noteTags(e, this.tagMap);
      if (!tg.length) none++;
      for (const g of tg) counts.set(g.id, (counts.get(g.id) || 0) + 1);
    }
    const items = [{ id: '', label: tr('notes.filterAll'), n: notes.length }];
    for (const g of this.tags) if (counts.get(g.id)) items.push({ id: g.id, label: tagName(g), n: counts.get(g.id), color: g.color });
    if (none) items.push({ id: NO_TAG, label: tr('notes.noTag'), n: none, color: NONE_COLOR });
    if (this.tagFilter && !items.some((it) => it.id === this.tagFilter)) this.tagFilter = null;
    box.replaceChildren(...items.map((it) => el('button', {
      type: 'button', dataset: { tag: it.id }, 'aria-pressed': String(it.id === (this.tagFilter || '')),
      style: it.color ? { '--c': it.color } : null,
    }, it.color ? el('span', { class: 'sw' }) : null, it.label, el('span', { class: 'n' }, String(it.n)))));
    box.hidden = false;
  }

  applyFilter() {
    const q = this.query.trim().toLowerCase();
    this.filtered = this.take.events.filter((e) => {
      if (this.filter === 'none' && this.sourceOf(e)) return false;
      if (this.filter !== 'all' && this.filter !== 'none' && e.sourceId !== this.filter) return false;
      if (this.filter === NOTE_SOURCE && this.tagFilter) {
        if (this.tagFilter === NO_TAG) { if (noteTags(e, this.tagMap).length) return false; }
        else if (!(e.tags || []).includes(this.tagFilter)) return false;
      }
      if (q) {
        const extra = isNote(e) ? noteLine(e, this.tagMap) : (ma3Text(e.address, e.args) || '');
        const hay = `${e.address} ${formatArgs(e.args)} ${e.note || ''} ${(this.sourceOf(e) || {}).name || ''} ${extra}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const empty = this.take.events.length ? tr('rev.noMatch') : tr('rev.noEvents');
    this.list.setItems(this.filtered, empty);
    this.updateCurrent(this.video.currentTime || 0, true);
  }

  renderRow(row, ev) {
    if (isNote(ev)) { this.renderNoteRow(row, ev); return; }
    const s = this.sourceOf(ev);
    row.className = 'vl-row'
      + (ev.id === this.currentId ? ' is-current' : '')
      + (ev.id === this.selectedId ? ' is-selected' : '');
    row.style.setProperty('--c', s ? s.color : NONE_COLOR);
    const flags = [ev.edited ? tr('rev.flag.edited') : '', ev.manual ? tr('rev.flag.manual') : '', ev.paused ? tr('rev.flag.paused') : '', ev.by ? tr('rm.by', { by: ev.by }) : ''].filter(Boolean).join(', ');
    const chip = s
      ? `<span class="chip" style="--c:${escapeHtml(s.color)};--tc:${escapeHtml(s.textColor || '#000')}">${escapeHtml(s.name)}</span>`
      : `<span class="chip chip-none">${escapeHtml(tr('rev.unassigned'))}</span>`;
    const args = formatArgs(ev.args);
    const ma = ma3Text(ev.address, ev.args); // retorn de la MA3: «Seq 201 · Go+ · Cue», sense /14.14.1.7.201
    const tc = this.extTc(ev.t);
    row.innerHTML = `
      <button class="ev-main" type="button" data-id="${ev.id}" title="${escapeHtml(tr('rev.goTo', { t: fmtTime(ev.t) }))}">
        <span class="ev-body">
        <span class="ev-line1"><span class="ev-time">${fmtTime(ev.t)}</span>${tc ? `<span class="ev-tc">${tc.text}</span>` : ''}${chip}${flags ? `<span class="ev-flag">${escapeHtml(flags)}</span>` : ''}</span>
        <span class="ev-text">${ma ? escapeHtml(ma) : `${escapeHtml(ev.address)}${args ? ` <span class="args">${escapeHtml(args)}</span>` : ''}`}${ev.note ? ` <span class="args">// ${escapeHtml(ev.note)}</span>` : ''}</span>
        </span>
      </button>
      <button class="ev-edit" type="button" data-edit="${ev.id}" aria-label="${escapeHtml(tr('rev.editAria', { t: fmtTime(ev.t) }))}">${EDIT_ICON}</button>`;
    row.firstElementChild.prepend(this.thumbCell(row, ev));
  }

  /**
   * Miniatura del fotograma d'una fila. L'element es reaprofita quan la fila es torna a pintar
   * (passa sovint mentre es reprodueix) i només canvia la imatge si canvia l'instant: no parpelleja.
   */
  thumbCell(row, ev) {
    let box = row._thumb;
    if (!box) {
      box = el('span', { class: 'ev-thumb', 'aria-hidden': 'true' }, el('img', { alt: '', decoding: 'async', draggable: 'false' }));
      row._thumb = box;
    }
    const t = thumbTime(ev);
    const ms = thumbKey(t);
    const takeId = this.take ? this.take.id : '';
    box.classList.toggle('is-custom', Number.isFinite(ev.thumb));
    if (box._ms === ms && box._take === takeId) return box;
    box._ms = ms;
    box._take = takeId;
    const img = box.firstChild;
    const url = this.thumbs.peek(t);
    if (url) {
      img.src = url;
      box.classList.add('is-ready');
      return box;
    }
    img.removeAttribute('src');
    box.classList.remove('is-ready');
    this.thumbs.get(t).then((res) => {
      if (!res || box._ms !== ms || box._take !== takeId) return;
      img.src = res.url;
      box.classList.add('is-ready');
    });
    return box;
  }

  /** Fila d'una nota: etiquetes amb el seu color, el text i l'ull per treure-la del render */
  renderNoteRow(row, ev) {
    const tags = noteTags(ev, this.tagMap);
    const shown = this.noteRendered(ev);
    row.className = 'vl-row vl-note'
      + (ev.id === this.currentId ? ' is-current' : '')
      + (ev.id === this.selectedId ? ' is-selected' : '')
      + (shown ? '' : ' is-off');
    row.style.setProperty('--c', tags[0] ? tags[0].color : NONE_COLOR);
    const chips = tags.length
      ? tags.map((g) => `<span class="chip" style="--c:${escapeHtml(g.color)};--tc:${escapeHtml(contrastText(g.color))}">${escapeHtml(tagName(g))}</span>`).join('')
      : `<span class="chip chip-none">${escapeHtml(tr('notes.noTag'))}</span>`;
    const flags = [ev.by ? tr('rm.by', { by: ev.by }) : '', ev.edited ? tr('rev.flag.edited') : '', ev.paused ? tr('rev.flag.paused') : '', shown ? '' : tr('notes.notRendered')].filter(Boolean).join(', ');
    const tc = this.extTc(ev.t);
    const text = noteText(ev);
    const vis = tr(ev.hidden ? 'notes.visOff' : 'notes.visOn');
    row.innerHTML = `
      <button class="ev-main" type="button" data-id="${ev.id}" title="${escapeHtml(tr('rev.goTo', { t: fmtTime(ev.t) }))}">
        <span class="ev-body">
        <span class="ev-line1"><span class="ev-time">${fmtTime(ev.t)}</span>${tc ? `<span class="ev-tc">${tc.text}</span>` : ''}<span class="ev-chips">${chips}</span>${flags ? `<span class="ev-flag">${escapeHtml(flags)}</span>` : ''}</span>
        <span class="ev-text ev-note">${text ? escapeHtml(text) : `<span class="args">${escapeHtml(tr('notes.empty'))}</span>`}</span>
        </span>
      </button>
      <button class="ev-vis" type="button" data-vis="${ev.id}" aria-pressed="${String(!ev.hidden)}" aria-label="${escapeHtml(vis)}" title="${escapeHtml(vis)}"><svg aria-hidden="true"><use href="#${ev.hidden ? 'i-eye-off' : 'i-eye'}"/></svg></button>
      <button class="ev-edit" type="button" data-edit="${ev.id}" aria-label="${escapeHtml(tr('rev.editAria', { t: fmtTime(ev.t) }))}">${EDIT_ICON}</button>`;
    row.firstElementChild.prepend(this.thumbCell(row, ev));
  }

  /** L'ull d'una nota: surt o no al render (i a les marques de la revisió) */
  toggleHidden(ev) {
    if (ev.hidden) delete ev.hidden;
    else ev.hidden = true;
    this.model.setEvents(this.take.events, (e) => e.t);
    this.list.update(true);
    this.drawFrame();
    this.persist();
  }

  /** Timecode extern en el segon t del vídeo → { text, tag, frames, rate } o null */
  extTc(t) {
    if (!this.tcTrack) return null;
    const tc = tcAt(this.tcTrack, t);
    if (!tc) return null;
    return { text: fmtFrames(tc.frames, tc.rate), tag: X.extTcTag(this.take, t), frames: tc.frames, rate: tc.rate, state: 'run' };
  }

  /* ---- Rellotge editable: toca'l i escriu hh:mm:ss (o només xifres: 13045 = 1:30:45) ---- */
  openTimeEdit() {
    if (!this.take) return;
    const btn = $('#reviewTc');
    const inp = $('#reviewTcInput');
    this.video.pause();
    inp.value = hms(this.video.currentTime || 0);
    btn.hidden = true;
    inp.hidden = false;
    inp.focus();
    inp.select();
  }

  closeTimeEdit() {
    $('#reviewTcInput').hidden = true;
    $('#reviewTc').hidden = false;
  }

  commitTimeEdit() {
    const inp = $('#reviewTcInput');
    const sec = parseClock(inp.value, this.fps);
    if (!Number.isFinite(sec)) { toast(tr('rev.timeBad'), 'error', 4500); inp.focus(); inp.select(); return; }
    const dur = this.duration || 0;
    if (dur && sec > dur + 0.01) toast(tr('rev.timeOut', { d: hms(dur) }), 'warn');
    this.video.pause();
    this.video.currentTime = clamp(sec, 0, dur || sec);
    this.closeTimeEdit();
    $('#reviewTc').focus();
  }

  /** «Vés al timecode»: salta a la propera vegada que el vídeo passa per aquell timecode */
  gotoTc(text) {
    if (!this.tcTrack) return;
    const first = this.tcTrack.find((p) => p[1] !== null);
    const rate = (this.extTc(this.video.currentTime || 0) || {}).rate || (first && first[2]);
    const frames = parseTc(text, rate);
    if (!Number.isFinite(frames)) { toast(tr('rev.tcBad'), 'error'); return; }
    const hits = findTc(this.tcTrack, frames, rate).filter((x) => x <= (this.duration || Infinity));
    const label = fmtFrames(frames, rate);
    if (!hits.length) { toast(tr('rev.tcNotFound', { tc: label }), 'warn'); return; }
    const now = this.video.currentTime || 0;
    const next = hits.find((x) => x > now + 0.02) ?? hits[0];
    this.video.pause();
    this.video.currentTime = clamp(next + 0.001, 0, this.duration || next + 1);
    if (hits.length > 1) toast(tr('rev.tcFound', { tc: label, n: hits.length }), 'info', 3500);
  }

  findEvent(id) {
    return this.take ? this.take.events.find((e) => e.id === id) : null;
  }

  /** Índice de la última orden filtrada con t ≤ tiempo */
  indexAt(t) {
    let lo = 0;
    let hi = this.filtered.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.filtered[mid].t <= t + 0.0005) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  updateCurrent(t, force = false) {
    const idx = this.indexAt(t);
    const id = idx >= 0 ? this.filtered[idx].id : null;
    if (id === this.currentId && !force) return;
    this.currentId = id;
    this.list.update(true);
    if (idx >= 0 && store.get('review.autoScroll') && performance.now() - this.userScrollAt > 2500 && !this.video.paused) {
      this.list.scrollToIndex(idx);
    }
  }

  /* ------------------------------ Reproducción ------------------------------ */
  seekTo(t) {
    const pre = Number(store.get('review.preroll')) || 0;
    // +1 ms para caer dentro del fotograma de la orden y que su marca ya se vea
    this.video.currentTime = clamp(t - pre + 0.001, 0, this.duration || t + 1);
  }

  togglePlay() {
    if (this.video.paused) this.video.play().catch(() => {});
    else this.video.pause();
  }

  step(sec) { this.video.pause(); this.video.currentTime = clamp(this.video.currentTime + sec, 0, this.duration || 1e9); }

  /* ---- Botons − i +: un toc salta; mantenint-los premuts es tria quants segons (1, 5, 10…) ---- */
  jumpStep() {
    const s = Number(store.get('review.jumpStep'));
    return Number.isFinite(s) && s > 0 ? s : 1;
  }

  renderJump() {
    const n = fmtSeconds(this.jumpStep());
    for (const b of $$('[data-step]')) {
      const back = Number(b.dataset.step) < 0;
      const label = tr(back ? 'rev.backN' : 'rev.fwdN', { n });
      b.textContent = `${back ? '−' : '+'}${n} s`;
      b.setAttribute('aria-label', label);
      b.title = `${label}. ${tr('rev.jumpHold')}`;
    }
  }

  setJump(sec) {
    const v = Math.round(clamp(sec, 0.1, 3600) * 10) / 10;
    store.set('review.jumpStep', v);
    this.renderJump();
    toast(tr('rev.jumpSet', { n: fmtSeconds(v) }), 'ok', 2000);
  }

  bindJump() {
    const HOLD = 550; // ms per obrir l'elecció
    for (const b of $$('[data-step]')) {
      let timer = null;
      let held = false;
      let x0 = 0;
      let y0 = 0;
      const stop = () => { clearTimeout(timer); timer = null; };
      b.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        held = false;
        x0 = e.clientX;
        y0 = e.clientY;
        stop();
        timer = setTimeout(() => { timer = null; held = true; this.openJump(b); }, HOLD);
      });
      // Si el dit es mou (s'està desplaçant la pàgina), no és mantenir premut
      b.addEventListener('pointermove', (e) => { if (timer && Math.hypot(e.clientX - x0, e.clientY - y0) > 12) stop(); });
      for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
      // Clic dret o tecla de menú: també obre l'elecció (i, en mantenir premut, sense el menú del navegador)
      b.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        if (timer || e.pointerType === 'touch') return;
        held = true;
        this.openJump(b);
      });
      b.addEventListener('click', (e) => {
        if (held) { held = false; e.preventDefault(); return; }
        this.step(Number(b.dataset.step) * this.jumpStep());
      });
    }
    this.renderJump();
  }

  openJump(btn) {
    if (this.jumpDlg) return;
    const cur = this.jumpStep();
    const presets = [1, 2, 5, 10, 15, 30, 60];
    const input = el('input', {
      class: 'input input-sm input-mono', type: 'text', inputmode: 'decimal', autocomplete: 'off',
      value: presets.includes(cur) ? '' : fmtSeconds(cur), placeholder: '3', 'aria-label': tr('rev.jumpOther'),
    });
    const chips = el('div', { class: 'jump-chips', role: 'group', 'aria-label': tr('rev.jumpTitle') },
      ...presets.map((n) => el('button', {
        type: 'button', class: `btn btn-sm${n === cur ? ' btn-primary' : ''}`, 'aria-pressed': String(n === cur), dataset: { s: String(n) },
      }, `${fmtSeconds(n)} s`)));
    const dlg = el('dialog', { class: 'dialog jump-dialog', 'aria-labelledby': 'jumpTitle' },
      el('form', { method: 'dialog' },
        el('h2', { id: 'jumpTitle', class: 'jump-title' }, tr('rev.jumpTitle')),
        el('p', { class: 'help' }, tr('rev.jumpHelp')),
        chips,
        el('label', { class: 'jump-other' }, el('span', {}, tr('rev.jumpOther')), input, el('span', {}, 's')),
        el('div', { class: 'dialog-actions' },
          el('button', { value: 'cancel', class: 'btn' }, tr('btn.cancel')),
          el('button', { value: 'ok', class: 'btn btn-primary' }, tr('btn.ok')))));
    chips.addEventListener('click', (e) => {
      const c = e.target.closest('[data-s]');
      if (!c) return;
      this.setJump(Number(c.dataset.s));
      dlg.close('chosen');
    });
    // Intro al camp: és «D'acord», no el primer botó del formulari
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); dlg.close('ok'); } });
    dlg.addEventListener('close', () => {
      if (dlg.returnValue === 'ok') {
        const v = parseFloat(String(input.value).trim().replace(',', '.'));
        if (Number.isFinite(v) && v > 0) this.setJump(v);
        else if (input.value.trim()) toast(tr('rev.jumpBad'), 'error', 4000);
      }
      dlg.remove();
      this.jumpDlg = null;
      btn.focus();
    });
    document.body.append(dlg);
    this.jumpDlg = dlg;
    dlg.showModal();
  }

  frame(n) { this.step(n / this.fps); }

  jumpEvent(dir) {
    if (!this.filtered.length) return;
    const t = this.video.currentTime;
    let idx = this.indexAt(t);
    if (dir > 0) idx = Math.min(this.filtered.length - 1, idx + 1);
    else {
      if (idx >= 0 && Math.abs(this.filtered[idx].t - t) < 0.01) idx--;
      idx = Math.max(0, idx);
    }
    const ev = this.filtered[idx];
    this.selectedId = ev.id;
    this.video.pause();
    this.seekTo(ev.t);
    this.list.scrollToIndex(idx);
  }

  drawFrame() {
    if (!this.take) return;
    const v = this.video;
    const t = v.currentTime || 0;
    const c = this.overlay;
    this.octx.clearRect(0, 0, c.width, c.height);
    const ext = this.extTc(t);
    if (this.version === 'clean' && store.get('review.showOverlay')) {
      const ov = store.get('overlay');
      drawOverlay(this.octx, c.width, c.height, {
        ...this.noteHooks(),
        time: t, model: this.model, sources: this.sources, overlay: ov, fps: this.fps,
        extTc: ov.extTc ? ext : null,
        exclude: new Set(store.get('render.exclude') || []),
        timecode: ov.timecode, clock: ov.clock, clockMs: (tt) => wallClockAt(this.take, tt),
        showTitle: ov.title, title: this.take.project || store.get('project.name'),
        timeLabel: (at) => fmtTime(at, 2),
      });
    }
    $('#reviewTc').textContent = fmtTC(t, this.fps);
    if (this.tcTrack) {
      const box = $('#reviewTcExt');
      box.dataset.state = ext ? 'run' : 'none';
      $('#reviewTcDigits').textContent = ext ? ext.text : '--:--:--:--';
      $('#reviewTcTag').textContent = ext ? ext.tag : X.extTcTag(this.take, t);
    }
    this.updateCurrent(t);
    this.drawTimeline();
  }

  loop() {
    this.drawFrame();
    if (!this.video.paused && !this.video.ended) this.raf = requestAnimationFrame(() => this.loop());
  }

  /* ------------------------------ Línea de tiempo ------------------------------ */
  drawTimeline() {
    const cv = this.timeline;
    if (!this.take || !cv.clientWidth) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(cv.clientWidth * dpr);
    const H = Math.round(cv.clientHeight * dpr);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; this.tlDirty = true; }
    const dur = this.duration || this.take.duration || 1;
    if (this.tlDirty) {
      this.tlDirty = false;
      const cache = this.tlCache;
      cache.width = W;
      cache.height = H;
      const g = cache.getContext('2d');
      g.clearRect(0, 0, W, H);
      const lanes = this.sources.filter((s) => this.take.events.some((e) => e.sourceId === s.id));
      const hasNone = this.take.events.some((e) => !this.sourceOf(e));
      const laneCount = Math.max(1, lanes.length + (hasNone ? 1 : 0));
      const pad = 5 * dpr;
      const laneH = (H - pad * 2) / laneCount;
      const laneOf = new Map(lanes.map((s, i) => [s.id, i]));
      for (const e of this.take.events) {
        const s = this.sourceOf(e);
        const lane = s ? laneOf.get(s.id) : lanes.length;
        const x = Math.round((e.t / dur) * W);
        const first = isNote(e) ? noteTags(e, this.tagMap)[0] : null;
        g.fillStyle = first ? first.color : s ? s.color : NONE_COLOR;
        g.fillRect(x, pad + lane * laneH + 1, Math.max(1, Math.round(dpr * 1.5)), Math.max(2, laneH - 2));
      }
    }
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(this.tlCache, 0, 0);
    const x = Math.round(((this.video.currentTime || 0) / dur) * W);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(x - dpr, 0, 2 * dpr, H);
  }

  /* ------------------------------ Edición ------------------------------ */
  openEdit(ev, isNew = false) {
    this.editing = ev;
    this.editIsNew = isNew;
    this.selectedId = ev.id;
    this.video.pause();
    this.seekTo(ev.t);
    const note = isNote(ev);
    $$('#editView .osc-only').forEach((n) => { n.hidden = note; });
    $$('#editView .note-only').forEach((n) => { n.hidden = !note; });
    $('#editTitle').textContent = this.editTitle();
    if (note) {
      this.editTags = new Set(ev.tags || []);
      this.renderEditTags();
      $('#editNoteText').value = noteText(ev);
      $('#editNoteRender').checked = !ev.hidden;
    }
    const sel = $('#editSource');
    sel.replaceChildren(
      ...this.sources.map((s) => el('option', { value: s.id }, s.name)),
      el('option', { value: '' }, tr('edit.unassigned')));
    sel.value = ev.sourceId && this.srcMap.has(ev.sourceId) ? ev.sourceId : '';
    $('#editTime').value = fmtTime(ev.t, 3);
    $('#editAddress').value = ev.address || '';
    $('#editArgs').value = formatArgs(ev.args || []);
    $('#editNote').value = ev.note || '';
    $('#editFlag').textContent = isNew ? tr('edit.new') : ev.edited ? tr('edit.edited') : '';
    this.editThumb = Number.isFinite(ev.thumb) ? ev.thumb : null;
    this.renderOriginal(ev);
    $('#editRestore').hidden = !ev.original;
    $('#editDelete').hidden = isNew;
    $('#editDuplicate').hidden = isNew;
    this.updateEditTc();
    this.renderEditThumb();
    $('#listView').hidden = true;
    $('#editView').hidden = false;
    (note ? $('#editNoteText') : $('#editAddress')).focus({ preventScroll: true });
  }

  editTitle() {
    if (!this.editing || !isNote(this.editing)) return tr('edit.title');
    return tr(this.editIsNew ? 'notes.newTitle' : 'notes.editTitle');
  }

  /** Etiquetes de la nota que s'edita: totes les de la presa i les actuals, activades o no */
  renderEditTags() {
    $('#editTags').replaceChildren(...this.tags.map((g) => el('button', {
      type: 'button', class: 'tagbtn', dataset: { tag: g.id }, 'aria-pressed': String(this.editTags.has(g.id)),
      style: { '--c': g.color, '--tc': contrastText(g.color) },
    }, el('span', { class: 'dot', 'aria-hidden': 'true' }), tagName(g))));
  }

  renderOriginal(ev) {
    const orig = $('#editOriginal');
    if (ev.original) {
      orig.hidden = false;
      const os = this.srcMap.get(ev.original.sourceId);
      const what = isNote(ev) ? noteLine(ev.original, this.tagMap) : `${os ? os.name + '  ' : ''}${ev.original.address} ${formatArgs(ev.original.args)}`;
      orig.textContent = tr('edit.original', { text: `${fmtTime(ev.original.t)}  ${what}` });
    } else orig.hidden = true;
  }

  updateEditTc() {
    const t = parseTime($('#editTime').value, this.fps);
    const ext = Number.isFinite(t) ? this.extTc(t) : null;
    $('#editTc').textContent = Number.isFinite(t)
      ? `${tr('edit.tc', { tc: fmtTC(t, this.fps), f: Math.floor(t * this.fps + 1e-6) })}${ext ? ` ${tr('edit.tcExt', { tc: ext.text })}` : ''}`
      : tr('edit.badTime');
    // La imatge segueix l'instant de l'ordre si no se n'ha triat una altra
    if (!Number.isFinite(this.editThumb)) this.renderEditThumbSoon();
  }

  /** Instant de la imatge a l'editor: el triat a mà o el que diu el camp de temps */
  editThumbTime() {
    if (Number.isFinite(this.editThumb)) return this.editThumb;
    const t = parseTime($('#editTime').value, this.fps);
    if (Number.isFinite(t) && t >= 0) return clamp(t, 0, this.duration || t);
    return this.editing ? this.editing.t : 0;
  }

  /** Vista prèvia de la imatge de l'ordre o la nota que s'edita */
  renderEditThumb() {
    if (!this.editing) return;
    const custom = Number.isFinite(this.editThumb);
    const t = this.editThumbTime();
    $('#editThumbWhen').textContent = tr(custom ? 'edit.imageCustom' : 'edit.imageAuto', { tc: fmtTC(t, this.fps) });
    $('#editThumbReset').hidden = !custom;
    const box = $('#editThumbShow');
    const img = $('#editThumbImg');
    const ms = thumbKey(t);
    this.editThumbMs = ms;
    box.classList.toggle('is-custom', custom);
    const url = this.thumbs.peek(t);
    if (url) {
      img.src = url;
      box.classList.add('is-ready');
      return;
    }
    box.classList.remove('is-ready');
    img.removeAttribute('src');
    this.thumbs.get(t).then((res) => {
      if (!res || !this.editing || this.editThumbMs !== ms) return;
      img.src = res.url;
      box.classList.add('is-ready');
    });
  }

  /** Desa a l'ordre la imatge triada a l'editor; torna true si ha canviat */
  applyEditThumb(ev) {
    const next = Number.isFinite(this.editThumb) ? Math.round(this.editThumb * 1000) / 1000 : null;
    const prev = Number.isFinite(ev.thumb) ? ev.thumb : null;
    if (next === prev) return false;
    if (next === null) delete ev.thumb;
    else ev.thumb = next;
    return true;
  }

  nudge(kind) {
    let t = parseTime($('#editTime').value, this.fps);
    if (!Number.isFinite(t)) t = this.video.currentTime;
    const d = kind === 'frame' ? 1 / this.fps : kind === '-frame' ? -1 / this.fps : Number(kind);
    t = clamp(t + d, 0, this.duration || t + 1);
    $('#editTime').value = fmtTime(t, 3);
    this.updateEditTc();
    this.video.pause();
    this.seekTo(t);
  }

  closeEdit() {
    this.editing = null;
    $('#editView').hidden = true;
    $('#listView').hidden = false;
  }

  saveEdit() {
    const ev = this.editing;
    if (!ev) return;
    let t = parseTime($('#editTime').value, this.fps);
    if (!Number.isFinite(t) || t < 0) { toast(tr('edit.checkTime'), 'error'); return; }
    // El camp mostra mil·lisegons: si no s'ha tocat, l'ordre es queda a l'instant exacte (i no surt com a editada)
    if (!this.editIsNew && Math.abs(t - ev.t) < 0.0005) t = ev.t;
    if (isNote(ev)) { this.saveNoteEdit(ev, t); return; }
    const address = $('#editAddress').value.trim() || '/';
    if (!address.startsWith('/')) { toast(tr('edit.badAddress'), 'error'); return; }
    const next = {
      t: clamp(t, 0, this.duration || t),
      sourceId: $('#editSource').value || null,
      address,
      args: parseArgsText($('#editArgs').value),
    };
    const note = $('#editNote').value.trim();
    const changed = next.t !== ev.t || next.sourceId !== ev.sourceId || next.address !== ev.address
      || JSON.stringify(next.args) !== JSON.stringify(ev.args || []);
    if (!this.editIsNew && changed && !ev.original) {
      ev.original = { t: ev.t, sourceId: ev.sourceId, address: ev.address, args: ev.args };
    }
    Object.assign(ev, next);
    if (note) ev.note = note; else delete ev.note;
    if (!this.editIsNew && changed) ev.edited = true;
    const imageChanged = this.applyEditThumb(ev);
    if (this.editIsNew) this.take.events.push(ev);
    this.closeEdit();
    this.rebuild();
    this.renderMeta();
    this.persist();
    this.seekTo(ev.t);
    const idx = this.filtered.indexOf(ev);
    if (idx >= 0) this.list.scrollToIndex(idx);
    toast(tr(this.editIsNew ? 'edit.added' : changed || imageChanged ? 'edit.updated' : 'edit.noChanges'), 'ok', 2200);
  }

  saveNoteEdit(ev, t) {
    const text = $('#editNoteText').value.trim();
    const tags = this.tags.filter((g) => this.editTags.has(g.id)).map((g) => g.id);
    if (!text && !tags.length) { toast(tr('notes.emptyErr'), 'error'); return; }
    const next = { t: clamp(t, 0, this.duration || t), args: text ? [{ t: 's', v: text }] : [], tags };
    const changed = next.t !== ev.t || JSON.stringify(next.args) !== JSON.stringify(ev.args || [])
      || JSON.stringify(next.tags) !== JSON.stringify(ev.tags || []);
    if (!this.editIsNew && changed && !ev.original) {
      ev.original = { t: ev.t, sourceId: ev.sourceId, address: ev.address, args: ev.args, tags: (ev.tags || []).slice() };
    }
    Object.assign(ev, next, { sourceId: NOTE_SOURCE, address: '/nota' });
    if ($('#editNoteRender').checked) delete ev.hidden; else ev.hidden = true;
    if (!this.editIsNew && changed) ev.edited = true;
    const imageChanged = this.applyEditThumb(ev);
    // La presa es queda una còpia de les etiquetes que fa servir (per si després s'esborren o es canvien)
    const own = this.take.tags || (this.take.tags = []);
    for (const id of tags) if (!own.some((g) => g.id === id) && this.tagMap.has(id)) own.push({ ...this.tagMap.get(id) });
    if (this.editIsNew) this.take.events.push(ev);
    this.closeEdit();
    this.rebuild();
    this.renderMeta();
    this.persist();
    this.seekTo(ev.t);
    const idx = this.filtered.indexOf(ev);
    if (idx >= 0) this.list.scrollToIndex(idx);
    toast(tr(this.editIsNew ? 'edit.added' : changed || imageChanged ? 'edit.updated' : 'edit.noChanges'), 'ok', 2200);
  }

  deleteEditing() {
    const ev = this.editing;
    if (!ev) return;
    const i = this.take.events.indexOf(ev);
    if (i >= 0) this.take.events.splice(i, 1);
    this.closeEdit();
    this.rebuild();
    this.renderMeta();
    this.persist();
    toast(tr('edit.deleted'), 'info', 6000, {
      label: tr('btn.undo'),
      fn: () => { this.take.events.push(ev); this.rebuild(); this.renderMeta(); this.persist(); },
    });
  }

  restoreEditing() {
    const ev = this.editing;
    if (!ev || !ev.original) return;
    Object.assign(ev, ev.original);
    delete ev.original;
    delete ev.edited;
    this.closeEdit();
    this.rebuild();
    this.persist();
    this.seekTo(ev.t);
    toast(tr('edit.restored'), 'ok', 2200);
  }

  duplicateEditing() {
    const ev = this.editing;
    if (!ev) return;
    const copy = { ...JSON.parse(JSON.stringify(ev)), id: uid(), manual: true };
    delete copy.original;
    delete copy.edited;
    this.closeEdit();
    this.openEdit(copy, true);
  }

  addEventNow() {
    if (!this.take) return;
    const pick = this.filter !== 'all' && this.filter !== 'none' ? this.filter
      : (this.sources.find((s) => !s.builtin) || this.sources[0] || {}).id;
    const ev = { id: uid(), t: this.video.currentTime || 0, sourceId: pick || null, address: '/marca', args: [], manual: true, wall: null };
    this.openEdit(ev, true);
  }

  /** Nota nova a la posició del vídeo (amb l'etiqueta del filtre, si n'hi ha) */
  addNoteNow() {
    if (!this.take) return;
    const tag = this.tagFilter && this.tagFilter !== NO_TAG ? [this.tagFilter] : [];
    const ev = { id: uid(), t: this.video.currentTime || 0, sourceId: NOTE_SOURCE, address: '/nota', args: [], tags: tag, wall: null };
    this.openEdit(ev, true);
  }

  editCurrent() {
    const ev = this.findEvent(this.selectedId) || this.findEvent(this.currentId);
    if (ev) this.openEdit(ev);
  }

  async saveNow() {
    if (!this.take) return;
    this.take.updatedAt = Date.now();
    try { await storage.saveTake(this.take); } catch (err) { toast(tr('rev.saveFail', { msg: err.message }), 'error'); }
    this.emit('changed', this.take);
  }

  /* ------------------------------ Acciones de toma ------------------------------ */
  async download() {
    const blob = await loadTakeBlob(this.take, this.version);
    if (!blob) return;
    const suffix = this.version === 'live' ? `_${tr('file.live')}` : this.version === 'render' ? '_final' : '';
    // La finestra «Desa o envia» (dispositiu, carpeta, pont, núvol o compartir)
    this.emit('save', { blob, name: `${X.baseName(this.take)}${suffix}.${extForMime(blob.type)}` });
  }

  exportAs(kind) {
    if (kind === 'xlsx' || kind === 'notes-xlsx') { this.exportXlsx(kind); return; }
    const t = this.take;
    const name = X.baseName(t);
    const exclude = new Set(store.get('render.exclude') || []);
    const exTags = new Set(store.get('render.excludeTags') || []);
    const { hide, textOf, positionOf } = this.noteHooks();
    const ov = store.get('overlay');
    const orders = tr('file.orders');
    const notes = tr('file.notes');
    const map = {
      json: () => [X.toProjectJSON(t, this.sources, this.tags), 'application/json', 'json', orders],
      csv: () => [X.toCSV(t, this.sources, this.tags), 'text/csv', 'csv', orders],
      srt: () => [X.toSRT(t, this.sources, exclude, { hide, textOf }), 'application/x-subrip', 'srt', orders],
      vtt: () => [X.toVTT(t, this.sources, exclude, { hide, textOf }), 'text/vtt', 'vtt', orders],
      ass: () => [X.toASS(t, this.sources, { exclude, width: this.overlay.width, height: this.overlay.height, overlay: ov, timecode: ov.timecode, fps: this.fps, hide, textOf, positionOf }), 'text/plain', 'ass', orders],
      'notes-txt': () => [X.toNotesTXT(t, this.tags), 'text/plain', 'txt', notes],
      'notes-csv': () => [X.toNotesCSV(t, this.tags, exTags), 'text/csv', 'csv', notes],
    };
    const [text, type, ext, suffix] = map[kind]();
    // Mateixa finestra «Desa o envia» que els vídeos: dispositiu, carpeta, pont, núvol o compartir
    this.emit('save', { blob: new Blob([text], { type: `${type};charset=utf-8` }), name: `${name}_${suffix}.${ext}`, kind: 'export' });
  }

  /** Taula o notes en Excel, amb la miniatura del fotograma de cada fila a la columna «Imatge» */
  async exportXlsx(kind) {
    if (!this.take) return;
    if (this.exporting) { toast(tr('xlsx.busy'), 'warn'); return; }
    this.exporting = true;
    const take = this.take;
    const notesOnly = kind === 'notes-xlsx';
    const list = notesOnly ? X.notesOf(take) : take.events.slice();
    const total = list.length;
    const prog = progressToast(tr('xlsx.making', { n: 0, total }));
    const images = new Map();
    let done = 0;
    let missing = 0;
    try {
      // La mida de les miniatures surt del vídeo: primer, que estigui obert
      await this.thumbs.ready;
      await Promise.all(list.map(async (ev) => {
        const res = await this.thumbs.get(thumbTime(ev));
        done++;
        if (done === total || done % 3 === 0) prog.set(tr('xlsx.making', { n: done, total }));
        if (!res) { missing++; return; }
        images.set(ev.id, { bytes: new Uint8Array(await res.blob.arrayBuffer()), w: this.thumbs.size.w, h: this.thumbs.size.h });
      }));
      if (this.take !== take) return;
      const blob = notesOnly
        ? X.toNotesXLSX(take, this.tags, new Set(store.get('render.excludeTags') || []), images)
        : X.toXLSX(take, this.sources, this.tags, images);
      const suffix = tr(notesOnly ? 'file.notes' : 'file.orders');
      this.emit('save', { blob, name: `${X.baseName(take)}_${suffix}.xlsx`, kind: 'export' });
      if (missing) toast(tr('xlsx.noImages', { n: missing }), 'warn', 6000);
    } finally {
      prog.done();
      this.exporting = false;
    }
  }

  async rename() {
    const name = await promptDialog(tr('rev.renamePrompt'), this.take.name);
    if (name === null || !name.trim()) return;
    this.take.name = name.trim();
    await this.saveNow();
    await this.refresh(this.take.id);
  }

  async remove() {
    const ok = await confirmDialog(tr('rev.deleteConfirm', { name: this.take.name }), { ok: tr('btn.delete'), danger: true });
    if (!ok) return;
    await storage.deleteTake(this.take);
    this.thumbs.close();
    this.take = null;
    this.video.removeAttribute('src');
    this.video.load();
    await this.refresh();
    toast(tr('rev.deleted'), 'ok');
  }

  async shift(sourceId, ms) {
    let n = 0;
    for (const e of this.take.events) {
      if (sourceId === 'all' || e.sourceId === sourceId) {
        if (!e.original) e.original = { t: e.t, sourceId: e.sourceId, address: e.address, args: e.args };
        e.t = Math.max(0, e.t + ms / 1000);
        e.edited = true;
        n++;
      }
    }
    this.rebuild();
    this.persist();
    this.drawFrame();
    toast(tr('rev.shifted', { n, ms: `${ms > 0 ? '+' : ''}${ms}` }), 'ok');
  }

  async importFiles(videoFile, jsonFile) {
    let meta = null;
    if (jsonFile) {
      try { meta = JSON.parse(await jsonFile.text()); } catch { toast(tr('rev.badJson'), 'error'); return; }
    }
    const mt = (meta && meta.take) || {};
    const take = {
      id: uid(),
      name: mt.name || videoFile.name.replace(/\.[^.]+$/, ''),
      project: mt.project || store.get('project.name'),
      createdAt: Date.now(),
      status: 'done',
      imported: true,
      mimeType: videoFile.type || mt.mimeType || 'video/mp4',
      hasLive: false,
      width: mt.width || 0,
      height: mt.height || 0,
      fps: mt.fps || 30,
      duration: mt.duration || 0,
      size: videoFile.size,
      events: ((meta && meta.events) || []).map((e) => ({ ...e, id: e.id || uid() })),
      sources: (meta && meta.sources) || store.get('sources'),
      tags: (meta && meta.tags) || [],
      segments: mt.segments || [],
      startedAtWall: mt.startedAtWall || null,
      tc: mt.tc && Array.isArray(mt.tc.track) ? mt.tc : null,
    };
    if (IS_PLAYER && meta) adoptProject(meta);
    await storage.saveTake(take);
    await storage.putBlob(take.id, 'clean', videoFile);
    await this.refresh(take.id);
    toast(tr('rev.imported', { name: take.name, orders: tn('n.orders', take.events.length) }), 'ok');
  }

  /* ------------------------------ Eventos de la interfaz ------------------------------ */
  bind() {
    const v = this.video;
    v.addEventListener('play', () => { $('#playIcon').setAttribute('href', '#i-pause'); this.loop(); });
    v.addEventListener('pause', () => { $('#playIcon').setAttribute('href', '#i-play'); this.drawFrame(); });
    ['seeked', 'timeupdate', 'loadeddata'].forEach((ev) => v.addEventListener(ev, () => { if (v.paused) this.drawFrame(); }));

    $('#takeSelect').addEventListener('change', (e) => this.loadTake(e.target.value));
    $('#versionSelect').addEventListener('change', (e) => { this.version = e.target.value; this.loadVideo(); });
    $('#btnPlay').addEventListener('click', () => this.togglePlay());
    this.bindJump();
    $$('[data-frame]').forEach((b) => b.addEventListener('click', () => this.frame(Number(b.dataset.frame))));
    $('#rate').addEventListener('change', (e) => { v.playbackRate = Number(e.target.value); });

    // Línea de tiempo: tocar o arrastrar para saltar
    const tl = this.timeline;
    const seekFromPointer = (e) => {
      const r = tl.getBoundingClientRect();
      const p = clamp((e.clientX - r.left) / r.width, 0, 1);
      v.currentTime = p * (this.duration || 0);
    };
    tl.addEventListener('pointerdown', (e) => { tl.setPointerCapture(e.pointerId); this.scrubbing = true; seekFromPointer(e); });
    tl.addEventListener('pointermove', (e) => { if (this.scrubbing) seekFromPointer(e); });
    tl.addEventListener('pointerup', () => { this.scrubbing = false; });
    window.addEventListener('resize', debounce(() => { this.tlDirty = true; this.drawTimeline(); }, 150));

    // Filtros y búsqueda
    $('#filterTabs').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-filter]');
      if (!b) return;
      this.filter = b.dataset.filter;
      $$('#filterTabs button').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
      this.renderTagFilter();
      this.applyFilter();
    });
    $('#tagFilter').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tag]');
      if (!b) return;
      this.tagFilter = b.dataset.tag || null;
      this.renderTagFilter();
      this.applyFilter();
    });
    $('#eventSearch').addEventListener('input', debounce((e) => { this.query = e.target.value; this.applyFilter(); }, 150));

    // Lista: clic = saltar al instante; lápiz = editar
    const listEl = $('#eventList');
    ['wheel', 'touchstart', 'pointerdown'].forEach((t) => listEl.addEventListener(t, () => { this.userScrollAt = performance.now(); }, { passive: true }));
    listEl.addEventListener('click', (e) => {
      const vis = e.target.closest('[data-vis]');
      if (vis) { const ev = this.findEvent(vis.dataset.vis); if (ev) this.toggleHidden(ev); return; }
      const edit = e.target.closest('[data-edit]');
      if (edit) { const ev = this.findEvent(edit.dataset.edit); if (ev) this.openEdit(ev); return; }
      const main = e.target.closest('[data-id]');
      if (main) {
        const ev = this.findEvent(main.dataset.id);
        if (!ev) return;
        this.selectedId = ev.id;
        this.seekTo(ev.t);
        this.list.update(true);
      }
    });

    $('#btnAddEvent').addEventListener('click', () => this.addEventNow());
    $('#btnAddNote').addEventListener('click', () => this.addNoteNow());
    $('#editTags').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tag]');
      if (!b) return;
      const id = b.dataset.tag;
      if (this.editTags.has(id)) this.editTags.delete(id); else this.editTags.add(id);
      b.setAttribute('aria-pressed', String(this.editTags.has(id)));
    });
    $('#tcTools').addEventListener('submit', (e) => { e.preventDefault(); this.gotoTc($('#gotoTc').value); });
    $('#reviewTc').addEventListener('click', () => this.openTimeEdit());
    const timeInput = $('#reviewTcInput');
    timeInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this.commitTimeEdit(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.closeTimeEdit(); $('#reviewTc').focus(); }
    });
    // Si es toca a fora sense confirmar, el rellotge torna com estava
    timeInput.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== timeInput) this.closeTimeEdit(); }, 150));
    $('#btnShift').addEventListener('click', () => {
      const sel = $('#shiftSource');
      sel.replaceChildren(el('option', { value: 'all' }, tr('shift.allSources')), ...this.sources.map((s) => el('option', { value: s.id }, s.name)));
      if (this.filter !== 'all' && this.filter !== 'none') sel.value = this.filter;
      const dlg = $('#shiftDialog');
      dlg.returnValue = '';
      dlg.showModal();
      dlg.addEventListener('close', () => {
        const ms = Number($('#shiftMs').value);
        if (dlg.returnValue === 'ok' && ms) this.shift(sel.value, ms);
      }, { once: true });
    });

    // Formulario de edición
    $('#editView').addEventListener('submit', (e) => { e.preventDefault(); this.saveEdit(); });
    $('#editCancel').addEventListener('click', () => this.closeEdit());
    $('#editDelete').addEventListener('click', () => this.deleteEditing());
    $('#editRestore').addEventListener('click', () => this.restoreEditing());
    $('#editDuplicate').addEventListener('click', () => this.duplicateEditing());
    $('#editUseNow').addEventListener('click', () => { $('#editTime').value = fmtTime(v.currentTime, 3); this.updateEditTc(); });
    $('#editTime').addEventListener('input', () => this.updateEditTc());
    $('#editTime').addEventListener('change', () => { const t = parseTime($('#editTime').value, this.fps); if (Number.isFinite(t)) this.seekTo(t); });
    $$('[data-nudge]').forEach((b) => b.addEventListener('click', () => this.nudge(b.dataset.nudge)));
    // Imatge de l'ordre: el fotograma que es veu ara al vídeo, o tornar al de l'instant de l'ordre
    $('#editThumbUse').addEventListener('click', () => {
      this.video.pause();
      this.editThumb = clamp(this.video.currentTime || 0, 0, this.duration || 1e9);
      this.renderEditThumb();
    });
    $('#editThumbReset').addEventListener('click', () => { this.editThumb = null; this.renderEditThumb(); });
    $('#editThumbShow').addEventListener('click', () => {
      this.video.pause();
      this.video.currentTime = clamp(this.editThumbTime() + 0.001, 0, this.duration || 1e9);
    });

    // Acciones de toma
    $('#btnTakeDownload').addEventListener('click', () => this.download());
    $$('[data-export]').forEach((b) => b.addEventListener('click', () => { b.closest('details').open = false; this.exportAs(b.dataset.export); }));
    $('#btnTakeRename').addEventListener('click', () => this.rename());
    $('#btnTakeDelete').addEventListener('click', () => this.remove());
    const openImport = () => {
      const dlg = $('#importDialog');
      dlg.returnValue = '';
      dlg.showModal();
      dlg.addEventListener('close', () => {
        const vf = $('#importVideo').files[0];
        const jf = $('#importJson').files[0];
        if (dlg.returnValue === 'ok') {
          if (vf) this.importFiles(vf, jf);
          else toast(tr('rev.pickVideo'), 'warn');
        }
        $('#importVideo').value = '';
        $('#importJson').value = '';
      }, { once: true });
    };
    $('#btnImport').addEventListener('click', openImport);
    $('#btnImportEmpty').addEventListener('click', openImport);

    store.on('sources', () => { if (this.take) { this.refreshSources(); this.rebuild(); this.drawFrame(); } });
    store.on('overlay', () => this.drawFrame());
    store.on('render.exclude', () => { this.list.update(true); this.drawFrame(); });
    store.on('render.excludeTags', () => { this.list.update(true); this.drawFrame(); });
    store.on('notes', () => {
      if (!this.take) return;
      this.refreshSources();
      this.rebuild();
      this.drawFrame();
      if (this.editing && isNote(this.editing)) this.renderEditTags();
    });
    store.on('review.showOverlay', () => this.drawFrame());
  }

  /** Atajos de teclado (solo con la pestaña Revisión visible) */
  onKey(e) {
    if (!this.take || !$('#editView').hidden) return false;
    switch (e.key) {
      case ' ': case 'k': this.togglePlay(); return true;
      case 'ArrowLeft': if (e.shiftKey) this.step(-1); else this.frame(-1); return true;
      case 'ArrowRight': if (e.shiftKey) this.step(1); else this.frame(1); return true;
      case 'ArrowUp': this.jumpEvent(-1); return true;
      case 'ArrowDown': this.jumpEvent(1); return true;
      case 'j': this.step(-5); return true;
      case 'l': this.step(5); return true;
      case 'e': this.editCurrent(); return true;
      case 'n': this.addEventNow(); return true;
      case 'a': this.addNoteNow(); return true;
      default: return false;
    }
  }
}
