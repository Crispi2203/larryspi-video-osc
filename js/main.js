// LarrysPiVideoOSC — arrencada i connexió de totes les peces
import { t, tn, getLang, setLang, applyI18n, locale } from './i18n.js';
import {
  $, $$, el, fmtTime, fmtTC, fmtBytes, fmtClock, nowMs, toast, confirmDialog, debounce,
  contrastText, formatArgs, extForMime, eventText,
} from './util.js';
import { store, positions, newSource, MANUAL_SOURCE, remoteSource, effectiveSources, effectiveTags, tagName, NO_TAG } from './store.js';
import { OscClient, matchSource, isIgnored, localNetworkPermission, msgText } from './osc.js';
import { Media, mediaErrorText } from './media.js';
import { OverlayModel, drawOverlay } from './overlay.js';
import { storage } from './storage.js';
import { TakeRecorder, supportedMimes, mimeLabel, recorderSupported, loadTakeBlob, wallClockAt } from './recorder.js';
import { Review } from './review.js';
import { renderVideo, RENDER_PRESETS, outputSize, estimateSize } from './render.js';
import * as X from './exporters.js';
import { isNative } from './native.js';
import { Timecode } from './timecode.js';
import { Saver } from './save.js';
import { NoteTaker, isNote, noteTags, tagMap, overlayHooks, relocalizeTagsDialog, openTagsDialog } from './notes.js';
import { fmtFrames, rateLabel } from './tcmath.js';
import { filterVerdict, ma3Text, KINDS, INCLUDE_EXAMPLES, filterActive, shadowedBy, setSeqBases } from './filters.js';
import { RemoteSession } from './session.js';
import { APP_VERSION } from './version.js';
import { AppUpdater } from './update.js';
import { Drivers } from './drivers.js';
import { IS_PLAYER, PLAYER_TABS } from './edition.js';

const osc = new OscClient();
const saver = new Saver(osc);
const timecode = new Timecode(osc);
const media = new Media();
const recorder = new TakeRecorder();
const liveModel = new OverlayModel();
let review = null;
let notesUi = null; // notes de direcció (pestanya Marques des de la 1.12.4; abans a Gravar)
let remote = null; // mando remoto (1.10)
let updater = null; // avís de versió nova de l'APK (1.12.1)
let drivers = null; // pestanya «Drivers» (1.12.2)
// El Player (LarrysPiVideoOSC Player) només té Revisió, Marques, Render i Desar, i s'obre a Revisió
const HOME_TAB = IS_PLAYER ? 'revision' : 'grabar';
let currentTab = HOME_TAB;
let cameraOn = false;
let wakeLock = null;
let rendering = null; // AbortController del render en curso
let peak = { db: -Infinity, at: 0 };
const counts = new Map();
const bindings = [];
let lastOscAt = -Infinity;
let rxTimer = null;
let stageHint = null; // () => text, per poder-lo traduir de nou
let renderMsg = { key: 'r.idle' }; // text de l'estat del render
let ltcNote = null; // avís si el LTC entra pel mateix dispositiu que l'àudio de la gravació
let game = null; // joc amagat: es carrega només quan s'obre
let gameReady = null;

/* =============================== Pestañas =============================== */
function showTab(name, updateHash = true) {
  const asked = name;
  if (!$(`#tab-${name}`) || (IS_PLAYER && !PLAYER_TABS.includes(name))) name = HOME_TAB;
  // Al Player, una adreça d'una pestanya que no té (#grabar…) es corregeix
  if (IS_PLAYER && asked && asked !== name) updateHash = true;
  currentTab = name;
  $$('.tabs [role="tab"]').forEach((b) => {
    const on = b.dataset.tab === name;
    b.setAttribute('aria-selected', String(on));
    if (on) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  $$('main > .panel').forEach((p) => { p.hidden = p.id !== `tab-${name}`; });
  if (updateHash) history.replaceState(null, '', `#${name}`);
  if (name === 'revision' && review) review.refresh().then(() => { review.tlDirty = true; review.drawFrame(); });
  if (name === 'render') refreshRenderTab();
  if (name === 'camara' || name === 'audio') refreshDevices();
  if (name === 'calidad') refreshQualityTab();
  if (name === 'timecode') { refreshTcDevices(); renderTcTab(); }
  if (name === 'desar') saver.renderTab(true);
  if (name === 'drivers' && drivers) drivers.open();
}

/* =============================== Enlaces de ajustes =============================== */
const FORMATS = {
  pct: (v) => `${Math.round(Number(v) * 100)} %`,
  pctv: (v) => `${Number(v)} %`,
  mbps: (v) => `${Number(v).toLocaleString(locale())} Mbps`,
};

function updateOutputs(path) {
  $$(`output[data-out="${path}"]`).forEach((o) => {
    const fmt = FORMATS[o.dataset.fmt];
    const v = store.get(path);
    o.textContent = fmt ? fmt(v) : String(v);
  });
}

function bindInputs(root = document) {
  $$('[data-bind]', root).forEach((input) => {
    if (input._bound) return;
    input._bound = true;
    const path = input.dataset.bind;
    const isNum = input.dataset.type === 'number';
    const read = () => {
      if (input.type === 'checkbox') return input.checked;
      if (isNum) return input.value === '' ? '' : Number(input.value);
      return input.value;
    };
    const write = () => {
      const v = store.get(path);
      if (input.type === 'checkbox') input.checked = Boolean(v);
      else if (input.type === 'radio') input.checked = String(v) === input.value;
      else if (document.activeElement !== input || input.tagName === 'SELECT') {
        const s = v === undefined || v === null ? '' : String(v);
        if (input.tagName === 'SELECT' && s && ![...input.options].some((o) => o.value === s)) {
          input.append(el('option', { value: s }, s));
        }
        input.value = s;
      }
      updateOutputs(path);
    };
    write();
    const live = input.type === 'range' || input.type === 'text' || input.type === 'number' || input.type === 'search' || input.tagName === 'TEXTAREA' || input.type === 'url' || input.type === 'color';
    input.addEventListener(live ? 'input' : 'change', () => {
      if (input.type === 'radio' && !input.checked) return;
      store.set(path, read());
      updateOutputs(path);
    });
    bindings.push({ path, write, input });
  });
}

function syncBindings(changed) {
  for (const b of bindings) {
    if (!b.input.isConnected) continue;
    if (changed === '*' || b.path === changed || b.path.startsWith(changed + '.') || changed.startsWith(b.path + '.')) b.write();
  }
}

/* =============================== Fuentes OSC =============================== */
function field(label, input, hint) {
  return el('label', { class: 'field' }, el('span', {}, label), input, hint ? el('small', { class: 'help' }, hint) : null);
}

function selectOf(options, bind) {
  return el('select', { class: 'input', 'data-bind': bind }, ...Object.entries(options).map(([v, l]) => el('option', { value: v }, l)));
}

function rangeField(label, bind, min, max, step, fmt) {
  return el('label', { class: 'field' },
    el('span', {}, label, el('output', { 'data-out': bind, 'data-fmt': fmt })),
    el('input', { type: 'range', min, max, step, 'data-bind': bind, 'data-type': 'number' }));
}

/** Fonts plegades (1.12.4): ids de les que només mostren la capçalera (nom, activa i estat del port) */
function foldedIds() {
  return new Set(store.get('ui.foldedSources') || []);
}

function setFolded(ids) {
  const live = new Set(store.get('sources').map((s) => s.id));
  store.set('ui.foldedSources', [...ids].filter((id) => live.has(id)), { silent: true });
}

/** Plega o desplega una font sense tornar a dibuixar la llista (es manté el focus i el que s'estava escrivint) */
function foldSource(card, folded) {
  const ids = foldedIds();
  if (folded) ids.add(card.dataset.id); else ids.delete(card.dataset.id);
  setFolded(ids);
  applyFold(card, folded);
  updateFoldAll();
}

function applyFold(card, folded) {
  card.classList.toggle('folded', folded);
  $('.source-body', card).hidden = folded;
  const b = $('.src-fold', card);
  b.setAttribute('aria-expanded', String(!folded));
  b.title = t(folded ? 'src.unfold' : 'src.fold');
}

/** Botó «Plega-les totes / Desplega-les totes»: només amb dues fonts o més */
function updateFoldAll() {
  const cards = $$('#sourcesEditor .source-card');
  $('#srcTools').hidden = cards.length < 2;
  const anyOpen = cards.some((c) => !c.classList.contains('folded'));
  const b = $('#btnFoldAll');
  b.textContent = t(anyOpen ? 'src.foldAll' : 'src.unfoldAll');
  b.dataset.fold = anyOpen ? '1' : '0';
}

function sourceCard(s, i) {
  const p = `sources.${i}`;
  const folded = foldedIds().has(s.id);
  const bodyId = `src-body-${s.id}`;
  return el('div', { class: `source-card${s.enabled ? '' : ' disabled'}${folded ? ' folded' : ''}`, style: { '--c': s.color }, dataset: { id: s.id, index: i } },
    el('div', { class: 'source-head' },
      el('button', { class: 'src-fold', type: 'button', dataset: { act: 'fold' }, 'aria-expanded': String(!folded), 'aria-controls': bodyId, title: t(folded ? 'src.unfold' : 'src.fold') },
        el('span', { class: 'src-fold-icon', 'aria-hidden': 'true', html: '<svg><use href="#i-chev"/></svg>' }),
        el('span', { class: 'chip', style: { '--c': s.color, '--tc': s.textColor } }, s.name || t('src.noName'))),
      el('label', { class: 'check check-sm' }, el('input', { type: 'checkbox', 'data-bind': `${p}.enabled` }), el('span', {}, t('src.active'))),
      el('span', { class: 'port-badge', dataset: { port: String(s.port || '') } }),
      el('span', { class: 'spacer' }),
      el('button', { class: 'btn btn-sm', type: 'button', dataset: { act: 'test' } }, t('src.test')),
      el('button', { class: 'btn btn-sm', type: 'button', dataset: { act: 'selftest' }, title: t('src.selftestTitle') }, t('src.selftest')),
      el('button', { class: 'btn btn-sm btn-danger-ghost', type: 'button', dataset: { act: 'remove' } }, t('src.remove'))),
    el('p', { class: 'src-warn', role: 'status', hidden: true }),
    el('div', { class: 'source-body', id: bodyId, hidden: folded },
    el('div', { class: 'source-grid' },
      field(t('src.name'), el('input', { class: 'input', maxlength: '16', 'data-bind': `${p}.name`, autocomplete: 'off' })),
      field(t('src.port'), el('input', { class: 'input', type: 'number', min: '1', max: '65535', placeholder: t('src.anyPort'), 'data-bind': `${p}.port`, 'data-type': 'number' })),
      field(t('src.color'), el('input', { type: 'color', 'data-bind': `${p}.color` })),
      field(t('src.textColor'), el('input', { type: 'color', 'data-bind': `${p}.textColor` })),
      field(t('src.position'), selectOf(positions(), `${p}.position`)),
      field(t('src.format'), selectOf({ args: t('src.f.args'), full: t('src.f.full'), address: t('src.f.address') }, `${p}.format`))),
    el('details', {},
      el('summary', {}, t('src.more')),
      el('div', { class: 'source-grid' },
        field(t('src.ip'), el('input', { class: 'input input-mono', placeholder: '192.168.1.20', 'data-bind': `${p}.ipFilter`, spellcheck: 'false' })),
        field(t('src.prefix'), el('input', { class: 'input input-mono', placeholder: '/gma3', 'data-bind': `${p}.prefix`, spellcheck: 'false' })),
        field(t('src.duration'), el('input', { class: 'input', type: 'number', min: '0.5', max: '120', step: '0.5', 'data-bind': `${p}.duration`, 'data-type': 'number' })),
        field(t('src.lines'), el('input', { class: 'input', type: 'number', min: '1', max: '12', 'data-bind': `${p}.maxLines`, 'data-type': 'number' })),
        rangeField(t('src.size'), `${p}.size`, 0.5, 2.5, 0.05, 'pct'),
        rangeField(t('src.opacity'), `${p}.opacity`, 0.2, 1, 0.05, 'pct'),
        field(t('src.offset'), el('input', { class: 'input', type: 'number', step: '10', 'data-bind': `${p}.offsetMs`, 'data-type': 'number' }), t('src.offsetHelp')),
        el('label', { class: 'check wide' }, el('input', { type: 'checkbox', 'data-bind': `${p}.showTime` }), el('span', {}, t('src.showTime'))))),
    filterBlock(s, p)));
}

/** Què es desa d'aquesta font: seqüències i tipus de missatge a la MA3; adreces a totes */
function filterBlock(s, p) {
  const f = `${p}.filter`;
  const kind = KINDS.includes(s.kind) ? s.kind : 'any';
  const check = (key, label) => el('label', { class: 'check' }, el('input', { type: 'checkbox', 'data-bind': `${f}.${key}` }), el('span', {}, label));
  const patterns = (key, label, ph) => el('label', { class: 'field' }, el('span', {}, label),
    el('textarea', { class: 'input input-mono', rows: '2', 'data-bind': `${f}.${key}`, placeholder: ph, spellcheck: 'false' }));
  const ma = kind === 'ma3' ? [
    field(t('flt.seqs'), el('input', { class: 'input input-mono', 'data-bind': `${f}.seqs`, placeholder: t('flt.seqsPh'), spellcheck: 'false', autocomplete: 'off', inputmode: 'text' }), t('flt.seqsHelp')),
    el('div', { class: 'flt-checks' },
      check('keys', t('flt.keys')), check('releases', t('flt.releases')), check('faders', t('flt.faders')),
      check('masters', t('flt.masters')), check('other', t('flt.other'))),
    el('p', { class: 'help' }, t('flt.maHelp')),
    field(t('flt.seqBase'), el('input', { class: 'input input-mono', 'data-bind': `${f}.seqBase`, placeholder: t('flt.seqBasePh'), spellcheck: 'false', autocomplete: 'off', inputmode: 'decimal' }), t('flt.seqBaseHelp')),
  ] : [];
  return el('details', { class: 'src-filter', open: filterActive(s) ? '' : null },
    el('summary', {}, t('flt.title'), el('span', { class: 'flt-badge', hidden: !filterActive(s) }, t('flt.on'))),
    el('div', { class: 'flt-body' },
      field(t('src.kind'), selectOf(Object.fromEntries(KINDS.map((k) => [k, t(`kind.${k}`)])), `${p}.kind`)),
      ...ma,
      patterns('include', t(kind === 'ma3' ? 'flt.includeMa' : 'flt.include'), INCLUDE_EXAMPLES[kind]),
      patterns('exclude', t('flt.exclude'), '/ping'),
      el('p', { class: 'help' }, t('flt.patternsHelp')),
      el('p', { class: 'src-stats', 'aria-live': 'off' }, t('src.stats', { rx: 0, kept: 0, f: 0 })),
      el('div', { class: 'src-log', hidden: true },
        el('span', { class: 'src-log-h' }, t('flt.last')),
        el('ul', {}))));
}

/** Avís a les fonts que no reben res perquè una altra d'abans de la llista recull el mateix port */
function updateShadowWarnings() {
  const sources = store.get('sources');
  $$('#sourcesEditor .source-card').forEach((card) => {
    const w = $('.src-warn', card);
    if (!w) return;
    const o = shadowedBy(sources, Number(card.dataset.index));
    w.hidden = !o;
    w.textContent = o ? t('src.shadowed', { name: o.name || t('src.noName') }) : '';
  });
}

function updateFilterBadge(i) {
  const s = store.get('sources')[i];
  const card = $(`#sourcesEditor .source-card[data-index="${i}"]`);
  if (!s || !card) return;
  const badge = $('.flt-badge', card);
  if (badge) badge.hidden = !filterActive(s);
}

/** Adreça de seqüència pròpia de les fonts MA3 (per a versions de la consola que en facin servir una altra) */
function syncSeqBases() {
  setSeqBases(store.get('sources').filter((s) => s.kind === 'ma3').map((s) => (s.filter || {}).seqBase));
}

function renderSources() {
  syncSeqBases();
  const box = $('#sourcesEditor');
  const sources = store.get('sources');
  for (let i = bindings.length - 1; i >= 0; i--) if (box.contains(bindings[i].input)) bindings.splice(i, 1);
  box.replaceChildren(...sources.map((s, i) => sourceCard(s, i)));
  if (!sources.length) box.append(el('p', { class: 'help' }, t('src.none')));
  bindInputs(box);
  updatePortBadges();
  updateShadowWarnings();
  updateFoldAll();
  renderLeds();
  showStats();
}

function updateSourceCard(i) {
  const s = store.get('sources')[i];
  const card = $(`#sourcesEditor .source-card[data-index="${i}"]`);
  if (!s || !card) return;
  card.style.setProperty('--c', s.color);
  card.classList.toggle('disabled', !s.enabled);
  const chip = $('.chip', card);
  chip.textContent = s.name || t('src.noName');
  chip.style.setProperty('--c', s.color);
  chip.style.setProperty('--tc', s.textColor);
  $('.port-badge', card).dataset.port = String(s.port || '');
}

function updatePortBadges() {
  const connected = osc.status === 'on';
  $$('#sourcesEditor .port-badge').forEach((b) => {
    const port = Number(b.dataset.port);
    b.className = 'port-badge';
    b.removeAttribute('title');
    if (!port) { b.textContent = t('port.all'); return; }
    if (!connected) { b.textContent = t('port.n', { p: port }); return; }
    const st = osc.ports.find((x) => Number(x.port) === port);
    if (st && st.udp) { b.textContent = t('port.listening', { p: port }); b.classList.add('ok'); }
    else if (st && st.error) {
      b.textContent = t(st.code === 'EADDRINUSE' || /ocupad|in use/i.test(st.error) ? 'port.busy' : 'port.error', { p: port });
      b.title = st.error;
      b.classList.add('err');
    } else b.textContent = t('port.opening', { p: port });
  });
}

function liveSources() {
  return [...store.get('sources'), MANUAL_SOURCE, remoteSource()];
}

function renderLeds() {
  const box = $('#srcLeds');
  const list = store.get('sources');
  box.replaceChildren(...list.map((s) => el('span', {
    class: `src-led${s.enabled ? '' : ' off'}`, dataset: { id: s.id }, style: { '--c': s.color }, title: t('led.title', { name: s.name }),
  }, el('span', { class: 'led' }), el('span', { class: 'chip', style: { '--c': s.color, '--tc': s.textColor } }, s.name), el('span', { class: 'n' }, String(counts.get(s.id) || 0)))));
}

function flashLed(src) {
  if (!src) return;
  const led = $(`#srcLeds .src-led[data-id="${src.id}"]`);
  if (!led) return;
  counts.set(src.id, (counts.get(src.id) || 0) + 1);
  $('.n', led).textContent = String(counts.get(src.id));
  led.classList.add('flash');
  clearTimeout(led._t);
  led._t = setTimeout(() => led.classList.remove('flash'), 140);
}

/* =============================== Órdenes OSC en directo =============================== */
let feedTotal = 0;
function addFeed(item, src, ev) {
  const ol = $('#feed');
  const plain = ev ? fmtTime(ev.t, 2) : fmtClock(Date.now());
  const tc = timecode.at(item.clientMs);
  const useTc = tc && tc.state === 'run';
  const args = formatArgs(item.args);
  const ma = ma3Text(item.address, item.args);
  const li = el('li', { class: 'fresh' },
    el('span', { class: `f-time${useTc ? ' is-tc' : ''}`, title: useTc ? plain : null }, useTc ? tc.text : plain),
    src ? el('span', { class: 'chip', style: { '--c': src.color, '--tc': src.textColor } }, src.name) : el('span', { class: 'chip chip-none' }, t('feed.noSource')),
    el('span', { class: 'f-text', title: `${item.address} ${args}  (${t('feed.from', { from: item.from || '?' })})` },
      ...(ma ? [ma] : [item.address, args ? el('span', { class: 'args' }, ` ${args}`) : null])));
  ol.prepend(li);
  setTimeout(() => li.classList.remove('fresh'), 600);
  while (ol.children.length > 80) ol.lastElementChild.remove();
  feedTotal++;
  $('#feedCount').textContent = String(feedTotal);
  $('#feedEmpty').hidden = true;
}

/** Comptadors de cada font des que s'obre l'app: rebuts, desats i filtrats */
const srcStats = new Map();
function countStat(src, key) {
  if (!src) return;
  const st = srcStats.get(src.id) || { rx: 0, kept: 0, filtered: 0 };
  st.rx++;
  st[key]++;
  srcStats.set(src.id, st);
  showStatsSoon();
}
let statsTimer = null;
function showStatsSoon() {
  if (statsTimer) return;
  statsTimer = setTimeout(() => { statsTimer = null; showStats(); }, 250);
}
/** Els 4 últims missatges de cada font, amb el veredicte del filtre i el motiu */
const srcLog = new Map();
function logMsg(src, m, v) {
  const list = srcLog.get(src.id) || [];
  list.unshift({ address: m.address, args: (m.args || []).slice(0, 6), pass: v.pass, reason: v.reason });
  list.length = Math.min(list.length, 4);
  srcLog.set(src.id, list);
}
function logLine(x) {
  let text = eventText({ address: x.address, args: x.args }, 'full');
  if (text.length > 90) text = `${text.slice(0, 89)}…`;
  const why = x.pass ? (x.reason === 'other' || x.reason === 'object' ? t(`flt.k.${x.reason}`) : '') : (x.reason ? t(`flt.r.${x.reason}`) : '');
  return el('li', { class: x.pass ? 'kept' : 'dropped' },
    el('span', { class: 'v' }, t(x.pass ? 'flt.kept' : 'flt.dropped')),
    el('span', { class: 'x' }, text),
    why ? el('span', { class: 'r' }, why) : null);
}
function showStats() {
  for (const card of $$('#sourcesEditor .source-card')) {
    const st = srcStats.get(card.dataset.id) || { rx: 0, kept: 0, filtered: 0 };
    const out = $('.src-stats', card);
    if (out) out.textContent = t('src.stats', { rx: st.rx, kept: st.kept, f: st.filtered });
    const log = $('.src-log', card);
    if (log) {
      const items = srcLog.get(card.dataset.id) || [];
      log.hidden = !items.length;
      $('ul', log).replaceChildren(...items.map(logLine));
    }
  }
}

function onOsc(m) {
  if (isIgnored(m.address, store.get('osc.ignore'))) return;
  const sources = store.get('sources');
  const src = m.forceSource ? sources.find((s) => s.id === m.forceSource) : matchSource(m, sources);
  // Filtre de la font: el que no passa no es desa, no surt a la llista ni al vídeo
  if (src && !m.test) {
    const v = filterVerdict(m, src);
    logMsg(src, m, v);
    if (!v.pass) { countStat(src, 'filtered'); noteRx(); return; }
    countStat(src, 'kept');
  }
  const clientMs = m.ts + (src ? Number(src.offsetMs) || 0 : 0);
  const item = { sourceId: src ? src.id : null, address: m.address, args: m.args || [], from: m.from, port: m.port, clientMs };
  if (src) liveModel.add(item, clientMs / 1000);
  let ev = null;
  if (!m.test && recorder.active && (src || store.get('osc.keepUnmatched'))) ev = recorder.addEvent(item);
  addFeed(item, src, ev);
  flashLed(src);
  noteRx();
}

/** La píndola de dalt passa a «Rebent OSC» mentre arriben ordres */
function noteRx() {
  const was = performance.now() - lastOscAt < 2500;
  lastOscAt = performance.now();
  if (!was) updateLinkUi();
  clearTimeout(rxTimer);
  rxTimer = setTimeout(updateLinkUi, 2600);
}

/** Ordre del mando remoto: es desa com una ordre OSC de la font «Remot» i surt a la imatge */
function addRemoteOrder(item) {
  if (!recorder.active) return null;
  liveModel.add(item, nowMs() / 1000);
  const ev = recorder.addEvent(item);
  addFeed(item, remoteSource(), ev);
  return ev;
}

/* =============================== Puente: estado =============================== */
function updateLinkUi() {
  const st = osc.status;
  const demo = store.get('osc.demo');
  const pill = $('#linkStatus');
  const rx = performance.now() - lastOscAt < 2500;
  const state = st === 'on' ? (rx ? 'rx' : 'on') : demo && st !== 'connecting' ? 'demo' : st;
  pill.dataset.state = state;
  const label = t({ rx: 'link.rx', on: isNative ? 'link.listening' : 'link.on', connecting: 'link.connecting', demo: 'link.demo', error: 'link.error' }[state] || 'link.off');
  $('#linkStatusText').textContent = label;
  pill.setAttribute('aria-label', label);
  pill.title = label;
  $('#btnConnect').textContent = t(st === 'on' || st === 'connecting' || (st === 'error' && !osc.manualClose) ? 'osc.disconnect' : 'osc.connect');

  const box = $('#bridgeStatus');
  box.dataset.state = st;
  const lines = [];
  if (st === 'on' && isNative) {
    const i = osc.info || {};
    lines.push(el('p', {}, el('b', {}, t('native.receiving'))));
    const ips = (i.ips || []).map((a) => `${a.address} (${a.iface})`).join(', ');
    lines.push(ips ? el('p', {}, t('osc.st.sendTo'), el('span', { class: 'ips' }, ips)) : el('p', { class: 'help' }, t('native.noIp')));
    const ports = store.get('sources').filter((s) => s.enabled && Number(s.port) > 0).map((s) => `${s.name} → ${s.port}`).join(', ');
    if (ports) lines.push(el('p', {}, t('osc.st.ports', { list: ports })));
  } else if (st === 'on') {
    const i = osc.info || {};
    lines.push(el('p', {}, el('b', {}, t('osc.st.connected')), t('osc.st.to', { url: osc.url.replace('/osc', '') }), i.version ? t('osc.st.version', { v: i.version }) : ''));
    const ips = (i.ips || []).map((a) => `${a.address} (${a.iface})`).join(', ');
    if (ips) lines.push(el('p', {}, t('osc.st.sendTo'), el('span', { class: 'ips' }, ips)));
    const ports = store.get('sources').filter((s) => s.enabled && Number(s.port) > 0).map((s) => `${s.name} → ${s.port}`).join(', ');
    if (ports) lines.push(el('p', {}, t('osc.st.ports', { list: ports })));
    if (osc.rtt != null) lines.push(el('p', { class: 'help' }, t('osc.st.rtt', { ms: osc.rtt.toFixed(0) })));
  } else if (st === 'connecting') {
    lines.push(el('p', {}, t('osc.st.connecting')));
  } else if (st === 'error') {
    lines.push(el('p', {}, el('b', {}, t('osc.st.noConn')), osc.statusText || ''));
    if (location.protocol === 'https:' && !osc.servedByBridge) {
      lines.push(el('p', { class: 'help' }, t('osc.st.httpsHelp')));
    }
  } else {
    lines.push(el('p', {}, osc.statusText || t('osc.st.off')));
    if (osc.servedByBridge) lines.push(el('p', { class: 'help' }, t('osc.st.servedBy', { host: location.hostname })));
  }
  box.replaceChildren(...lines);
  const cert = osc.certUrl();
  const showCert = Boolean(cert) && location.protocol === 'https:' && !osc.servedByBridge;
  $('#btnCert').hidden = !showCert;
  if (cert) $('#btnCert').href = cert;
  const ca = osc.caUrl();
  $('#btnCA').hidden = !ca;
  if (ca) $('#btnCA').href = ca;
  updatePortBadges();
}

async function maybeAutoConnect() {
  if (isNative) { osc.connect(); return; }
  if (!store.get('osc.autoConnect')) return;
  const { host } = osc.hostParts();
  if (!host) return;
  if (!osc.servedByBridge && location.protocol === 'https:') {
    const perm = await localNetworkPermission();
    if (perm === 'prompt') { osc.setStatus('off', 'osc.st.pressConnect'); return; }
  }
  osc.connect();
}

/* =============================== Cámara y audio =============================== */
/** Text sota el botó de la càmera. Es passa com a funció perquè es pugui tornar a traduir. */
function setStageHint(fn) {
  stageHint = typeof fn === 'function' ? fn : null;
  $('#stageHint').textContent = stageHint ? stageHint() : '';
}

function inFrame() {
  try { return window.self !== window.top; } catch { return true; }
}

async function startCamera() {
  if (!window.isSecureContext) {
    setStageHint(() => t('hint.insecure'));
    return false;
  }
  if (!Media.supported()) { setStageHint(() => t('hint.noMedia')); return false; }
  setStageHint(() => t('hint.asking'));
  try {
    await media.start();
    const v = $('#liveVideo');
    v.srcObject = new MediaStream(media.videoTrack ? [media.videoTrack] : []);
    await v.play().catch(() => {});
    cameraOn = true;
    $('#stageEmpty').hidden = true;
    setStageHint(null);
    updateCameraUi();
    refreshDevices();
    return true;
  } catch (err) {
    cameraOn = false;
    $('#stageEmpty').hidden = false;
    const msgFn = () => (inFrame() && err.name === 'NotAllowedError' ? t('hint.frameBlocked') : mediaErrorText(err));
    setStageHint(msgFn);
    toast(msgFn(), 'error', 7000);
    return false;
  }
}

let restartPending = false;
const restartCamera = debounce(async () => {
  if (!cameraOn) return;
  if (recorder.active) { restartPending = true; toast(t('toast.applyAfterRec'), 'warn'); return; }
  await startCamera();
}, 350);

function updateCameraUi() {
  const d = media.describe();
  const facing = store.get('camera.mode');
  $('#liveVideo').classList.toggle('mirror', cameraOn && facing === 'user' && store.get('camera.mirrorFront'));
  const which = t(facing === 'user' ? 'face.user' : facing === 'device' ? 'face.device' : 'face.environment');
  $('#hudCam').textContent = cameraOn ? `${which}, ${d.width || '?'}×${d.height || '?'}${d.fps ? `, ${Math.round(d.fps)} fps` : ''}` : '';
  const caps = media.capabilities();
  const torch = $('#btnTorch');
  torch.hidden = !caps.torch;
  torch.setAttribute('aria-pressed', 'false');
  const zr = $('#zoomRow');
  if (caps.zoom && caps.zoom.max > caps.zoom.min) {
    zr.hidden = false;
    const z = $('#zoom');
    z.min = caps.zoom.min; z.max = caps.zoom.max; z.step = caps.zoom.step || 0.1;
    z.value = media.settings().zoom || caps.zoom.min;
    $('#zoomOut').textContent = `${Number(z.value).toFixed(1)}×`;
  } else zr.hidden = true;

  const info = $('#camInfo');
  const a = d.audio || {};
  const rows = cameraOn ? [
    [t('cam.k.camera'), d.videoLabel || '—'],
    [t('cam.k.res'), d.width ? `${d.width} × ${d.height}` : '—'],
    [t('cam.k.fps'), d.fps ? t('cam.v.fps', { n: Math.round(d.fps) }) : '—'],
    [t('cam.k.facing'), d.facing === 'user' ? t('face.user') : d.facing === 'environment' ? t('face.environment') : t('cam.v.extOrUnknown')],
    [t('cam.k.mic'), d.audioLabel || t('cam.v.noAudio')],
    [t('cam.k.audio'), a.sampleRate ? t('cam.v.audio', { rate: a.sampleRate, ch: a.channelCount || '?' }) : '—'],
  ] : [[t('cam.k.state'), t('cam.v.off')]];
  info.replaceChildren(...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]));
}

async function refreshDevices() {
  let list;
  try { list = await media.devices(); } catch { return; }
  const noLabel = (d) => !d.label;
  const cam = $('#camDevice');
  cam.replaceChildren(...(list.video.length ? list.video.map((d, i) => el('option', { value: d.deviceId }, d.label || t('dev.cam', { n: i + 1 })))
    : [el('option', { value: '' }, t('dev.noCams'))]));
  if (list.video.some(noLabel)) cam.prepend(el('option', { value: '', disabled: true }, t('dev.needPermission')));
  const aud = $('#audDevice');
  aud.replaceChildren(...(list.audio.length ? list.audio.map((d, i) => el('option', { value: d.deviceId }, d.label || t('dev.input', { n: i + 1 })))
    : [el('option', { value: '' }, t('dev.noInputs'))]));
  const mix = $('#mixDevice');
  mix.replaceChildren(el('option', { value: '' }, t('dev.none')), ...list.audio.map((d, i) => el('option', { value: d.deviceId }, d.label || t('dev.input', { n: i + 1 }))));
  syncBindings('camera');
  syncBindings('audio');
}

function meterTick() {
  const db = cameraOn ? media.level() : -Infinity;
  const pct = Number.isFinite(db) ? Math.max(0, Math.min(100, ((db + 60) / 60) * 100)) : 0;
  const now = performance.now();
  if (db > peak.db || now - peak.at > 1500) peak = { db, at: now };
  const peakPct = Number.isFinite(peak.db) ? Math.max(0, Math.min(100, ((peak.db + 60) / 60) * 100)) : 0;
  for (const [fill, pk, out] of [['#meterFill', '#meterPeak', '#meterDb'], ['#meterFill2', '#meterPeak2', '#meterDb2']]) {
    const f = $(fill);
    if (!f || !f.offsetParent) continue;
    f.style.setProperty('--off', `${100 - pct}%`);
    const p = $(pk);
    p.style.left = `calc(${peakPct}% - 1px)`;
    p.style.opacity = peakPct > 0 ? '1' : '0';
    $(out).textContent = Number.isFinite(peak.db) ? `${peak.db.toFixed(0)} dB` : '—';
  }
}

/* =============================== Bucle de directo =============================== */
let lastTc = '';
function liveLoop() {
  requestAnimationFrame(liveLoop);
  const fps = Math.round(media.settings().frameRate || store.get('quality.fps') || 30);
  const recT = recorder.active ? recorder.currentTime : 0;
  const tc = fmtTC(recT, fps);
  if (tc !== lastTc) { $('#tc').textContent = tc; lastTc = tc; }
  if (currentTab === 'marcas' && recorder.active) updateNotesRec(recT);
  const ext = timecode.at();
  updateTcReadouts(ext);
  meterTick();
  if (!cameraOn) return;
  const v = $('#liveVideo');
  const W = v.videoWidth;
  const H = v.videoHeight;
  if (!W || !H) return;
  const cv = $('#liveOverlay');
  if (cv.width !== W || cv.height !== H) {
    cv.width = W; cv.height = H;
    $('#stage').style.setProperty('--ar', `${W} / ${H}`);
    updateCameraUi();
  }
  const ov = store.get('overlay');
  const opts = {
    time: nowMs() / 1000, tcTime: recT, model: liveModel, sources: liveSources(), overlay: ov, fps,
    extTc: ov.extTc && ext ? ext : null,
    timecode: ov.timecode && recorder.active, clock: ov.clock, clockMs: () => Date.now(),
    showTitle: ov.title, title: store.get('project.name'),
    timeLabel: (at) => (recorder.active ? fmtTime(recorder.videoTimeAt(at * 1000), 2) : fmtClock(at * 1000)),
  };
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  drawOverlay(ctx, W, H, opts);
  if (recorder.recLive) {
    const bc = $('#burnCanvas');
    const bctx = bc.getContext('2d', { alpha: false });
    bctx.drawImage(v, 0, 0, bc.width, bc.height);
    drawOverlay(bctx, bc.width, bc.height, opts);
  }
}

/* =============================== Grabación =============================== */
async function requestWakeLock() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch { /* nada */ }
}
function releaseWakeLock() {
  if (wakeLock && !recorder.active && !rendering) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

async function startRecording() {
  if (recorder.state === 'paused') { recorder.resume(); return; }
  if (recorder.active || recorder.state === 'stopping') return;
  if (rendering) { toast(t('toast.waitRender'), 'warn'); return; }
  if (!recorderSupported()) { toast(t('toast.noRecorder'), 'error', 7000); return; }
  if (!cameraOn && !(await startCamera())) return;
  await media.resumeAudio();
  const q = store.get('quality');
  const v = $('#liveVideo');
  const W = v.videoWidth || media.settings().width || 1280;
  const H = v.videoHeight || media.settings().height || 720;
  const fps = Math.round(media.settings().frameRate || q.fps || 30);
  let liveStream = null;
  if (q.liveBurn) {
    const bc = $('#burnCanvas');
    bc.width = W;
    bc.height = H;
    liveStream = bc.captureStream(fps);
    if (media.recAudioTrack) liveStream.addTrack(media.recAudioTrack.clone());
  }
  const project = (store.get('project.name') || t('default.project')).trim();
  const prev = (await storage.listTakes()).filter((tk) => tk.project === project).length;
  try {
    await recorder.start({
      stream: media.recordStream(), liveStream, quality: q,
      name: t('take.name', { project, n: prev + 1 }), project,
      sources: store.get('sources'), tags: store.get('notes.tags'), width: W, height: H, fps,
      logDuringPause: store.get('osc.logDuringPause'),
      tcSource: store.get('tc.source'),
    });
  } catch (err) {
    toast(t('toast.recStartFail', { msg: err.message }), 'error', 7000);
    return;
  }
  review.activeTakeId = recorder.take.id;
  counts.clear();
  notesUi.onStart();
  renderLeds();
  requestWakeLock();
}

async function stopRecording() {
  if (!recorder.active) return;
  notesUi.commit(); // la nota a mig escriure també es desa
  const res = await recorder.stop();
  releaseWakeLock();
  review.activeTakeId = null;
  if (restartPending) { restartPending = false; restartCamera(); }
  if (!res) return;
  const nNotes = res.take.events.filter(isNote).length;
  const n = res.take.events.length - nNotes;
  const dur = fmtTime(res.take.duration, 1);
  const msg = nNotes ? t('toast.takeSavedNotes', { dur, orders: tn('n.orders', n), notes: tn('n.notes', nNotes) })
    : t('toast.takeSaved', { dur, orders: tn('n.orders', n) });
  toast(msg, 'ok', 6000, {
    label: t('btn.review'), fn: () => { showTab('revision'); review.refresh(res.take.id); },
  });
  updateStorageLine();
  review.refresh(res.take.id);
  saver.auto('take', { blob: res.clean, name: `${X.baseName(res.take)}.${extForMime(res.clean.type || res.take.mimeType)}`, kind: 'take' });
}

// Quan ha començat (o tornat) a gravar: un doble toc al botó no atura la gravació de seguida
let recSince = 0;
const REC_STOP_GUARD_MS = 1000;

function onRecButton() {
  if (recorder.state !== 'recording') { startRecording(); return; }
  if (performance.now() - recSince < REC_STOP_GUARD_MS) return;
  stopRecording();
}

/** Pastilla REC / PAUSA amb el temps de la presa a la targeta de notes (pestanya Marques) */
let lastNotesRec = '';
function updateNotesRec(recT = recorder.active ? recorder.currentTime : 0) {
  const pill = $('#notesRec');
  const st = recorder.state;
  const on = st === 'recording' || st === 'paused';
  pill.hidden = !on;
  pill.classList.toggle('paused', st === 'paused');
  if (!on) { lastNotesRec = ''; return; }
  const text = `${st === 'paused' ? t('rec.paused') : 'REC'} ${fmtTime(recT, 0)}`;
  if (text !== lastNotesRec) { pill.textContent = text; lastNotesRec = text; }
}

function updateRecUi() {
  const st = recorder.state;
  const rec = $('#btnRec');
  if (st === 'recording' && rec.dataset.state !== 'recording') recSince = performance.now();
  rec.dataset.state = st;
  // Mentre grava, el botó és un quadrat vermell: torna a tocar-lo per aturar
  $('.t-rec-label', rec).textContent = t(st === 'recording' ? 'rec.btn.stop' : st === 'paused' ? 'rec.btn.resume' : st === 'stopping' ? 'rec.btn.saving' : 'rec.btn.rec');
  rec.setAttribute('aria-label', t(st === 'recording' ? 'rec.aria.stop' : st === 'paused' ? 'rec.aria.resume' : 'rec.btn.rec'));
  rec.disabled = st === 'stopping';
  $('#btnPause').disabled = !(st === 'recording' || st === 'paused');
  $('#btnPauseLabel').textContent = t(st === 'paused' ? 'rec.btn.resume' : 'rec.btn.pause');
  $('#btnStop').disabled = !(st === 'recording' || st === 'paused');
  if (notesUi) notesUi.updateState();
  updateNotesRec();
  $('#tc').dataset.state = st;
  const hud = $('#hudRec');
  hud.hidden = !(st === 'recording' || st === 'paused');
  hud.textContent = st === 'paused' ? t('rec.paused') : 'REC';
  hud.classList.toggle('paused', st === 'paused');
  const stateKey = { idle: cameraOn ? 'rec.state.ready' : 'rec.state.noCam', recording: 'rec.state.recording', paused: 'rec.state.paused', stopping: 'rec.state.stopping' }[st];
  $('#recState').textContent = stateKey ? t(stateKey) : '';
}

async function updateStorageLine() {
  const line = $('#storageLine');
  if (storage.memoryOnly) { line.textContent = t('storage.private'); return; }
  const est = await storage.estimate();
  const offline = offlineState === 'ready' || offlineState === 'bridge' || offlineState === 'native' ? t('storage.offline') : '';
  if (est && est.quota) {
    const free = est.quota - (est.usage || 0);
    line.textContent = t('storage.free', { free: fmtBytes(free) }) + offline;
  } else line.textContent = t('storage.plain') + offline;
}

/* =============================== Calidad =============================== */
function fillMimeSelect(sel) {
  const mimes = supportedMimes();
  sel.replaceChildren(el('option', { value: 'auto' }, `${t('q.auto')}${mimes[0] ? ` (${mimeLabel(mimes[0], true)})` : ''}`),
    ...mimes.map((m) => el('option', { value: m }, mimeLabel(m))));
}

function fillPositionSelects() {
  const pos = positions();
  $$('select[data-options="positions"]').forEach((s) => s.replaceChildren(...Object.entries(pos).map(([v, l]) => el('option', { value: v }, l))));
}

function fillPresetSelect() {
  $('#renderPreset').replaceChildren(...Object.keys(RENDER_PRESETS).map((k) => el('option', { value: k }, t(`r.p.${k}`))), el('option', { value: 'custom' }, t('r.p.custom')));
}

function refreshQualityTab() {
  const q = store.get('quality');
  $('#customRes').hidden = q.resolution !== 'custom';
  const perMin = estimateSize(60, Number(q.recBitrate) || 8, Number(q.audioBitrate) || 160);
  $('#recEstimate').textContent = recorderSupported()
    ? t('q.estimate', { perMin: fmtBytes(perMin), perHour: fmtBytes(perMin * 60) })
    : t('q.noRecorder');
}

/* =============================== Render =============================== */
let renderTakes = [];
async function refreshRenderTab() {
  renderTakes = (await storage.listTakes()).filter((tk) => tk.status !== 'recording');
  const sel = $('#renderTake');
  const prev = sel.value || (review && review.take && review.take.id);
  sel.replaceChildren(...(renderTakes.length
    ? renderTakes.map((tk) => el('option', { value: tk.id }, `${tk.name} (${fmtTime(tk.duration || 0, 0)})`))
    : [el('option', { value: '' }, t('r.noTakes'))]));
  if (prev && renderTakes.some((tk) => tk.id === prev)) sel.value = prev;
  updateRenderOptions();
}

function selectedRenderTake() {
  return renderTakes.find((tk) => tk.id === $('#renderTake').value) || null;
}

function updateRenderOptions() {
  const take = selectedRenderTake();
  const r = store.get('render');
  const exclude = new Set(r.exclude || []);
  const srcs = take ? effectiveSources(take, store.get('sources')) : liveSources();
  const used = take ? new Set(take.events.map((e) => e.sourceId)) : null;
  $('#renderSources').replaceChildren(...srcs.filter((s) => !used || used.has(s.id) || !s.builtin).map((s) => {
    const n = take ? take.events.filter((e) => e.sourceId === s.id).length : 0;
    const cb = el('input', { type: 'checkbox', checked: !exclude.has(s.id) });
    cb.addEventListener('change', () => {
      const ex = new Set(store.get('render.exclude') || []);
      if (cb.checked) ex.delete(s.id); else ex.add(s.id);
      store.set('render.exclude', [...ex]);
    });
    return el('label', { class: 'check' }, cb, el('span', { class: 'chip', style: { '--c': s.color, '--tc': s.textColor } }, s.name), take ? `${n}` : '');
  }));
  renderNoteTagOptions(take, r);
  const est = $('#renderEstimate');
  const btn = $('#btnRender');
  btn.disabled = !take || Boolean(rendering);
  if (!take) { est.textContent = ''; return; }
  const { w, h } = outputSize(take.width || 1920, take.height || 1080, r.resolution);
  const bytes = estimateSize(take.duration || 0, Number(r.videoBitrate) || 6, Number(r.audioBitrate) || 160);
  est.textContent = t('r.estimate', { w, h, size: fmtBytes(bytes), dur: fmtTime(take.duration || 0, 0) });
}

/** Render: quins departaments (etiquetes de les notes) surten al vídeo final */
function renderNoteTagOptions(take, r) {
  const box = $('#renderNotesBox');
  const notes = take ? take.events.filter(isNote) : [];
  if (!notes.length) { box.hidden = true; return; }
  const tags = effectiveTags(take, store.get('notes.tags'));
  const map = tagMap(tags);
  const exclude = new Set(r.excludeTags || []);
  const counts = new Map();
  let none = 0;
  for (const e of notes) {
    const tg = noteTags(e, map);
    if (!tg.length) none++;
    for (const g of tg) counts.set(g.id, (counts.get(g.id) || 0) + 1);
  }
  const items = tags.filter((g) => counts.get(g.id)).map((g) => ({ id: g.id, name: tagName(g), color: g.color, n: counts.get(g.id) }));
  if (none) items.push({ id: NO_TAG, name: t('notes.noTag'), color: '#6A6A6A', n: none });
  $('#renderNoteTags').replaceChildren(...items.map((it) => {
    const cb = el('input', { type: 'checkbox', checked: !exclude.has(it.id) });
    cb.addEventListener('change', () => {
      const ex = new Set(store.get('render.excludeTags') || []);
      if (cb.checked) ex.delete(it.id); else ex.add(it.id);
      store.set('render.excludeTags', [...ex]);
    });
    return el('label', { class: 'check' }, cb, el('span', { class: 'chip', style: { '--c': it.color, '--tc': contrastText(it.color) } }, it.name), String(it.n));
  }));
  box.hidden = false;
}

function applyPreset(key) {
  const p = RENDER_PRESETS[key];
  if (!p) return;
  store.set('render.resolution', p.resolution, { silent: true });
  store.set('render.videoBitrate', p.videoBitrate, { silent: true });
  store.set('render.audioBitrate', p.audioBitrate, { silent: true });
  syncBindings('render');
  updateRenderOptions();
}

async function startRender() {
  const take = selectedRenderTake();
  if (!take || rendering) return;
  if (recorder.active) { toast(t('r.stopFirst'), 'warn'); return; }
  if (!recorderSupported()) { toast(t('r.noEncoder'), 'error'); return; }
  const blob = await loadTakeBlob(take, 'clean');
  if (!blob) { toast(t('r.noVideo'), 'error'); return; }
  if (review && review.video) review.video.pause();
  rendering = new AbortController();
  requestWakeLock();
  const r = store.get('render');
  const ov = store.get('overlay');
  const sources = effectiveSources(take, store.get('sources'));
  $('#btnRender').disabled = true;
  $('#btnRenderCancel').hidden = false;
  $('#renderResult').hidden = true;
  const preview = $('#renderPreview');
  preview.hidden = false;
  const bar = $('#renderBar');
  setRenderStatus('r.preparing');
  try {
    const out = await renderVideo({
      blob, take, events: take.events, sources, overlay: ov,
      hooks: overlayHooks(effectiveTags(take, store.get('notes.tags')), new Set(r.excludeTags || [])),
      settings: { ...r, timecode: ov.timecode, clock: ov.clock, title: ov.title },
      title: take.project, clockMs: (sec) => wallClockAt(take, sec), timeLabel: (at) => fmtTime(at, 2),
      extTcAt: ov.extTc && take.tc && take.tc.track && take.tc.track.length
        ? (sec) => { const txt = X.extTcText(take, sec); return txt ? { text: txt, tag: X.extTcTag(take, sec), state: 'run' } : null; }
        : null,
      previewCanvas: preview, signal: rendering.signal,
      requestGesture: (fn) => new Promise((resolve, reject) => {
        setRenderStatus('r.gesture');
        toast(t('r.gestureToast'), 'warn', 120000, { label: t('btn.start'), fn: () => fn().then(resolve, reject) });
      }),
      onProgress: (p) => {
        bar.style.width = `${(p.progress * 100).toFixed(1)}%`;
        setRenderStatus('r.progress', {
          p: Math.round(p.progress * 100), t: fmtTime(p.time, 0), d: fmtTime(p.duration, 0),
          eta: p.eta != null ? { key: 'r.eta', params: { eta: fmtTime(p.eta, 0) } } : '',
        });
      },
    });
    if (!out) { setRenderStatus('r.cancelled'); bar.style.width = '0'; return; }
    take.hasRender = true;
    take.renderMime = out.mime;
    take.renderDuration = out.duration;
    take.renderInfo = { width: out.width, height: out.height, fps: out.fps, size: out.blob.size, at: Date.now() };
    await storage.putBlob(take.id, 'render', out.blob).catch(() => toast(t('r.noSpace'), 'warn', 7000));
    await storage.saveTake(take);
    const url = URL.createObjectURL(out.blob);
    const rv = $('#renderVideo');
    if (rv.dataset.url) URL.revokeObjectURL(rv.dataset.url);
    rv.dataset.url = url;
    rv.src = url;
    $('#renderResult').hidden = false;
    $('#renderInfo').textContent = `${out.width}×${out.height}, ${fmtBytes(out.blob.size)}, ${mimeLabel(out.mime, true)}`;
    const finalFile = { blob: out.blob, name: `${X.baseName(take)}_final.${extForMime(out.mime)}`, kind: 'render' };
    $('#btnRenderDownload').onclick = () => saver.open(finalFile);
    setRenderStatus('r.done');
    toast(t('r.doneToast'), 'ok');
    saver.auto('render', finalFile);
  } catch (err) {
    setRenderStatus('r.failed', { msg: err.message });
    toast(t('r.failed', { msg: err.message }), 'error', 7000);
  } finally {
    rendering = null;
    preview.hidden = true;
    $('#btnRenderCancel').hidden = true;
    releaseWakeLock();
    updateRenderOptions();
  }
}

/** Estat del render, desat com a clau perquè es pugui traduir de nou */
function setRenderStatus(key, params) {
  renderMsg = { key, params };
  showRenderStatus();
}

function showRenderStatus() {
  const p = { ...(renderMsg.params || {}) };
  for (const [k, v] of Object.entries(p)) if (v && typeof v === 'object' && v.key) p[k] = t(v.key, v.params);
  $('#renderStatus').textContent = t(renderMsg.key, p);
}

/* =============================== Timecode extern =============================== */
let lastExt = '';
let lastNow = '';
let lastMeters = 0;

/** Timecode extern a la pantalla de gravar i a la pestanya Timecode (cada fotograma de pantalla) */
function updateTcReadouts(ext) {
  const st = timecode.source;
  const state = st === 'off' ? 'off' : ext ? ext.state : (timecode.error ? 'error' : 'waiting');
  const text = ext ? ext.text : '--:--:--:--';
  const tag = ext ? ext.tag : st === 'ltc' ? 'LTC' : st === 'artnet' ? 'ART-NET' : 'TC';
  const key = `${st}|${state}|${text}|${tag}`;
  if (key !== lastExt) {
    lastExt = key;
    const box = $('#tcExt');
    box.hidden = st === 'off';
    box.dataset.state = state;
    $('#tcExtDigits').textContent = text;
    $('#tcExtTag').textContent = tag;
  }
  if (currentTab !== 'timecode') return;
  const nowKey = `${timecode.status().state}|${text}|${tag}`;
  if (nowKey !== lastNow) {
    lastNow = nowKey;
    const now = $('#tcNow');
    now.dataset.state = st === 'off' ? 'off' : ext ? ext.state : timecode.status().state;
    $('#tcNowDigits').textContent = text;
    $('#tcNowTag').textContent = tag;
  }
  if (performance.now() - lastMeters > 90) { lastMeters = performance.now(); updateLtcMeters(); }
}

function updateLtcMeters() {
  const st = timecode.status();
  if (st.source !== 'ltc') return;
  $$('#ltcMeters .ltc-meter').forEach((m) => {
    const ch = Number(m.dataset.ch);
    const db = st.levels[ch];
    const pct = Number.isFinite(db) ? Math.max(0, Math.min(100, ((db + 60) / 60) * 100)) : 0;
    m.hidden = ch === 1 && st.channels > 0 && st.channels < 2;
    const found = st.running && st.anchor && st.anchor.ch === ch;
    m.classList.toggle('found', Boolean(found));
    $('.audio-meter-label', m).textContent = t(found ? 'tc.meterLtc' : 'tc.meter', { n: ch + 1 });
    $('.meter-fill', m).style.setProperty('--off', `${100 - pct}%`);
    $('output', m).textContent = Number.isFinite(db) ? `${db.toFixed(0)} dB` : '—';
  });
}

function renderTcTab() {
  const st = timecode.status();
  $('#tcArtnetGroup').hidden = st.source !== 'artnet';
  $('#tcLtcGroup').hidden = st.source !== 'ltc';
  const box = $('#tcStatus');
  box.dataset.state = { run: 'on', lost: 'connecting', waiting: 'connecting', error: 'error', needBridge: 'error' }[st.state] || 'off';
  const port = Number(store.get('tc.artnetPort')) || 6454;
  const a = st.anchor;
  const lines = [];
  const help = (text) => el('p', { class: 'help' }, text);
  if (st.state === 'off') lines.push(el('p', {}, t('tc.st.off')));
  else if (st.state === 'needBridge') lines.push(el('p', {}, el('b', {}, t('tc.st.needBridge'))));
  else if (st.state === 'error') lines.push(el('p', {}, el('b', {}, msgText(st.error))));
  else if (st.state === 'run') {
    lines.push(el('p', {}, el('b', {}, t(a.src === 'ltc' ? 'tc.st.runLtc' : 'tc.st.runArtnet', { from: a.from || '?', ch: (a.ch ?? 0) + 1, rate: rateLabel(a.rate) }))));
    if (a.src === 'ltc' && st.fpsMeasured) lines.push(help(t('tc.st.measured', { fps: st.fpsMeasured.toFixed(2).replace('.', ',') })));
  } else if (st.state === 'lost') lines.push(el('p', {}, t('tc.st.lost', { tc: fmtFrames(a.frames, a.rate) })));
  else lines.push(el('p', {}, t(st.source === 'ltc' ? 'tc.st.waitLtc' : 'tc.st.waitArtnet', { port })));
  if (st.source === 'artnet' && st.artnet && st.state !== 'needBridge') {
    if (st.artnet.listening) lines.push(help(t('tc.st.listening', { port: st.artnet.port || port })));
    else if (st.artnet.error) lines.push(el('p', {}, t(st.artnet.code === 'EADDRINUSE' ? 'tc.st.portBusy' : 'tc.st.portErr', { port: st.artnet.port || port, msg: st.artnet.error })));
  }
  if (st.source === 'artnet' && st.ignoredFrom) lines.push(help(t('tc.st.ignored', { ip: st.ignoredFrom })));
  if (st.source === 'ltc') {
    const name = st.ltcInfo && (st.ltcInfo.label || st.ltcInfo.device);
    if (name) lines.push(help(t('tc.st.device', { name })));
    if (st.needsGesture) lines.push(el('p', {}, el('b', {}, t('tc.gesture'))));
    else if (st.state === 'waiting' && st.ltcInfo) {
      const loud = Math.max(...st.levels.map((x) => (Number.isFinite(x) ? x : -120)));
      lines.push(help(t(loud < -55 ? 'tc.st.noSignal' : 'tc.st.notLtc')));
    }
  }
  box.replaceChildren(...lines);
  const note = $('#tcLtcNote');
  note.hidden = !ltcNote;
  if (ltcNote) note.textContent = msgText(ltcNote);
}

async function refreshTcDevices() {
  const sel = $('#tcLtcDevice');
  let list = [];
  try { list = await timecode.devices(); } catch { list = []; }
  const opts = [el('option', { value: '' }, t(isNative ? 'tc.ltcDefaultNative' : 'tc.ltcDefault'))];
  list.forEach((d, i) => {
    if (!d.id || d.id === 'default') return;
    opts.push(el('option', { value: d.id }, d.label || t('dev.input', { n: i + 1 })));
  });
  sel.replaceChildren(...opts);
  syncBindings('tc.ltcDeviceId');
}

function sameAudioDevice(a, b) {
  if (!a || !b) return false;
  if (a.groupId && b.groupId) return a.groupId === b.groupId;
  return Boolean(a.deviceId) && a.deviceId === b.deviceId;
}

/** Si el LTC entra pel mateix dispositiu que el so del vídeo, la gravació es queda només amb l'altre canal */
function updateLtcExclude() {
  const st = timecode.status();
  let excl = null;
  let note = null;
  if (st.source === 'ltc' && timecode.ltcInfo && media.rawAudio) {
    const rec = media.rawAudio.getSettings ? media.rawAudio.getSettings() : {};
    // A l'APK no es pot comparar el dispositiu: amb una targeta USB, Android hi envia també el so del vídeo
    const same = isNative ? timecode.ltcInfo.deviceType === 'usb' : sameAudioDevice(rec, timecode.ltcInfo);
    if (same) {
      const chs = Number(rec.channelCount) || 1;
      const suffix = isNative ? 'Native' : '';
      if (chs >= 2 && st.ltcCh !== null) { excl = st.ltcCh; note = { key: `tc.ltcSame${suffix}`, params: { keep: st.ltcCh === 0 ? 2 : 1 } }; }
      else if (chs < 2) note = { key: `tc.ltcSameMono${suffix}` };
    }
  }
  ltcNote = note;
  if (media.setLtcExclude(excl) && cameraOn && !recorder.active) rebuildAudioSoon();
  if (currentTab === 'timecode') renderTcTab();
}

/* =============================== Joc amagat =============================== */
// Tres tocs seguits al logo obren «Invasió de focus». No es pot obrir mentre es grava o es fa un render.
function setupHiddenGame() {
  const logo = $('.brand-logo');
  if (!logo) return;
  let taps = [];
  logo.addEventListener('click', () => {
    const now = performance.now();
    if (taps.length && now - taps[taps.length - 1] > 600) taps = [];
    taps.push(now);
    if (taps.length < 3) return;
    taps = [];
    openGame();
  });
}

async function openGame() {
  if (recorder.active || recorder.state === 'stopping') { toast(t('game.notWhileRec'), 'warn'); return; }
  if (rendering) { toast(t('game.notWhileRender'), 'warn'); return; }
  try {
    // Una sola càrrega encara que es toqui el logo moltes vegades mentre es descarrega
    if (!gameReady) {
      gameReady = import('./game.js').then(({ GameDialog }) => {
        game = new GameDialog();
        if (window.larryspi) window.larryspi.game = game;
        return game;
      });
    }
    (await gameReady).open();
  } catch (err) {
    gameReady = null;
    console.error(err);
  }
}

/* =============================== Idioma =============================== */
function relocalize() {
  applyI18n();
  $$('.lang [data-lang]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === getLang())));
  fillPositionSelects();
  fillMimeSelect($('#recMime'));
  fillMimeSelect($('#renderMime'));
  fillPresetSelect();
  renderSources();
  renderLeds();
  updateLinkUi();
  updateRecUi();
  updateCameraUi();
  if (!IS_PLAYER) refreshDevices();
  refreshQualityTab();
  refreshRenderTab();
  updateOfflineUi();
  renderTcTab();
  if (currentTab === 'timecode') refreshTcDevices();
  if (IS_PLAYER) updateExtTcInfo();
  lastExt = '';
  lastNow = '';
  setStageHint(stageHint);
  showRenderStatus();
  if (review) review.relocalize();
  if (remote) remote.render();
  if (updater) updater.relocalize();
  if (drivers) drivers.relocalize();
  if (game) game.relocalize();
  saver.relocalize();
  if (notesUi) notesUi.render();
  relocalizeTagsDialog();
  syncBindings('*');
}

/* =============================== Arrencada =============================== */
function wire() {
  // Idioma
  $$('.lang [data-lang]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.lang === getLang()) return;
    const oldDefault = t('default.project');
    setLang(b.dataset.lang);
    // Si el projecte encara té el nom per defecte, també es tradueix
    if (store.get('project.name') === oldDefault) store.set('project.name', t('default.project'));
    relocalize();
  }));

  // Pestañas
  $$('.tabs [role="tab"]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  const tabsEl = $('.tabs');
  const tabsEnd = () => tabsEl.classList.toggle('at-end', tabsEl.scrollLeft + tabsEl.clientWidth >= tabsEl.scrollWidth - 4);
  tabsEl.addEventListener('scroll', tabsEnd, { passive: true });
  window.addEventListener('resize', debounce(tabsEnd, 150));
  setTimeout(tabsEnd, 0);
  window.addEventListener('hashchange', () => showTab(location.hash.slice(1) || 'grabar', false));
  $('#linkStatus').addEventListener('click', () => showTab('osc'));

  // Grabar
  $('#btnCameraOn').addEventListener('click', () => startCamera().then(updateRecUi));
  $('#btnRec').addEventListener('click', onRecButton);
  $('#btnPause').addEventListener('click', () => (recorder.state === 'paused' ? recorder.resume() : recorder.pause()));
  $('#btnStop').addEventListener('click', stopRecording);
  $('#btnFlip').addEventListener('click', () => {
    if (recorder.active) { toast(t('toast.flipRec'), 'warn'); return; }
    store.set('camera.mode', store.get('camera.mode') === 'user' ? 'environment' : 'user');
    syncBindings('camera');
    if (!cameraOn) startCamera();
  });
  $('#btnTorch').addEventListener('click', async (e) => {
    const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
    try { await media.setTorch(on); e.currentTarget.setAttribute('aria-pressed', String(on)); } catch { toast(t('toast.torchNo'), 'warn'); }
  });
  $('#zoom').addEventListener('input', (e) => {
    $('#zoomOut').textContent = `${Number(e.target.value).toFixed(1)}×`;
    media.setZoom(e.target.value).catch(() => {});
  });
  recorder.addEventListener('state', updateRecUi);
  recorder.addEventListener('state', () => { if (game && recorder.active) game.close(); });
  recorder.addEventListener('storage-error', () => toast(t('toast.storageFull'), 'error', 9000));
  recorder.addEventListener('error', (e) => toast(t('toast.recError', { msg: e.detail && e.detail.message ? e.detail.message : e.detail }), 'error', 8000));
  media.addEventListener('ended', () => {
    cameraOn = false;
    $('#stageEmpty').hidden = false;
    setStageHint(() => t('hint.cameraEnded'));
    if (recorder.active) stopRecording();
  });
  media.addEventListener('fallback', () => toast(t('toast.fallbackDevice'), 'warn', 6000));
  media.addEventListener('warning', (e) => toast(e.detail.message, 'warn', 6000));

  // Cámara y audio
  $('#btnCamRefresh').addEventListener('click', refreshDevices);
  $('#btnAudRefresh').addEventListener('click', refreshDevices);
  $('#camDevice').addEventListener('change', () => { if (store.get('camera.mode') !== 'device') { store.set('camera.mode', 'device'); syncBindings('camera.mode'); } });
  $('#audDevice').addEventListener('change', () => { if (store.get('audio.mode') !== 'device') { store.set('audio.mode', 'device'); syncBindings('audio.mode'); } });
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', debounce(refreshDevices, 400));

  // OSC
  $('#btnConnect').addEventListener('click', () => {
    if (osc.status === 'on' || osc.status === 'connecting' || (osc.status === 'error' && !osc.manualClose)) osc.disconnect();
    else osc.connect();
  });
  osc.addEventListener('status', updateLinkUi);
  osc.addEventListener('info', updateLinkUi);
  // El pont pot rebre vídeos: la llista de destinacions depèn de la connexió
  osc.addEventListener('status', () => saver.emit('change'));
  osc.addEventListener('info', () => saver.emit('change'));
  saver.bindTab();
  saver.addEventListener('options', () => showTab('desar'));
  osc.addEventListener('ports', updatePortBadges);
  osc.addEventListener('sync', debounce(updateLinkUi, 1500));
  osc.addEventListener('osc', (e) => onOsc(e.detail));
  osc.addEventListener('selftest', (e) => {
    if (e.detail.kind === 'artnet') return;
    toast(e.detail.ok ? t('src.selftestOk', { p: e.detail.port }) : t('src.selftestFail', { err: e.detail.error }), e.detail.ok ? 'ok' : 'error');
  });

  // Timecode extern
  timecode.addEventListener('frame', (e) => { if (recorder.active) recorder.addTc(e.detail); });
  timecode.addEventListener('lost', (e) => { if (recorder.active) recorder.tcLost(e.detail.atMs); });
  timecode.addEventListener('status', () => { renderTcTab(); updateLtcExclude(); });
  timecode.addEventListener('ltc-channel', updateLtcExclude);
  timecode.addEventListener('ltc-device', () => { updateLtcExclude(); if (currentTab === 'timecode') refreshTcDevices(); });
  timecode.addEventListener('selftest', (e) => toast(e.detail.ok ? t('tc.selftestOk') : t('tc.selftestFail', { err: e.detail.error }), e.detail.ok ? 'ok' : 'error', 5000));
  media.addEventListener('started', updateLtcExclude);
  $('#tcExt').addEventListener('click', () => showTab('timecode'));
  $('#btnTcRefresh').addEventListener('click', refreshTcDevices);
  $('#btnTcSelftest').addEventListener('click', () => {
    if (timecode.source !== 'artnet') { toast(t('tc.selftestSource'), 'warn'); return; }
    if (osc.status !== 'on') { toast(t('tc.st.needBridge'), 'warn'); return; }
    timecode.selftest();
  });
  // Els navegadors només deixen sonar (i llegir) l'àudio després d'un toc
  document.addEventListener('pointerdown', () => { if (timecode.needsGesture) timecode.resumeAudio().then(renderTcTab); }, { capture: true, passive: true });
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', debounce(() => { if (currentTab === 'timecode') refreshTcDevices(); }, 500));
  $('#btnAddSource').addEventListener('click', () => {
    const list = store.get('sources');
    const s = newSource($('#sourcePreset').value);
    const used = new Set(list.map((x) => Number(x.port)));
    if (s.port) while (used.has(Number(s.port))) s.port = Number(s.port) + 1;
    list.push(s);
    store.touch('sources');
    renderSources();
    osc.sendPorts();
  });
  $('#btnFoldAll').addEventListener('click', (e) => {
    const fold = e.currentTarget.dataset.fold === '1';
    const cards = $$('#sourcesEditor .source-card');
    setFolded(fold ? cards.map((c) => c.dataset.id) : []);
    cards.forEach((c) => applyFold(c, fold));
    updateFoldAll();
  });
  $('#sourcesEditor').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const card = b.closest('.source-card');
    const i = Number(card.dataset.index);
    const s = store.get('sources')[i];
    if (!s) return;
    if (b.dataset.act === 'fold') {
      foldSource(card, !card.classList.contains('folded'));
    } else if (b.dataset.act === 'remove') {
      if (!(await confirmDialog(t('src.removeConfirm', { name: s.name }), { ok: t('src.remove'), danger: true }))) return;
      store.get('sources').splice(i, 1);
      store.touch('sources');
      setFolded(foldedIds());
      renderSources();
      osc.sendPorts();
    } else if (b.dataset.act === 'test') {
      const sample = s.kind === 'ma3'
        ? { address: '/14.14.1.7.1', args: [{ t: 's', v: 'Go+' }, { t: 'i', v: 1 }, { t: 's', v: t('test.maInfo') }] }
        : { address: '/larryspi/test', args: [{ t: 's', v: t('test.arg', { name: s.name }) }] };
      onOsc({ port: s.port || 0, ip: 'test', from: t('test.from'), ...sample, ts: nowMs(), forceSource: s.id, test: true });
      showTab('grabar');
      if (!cameraOn) toast(t('toast.camForMark'), 'info');
    } else if (b.dataset.act === 'selftest') {
      if (osc.status !== 'on') { toast(t('src.connectFirst'), 'warn'); return; }
      if (!Number(s.port)) { toast(t('src.anyPortTest'), 'warn'); return; }
      osc.selftest(s.port);
    }
  });

  // Render
  $('#renderTake').addEventListener('change', updateRenderOptions);
  $('#renderPreset').addEventListener('change', (e) => applyPreset(e.target.value));
  $('#btnRender').addEventListener('click', startRender);
  $('#btnRenderCancel').addEventListener('click', () => { if (rendering) rendering.abort(); });

  // Cambios de ajustes
  store.addEventListener('change', (e) => {
    const { path } = e.detail;
    syncBindings(path);
    const m = path.match(/^sources\.(\d+)\.(\w+)$/);
    if (m) {
      const [, idx, key] = m;
      if (key === 'color') {
        const s = store.get('sources')[Number(idx)];
        s.textColor = contrastText(s.color);
        store.save();
        syncBindings(`sources.${idx}.textColor`);
      }
      updateSourceCard(Number(idx));
      if (['name', 'color', 'textColor', 'enabled'].includes(key)) renderLeds();
      if (['port', 'enabled'].includes(key)) { sendPortsSoon(); updatePortBadges(); }
      if (['port', 'enabled', 'ipFilter', 'prefix', 'name'].includes(key)) updateShadowWarnings();
    }
    if (path === 'sources') renderLeds();
    const k = path.match(/^sources\.(\d+)\.kind$/);
    if (k) renderSources();
    const fl = path.match(/^sources\.(\d+)\.filter\./);
    if (fl) updateFilterBadge(Number(fl[1]));
    if (/^sources\.\d+\.filter\.seqBase$/.test(path) || path === 'sources') syncSeqBases();
    if (path.startsWith('camera.') || path === 'quality.resolution' || path === 'quality.fps' || path.startsWith('quality.custom')) {
      if (path === 'camera.mirrorFront') updateCameraUi(); else restartCamera();
    }
    if (path.startsWith('audio.')) {
      if (path === 'audio.gain') media.setGain(store.get('audio.gain'));
      if (path === 'audio.gain' || path === 'audio.mixGain' || path === 'audio.monitor') {
        if (!recorder.active && cameraOn) rebuildAudioSoon();
      } else restartCamera();
    }
    if (path.startsWith('quality.')) refreshQualityTab();
    if (path === 'osc.demo') { if (store.get('osc.demo')) osc.startDemo(); else osc.stopDemo(); updateLinkUi(); }
    if (path.startsWith('osc.host') || path.startsWith('osc.http') || path === 'osc.protocol') updateLinkUi();
    if (path.startsWith('render.') && path !== 'render.preset' && path !== 'render.exclude' && path !== 'render.excludeTags') {
      if (['render.resolution', 'render.videoBitrate', 'render.audioBitrate'].includes(path)) {
        const p = RENDER_PRESETS[store.get('render.preset')];
        const r = store.get('render');
        if (p && (p.resolution !== r.resolution || p.videoBitrate !== r.videoBitrate || p.audioBitrate !== r.audioBitrate)) {
          store.set('render.preset', 'custom', { silent: true });
          syncBindings('render.preset');
        }
      }
      updateRenderOptions();
    }
    if (path === 'render.exclude' || path === 'render.excludeTags' || path === 'overlay.timecode' || path.startsWith('notes')) updateRenderOptions();
    if (path.startsWith('tc.')) renderTcTab();
  });

  // Teclado
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target.closest('input, textarea, select, button, a, [contenteditable], dialog')) return;
    if (!IS_PLAYER && (currentTab === 'grabar' || currentTab === 'marcas')) {
      const k = e.key.toLowerCase();
      if (k === 'r') { startRecording(); e.preventDefault(); }
      else if (k === 'p' || e.key === ' ') { if (recorder.state === 'paused') recorder.resume(); else if (recorder.state === 'recording') recorder.pause(); e.preventDefault(); }
      else if (e.key === 'S') { stopRecording(); e.preventDefault(); }
      // Les notes són a la pestanya Marques (1.12.4): N i 1–9 hi porten des de Gravar
      else if (k === 'n') { if (notesUi.active) showTab('marcas'); notesUi.focusText(); e.preventDefault(); }
      else if (/^[1-9]$/.test(e.key)) { if (notesUi.active) showTab('marcas'); notesUi.toggleIndex(Number(e.key) - 1); e.preventDefault(); }
    } else if (currentTab === 'revision' && review.onKey(e)) e.preventDefault();
  });

  // Proteger la grabación
  window.addEventListener('beforeunload', (e) => {
    if (recorder.active || rendering) { e.preventDefault(); e.returnValue = ''; }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (recorder.active) recorder.flush(); return; }
    if (recorder.active || rendering) requestWakeLock();
    if (recorder.active && media.videoTrack && media.videoTrack.muted) toast(t('toast.bgPaused'), 'warn', 7000);
  });
  window.addEventListener('pagehide', () => { if (recorder.active) recorder.flush(); });
}

/* =============================== Sin internet (app guardada en el dispositivo) =============================== */
let installEvt = null;
let offlineState = 'checking'; // checking | ready | bridge | unavailable | error

const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function updateOfflineUi() {
  if (offlineState === 'native') { updateStorageLine(); return; }
  const box = $('#offlineStatus');
  const standalone = isStandalone();
  const msg = {
    checking: ['connecting', 'off.checking'],
    ready: ['on', standalone ? 'off.readyApp' : 'off.ready'],
    bridge: ['on', 'off.bridge'],
    unavailable: ['off', 'off.unavailable'],
    error: ['error', 'off.error'],
  }[offlineState];
  box.dataset.state = msg[0];
  box.replaceChildren(el('p', {}, t(msg[1])));
  $('#btnInstall').hidden = !installEvt || standalone;
  $('#offlineIos').hidden = !(isIOS() && !standalone && offlineState === 'ready');
  $('#offlineIosCert').hidden = !(isIOS() && !osc.servedByBridge);
  updateStorageLine();
}

async function promptInstall() {
  if (!installEvt) return;
  const evt = installEvt;
  installEvt = null;
  evt.prompt();
  try { await evt.userChoice; } catch { /* nada */ }
  updateOfflineUi();
}

async function setupOffline() {
  // L'APK ja porta l'app a dins: no cal service worker
  if (isNative) { offlineState = 'native'; updateOfflineUi(); return; }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvt = e;
    updateOfflineUi();
    if (!store.get('ui.installHint')) {
      store.set('ui.installHint', true, { silent: true });
      toast(t('off.installHint'), 'info', 10000, { label: t('btn.install'), fn: promptInstall });
    }
  });
  window.addEventListener('appinstalled', () => { installEvt = null; updateOfflineUi(); toast(t('off.installed'), 'ok'); });
  $('#btnInstall').addEventListener('click', promptInstall);

  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    offlineState = osc.servedByBridge ? 'bridge' : 'unavailable';
    updateOfflineUi();
    return;
  }
  const firstTime = !navigator.serviceWorker.controller;
  try {
    await navigator.serviceWorker.register('./sw.js');
    await navigator.serviceWorker.ready;
    offlineState = 'ready';
    if (firstTime && !osc.servedByBridge) toast(t('off.saved'), 'ok', 6000);
  } catch {
    // Por ejemplo, desde el puente con su certificado propio: no hace falta guardarla
    offlineState = osc.servedByBridge ? 'bridge' : 'error';
  }
  updateOfflineUi();
}

const sendPortsSoon = debounce(() => osc.sendPorts(), 400);
const rebuildAudioSoon = debounce(() => media.buildAudioGraph(), 300);

async function maybeStartCamera() {
  try {
    if (!navigator.permissions) return;
    const st = await navigator.permissions.query({ name: 'camera' });
    if (st.state === 'granted') await startCamera();
  } catch { /* el navegador no expone el permiso: esperamos al botón */ }
  updateRecUi();
}

/* =============================== Player =============================== */
/** Marques del Player: les etiquetes de les notes i si la presa oberta té timecode extern gravat */
function wirePlayer() {
  $('#btnPlayerTags').addEventListener('click', () => openTagsDialog());
  // A l'APK del Player, «Actualitzacions de l'app» va a Desar (no hi ha pestanya Drivers)
  $('#tab-desar').append($('#updateGroup'));
  review.addEventListener('take', updateExtTcInfo);
  store.on('overlay.extTc', updateExtTcInfo);
  updateExtTcInfo();
}

function updateExtTcInfo() {
  const box = $('#extTcInfo');
  const take = review && review.take;
  const track = take && take.tc && Array.isArray(take.tc.track) ? take.tc.track : null;
  const first = track && track.find((p) => p[1] !== null);
  if (!take) { box.dataset.state = 'none'; box.textContent = t('pl.tcNone'); return; }
  if (!first) { box.dataset.state = 'no'; box.textContent = t('pl.tcNo', { name: take.name }); return; }
  box.dataset.state = 'yes';
  box.textContent = t(store.get('overlay.extTc') ? 'pl.tcYes' : 'pl.tcYesOff', { name: take.name, tag: X.extTcTag(take, first[0]), tc: X.extTcText(take, first[0]) });
}

/** Alçada de la capçalera fixa, per enganxar el vídeo de Revisió just a sota */
function trackHeadHeight() {
  const head = $('.app-head');
  if (!head) return;
  const set = () => document.documentElement.style.setProperty('--head-h', `${Math.ceil(head.getBoundingClientRect().height)}px`);
  set();
  if ('ResizeObserver' in window) new ResizeObserver(set).observe(head);
  else window.addEventListener('resize', debounce(set, 150));
}

async function init() {
  if (isNative) document.documentElement.classList.add('native');
  applyI18n();
  $$('.lang [data-lang]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === getLang())));
  trackHeadHeight();
  fillPositionSelects();
  fillMimeSelect($('#recMime'));
  fillMimeSelect($('#renderMime'));
  fillPresetSelect();
  showRenderStatus();
  $('#appVersion').textContent = `v${APP_VERSION}`;
  renderSources();
  bindInputs();
  await storage.init();
  review = new Review();
  review.addEventListener('save', (e) => saver.open({ kind: 'take', ...e.detail }));
  notesUi = new NoteTaker({ recorder, timecode });
  remote = new RemoteSession({ osc, recorder, notes: notesUi, addOrder: addRemoteOrder });
  updater = new AppUpdater({ recorder });
  drivers = new Drivers({ osc });
  drivers.bind();
  review.addEventListener('takes', () => { if (currentTab === 'render') refreshRenderTab(); });
  wire();
  if (IS_PLAYER) wirePlayer();
  else await osc.detectBridgeOrigin();
  showTab(location.hash.slice(1) || HOME_TAB, false);
  refreshQualityTab();
  updateLinkUi();
  updateRecUi();
  updateStorageLine();
  if (!window.isSecureContext) setStageHint(() => t('hint.insecureStart'));
  if (inFrame()) {
    // Dentro de un iframe (por ejemplo, insertada en Google Sites) el navegador no deja usar la cámara
    const a = $('#btnOpenTab');
    a.href = location.href.split('#')[0];
    a.hidden = false;
    setStageHint(() => t('hint.inFrame'));
  }
  setupOffline();
  setupHiddenGame();
  if (!IS_PLAYER) {
    // El Player no grava: ni pont OSC, ni timecode en directe, ni càmera
    if (store.get('osc.demo')) osc.startDemo();
    maybeAutoConnect();
    timecode.apply();
    renderTcTab();
    maybeStartCamera();
  }
  updater.start(); // només a l'APK (també la del Player)
  review.refresh();
  if (!IS_PLAYER) requestAnimationFrame(liveLoop);
  // Para pruebas y depuración desde la consola
  window.larryspi = { store, osc, media, recorder, review, storage, timecode, saver, notes: notesUi, liveModel, remote, updater, drivers };
}

init().catch((err) => {
  console.error(err);
  toast(t('toast.startError', { msg: err.message }), 'error', 10000);
});
