// Comandament remot (1.10): pàgina per a un altre mòbil o tauleta de la xarxa. Es connecta al pont o a l'APK
// (el mateix servidor que serveix aquesta pàgina), s'uneix a la sessió amb el codi i hi envia notes, ordres i marques.
// Cada cosa es desa a l'instant en què s'ha començat a escriure: s'envia quant de temps fa ('ago').
import { t, getLang, setLang, applyI18n } from './i18n.js';
import { APP_VERSION } from './version.js';

const $ = (sel) => document.querySelector(sel);
const NAME_KEY = 'larryspi-remote-name';
const CODE_KEY = 'larryspi-remote-code';
const ACK_MS = 6000;

const st = {
  ws: null,
  retry: 0,
  joined: false, // unit a la sessió en aquesta connexió
  member: false, // s'hi ha unit alguna vegada amb aquest codi (es reconnecta sol)
  joining: false,
  name: '',
  code: '',
  session: null,
  sessionAt: 0,
  draft: null, // { start, tags:Set }
  orderStart: 0,
  pending: new Map(), // uid → { li, timer }
  status: 'conn',
};

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'style') Object.assign(n.style, v);
    else if (k.startsWith('--')) n.style.setProperty(k, v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c != null && c !== false) n.append(c);
  return n;
}

const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

function fmt(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
}

/** Text de contrast per a un color de fons (#rrggbb) */
function contrast(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return '#000';
  const n = parseInt(m[1], 16);
  const lum = 0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
  return lum > 150 ? '#111' : '#fff';
}

/* ------------------------------ Connexió ------------------------------ */
function connect() {
  clearTimeout(st.retryTimer);
  let ws;
  try {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/remote`);
  } catch {
    setStatus('wrong');
    return;
  }
  st.ws = ws;
  setStatus(st.retry ? 'lost' : 'conn');
  ws.onopen = () => {
    st.retry = 0;
    if (st.name && st.code) join();
    else { setStatus(''); showJoin(); }
  };
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onMessage(m);
  };
  ws.onclose = () => {
    if (st.ws !== ws) return;
    st.ws = null;
    st.joined = false;
    st.joining = false;
    // Des d'una pàgina que no és del pont ni de l'APK no hi ha res a què connectar-se
    if (!st.everOpen && st.retry >= 2) { setStatus('wrong'); render(); return; }
    setStatus('lost');
    render();
    const delay = Math.min(5000, 500 * 2 ** st.retry++);
    st.retryTimer = setTimeout(connect, delay);
  };
  ws.addEventListener('open', () => { st.everOpen = true; });
}

function send(obj) {
  if (st.ws && st.ws.readyState === 1) { st.ws.send(JSON.stringify(obj)); return true; }
  return false;
}

function join() {
  st.joining = true;
  setStatus('conn');
  send({ type: 'remote-join', code: st.code, name: st.name });
}

function onMessage(m) {
  switch (m.type) {
    case 'remote-joined':
      st.joining = false;
      if (m.ok) {
        st.joined = true;
        st.member = true;
        setSession(m.sessions);
        setStatus('');
        $('#rmJoin').hidden = true;
      } else {
        st.joined = false;
        st.member = false;
        setStatus('');
        showJoin(t('rmp.badCode'));
      }
      render();
      break;
    case 'remote-state':
      setSession(m.sessions);
      render();
      break;
    case 'remote-ack':
      onAck(m);
      break;
    default:
      break;
  }
}

function setSession(list) {
  st.session = Array.isArray(list) && list.length ? list[0] : null;
  st.sessionAt = performance.now();
  if (!st.session) st.draft = null;
}

/* ------------------------------ Envia ------------------------------ */
const recording = () => Boolean(st.joined && st.session && st.session.recording);

function beginNote() {
  if (!st.draft) st.draft = { start: performance.now(), tags: new Set() };
  return st.draft;
}

function sendItem(kind, payload, start) {
  const id = uid();
  const label = kind === 'marker' ? t('rmp.kind.marker') : payload.text || [...(payload.tagNames || [])].join(' · ') || t(`rmp.kind.${kind}`);
  const li = el('li', { class: 'is-pending' },
    el('span', { class: 'rm-kind' }, t(`rmp.kind.${kind}`)),
    el('span', { class: 'rm-what' }, label),
    el('span', { class: 'rm-res' }, t('rmp.sending')));
  const list = $('#rmSent');
  list.prepend(li);
  while (list.children.length > 12) list.lastElementChild.remove();
  const ok = send({ type: 'remote-send', uid: id, kind, text: payload.text || '', tags: payload.tags || [], ago: Math.round(performance.now() - start) });
  if (!ok) { finish(li, false, 'offline'); return; }
  const timer = setTimeout(() => { st.pending.delete(id); finish(li, false, 'timeout'); }, ACK_MS);
  st.pending.set(id, { li, timer });
}

function finish(li, ok, reason, sec) {
  li.className = ok ? 'is-ok' : 'is-fail';
  li.querySelector('.rm-res').textContent = ok ? t('rmp.ok', { t: fmt(sec || 0) }) : t(`rmp.fail.${reason || 'timeout'}`);
  if (navigator.vibrate) { try { navigator.vibrate(ok ? 25 : [40, 60, 40]); } catch { /* res */ } }
}

function onAck(m) {
  const p = st.pending.get(m.uid);
  if (!p) return;
  st.pending.delete(m.uid);
  clearTimeout(p.timer);
  finish(p.li, Boolean(m.ok), m.reason, m.t);
}

function saveNote() {
  const input = $('#rmNoteText');
  const text = input.value.trim();
  const d = st.draft;
  if (!d && !text) return;
  if (!recording()) return;
  const draft = d || beginNote();
  const tags = (st.session.tags || []).filter((g) => draft.tags.has(g.id));
  if (!tags.length && !text) { st.draft = null; renderTags(); return; }
  sendItem('note', { text, tags: tags.map((g) => g.id), tagNames: tags.map((g) => g.name) }, draft.start);
  st.draft = null;
  input.value = '';
  renderTags();
}

function sendOrder() {
  const input = $('#rmOrderText');
  const text = input.value.trim();
  if (!text || !recording()) return;
  sendItem('order', { text }, st.orderStart || performance.now());
  st.orderStart = 0;
  input.value = '';
}

/* ------------------------------ Pantalla ------------------------------ */
function setStatus(kind) {
  st.status = kind;
  const box = $('#rmStatus');
  box.textContent = kind ? t({ conn: 'rmp.conn', lost: 'rmp.lost', wrong: 'rmp.wrongPage' }[kind]) : '';
  box.hidden = !kind;
  box.dataset.kind = kind || '';
}

function showJoin(error = '') {
  $('#rmJoin').hidden = false;
  $('#rmSession').hidden = true;
  $('#rmName').value = st.name;
  $('#rmCode').value = st.code;
  const err = $('#rmJoinError');
  err.textContent = error;
  err.hidden = !error;
  (st.name ? $('#rmCode') : $('#rmName')).focus({ preventScroll: true });
}

function renderTags() {
  const box = $('#rmTags');
  const tags = (st.session && st.session.tags) || [];
  const on = recording();
  const sel = st.draft ? st.draft.tags : new Set();
  box.replaceChildren(...tags.map((g) => el('button', {
    type: 'button', class: 'tagbtn', 'data-tag': g.id, disabled: !on, 'aria-pressed': String(sel.has(g.id)),
    '--c': g.color, '--tc': contrast(g.color),
  }, el('span', { class: 'dot', 'aria-hidden': 'true' }), g.name)));
  if (!tags.length) box.append(el('p', { class: 'help' }, t('rmp.noTags')));
}

function render() {
  $('#appVersion').textContent = `v${APP_VERSION}`;
  document.title = t('rmp.pageTitle');
  const s = st.session;
  const showSession = st.member;
  $('#rmSession').hidden = !showSession;
  if (showSession) $('#rmJoin').hidden = true;
  const on = recording();
  for (const id of ['#rmNoteText', '#rmNoteSave', '#rmOrderText', '#rmOrderSend', '#rmMarker']) $(id).disabled = !on;
  let state;
  if (!st.joined) state = t('rmp.lost');
  else if (!s) state = t('rmp.noSession');
  else if (!s.recording) state = t('rmp.idle');
  else state = t(s.paused ? 'rmp.paused' : 'rmp.rec');
  $('#rmState').textContent = state;
  $('#rmDot').dataset.state = !st.joined || !s ? 'off' : !s.recording ? 'idle' : s.paused ? 'paused' : 'rec';
  $('#rmShow').textContent = s ? [s.name, s.device].filter(Boolean).join(' · ') : '';
  $('#rmWho').textContent = st.name ? t('rmp.as', { name: st.name }) : '';
  renderTags();
  tick();
}

function tick() {
  const s = st.session;
  let txt = '';
  if (st.joined && s && s.recording) {
    const run = s.paused ? 0 : (performance.now() - st.sessionAt) / 1000;
    txt = fmt((Number(s.elapsed) || 0) + run);
  }
  $('#rmClock').textContent = txt;
}

function relocalize() {
  applyI18n();
  document.querySelectorAll('.lang [data-lang]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === getLang())));
  setStatus(st.status);
  render();
}

/* ------------------------------ Arrencada ------------------------------ */
function init() {
  try { st.name = localStorage.getItem(NAME_KEY) || ''; } catch { st.name = ''; }
  try { st.code = localStorage.getItem(CODE_KEY) || ''; } catch { st.code = ''; }
  const fromHash = /(?:^|[#&])c=(\d{4,8})/.exec(location.hash);
  if (fromHash) {
    st.code = fromHash[1];
    try { localStorage.setItem(CODE_KEY, st.code); } catch { /* res */ }
  }
  relocalize();

  document.querySelectorAll('.lang [data-lang]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.lang === getLang()) return;
    setLang(b.dataset.lang);
    relocalize();
  }));

  $('#rmJoin').addEventListener('submit', (e) => {
    e.preventDefault();
    st.name = $('#rmName').value.trim().slice(0, 40);
    st.code = $('#rmCode').value.replace(/\D/g, '').slice(0, 8);
    if (!st.name || st.code.length < 4) { showJoin(t('rmp.needName')); return; }
    try { localStorage.setItem(NAME_KEY, st.name); localStorage.setItem(CODE_KEY, st.code); } catch { /* res */ }
    if (st.ws && st.ws.readyState === 1) join();
    else connect();
  });
  $('#rmChange').addEventListener('click', () => {
    st.joined = false;
    st.member = false;
    st.session = null;
    render();
    showJoin();
  });

  $('#rmTags').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tag]');
    if (!b || !recording()) return;
    const d = beginNote();
    if (d.tags.has(b.dataset.tag)) d.tags.delete(b.dataset.tag);
    else d.tags.add(b.dataset.tag);
    renderTags();
  });
  const note = $('#rmNoteText');
  note.addEventListener('input', () => { if (note.value.trim() && recording()) beginNote(); });
  note.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); saveNote(); } });
  $('#rmNoteSave').addEventListener('click', saveNote);

  const order = $('#rmOrderText');
  order.addEventListener('input', () => {
    if (!order.value.trim()) st.orderStart = 0;
    else if (!st.orderStart) st.orderStart = performance.now();
  });
  order.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); sendOrder(); } });
  $('#rmOrderSend').addEventListener('click', sendOrder);
  $('#rmMarker').addEventListener('click', () => { if (recording()) sendItem('marker', {}, performance.now()); });

  setInterval(tick, 500);
  if (!st.name || !st.code) showJoin();
  connect();
}

init();
