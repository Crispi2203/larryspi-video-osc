// Desar i compartir els vídeos (la presa original i el render): aquest dispositiu, una carpeta o memòria USB,
// l'ordinador del pont, Google Drive, Dropbox o les altres apps del dispositiu (Comparteix).
import { t } from './i18n.js';
import { $, el, toast, download, fmtBytes, uid } from './util.js';
import { store } from './store.js';
import { isNative, native, nativeSave } from './native.js';
import { dropbox, drive, clouds, cloudAllowed, CloudError, request } from './cloud.js';
import * as config from './config.js';
import { IS_PLAYER } from './edition.js';

const CHUNK = 4 * 1024 * 1024;
const AUTO_DESTS = ['device', 'folder', 'bridge', 'gdrive', 'dropbox'];

const ICON = {
  device: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11m0 0-4.5-4.5M12 14l4.5-4.5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2.5h7A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/></svg>',
  bridge: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M8 20h8M12 16v4" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  cloud: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 18.5a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 9.5a4.5 4.5 0 0 1-.5 9z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/></svg>',
  share: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="18" cy="5.5" r="2.5" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="6" cy="12" r="2.5" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="18" cy="18.5" r="2.5" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="m8.2 10.8 7.6-4.1M8.2 13.2l7.6 4.1" stroke="currentColor" stroke-width="2.2"/></svg>',
};
const iconOf = (id) => ICON[id === 'gdrive' || id === 'dropbox' ? 'cloud' : id] || ICON.device;

/* ------------------------------ Memòria de la carpeta triada (IndexedDB) ------------------------------ */
const kv = {
  db: null,
  open() {
    if (this.db) return this.db;
    this.db = new Promise((resolve, reject) => {
      const r = indexedDB.open('larryspi-save', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return this.db;
  },
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tr = db.transaction('kv', mode);
      const req = fn(tr.objectStore('kv'));
      tr.oncomplete = () => resolve(req && req.result);
      tr.onerror = () => reject(tr.error);
    });
  },
  get(k) { return this.tx('readonly', (s) => s.get(k)); },
  set(k, v) { return this.tx('readwrite', (s) => s.put(v, k)); },
  del(k) { return this.tx('readwrite', (s) => s.delete(k)); },
};

/* ------------------------------ Carpeta o USB ------------------------------ */
/** Navegadors amb accés a carpetes (Chrome i Edge; Chrome d'Android) */
class WebFolder {
  constructor() {
    this.handle = null;
    this.ready = kv.get('folder').then((h) => { this.handle = h || null; }).catch(() => {});
  }

  get supported() { return !isNative && typeof window.showDirectoryPicker === 'function'; }
  get name() { return this.handle ? this.handle.name : ''; }

  /** Ha de venir d'un clic */
  async pick() {
    let h;
    try {
      h = await window.showDirectoryPicker({ id: 'larryspi-save', mode: 'readwrite', startIn: 'videos' });
    } catch (err) {
      if (err && err.name === 'AbortError') throw new CloudError('cancel');
      if (err && err.name === 'TypeError') h = await window.showDirectoryPicker();
      else throw new CloudError('denied', err && err.message);
    }
    this.handle = h;
    await kv.set('folder', h).catch(() => {});
    return h.name;
  }

  async permission(interactive) {
    const opts = { mode: 'readwrite' };
    if (typeof this.handle.queryPermission !== 'function') return true;
    if ((await this.handle.queryPermission(opts)) === 'granted') return true;
    if (!interactive) return false;
    return (await this.handle.requestPermission(opts)) === 'granted';
  }

  async unique(name) {
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let i = 1; i < 1000; i++) {
      const n = i === 1 ? name : `${base} (${i})${ext}`;
      try { await this.handle.getFileHandle(n); } catch { return n; }
    }
    return `${base} ${Date.now()}${ext}`;
  }

  async write(blob, name, { onProgress = () => {}, signal, interactive = false } = {}) {
    if (!this.handle) throw new CloudError('nofolder');
    if (!(await this.permission(interactive))) throw new CloudError(interactive ? 'denied' : 'gesture');
    const fname = await this.unique(name);
    const fh = await this.handle.getFileHandle(fname, { create: true });
    const w = await fh.createWritable();
    try {
      for (let off = 0; off < blob.size; off += CHUNK) {
        if (signal && signal.aborted) throw new CloudError('cancel');
        await w.write(blob.slice(off, off + CHUNK));
        onProgress(Math.min(blob.size, off + CHUNK));
      }
      await w.close();
    } catch (err) {
      try { await w.abort(); } catch { /* res */ }
      try { await this.handle.removeEntry(fname); } catch { /* res */ }
      if (err instanceof CloudError) throw err;
      throw new CloudError(err && err.name === 'QuotaExceededError' ? 'space' : 'denied', err && err.message);
    }
    return { name: fname, where: `${this.handle.name}/${fname}` };
  }
}

/** App d'Android: carpeta triada amb el selector del sistema (també memòries USB per OTG) */
const nativeFolder = {
  get supported() { return isNative && Boolean(native) && typeof native.pickFolder === 'function' && typeof native.saveStartTo === 'function'; },
  info() {
    try { return JSON.parse(native.folderInfo() || 'null'); } catch { return null; }
  },
  get name() { const i = this.info(); return (i && i.name) || ''; },
  pick() {
    return new Promise((resolve, reject) => {
      window.__lpFolderPicked = (r) => {
        window.__lpFolderPicked = null;
        if (r && r.ok) resolve(r.name || '');
        else reject(new CloudError(r && r.error === 'cancel' ? 'cancel' : 'denied'));
      };
      native.pickFolder();
    });
  },
  async write(blob, name, opts = {}) {
    const where = await nativeSave(blob, name, { ...opts, target: 'folder' });
    return { name, where };
  },
};

/* ------------------------------ Comparteix ------------------------------ */
function webShareSupported() {
  try {
    return !isNative && typeof navigator.share === 'function' && typeof navigator.canShare === 'function'
      && navigator.canShare({ files: [new File(['x'], 'x.mp4', { type: 'video/mp4' })] });
  } catch { return false; }
}
const nativeShareSupported = () => isNative && Boolean(native) && typeof native.saveStartTo === 'function';

/* ------------------------------ Ordinador del pont ------------------------------ */
function bridgeTarget(osc) {
  const i = osc && osc.info;
  if (isNative || !osc || osc.status !== 'on' || !osc.url || !i) return null;
  if (!i.save || !i.saveToken) return { disabled: true, host: i.hostname };
  const u = new URL(osc.url);
  return { base: `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`, token: i.saveToken, dir: i.save.dir, host: i.hostname || u.hostname };
}

async function bridgeUpload(b, blob, name, { onProgress, signal } = {}) {
  const r = await request('POST', `${b.base}/__bridge/save?name=${encodeURIComponent(name)}`, {
    headers: { 'Content-Type': blob.type || 'application/octet-stream', 'X-LarrysPi-Token': b.token },
    body: blob, onProgress, signal,
  });
  let j = null;
  try { j = JSON.parse(r.text); } catch { /* res */ }
  if (r.status !== 200 || !j || !j.ok) {
    const code = j && j.error;
    throw new CloudError(code === 'space' ? 'space' : 'bridge', code || `HTTP ${r.status}`);
  }
  return { name: j.name, where: `${b.host}: ${j.dir}` };
}

/* ------------------------------ Gestor ------------------------------ */
export class Saver extends EventTarget {
  constructor(osc) {
    super();
    this.osc = osc;
    this.web = new WebFolder();
    this.transfers = [];
    this.dlg = null;
    this.file = null;
    this.connecting = null;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  folder() {
    if (nativeFolder.supported) return nativeFolder;
    if (this.web.supported) return this.web;
    return null;
  }

  label(id) {
    const c = clouds.find((x) => x.id === id);
    return c ? c.label : t(`save.d.${id}`);
  }

  /** Destinacions d'aquest dispositiu, amb l'estat de cadascuna */
  destinations() {
    const list = [{ id: 'device', detail: t(isNative ? 'save.device.native' : 'save.device.web'), ready: true }];
    const f = this.folder();
    if (f) list.push({ id: 'folder', detail: f.name ? t('save.folder.is', { name: f.name }) : t('save.folder.none'), ready: Boolean(f.name), needsSetup: !f.name });
    else list.push({ id: 'folder', detail: t('save.folder.unsupported'), ready: false, unavailable: true });
    const b = bridgeTarget(this.osc);
    if (b && !b.disabled) list.push({ id: 'bridge', detail: t('save.bridge.is', { host: b.host, dir: b.dir }), ready: true });
    // El Player no es connecta al pont: no cal dir que està desconnectat
    else if (!isNative && !IS_PLAYER) list.push({ id: 'bridge', detail: t(b && b.disabled ? 'save.bridge.disabled' : 'save.bridge.off'), ready: false, unavailable: true });
    for (const c of clouds) {
      if (!c.configured) continue;
      list.push({ id: c.id, detail: c.connected ? (c.account ? t('save.cloud.as', { name: c.account }) : t('save.cloud.connected')) : t('save.cloud.notConnected'), ready: c.connected, needsSetup: !c.connected, cloud: c });
    }
    if (webShareSupported() || nativeShareSupported()) list.push({ id: 'share', detail: t('save.share.detail'), ready: true });
    return list.map((d) => ({ ...d, label: this.label(d.id) }));
  }

  /* ---------- Enviaments ---------- */
  run(dest, file, opts) {
    const { blob, name } = file;
    switch (dest) {
      case 'device':
        if (isNative) return nativeSave(blob, name, { ...opts, target: 'downloads' }).then((where) => ({ name, where }));
        download(blob, name);
        opts.onProgress(blob.size);
        return Promise.resolve({ name, where: t('save.device.web') });
      case 'folder': {
        const f = this.folder();
        if (!f) return Promise.reject(new CloudError('unsupported'));
        return f.write(blob, name, opts);
      }
      case 'share':
        if (isNative) return nativeSave(blob, name, { ...opts, target: 'share' }).then(() => ({ name, where: '' }));
        // Ha de cridar-se dins del clic, sense esperes abans
        return navigator.share({ files: [new File([blob], name, { type: blob.type || 'application/octet-stream' })], title: name })
          .then(() => ({ name, where: '' }), (err) => { throw new CloudError(err && err.name === 'AbortError' ? 'cancel' : 'unsupported', err && err.message); });
      case 'bridge': {
        const b = bridgeTarget(this.osc);
        if (!b || b.disabled) return Promise.reject(new CloudError('nobridge'));
        return bridgeUpload(b, blob, name, opts);
      }
      case 'dropbox':
        return dropbox.upload(blob, name, opts).then((r) => ({ name: r.name || name, where: `Dropbox: ${r.path_display || name}` }));
      case 'gdrive':
        return drive.upload(blob, name, opts).then((r) => ({ name: r.name || name, where: 'Google Drive: LarrysPiVideoOSC', link: r.webViewLink || '' }));
      default:
        return Promise.reject(new CloudError('unsupported'));
    }
  }

  /** Comença un enviament. Amb interactive, es pot obrir finestres o demanar permisos (ha de venir d'un clic). */
  start(dest, file, { interactive = true, auto = false } = {}) {
    if (!file.id) file.id = uid();
    const tr = { id: uid(), dest, file, fileId: file.id, name: file.name, size: file.blob.size, sent: 0, state: 'run', error: null, where: '', auto, ctl: new AbortController(), at: Date.now() };
    this.transfers.unshift(tr);
    this.transfers = this.transfers.slice(0, 30);
    const onProgress = (n) => { tr.sent = Math.min(tr.size, n); this.emit('progress', tr); };
    let p;
    try { p = this.run(dest, file, { onProgress, signal: tr.ctl.signal, interactive }); } catch (err) { p = Promise.reject(err); }
    this.emit('change');
    p.then((res) => {
      tr.state = 'done';
      tr.sent = tr.size;
      tr.where = (res && res.where) || '';
      tr.link = (res && res.link) || '';
      tr.file = null; // ja no cal: només es guarda per tornar-ho a provar
      // Al navegador, la baixada ja es veu a la barra de baixades; a l'APK, no: allà sí que cal l'avís
      if (dest === 'device' && isNative) toast(t('native.saved', { name: (res && res.name) || tr.name }), 'ok', 6000);
      else if (dest !== 'device' && dest !== 'share') toast(t('save.done', { dest: this.label(dest), name: (res && res.name) || tr.name }), 'ok', 6000);
    }, (err) => {
      const code = (err && err.code) || 'unknown';
      tr.state = code === 'cancel' ? 'cancel' : 'error';
      tr.error = code;
      if (tr.state === 'cancel') tr.file = null;
      tr.errorMsg = err && err.message !== code ? err.message : '';
      if (tr.state === 'error') {
        const action = code === 'gesture' || code === 'auth' || code === 'network' || code === 'nofolder'
          ? { label: t('save.btn.saveNow'), fn: () => (code === 'nofolder' || code === 'auth' ? this.open(file) : this.start(dest, file)) } : null;
        toast(t('save.fail', { dest: this.label(dest), msg: this.reason(tr) }), 'error', 12000, action);
      }
    }).finally(() => this.emit('change'));
    return tr;
  }

  cancel(id) {
    const tr = this.transfers.find((x) => x.id === id);
    if (tr && tr.state === 'run') tr.ctl.abort();
  }

  reason(tr) {
    const key = `save.err.${tr.error}`;
    const txt = t(key, { msg: tr.errorMsg || tr.error });
    return txt === key ? (tr.errorMsg || tr.error) : txt;
  }

  /** En acabar una presa o un render, segons l'opció de la pestanya Desar */
  auto(kind, file) {
    const dest = store.get(kind === 'take' ? 'save.autoTake' : 'save.autoRender');
    if (!dest || dest === 'off') return null;
    const d = this.destinations().find((x) => x.id === dest);
    const cloud = clouds.find((c) => c.id === dest);
    if (!d || !d.ready || (cloud && !cloud.canAuto)) {
      toast(t('save.autoUnavailable', { dest: this.label(dest) }), 'warn', 15000, { label: t('save.btn.saveNow'), fn: () => this.open(file) });
      return null;
    }
    toast(t('save.autoStart', { dest: this.label(dest) }), 'info', 3500);
    return this.start(dest, file, { interactive: false, auto: true });
  }

  /* ---------- Configuració ---------- */
  async pickFolder() {
    const f = this.folder();
    if (!f) throw new CloudError('unsupported');
    const name = await f.pick();
    this.emit('change');
    return name;
  }

  async connect(id) {
    const c = clouds.find((x) => x.id === id);
    if (!c) return;
    this.connecting = new AbortController();
    this.emit('change');
    try {
      await c.connect(this.connecting.signal);
      toast(t('save.cloud.ok', { dest: c.label }), 'ok');
    } catch (err) {
      if (!(err && err.code === 'cancel')) toast(t('save.fail', { dest: c.label, msg: this.reason({ error: (err && err.code) || 'unknown', errorMsg: err && err.message }) }), 'error', 9000);
      throw err;
    } finally {
      this.connecting = null;
      this.emit('change');
    }
  }

  async disconnect(id) {
    const c = clouds.find((x) => x.id === id);
    if (c) await c.disconnect();
    this.emit('change');
  }

  /* ---------- Finestra «Desa o envia» ---------- */
  open(file) {
    this.file = file;
    if (drive.configured) drive.preload();
    if (!this.dlg) this.buildDialog();
    this.renderDialog();
    if (!this.dlg.open) this.dlg.showModal();
  }

  buildDialog() {
    this.dlgName = el('p', { class: 'save-file' });
    this.dlgList = el('div', { class: 'dest-grid' });
    this.dlgTransfers = el('div', { class: 'transfers' });
    this.dlgOptions = el('button', { class: 'btn btn-sm', type: 'button' });
    this.dlgClose = el('button', { class: 'btn', type: 'button' });
    this.dlgTitle = el('h2', {});
    this.dlgWait = el('div', {});
    this.dlg = el('dialog', { class: 'dialog savedlg' }, this.dlgTitle, this.dlgName, this.dlgList, this.dlgWait, this.dlgTransfers,
      el('div', { class: 'dialog-actions' }, this.dlgOptions, this.dlgClose));
    this.dlgClose.addEventListener('click', () => this.dlg.close());
    this.dlgOptions.addEventListener('click', () => { this.dlg.close(); this.emit('options'); });
    document.body.append(this.dlg);
    this.addEventListener('change', () => { if (this.dlg.open) this.renderDialog(); });
    this.addEventListener('progress', (e) => this.updateRow(this.dlgTransfers, e.detail));
  }

  renderDialog() {
    const f = this.file;
    this.dlgTitle.textContent = t('save.dlg.title');
    this.dlgName.textContent = `${f.name} · ${fmtBytes(f.blob.size)}`;
    this.dlgOptions.textContent = t('save.btn.options');
    this.dlgClose.textContent = t('btn.close');
    const dests = this.destinations().filter((d) => !d.unavailable);
    this.dlgList.replaceChildren(...dests.map((d) => {
      const b = el('button', { class: `dest-btn${d.ready ? '' : ' setup'}`, type: 'button', dataset: { dest: d.id } },
        el('span', { class: 'dest-icon', html: iconOf(d.id) }),
        el('span', { class: 'dest-text' }, el('b', {}, d.label), el('small', {}, d.detail)));
      b.addEventListener('click', () => this.choose(d));
      return b;
    }));
    const mine = this.transfers.filter((x) => x.fileId === f.id && f.id);
    this.renderTransfers(this.dlgTransfers, mine, false);
    this.dlgWait.replaceChildren(...this.waitLine());
  }

  /** Clic en una destinació de la finestra. Tot el que obre finestres va primer, sense esperes. */
  choose(d) {
    const file = this.file;
    if (d.id === 'folder' && d.needsSetup) {
      this.pickFolder().then(() => this.start('folder', file), (err) => { if (err.code !== 'cancel') toast(t('save.fail', { dest: this.label('folder'), msg: this.reason({ error: err.code, errorMsg: err.message }) }), 'error', 8000); });
      return;
    }
    if (d.cloud && d.id === 'dropbox' && !d.ready) {
      this.connect('dropbox').then(() => this.start('dropbox', file), () => {});
      return;
    }
    this.start(d.id, file, { interactive: true });
  }

  /** «Esperant l'inici de sessió…» amb un botó per deixar-ho córrer */
  waitLine() {
    if (!this.connecting) return [];
    const stop = el('button', { class: 'btn btn-sm', type: 'button' }, t('btn.cancel'));
    stop.addEventListener('click', () => this.connecting && this.connecting.abort());
    return [el('p', { class: 'help dest-wait' }, t('save.cloud.waiting'), ' ', stop)];
  }

  /* ---------- Llistes d'enviaments ---------- */
  renderTransfers(box, list, showNone = true) {
    if (!box) return;
    if (!list.length) {
      box.replaceChildren(showNone ? el('p', { class: 'help' }, t('save.transfers.none')) : '');
      return;
    }
    box.replaceChildren(...list.map((tr) => this.transferRow(tr)));
  }

  transferRow(tr) {
    const bar = el('div', { class: 'progress-bar' });
    const status = el('small', { class: 'tr-status' });
    const cancel = el('button', { class: 'btn btn-sm', type: 'button', hidden: tr.state !== 'run', dataset: { act: 'cancel' } }, t('btn.cancel'));
    cancel.addEventListener('click', () => this.cancel(tr.id));
    const retry = el('button', { class: 'btn btn-sm', type: 'button', hidden: tr.state !== 'error' || !tr.file, dataset: { act: 'retry' } }, t(tr.error === 'gesture' ? 'save.btn.saveNow' : 'save.btn.retry'));
    retry.addEventListener('click', () => { if (tr.file) this.start(tr.dest, tr.file); });
    const row = el('div', { class: `transfer st-${tr.state}`, dataset: { id: tr.id } },
      el('div', { class: 'tr-head' }, el('span', { class: 'tr-icon', html: iconOf(tr.dest) }), el('b', {}, this.label(tr.dest)), el('span', { class: 'tr-name' }, tr.name)),
      el('div', { class: 'progress', 'aria-hidden': 'true' }, bar),
      el('div', { class: 'tr-foot' }, status, cancel, retry));
    row.bar = bar;
    row.status = status;
    this.paint(row, tr);
    return row;
  }

  paint(row, tr) {
    const p = tr.size ? Math.round((tr.sent / tr.size) * 100) : 0;
    row.bar.style.width = `${tr.state === 'done' ? 100 : p}%`;
    row.status.textContent = tr.state === 'run' ? t('save.st.run', { p, sent: fmtBytes(tr.sent), size: fmtBytes(tr.size) })
      : tr.state === 'done' ? (tr.where ? t('save.st.doneWhere', { where: tr.where }) : t('save.st.done'))
        : tr.state === 'cancel' ? t('save.st.cancel') : t('save.st.error', { msg: this.reason(tr) });
  }

  updateRow(box, tr) {
    if (!box) return;
    const row = box.querySelector(`.transfer[data-id="${tr.id}"]`);
    if (row && row.bar) this.paint(row, tr);
  }

  /* ---------- Pestanya Desar ---------- */
  bindTab() {
    this.tabList = $('#saveDests');
    this.tabTransfers = $('#saveTransfers');
    this.autoTake = $('#saveAutoTake');
    this.autoRender = $('#saveAutoRender');
    this.cloudNote = $('#saveCloudNote');
    if (!this.tabList) return;
    for (const [sel, key] of [[this.autoTake, 'save.autoTake'], [this.autoRender, 'save.autoRender']]) {
      sel.addEventListener('change', () => store.set(key, sel.value));
    }
    this.addEventListener('change', () => this.renderTab());
    this.addEventListener('progress', (e) => this.updateRow(this.tabTransfers, e.detail));
    this.web.ready.then(() => { this.renderTab(); if (this.dlg && this.dlg.open) this.renderDialog(); });
  }

  /** shown: la pestanya s'acaba d'obrir */
  renderTab(shown = false) {
    if (!this.tabList) return;
    if (shown && drive.configured) drive.preload();
    const dests = this.destinations();
    this.tabList.replaceChildren(...dests.map((d) => {
      const actions = [];
      if (d.id === 'folder' && !d.unavailable) {
        const b = el('button', { class: 'btn btn-sm', type: 'button', dataset: { act: 'folder' } }, t(d.ready ? 'save.folder.change' : 'save.folder.pick'));
        b.addEventListener('click', () => this.pickFolder().catch((err) => { if (err.code !== 'cancel') toast(t('save.fail', { dest: this.label('folder'), msg: this.reason({ error: err.code, errorMsg: err.message }) }), 'error', 8000); }));
        actions.push(b);
      }
      if (d.cloud) {
        const connecting = Boolean(this.connecting);
        const b = el('button', { class: `btn btn-sm${d.ready ? '' : ' btn-primary'}`, type: 'button', dataset: { act: d.ready ? 'disconnect' : 'connect', dest: d.id }, disabled: connecting && !d.ready ? true : null },
          t(d.ready ? 'save.cloud.disconnect' : 'save.cloud.connect'));
        b.addEventListener('click', () => (d.ready ? this.disconnect(d.id) : this.connect(d.id).catch(() => {})));
        actions.push(b);
      }
      return el('div', { class: `dest-row${d.unavailable ? ' off' : ''}`, dataset: { dest: d.id } },
        el('span', { class: 'dest-icon', html: iconOf(d.id) }),
        el('span', { class: 'dest-text' }, el('b', {}, d.label), el('small', {}, d.detail)),
        actions.length ? el('span', { class: 'dest-actions' }, ...actions) : null);
    }));
    this.tabList.append(...this.waitLine());
    // Opcions de desar automàticament: només destinacions que no necessiten cap clic
    const autoDests = dests.filter((d) => AUTO_DESTS.includes(d.id) && !d.unavailable);
    for (const [sel, key] of [[this.autoTake, 'save.autoTake'], [this.autoRender, 'save.autoRender']]) {
      const cur = store.get(key) || 'off';
      const opts = [el('option', { value: 'off' }, t('save.autoOff')), ...autoDests.map((d) => el('option', { value: d.id }, d.label))];
      if (cur !== 'off' && !autoDests.some((d) => d.id === cur)) opts.push(el('option', { value: cur }, `${this.label(cur)} (${t('save.notNow')})`));
      sel.replaceChildren(...opts);
      sel.value = cur;
    }
    // Avisos sobre els comptes al núvol
    let note = '';
    if (isNative) note = t('save.cloud.native');
    else if (!config.GOOGLE_CLIENT_ID && !config.DROPBOX_APP_KEY) note = t('save.cloud.setup');
    else if (!cloudAllowed()) note = t('save.cloud.local');
    if (this.cloudNote) { this.cloudNote.textContent = note; this.cloudNote.hidden = !note; }
    this.renderTransfers(this.tabTransfers, this.transfers);
  }

  relocalize() {
    this.renderTab();
    if (this.dlg && this.dlg.open) this.renderDialog();
  }
}
