// Notes de direcció: etiquetes amb nom i color (Utilleria, Maquinària, Regidoria…), notes preses mentre es
// grava i la finestra per configurar les etiquetes.
// Una nota és una ordre més de la presa (font «notes», adreça /nota, el text com a argument i les etiquetes a
// `tags`): surt a Revisió i, si es tria, al render i als subtítols, però mai al vídeo que s'està gravant.
import { el, toast, uid, nowMs, fmtTime, contrastText, debounce, confirmDialog } from './util.js';
import { store, tagName, defaultTags, positions, MAX_TAGS, NO_TAG, NOTES_SOURCE, POSITION_KEYS } from './store.js';
import { t } from './i18n.js';

export const NOTE_SOURCE = NOTES_SOURCE.id;
export const isNote = (ev) => Boolean(ev) && ev.sourceId === NOTE_SOURCE;

/** Text escrit d'una nota ('' si només té etiquetes) */
export function noteText(ev) {
  return ((ev && ev.args) || []).map((a) => (a && a.v != null ? String(a.v) : '')).join(' ').trim();
}

export function tagMap(tags) {
  return new Map((tags || []).map((g) => [g.id, g]));
}

/** Etiquetes d'una nota, amb el nom i el color que toquen (les desconegudes es deixen de banda) */
export function noteTags(ev, map) {
  return ((ev && ev.tags) || []).map((id) => map.get(id)).filter(Boolean);
}

/** «Maquinària · Utilleria: la plataforma no baixa» */
export function noteLine(ev, map) {
  const names = noteTags(ev, map).map(tagName).join(' · ');
  const text = noteText(ev);
  if (names && text) return `${names}: ${text}`;
  return names || text || t('notes.empty');
}

/** Surt al render (i a la revisió amb marques)? Es poden amagar una a una o per etiqueta. Les ordres OSC, sempre. */
export function noteShown(ev, excludeTags) {
  if (!isNote(ev)) return true;
  if (ev.hidden) return false;
  const ids = ev.tags && ev.tags.length ? ev.tags : [NO_TAG];
  return ids.some((id) => !excludeTags.has(id));
}

/** Opcions de drawOverlay per a les notes: quines s'amaguen, el text i el color de la barra de cada una */
export function overlayHooks(tags, excludeTags) {
  const map = tags instanceof Map ? tags : tagMap(tags);
  const ex = excludeTags instanceof Set ? excludeTags : new Set(excludeTags || []);
  return {
    hide: (ev) => !noteShown(ev, ex),
    textOf: (ev) => (isNote(ev) ? noteLine(ev, map) : null),
    colorOf: (ev) => {
      if (!isNote(ev)) return null;
      const first = noteTags(ev, map)[0];
      return first ? first.color : NOTES_SOURCE.color;
    },
    positionOf: (ev) => notePosition(ev, map, ex),
  };
}

/**
 * Lloc de la nota a la imatge: el de la primera etiqueta de la llista que en té un de propi i surt al render;
 * si cap no en té, null (la posició general de les notes).
 */
export function notePosition(ev, map, excludeTags = new Set()) {
  if (!isNote(ev) || !ev.tags || !ev.tags.length) return null;
  const has = new Set(ev.tags);
  for (const g of map.values()) {
    if (has.has(g.id) && POSITION_KEYS.includes(g.position) && !excludeTags.has(g.id)) return g.position;
  }
  return null;
}

export function tagChip(tag) {
  return el('span', { class: 'chip', style: { '--c': tag.color, '--tc': contrastText(tag.color) } }, tagName(tag));
}

/* ======================= Pestanya Marques (1.12.4; abans Gravar): prendre notes ======================= */
export class NoteTaker {
  /** recorder: TakeRecorder; timecode: per mostrar el TC extern de la nota en curs */
  constructor({ recorder, timecode }) {
    this.recorder = recorder;
    this.timecode = timecode;
    this.draft = null; // { clientMs, at, tc, tags:Set }
    this.recent = [];
    this.box = document.getElementById('noteTags');
    this.input = document.getElementById('noteText');
    this.when = document.getElementById('noteWhen');
    this.saveBtn = document.getElementById('btnNoteSave');
    this.cancelBtn = document.getElementById('btnNoteCancel');
    this.recentList = document.getElementById('noteRecent');
    this.bind();
    this.render();
  }

  get tags() { return store.get('notes.tags') || []; }

  get active() { return this.recorder.state === 'recording' || this.recorder.state === 'paused'; }

  bind() {
    this.box.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tag]');
      if (b) this.toggle(b.dataset.tag);
    });
    // L'instant de la nota és el del primer toc o la primera lletra, no el de quan es desa
    this.input.addEventListener('input', () => { if (this.input.value.trim()) this.begin(); this.updateDraft(); });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); this.commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); this.cancel(); this.input.blur(); }
    });
    this.saveBtn.addEventListener('click', () => this.commit());
    this.cancelBtn.addEventListener('click', () => this.cancel());
    document.getElementById('btnNoteTags').addEventListener('click', () => openTagsDialog());
    store.on('notes', () => this.render());
  }

  /** Comença una nota en aquest instant (si no n'hi ha cap en curs) */
  begin() {
    if (this.draft || !this.active) return this.draft;
    const clientMs = nowMs();
    let tc = '';
    try {
      const x = this.timecode && this.timecode.at ? this.timecode.at(clientMs) : null;
      if (x && x.state === 'run') tc = x.text;
    } catch { /* sense timecode extern */ }
    this.draft = { clientMs, at: Math.max(0, this.recorder.videoTimeAt(clientMs)), tc, tags: new Set() };
    this.updateDraft();
    return this.draft;
  }

  toggle(id) {
    if (!this.active) { toast(t('notes.needRec'), 'warn', 2500); return; }
    this.begin();
    if (this.draft.tags.has(id)) this.draft.tags.delete(id);
    else this.draft.tags.add(id);
    this.updateDraft();
  }

  /** Tecles 1–9 */
  toggleIndex(i) {
    const g = this.tags[i];
    if (g) this.toggle(g.id);
  }

  /** Tecla N: comença una nota i porta el cursor al text */
  focusText() {
    if (!this.active) { toast(t('notes.needRec'), 'warn', 2500); return; }
    this.begin();
    this.input.focus();
  }

  /** Desa la nota en curs. També es crida en aturar la gravació, perquè no se'n perdi cap. */
  commit() {
    const text = this.input.value.trim();
    if (!this.draft && text) this.begin();
    const d = this.draft;
    if (!d) return null;
    if (!d.tags.size && !text) { this.cancel(); return null; }
    const ev = this.recorder.addEvent({
      sourceId: NOTE_SOURCE, address: '/nota', args: text ? [{ t: 's', v: text }] : [], from: 'nota', port: null,
      clientMs: d.clientMs, tags: this.tags.filter((g) => d.tags.has(g.id)).map((g) => g.id), keep: true,
    });
    this.draft = null;
    this.input.value = '';
    this.updateDraft();
    if (ev) {
      this.recent.unshift(ev);
      this.recent.length = Math.min(this.recent.length, 3);
      this.renderRecent();
      toast(t('notes.saved'), 'ok', 1500);
    }
    return ev;
  }

  cancel() {
    this.draft = null;
    this.input.value = '';
    this.updateDraft();
  }

  /** Nota que ha arribat del mando remoto: surt a la llista de darreres notes amb qui l'ha escrita */
  addRemote(ev) {
    this.recent.unshift(ev);
    this.recent.length = Math.min(this.recent.length, 3);
    this.renderRecent();
  }

  /** Nova presa: es buida la llista de darreres notes */
  onStart() {
    this.draft = null;
    this.recent = [];
    this.input.value = '';
    this.render();
  }

  /** L'estat de la gravació ha canviat */
  updateState() {
    if (!this.active && this.draft) this.cancel();
    this.render();
  }

  render() {
    const tags = this.tags;
    const on = this.active;
    const sel = this.draft ? this.draft.tags : new Set();
    this.box.replaceChildren(...tags.map((g, i) => el('button', {
      type: 'button', class: 'tagbtn', disabled: !on, dataset: { tag: g.id }, 'aria-pressed': String(sel.has(g.id)),
      style: { '--c': g.color, '--tc': contrastText(g.color) }, title: i < 9 ? t('notes.key', { n: i + 1 }) : null,
    }, el('span', { class: 'dot', 'aria-hidden': 'true' }), tagName(g))));
    if (!tags.length) this.box.append(el('p', { class: 'help' }, t('notes.noTags')));
    this.input.disabled = !on;
    this.input.placeholder = t(on ? 'notes.placeholder' : 'notes.placeholderOff');
    this.updateDraft();
    this.renderRecent();
  }

  updateDraft() {
    const d = this.draft;
    const has = Boolean(d) || Boolean(this.input.value.trim());
    this.saveBtn.disabled = !this.active || !has;
    this.cancelBtn.hidden = !d;
    this.when.hidden = !d;
    if (d) this.when.textContent = t(d.tc ? 'notes.draftTc' : 'notes.draft', { t: fmtTime(d.at, 1), tc: d.tc });
    const sel = d ? d.tags : new Set();
    for (const b of this.box.querySelectorAll('button[data-tag]')) b.setAttribute('aria-pressed', String(sel.has(b.dataset.tag)));
    document.getElementById('notesCard').classList.toggle('is-drafting', Boolean(d));
  }

  renderRecent() {
    const map = tagMap(this.tags);
    this.recentList.replaceChildren(...this.recent.map((ev) => el('li', {},
      el('span', { class: 'f-time' }, fmtTime(ev.t, 1)),
      ...noteTags(ev, map).map(tagChip),
      el('span', { class: 'f-text' }, noteText(ev) || '—'),
      ev.by ? el('span', { class: 'f-by' }, ev.by) : null)));
    this.recentList.hidden = !this.recent.length;
  }
}

/* ======================= Finestra: etiquetes ======================= */
let tagsDlg = null;

export function openTagsDialog() {
  if (!tagsDlg) tagsDlg = buildTagsDialog();
  tagsDlg.render();
  tagsDlg.dlg.showModal();
}

/** Torna a escriure els textos de la finestra si està oberta (canvi d'idioma) */
export function relocalizeTagsDialog() {
  if (tagsDlg && tagsDlg.dlg.open) tagsDlg.render();
}

const NEW_COLORS = ['#7DD3FC', '#FCA5A5', '#86EFAC', '#FDE68A', '#C4B5FD', '#F9A8D4', '#FDBA74', '#5EEAD4'];

function buildTagsDialog() {
  const title = el('h2', {});
  const help = el('p', { class: 'help' });
  const rows = el('ol', { class: 'tag-rows' });
  const addBtn = el('button', { class: 'btn', type: 'button' });
  const legend = el('legend', {});
  const posLabel = el('span', {});
  const posSel = el('select', { class: 'input' });
  const durLabel = el('span', {});
  const durOut = el('output', {});
  const durInput = el('input', { type: 'range', min: '2', max: '20', step: '1' });
  const resetBtn = el('button', { class: 'btn btn-sm btn-ghost', type: 'button' });
  const doneBtn = el('button', { class: 'btn btn-primary', type: 'button' });
  const dlg = el('dialog', { class: 'dialog tagsdlg' }, title, help, rows, addBtn,
    el('fieldset', { class: 'tag-render' }, legend,
      el('label', { class: 'field' }, posLabel, posSel),
      el('label', { class: 'field' }, el('span', {}, durLabel, durOut), durInput)),
    el('div', { class: 'dialog-actions' }, resetBtn, el('span', { class: 'spacer' }), doneBtn));
  document.body.append(dlg);

  const list = () => store.get('notes.tags') || [];
  const touch = () => store.touch('notes.tags');
  const touchSoon = debounce(touch, 250);

  function row(g, i) {
    const color = el('input', { type: 'color', class: 'tag-color', value: g.color, 'aria-label': t('notes.tagColor', { n: i + 1 }) });
    // Es veu el nom de debò; el d'exemple no es desa, perquè segueixi l'idioma de l'app
    const name = el('input', {
      class: 'input tag-name', value: tagName(g), maxlength: '40',
      'aria-label': t('notes.tagName', { n: i + 1 }), autocomplete: 'off',
    });
    const own = (v) => {
      const x = String(v || '').trim();
      return g.def && x === t(`tag.${g.def}`) ? '' : x;
    };
    // Lloc a la imatge propi d'aquesta etiqueta, o el general de les notes
    const general = positions()[store.get('notes.position') || NOTES_SOURCE.position] || '';
    const pos = el('select', { class: 'input input-sm tag-pos', 'aria-label': t('notes.tagPos', { n: i + 1 }), title: t('notes.tagPos', { n: i + 1 }) },
      el('option', { value: '' }, t('notes.posDefault', { p: general })),
      ...Object.entries(positions()).map(([k, v]) => el('option', { value: k }, v)));
    pos.value = g.position || '';
    pos.addEventListener('change', () => { g.position = pos.value; touch(); });
    const up = el('button', { class: 'icon-btn icon-btn-sm', type: 'button', disabled: i === 0, 'aria-label': t('notes.tagUp'), title: t('notes.tagUp') }, '↑');
    const del = el('button', { class: 'icon-btn icon-btn-sm tag-del', type: 'button', 'aria-label': t('notes.tagDelete'), title: t('notes.tagDelete') }, '×');
    color.addEventListener('input', () => { g.color = color.value; touchSoon(); });
    name.addEventListener('input', () => { g.name = own(name.value); touchSoon(); });
    name.addEventListener('change', () => { g.name = own(name.value); if (!name.value.trim()) name.value = tagName(g); touch(); });
    up.addEventListener('click', () => {
      const arr = list();
      const k = arr.indexOf(g);
      if (k > 0) { [arr[k - 1], arr[k]] = [arr[k], arr[k - 1]]; touch(); render(); rows.children[k - 1].querySelector('.tag-name').focus(); }
    });
    del.addEventListener('click', () => {
      const arr = list();
      const k = arr.indexOf(g);
      if (k >= 0) { arr.splice(k, 1); touch(); render(); }
    });
    return el('li', { class: 'tag-row' }, el('span', { class: 'tag-n' }, i < 9 ? String(i + 1) : ''), color, name, up, del, pos);
  }

  function render() {
    title.textContent = t('notes.tagsTitle');
    help.textContent = t('notes.tagsHelp');
    addBtn.textContent = t('notes.addTag');
    legend.textContent = t('notes.renderGroup');
    posLabel.textContent = t('notes.position');
    durLabel.textContent = t('notes.duration');
    resetBtn.textContent = t('notes.resetTags');
    doneBtn.textContent = t('btn.close');
    const all = list();
    rows.replaceChildren(...all.map((g, i) => row(g, i)));
    addBtn.disabled = all.length >= MAX_TAGS;
    addBtn.title = all.length >= MAX_TAGS ? t('notes.maxTags', { n: MAX_TAGS }) : '';
    const pos = store.get('notes.position') || NOTES_SOURCE.position;
    posSel.replaceChildren(...Object.entries(positions()).map(([k, v]) => el('option', { value: k }, v)));
    posSel.value = pos;
    const dur = Number(store.get('notes.duration')) || NOTES_SOURCE.duration;
    durInput.value = String(dur);
    durOut.textContent = ` ${dur} s`;
  }

  addBtn.addEventListener('click', () => {
    const arr = list();
    if (arr.length >= MAX_TAGS) return;
    const used = new Set(arr.map((g) => g.color.toUpperCase()));
    const color = NEW_COLORS.find((c) => !used.has(c)) || NEW_COLORS[arr.length % NEW_COLORS.length];
    arr.push({ id: uid(), def: '', name: t('tag.newName', { n: arr.length + 1 }), color });
    touch();
    render();
    const last = rows.lastElementChild && rows.lastElementChild.querySelector('.tag-name');
    if (last) { last.focus(); last.select(); }
  });
  posSel.addEventListener('change', () => { store.set('notes.position', posSel.value); render(); });
  durInput.addEventListener('input', () => { durOut.textContent = ` ${durInput.value} s`; store.set('notes.duration', Number(durInput.value)); });
  resetBtn.addEventListener('click', async () => {
    const ok = await confirmDialog(t('notes.resetConfirm'), { ok: t('notes.resetTags') });
    if (!ok) return;
    store.set('notes.tags', defaultTags());
    render();
  });
  doneBtn.addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => {
    // Noms en blanc: tornen al d'exemple (o «Etiqueta sense nom»)
    for (const g of list()) g.name = String(g.name || '').trim();
    touch();
  });
  return { dlg, render };
}
