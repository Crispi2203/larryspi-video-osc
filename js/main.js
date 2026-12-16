// LarrysPiVideoOSC — arranque y conexión de todas las piezas
import {
  $, $$, el, fmtTime, fmtTC, fmtBytes, fmtClock, nowMs, toast, confirmDialog, download, debounce,
  contrastText, escapeHtml, formatArgs, eventText, extForMime,
} from './util.js';
import { store, POSITIONS, newSource, MANUAL_SOURCE, effectiveSources } from './store.js';
import { OscClient, matchSource, isIgnored, localNetworkPermission } from './osc.js';
import { Media, mediaErrorText } from './media.js';
import { OverlayModel, drawOverlay } from './overlay.js';
import { storage } from './storage.js';
import { TakeRecorder, supportedMimes, MIME_LABELS, recorderSupported, loadTakeBlob, wallClockAt } from './recorder.js';
import { Review } from './review.js';
import { renderVideo, RENDER_PRESETS, outputSize, estimateSize } from './render.js';
import * as X from './exporters.js';

const osc = new OscClient();
const media = new Media();
const recorder = new TakeRecorder();
const liveModel = new OverlayModel();
let review = null;
let currentTab = 'grabar';
let cameraOn = false;
let wakeLock = null;
let rendering = null; // AbortController del render en curso
let markerN = 0;
let peak = { db: -Infinity, at: 0 };
const counts = new Map();
const bindings = [];

/* =============================== Pestañas =============================== */
function showTab(name, updateHash = true) {
  if (!$(`#tab-${name}`)) name = 'grabar';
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
}

/* =============================== Enlaces de ajustes =============================== */
const FORMATS = {
  pct: (v) => `${Math.round(Number(v) * 100)} %`,
  pctv: (v) => `${Number(v)} %`,
  mbps: (v) => `${Number(v).toLocaleString('es-ES')} Mbps`,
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

function sourceCard(s, i) {
  const p = `sources.${i}`;
  return el('div', { class: `source-card${s.enabled ? '' : ' disabled'}`, style: { '--c': s.color }, dataset: { id: s.id, index: i } },
    el('div', { class: 'source-head' },
      el('span', { class: 'chip', style: { '--c': s.color, '--tc': s.textColor } }, s.name || 'Sin nombre'),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', 'data-bind': `${p}.enabled` }), 'Activa'),
      el('span', { class: 'port-badge', dataset: { port: String(s.port || '') } }),
      el('span', { class: 'spacer' }),
      el('button', { class: 'btn btn-sm', type: 'button', dataset: { act: 'test' } }, 'Probar marca'),
      el('button', { class: 'btn btn-sm', type: 'button', dataset: { act: 'selftest' }, title: 'El puente se envía una orden a sí mismo por este puerto' }, 'Probar puerto'),
      el('button', { class: 'btn btn-sm btn-danger-ghost', type: 'button', dataset: { act: 'remove' } }, 'Quitar')),
    el('div', { class: 'source-grid' },
      field('Etiqueta', el('input', { class: 'input', maxlength: '16', 'data-bind': `${p}.name`, autocomplete: 'off' })),
      field('Puerto OSC', el('input', { class: 'input', type: 'number', min: '1', max: '65535', placeholder: 'Cualquiera', 'data-bind': `${p}.port`, 'data-type': 'number' })),
      field('Color de la etiqueta', el('input', { type: 'color', 'data-bind': `${p}.color` })),
      field('Color del texto', el('input', { type: 'color', 'data-bind': `${p}.textColor` })),
      field('Posición en el vídeo', selectOf(POSITIONS, `${p}.position`)),
      field('Texto de la marca', selectOf({ args: 'Solo argumentos', full: 'Dirección y argumentos', address: 'Solo dirección' }, `${p}.format`))),
    el('details', {},
      el('summary', {}, 'Más opciones: filtros, duración, tamaño, ajuste de tiempo'),
      el('div', { class: 'source-grid' },
        field('IP del emisor (opcional)', el('input', { class: 'input input-mono', placeholder: '192.168.1.20', 'data-bind': `${p}.ipFilter`, spellcheck: 'false' })),
        field('Prefijo de dirección (opcional)', el('input', { class: 'input input-mono', placeholder: '/gma3', 'data-bind': `${p}.prefix`, spellcheck: 'false' })),
        field('Segundos en pantalla', el('input', { class: 'input', type: 'number', min: '0.5', max: '120', step: '0.5', 'data-bind': `${p}.duration`, 'data-type': 'number' })),
        field('Órdenes visibles a la vez', el('input', { class: 'input', type: 'number', min: '1', max: '12', 'data-bind': `${p}.maxLines`, 'data-type': 'number' })),
        rangeField('Tamaño', `${p}.size`, 0.5, 2.5, 0.05, 'pct'),
        rangeField('Opacidad', `${p}.opacity`, 0.2, 1, 0.05, 'pct'),
        field('Ajuste de tiempo (ms)', el('input', { class: 'input', type: 'number', step: '10', 'data-bind': `${p}.offsetMs`, 'data-type': 'number' }), 'Negativo si la marca aparece tarde.'),
        el('label', { class: 'check' }, el('input', { type: 'checkbox', 'data-bind': `${p}.showTime` }), 'Mostrar el tiempo junto a la etiqueta'))));
}

function renderSources() {
  const box = $('#sourcesEditor');
  const sources = store.get('sources');
  box.replaceChildren(...sources.map((s, i) => sourceCard(s, i)));
  if (!sources.length) box.append(el('p', { class: 'help' }, 'No hay fuentes. Añade una para que las órdenes tengan marca de agua.'));
  bindInputs(box);
  updatePortBadges();
  renderLeds();
}

function updateSourceCard(i) {
  const s = store.get('sources')[i];
  const card = $(`#sourcesEditor .source-card[data-index="${i}"]`);
  if (!s || !card) return;
  card.style.setProperty('--c', s.color);
  card.classList.toggle('disabled', !s.enabled);
  const chip = $('.chip', card);
  chip.textContent = s.name || 'Sin nombre';
  chip.style.setProperty('--c', s.color);
  chip.style.setProperty('--tc', s.textColor);
  $('.port-badge', card).dataset.port = String(s.port || '');
}

function updatePortBadges() {
  const connected = osc.status === 'on';
  $$('#sourcesEditor .port-badge').forEach((b) => {
    const port = Number(b.dataset.port);
    b.className = 'port-badge';
    if (!port) { b.textContent = 'Todos los puertos'; return; }
    if (!connected) { b.textContent = `Puerto ${port}`; return; }
    const st = osc.ports.find((x) => Number(x.port) === port);
    if (st && st.udp) { b.textContent = `Escuchando ${port}`; b.classList.add('ok'); }
    else if (st && st.error) { b.textContent = st.error; b.classList.add('err'); }
    else b.textContent = `Abriendo ${port}…`;
  });
}

function liveSources() {
  return [...store.get('sources'), MANUAL_SOURCE];
}

function renderLeds() {
  const box = $('#srcLeds');
  const list = store.get('sources');
  box.replaceChildren(...list.map((s) => el('span', {
    class: `src-led${s.enabled ? '' : ' off'}`, dataset: { id: s.id }, style: { '--c': s.color }, title: `Órdenes de ${s.name}`,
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
  const t = ev ? fmtTime(ev.t, 2) : fmtClock(Date.now());
  const args = formatArgs(item.args);
  const li = el('li', { class: 'fresh' },
    el('span', { class: 'f-time' }, t),
    src ? el('span', { class: 'chip', style: { '--c': src.color, '--tc': src.textColor } }, src.name) : el('span', { class: 'chip chip-none' }, 'Sin fuente'),
    el('span', { class: 'f-text', title: `${item.address} ${args}  (de ${item.from || '?'})` }, item.address, args ? el('span', { class: 'args' }, ` ${args}`) : null));
  ol.prepend(li);
  setTimeout(() => li.classList.remove('fresh'), 600);
  while (ol.children.length > 80) ol.lastElementChild.remove();
  feedTotal++;
  $('#feedCount').textContent = String(feedTotal);
  $('#feedEmpty').hidden = true;
}

function onOsc(m) {
  if (isIgnored(m.address, store.get('osc.ignore'))) return;
  const sources = store.get('sources');
  const src = m.forceSource ? sources.find((s) => s.id === m.forceSource) : matchSource(m, sources);
  const clientMs = m.ts + (src ? Number(src.offsetMs) || 0 : 0);
  const item = { sourceId: src ? src.id : null, address: m.address, args: m.args || [], from: m.from, port: m.port, clientMs };
  if (src) liveModel.add(item, clientMs / 1000);
  let ev = null;
  if (!m.test && recorder.active && (src || store.get('osc.keepUnmatched'))) ev = recorder.addEvent(item);
  addFeed(item, src, ev);
  flashLed(src);
}

function addMarker() {
  if (!recorder.active) return;
  markerN++;
  const item = { sourceId: MANUAL_SOURCE.id, address: '/marca', args: [{ t: 's', v: `Marca ${markerN}` }], from: 'manual', port: null, clientMs: nowMs(), manual: true };
  liveModel.add(item, item.clientMs / 1000);
  const ev = recorder.addEvent(item);
  addFeed(item, MANUAL_SOURCE, ev);
}

/* =============================== Puente: estado =============================== */
function updateLinkUi() {
  const st = osc.status;
  const demo = store.get('osc.demo');
  const pill = $('#linkStatus');
  pill.dataset.state = demo && st !== 'on' ? 'demo' : st;
  const host = osc.info && osc.info.hostname;
  $('#linkStatusText').textContent = st === 'on' ? `Puente ${host || 'conectado'}`
    : st === 'connecting' ? 'Conectando…'
      : demo ? 'Modo demostración'
        : st === 'error' ? 'Puente sin conexión' : 'Puente sin conectar';
  $('#btnConnect').textContent = st === 'on' || st === 'connecting' || (st === 'error' && !osc.manualClose) ? 'Desconectar' : 'Conectar';

  const box = $('#bridgeStatus');
  box.dataset.state = st;
  const lines = [];
  if (st === 'on') {
    const i = osc.info || {};
    lines.push(el('p', {}, el('b', {}, 'Conectado'), ` a ${osc.url.replace('/osc', '')}`, i.version ? ` (puente ${i.version})` : ''));
    const ips = (i.ips || []).map((a) => `${a.address} (${a.iface})`).join(', ');
    if (ips) lines.push(el('p', {}, 'Envía el OSC desde MA3 o QLab a: ', el('span', { class: 'ips' }, ips)));
    const ports = store.get('sources').filter((s) => s.enabled && Number(s.port) > 0).map((s) => `${s.name} → ${s.port}`).join(', ');
    if (ports) lines.push(el('p', {}, `Puertos: ${ports}`));
    if (osc.rtt != null) lines.push(el('p', { class: 'help' }, `Retardo de red: ${osc.rtt.toFixed(0)} ms ida y vuelta (corregido en las marcas)`));
  } else if (st === 'connecting') {
    lines.push(el('p', {}, 'Conectando… Si el navegador pregunta por el acceso a la red local, pulsa Permitir.'));
  } else if (st === 'error') {
    lines.push(el('p', {}, el('b', {}, 'Sin conexión. '), osc.statusText || ''));
    if (location.protocol === 'https:' && !osc.servedByBridge) {
      lines.push(el('p', { class: 'help' }, 'Desde una página https: en Safari, Firefox o iPhone pulsa «Aceptar certificado», confirma el aviso y vuelve a conectar. En Chrome basta con permitir el acceso a la red local.'));
    }
  } else {
    lines.push(el('p', {}, osc.statusText || 'Sin conectar.'));
    if (osc.servedByBridge) lines.push(el('p', { class: 'help' }, `Esta app la está sirviendo el puente de ${location.hostname}: pulsa Conectar.`));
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
  if (!store.get('osc.autoConnect')) return;
  const { host } = osc.hostParts();
  if (!host) return;
  if (!osc.servedByBridge && location.protocol === 'https:') {
    const perm = await localNetworkPermission();
    if (perm === 'prompt') { osc.setStatus('off', 'Pulsa Conectar para enlazar con el puente.'); return; }
  }
  osc.connect();
}

/* =============================== Cámara y audio =============================== */
function setStageHint(text) { $('#stageHint').textContent = text || ''; }

function inFrame() {
  try { return window.self !== window.top; } catch { return true; }
}

async function startCamera() {
  if (!window.isSecureContext) {
    setStageHint('La cámara solo funciona en páginas https:// o en http://localhost. Abre la app desde larryspi.com o desde https://IP-del-puente:8443.');
    return false;
  }
  if (!Media.supported()) { setStageHint('Este navegador no permite usar la cámara.'); return false; }
  setStageHint('Pidiendo permiso para la cámara y el micrófono…');
  try {
    await media.start();
    const v = $('#liveVideo');
    v.srcObject = new MediaStream(media.videoTrack ? [media.videoTrack] : []);
    await v.play().catch(() => {});
    cameraOn = true;
    $('#stageEmpty').hidden = true;
    setStageHint('');
    updateCameraUi();
    refreshDevices();
    return true;
  } catch (err) {
    cameraOn = false;
    $('#stageEmpty').hidden = false;
    const msg = inFrame() && err.name === 'NotAllowedError'
      ? 'La página que contiene la app no le deja usar la cámara. Ábrela en su propia pestaña.'
      : mediaErrorText(err);
    setStageHint(msg);
    toast(msg, 'error', 7000);
    return false;
  }
}

let restartPending = false;
const restartCamera = debounce(async () => {
  if (!cameraOn) return;
  if (recorder.active) { restartPending = true; toast('El cambio se aplicará al parar la grabación.', 'warn'); return; }
  await startCamera();
}, 350);

function updateCameraUi() {
  const d = media.describe();
  const facing = store.get('camera.mode');
  $('#liveVideo').classList.toggle('mirror', cameraOn && facing === 'user' && store.get('camera.mirrorFront'));
  const which = facing === 'user' ? 'Frontal' : facing === 'device' ? 'Externa' : 'Trasera';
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
    ['Cámara', d.videoLabel || '—'],
    ['Resolución real', d.width ? `${d.width} × ${d.height}` : '—'],
    ['Fotogramas', d.fps ? `${Math.round(d.fps)} por segundo` : '—'],
    ['Orientación', d.facing === 'user' ? 'Frontal' : d.facing === 'environment' ? 'Trasera' : 'Externa o sin dato'],
    ['Micrófono', d.audioLabel || 'Sin audio'],
    ['Audio', a.sampleRate ? `${a.sampleRate} Hz, ${a.channelCount || '?'} canal(es)` : '—'],
  ] : [['Estado', 'Cámara apagada']];
  info.replaceChildren(...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]));
}

async function refreshDevices() {
  let list;
  try { list = await media.devices(); } catch { return; }
  const noLabel = (d) => !d.label;
  const cam = $('#camDevice');
  cam.replaceChildren(...(list.video.length ? list.video.map((d, i) => el('option', { value: d.deviceId }, d.label || `Cámara ${i + 1}`))
    : [el('option', { value: '' }, 'No se detectan cámaras')]));
  if (list.video.some(noLabel)) cam.prepend(el('option', { value: '', disabled: true }, 'Activa la cámara para ver los nombres'));
  const aud = $('#audDevice');
  aud.replaceChildren(...(list.audio.length ? list.audio.map((d, i) => el('option', { value: d.deviceId }, d.label || `Entrada ${i + 1}`))
    : [el('option', { value: '' }, 'No se detectan entradas')]));
  const mix = $('#mixDevice');
  mix.replaceChildren(el('option', { value: '' }, 'Ninguna'), ...list.audio.map((d, i) => el('option', { value: d.deviceId }, d.label || `Entrada ${i + 1}`)));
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
  if (rendering) { toast('Espera a que termine el render antes de grabar.', 'warn'); return; }
  if (!recorderSupported()) { toast('Este navegador no puede grabar vídeo. Usa Chrome, Edge, Firefox o Safari reciente.', 'error', 7000); return; }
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
  const project = (store.get('project.name') || 'Mi show').trim();
  const prev = (await storage.listTakes()).filter((t) => t.project === project).length;
  try {
    await recorder.start({
      stream: media.recordStream(), liveStream, quality: q,
      name: `${project}, toma ${prev + 1}`, project,
      sources: store.get('sources'), width: W, height: H, fps,
      logDuringPause: store.get('osc.logDuringPause'),
    });
  } catch (err) {
    toast(`No se pudo empezar a grabar: ${err.message}`, 'error', 7000);
    return;
  }
  review.activeTakeId = recorder.take.id;
  counts.clear();
  markerN = 0;
  renderLeds();
  requestWakeLock();
}

async function stopRecording() {
  if (!recorder.active) return;
  const res = await recorder.stop();
  releaseWakeLock();
  review.activeTakeId = null;
  if (restartPending) { restartPending = false; restartCamera(); }
  if (!res) return;
  const n = res.take.events.length;
  toast(`Toma guardada: ${fmtTime(res.take.duration, 1)} y ${n} ${n === 1 ? 'orden' : 'órdenes'}.`, 'ok', 6000, {
    label: 'Revisar', fn: () => { showTab('revision'); review.refresh(res.take.id); },
  });
  updateStorageLine();
  review.refresh(res.take.id);
}

function updateRecUi() {
  const st = recorder.state;
  const rec = $('#btnRec');
  rec.dataset.state = st;
  $('.t-rec-label', rec).textContent = st === 'recording' ? 'Grabando' : st === 'paused' ? 'Seguir' : st === 'stopping' ? 'Guardando…' : 'Grabar';
  rec.setAttribute('aria-label', st === 'paused' ? 'Seguir grabando' : 'Grabar');
  rec.disabled = st === 'stopping';
  $('#btnPause').disabled = !(st === 'recording' || st === 'paused');
  $('#btnPauseLabel').textContent = st === 'paused' ? 'Seguir' : 'Pausar';
  $('#btnStop').disabled = !(st === 'recording' || st === 'paused');
  $('#btnMarker').disabled = !(st === 'recording' || st === 'paused');
  $('#tc').dataset.state = st;
  const hud = $('#hudRec');
  hud.hidden = !(st === 'recording' || st === 'paused');
  hud.textContent = st === 'paused' ? 'PAUSA' : 'REC';
  hud.classList.toggle('paused', st === 'paused');
  $('#recState').textContent = {
    idle: cameraOn ? 'Lista para grabar' : 'Activa la cámara para grabar',
    recording: 'Grabando. Las órdenes OSC se guardan con su instante exacto.',
    paused: 'En pausa',
    stopping: 'Guardando la toma…',
  }[st] || '';
}

async function updateStorageLine() {
  const line = $('#storageLine');
  if (storage.memoryOnly) { line.textContent = 'Modo privado: las tomas se pierden al cerrar la página. Descárgalas antes.'; return; }
  const est = await storage.estimate();
  const offline = offlineState === 'ready' || offlineState === 'bridge' ? ' La app funciona sin internet.' : '';
  if (est && est.quota) {
    const free = est.quota - (est.usage || 0);
    line.textContent = `Las tomas se guardan en este dispositivo. Espacio disponible aprox.: ${fmtBytes(free)}.${offline}`;
  } else line.textContent = `Las tomas se guardan en este dispositivo.${offline}`;
}

/* =============================== Calidad =============================== */
function fillMimeSelect(sel) {
  const mimes = supportedMimes();
  sel.replaceChildren(el('option', { value: 'auto' }, `Automático${mimes[0] ? ` (${(MIME_LABELS[mimes[0]] || mimes[0]).split(' (')[0]})` : ''}`),
    ...mimes.map((m) => el('option', { value: m }, MIME_LABELS[m] || m)));
}

function refreshQualityTab() {
  const q = store.get('quality');
  $('#customRes').hidden = q.resolution !== 'custom';
  const perMin = estimateSize(60, Number(q.recBitrate) || 8, Number(q.audioBitrate) || 160);
  $('#recEstimate').textContent = recorderSupported()
    ? `Ocupa unos ${fmtBytes(perMin)} por minuto (${fmtBytes(perMin * 60)} por hora).`
    : 'Este navegador no puede grabar vídeo: usa Chrome, Edge, Firefox o Safari reciente.';
}

/* =============================== Render =============================== */
let renderTakes = [];
async function refreshRenderTab() {
  renderTakes = (await storage.listTakes()).filter((t) => t.status !== 'recording');
  const sel = $('#renderTake');
  const prev = sel.value || (review && review.take && review.take.id);
  sel.replaceChildren(...(renderTakes.length
    ? renderTakes.map((t) => el('option', { value: t.id }, `${t.name} (${fmtTime(t.duration || 0, 0)})`))
    : [el('option', { value: '' }, 'No hay tomas todavía')]));
  if (prev && renderTakes.some((t) => t.id === prev)) sel.value = prev;
  updateRenderOptions();
}

function selectedRenderTake() {
  return renderTakes.find((t) => t.id === $('#renderTake').value) || null;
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
  const est = $('#renderEstimate');
  const btn = $('#btnRender');
  btn.disabled = !take || Boolean(rendering);
  if (!take) { est.textContent = ''; $('#ffmpegCmd').textContent = 'Graba o importa una toma primero.'; return; }
  const { w, h } = outputSize(take.width || 1920, take.height || 1080, r.resolution);
  const bytes = estimateSize(take.duration || 0, Number(r.videoBitrate) || 6, Number(r.audioBitrate) || 160);
  est.textContent = `Salida: ${w}×${h}. Tamaño aproximado: ${fmtBytes(bytes)}. Tiempo de render: unos ${fmtTime(take.duration || 0, 0)}.`;
  const base = X.baseName(take);
  $('#ffmpegCmd').textContent = X.ffmpegCommand(`${base}.${extForMime(take.mimeType)}`, `${base}_marcas.ass`, `${base}_final.mp4`, { audioKbps: Number(r.audioBitrate) || 160 });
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
  if (recorder.active) { toast('Para renderizar, primero para la grabación.', 'warn'); return; }
  if (!recorderSupported()) { toast('Este navegador no puede codificar vídeo. Usa el render con FFmpeg.', 'error'); return; }
  const blob = await loadTakeBlob(take, 'clean');
  if (!blob) { toast('No se encuentra el vídeo de esta toma.', 'error'); return; }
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
  const status = $('#renderStatus');
  const bar = $('#renderBar');
  status.textContent = 'Preparando…';
  try {
    const out = await renderVideo({
      blob, take, events: take.events, sources, overlay: ov,
      settings: { ...r, timecode: ov.timecode, clock: ov.clock, title: ov.title },
      title: take.project, clockMs: (t) => wallClockAt(take, t), timeLabel: (at) => fmtTime(at, 2),
      previewCanvas: preview, signal: rendering.signal,
      requestGesture: (fn) => new Promise((resolve, reject) => {
        status.textContent = 'El navegador pide un toque para reproducir el vídeo con sonido.';
        toast('Toca «Empezar» para iniciar el render.', 'warn', 120000, { label: 'Empezar', fn: () => fn().then(resolve, reject) });
      }),
      onProgress: (p) => {
        bar.style.width = `${(p.progress * 100).toFixed(1)}%`;
        status.textContent = `Renderizando ${Math.round(p.progress * 100)} % (${fmtTime(p.time, 0)} de ${fmtTime(p.duration, 0)})`
          + (p.eta != null ? `, quedan unos ${fmtTime(p.eta, 0)}` : '') + '. No cambies de pestaña.';
      },
    });
    if (!out) { status.textContent = 'Render cancelado.'; bar.style.width = '0'; return; }
    take.hasRender = true;
    take.renderMime = out.mime;
    take.renderDuration = out.duration;
    take.renderInfo = { width: out.width, height: out.height, fps: out.fps, size: out.blob.size, at: Date.now() };
    await storage.putBlob(take.id, 'render', out.blob).catch(() => toast('No cabe el render en el almacenamiento; descárgalo ahora.', 'warn', 7000));
    await storage.saveTake(take);
    const url = URL.createObjectURL(out.blob);
    const rv = $('#renderVideo');
    if (rv.dataset.url) URL.revokeObjectURL(rv.dataset.url);
    rv.dataset.url = url;
    rv.src = url;
    $('#renderResult').hidden = false;
    $('#renderInfo').textContent = `${out.width}×${out.height}, ${fmtBytes(out.blob.size)}, ${(MIME_LABELS[out.mime] || out.mime).split(' (')[0]}`;
    $('#btnRenderDownload').onclick = () => download(out.blob, `${X.baseName(take)}_final.${extForMime(out.mime)}`);
    status.textContent = 'Render terminado. También lo tienes en Revisión → Versión → Render final.';
    toast('Vídeo final listo', 'ok');
  } catch (err) {
    status.textContent = `El render ha fallado: ${err.message}`;
    toast(`El render ha fallado: ${err.message}`, 'error', 7000);
  } finally {
    rendering = null;
    preview.hidden = true;
    $('#btnRenderCancel').hidden = true;
    releaseWakeLock();
    updateRenderOptions();
  }
}

/* =============================== Arranque =============================== */
function wire() {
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
  $('#btnRec').addEventListener('click', startRecording);
  $('#btnPause').addEventListener('click', () => (recorder.state === 'paused' ? recorder.resume() : recorder.pause()));
  $('#btnStop').addEventListener('click', stopRecording);
  $('#btnMarker').addEventListener('click', addMarker);
  $('#btnFlip').addEventListener('click', () => {
    if (recorder.active) { toast('No se puede cambiar de cámara mientras grabas.', 'warn'); return; }
    store.set('camera.mode', store.get('camera.mode') === 'user' ? 'environment' : 'user');
    syncBindings('camera');
    if (!cameraOn) startCamera();
  });
  $('#btnTorch').addEventListener('click', async (e) => {
    const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
    try { await media.setTorch(on); e.currentTarget.setAttribute('aria-pressed', String(on)); } catch { toast('Esta cámara no permite usar la linterna.', 'warn'); }
  });
  $('#zoom').addEventListener('input', (e) => {
    $('#zoomOut').textContent = `${Number(e.target.value).toFixed(1)}×`;
    media.setZoom(e.target.value).catch(() => {});
  });
  recorder.addEventListener('state', updateRecUi);
  recorder.addEventListener('storage-error', () => toast('No queda espacio para guardar la grabación en el dispositivo. Para y descarga la toma.', 'error', 9000));
  recorder.addEventListener('error', (e) => toast(`Error de grabación: ${e.detail && e.detail.message ? e.detail.message : e.detail}`, 'error', 8000));
  media.addEventListener('ended', () => {
    cameraOn = false;
    $('#stageEmpty').hidden = false;
    setStageHint('La cámara se ha desconectado o el sistema la ha cerrado.');
    if (recorder.active) stopRecording();
  });
  media.addEventListener('fallback', () => toast('No se encuentra el dispositivo elegido: uso la cámara y el micrófono predeterminados.', 'warn', 6000));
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
  osc.addEventListener('ports', updatePortBadges);
  osc.addEventListener('sync', debounce(updateLinkUi, 1500));
  osc.addEventListener('osc', (e) => onOsc(e.detail));
  osc.addEventListener('selftest', (e) => toast(e.detail.ok ? `Prueba enviada al puerto ${e.detail.port}: debería aparecer en la lista` : `No se pudo enviar la prueba: ${e.detail.error}`, e.detail.ok ? 'ok' : 'error'));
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
  $('#sourcesEditor').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const card = b.closest('.source-card');
    const i = Number(card.dataset.index);
    const s = store.get('sources')[i];
    if (!s) return;
    if (b.dataset.act === 'remove') {
      if (!(await confirmDialog(`¿Quitar la fuente «${s.name}»? Las tomas ya grabadas conservan sus órdenes.`, { ok: 'Quitar', danger: true }))) return;
      store.get('sources').splice(i, 1);
      store.touch('sources');
      renderSources();
      osc.sendPorts();
    } else if (b.dataset.act === 'test') {
      onOsc({ port: s.port || 0, ip: 'prueba', from: 'prueba local', address: '/larryspi/prueba', args: [{ t: 's', v: `Prueba de ${s.name}` }], ts: nowMs(), forceSource: s.id, test: true });
      showTab('grabar');
      if (!cameraOn) toast('Activa la cámara para ver la marca sobre la imagen.', 'info');
    } else if (b.dataset.act === 'selftest') {
      if (osc.status !== 'on') { toast('Conecta primero el puente.', 'warn'); return; }
      if (!Number(s.port)) { toast('Esta fuente escucha todos los puertos: pon un puerto para probarlo.', 'warn'); return; }
      osc.selftest(s.port);
    }
  });

  // Render
  $('#renderTake').addEventListener('change', updateRenderOptions);
  $('#renderPreset').addEventListener('change', (e) => applyPreset(e.target.value));
  $('#btnRender').addEventListener('click', startRender);
  $('#btnRenderCancel').addEventListener('click', () => { if (rendering) rendering.abort(); });
  $('#btnCopyCmd').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('#ffmpegCmd').textContent); toast('Comando copiado', 'ok', 2000); } catch { toast('No se pudo copiar: selecciónalo a mano.', 'warn'); }
  });
  $('#btnDlClean').addEventListener('click', async () => {
    const take = selectedRenderTake();
    if (!take) return;
    const blob = await loadTakeBlob(take, 'clean');
    if (blob) download(blob, `${X.baseName(take)}.${extForMime(take.mimeType)}`);
  });
  $('#btnDlAss').addEventListener('click', () => {
    const take = selectedRenderTake();
    if (!take) return;
    const ov = store.get('overlay');
    const text = X.toASS(take, effectiveSources(take, store.get('sources')), {
      exclude: new Set(store.get('render.exclude') || []), width: take.width, height: take.height, overlay: ov, timecode: ov.timecode, fps: Number(take.fps) || 30,
    });
    download(new Blob([text], { type: 'text/plain;charset=utf-8' }), `${X.baseName(take)}_marcas.ass`);
  });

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
    }
    if (path === 'sources') renderLeds();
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
    if (path.startsWith('render.') && path !== 'render.preset' && path !== 'render.exclude') {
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
    if (path === 'render.exclude' || path === 'overlay.timecode') updateRenderOptions();
  });

  // Teclado
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target.closest('input, textarea, select, button, a, [contenteditable], dialog')) return;
    if (currentTab === 'grabar') {
      const k = e.key.toLowerCase();
      if (k === 'r') { startRecording(); e.preventDefault(); }
      else if (k === 'p' || e.key === ' ') { if (recorder.state === 'paused') recorder.resume(); else if (recorder.state === 'recording') recorder.pause(); e.preventDefault(); }
      else if (e.key === 'S') { stopRecording(); e.preventDefault(); }
      else if (k === 'm') { addMarker(); e.preventDefault(); }
    } else if (currentTab === 'revision' && review.onKey(e)) e.preventDefault();
  });

  // Proteger la grabación
  window.addEventListener('beforeunload', (e) => {
    if (recorder.active || rendering) { e.preventDefault(); e.returnValue = ''; }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (recorder.active) recorder.flush(); return; }
    if (recorder.active || rendering) requestWakeLock();
    if (recorder.active && media.videoTrack && media.videoTrack.muted) toast('El sistema ha pausado la cámara mientras la app estaba en segundo plano.', 'warn', 7000);
  });
  window.addEventListener('pagehide', () => { if (recorder.active) recorder.flush(); });
}

/* =============================== Sin internet (app guardada en el dispositivo) =============================== */
let installEvt = null;
let offlineState = 'checking'; // checking | ready | bridge | unavailable | error

const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function updateOfflineUi() {
  const box = $('#offlineStatus');
  const standalone = isStandalone();
  const msg = {
    checking: ['connecting', 'Comprobando…'],
    ready: ['on', standalone
      ? 'Estás usando la app instalada: se abre aunque no haya internet.'
      : 'La app está guardada en este dispositivo: esta dirección se abre aunque no haya internet. Instálala para tenerla como una app más.'],
    bridge: ['on', 'Esta copia la sirve el puente desde tu red local, así que no necesita internet.'],
    unavailable: ['off', 'Para guardarla en el dispositivo, ábrela una vez con internet desde su dirección https (por ejemplo, desde larryspi.com).'],
    error: ['error', 'El navegador no ha dejado guardar la app en este dispositivo. Ábrela con internet desde su dirección https.'],
  }[offlineState];
  box.dataset.state = msg[0];
  box.replaceChildren(el('p', {}, msg[1]));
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
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvt = e;
    updateOfflineUi();
    if (!store.get('ui.installHint')) {
      store.set('ui.installHint', true, { silent: true });
      toast('Instala la app para abrirla aunque no haya internet.', 'info', 10000, { label: 'Instalar', fn: promptInstall });
    }
  });
  window.addEventListener('appinstalled', () => { installEvt = null; updateOfflineUi(); toast('App instalada', 'ok'); });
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
    if (firstTime && !osc.servedByBridge) toast('La app ya está guardada en este dispositivo: podrás abrirla sin internet.', 'ok', 6000);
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

async function init() {
  $$('select[data-options="positions"]').forEach((s) => s.replaceChildren(...Object.entries(POSITIONS).map(([v, l]) => el('option', { value: v }, l))));
  fillMimeSelect($('#recMime'));
  fillMimeSelect($('#renderMime'));
  $('#renderPreset').replaceChildren(...Object.entries(RENDER_PRESETS).map(([k, p]) => el('option', { value: k }, p.label)), el('option', { value: 'custom' }, 'Personalizado'));
  renderSources();
  bindInputs();
  await storage.init();
  review = new Review();
  review.addEventListener('takes', () => { if (currentTab === 'render') refreshRenderTab(); });
  wire();
  await osc.detectBridgeOrigin();
  showTab(location.hash.slice(1) || 'grabar', false);
  refreshQualityTab();
  updateLinkUi();
  updateRecUi();
  updateStorageLine();
  if (!window.isSecureContext) setStageHint('Para usar la cámara abre la app por https:// (o en http://localhost en el ordenador del puente).');
  if (inFrame()) {
    // Dentro de un iframe (por ejemplo, insertada en Google Sites) el navegador no deja usar la cámara
    const a = $('#btnOpenTab');
    a.href = location.href.split('#')[0];
    a.hidden = false;
    setStageHint('Estás viendo la app dentro de otra página. Para grabar, ábrela en su propia pestaña.');
  }
  if (store.get('osc.demo')) osc.startDemo();
  setupOffline();
  maybeAutoConnect();
  maybeStartCamera();
  review.refresh();
  requestAnimationFrame(liveLoop);
  // Para pruebas y depuración desde la consola
  window.larryspi = { store, osc, media, recorder, review, storage };
}

init().catch((err) => {
  console.error(err);
  toast(`Error al iniciar la app: ${err.message}`, 'error', 10000);
});
