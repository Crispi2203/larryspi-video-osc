// Comptes al núvol per desar-hi els vídeos: Dropbox i Google Drive.
// Cal registrar l'app a cada servei i posar-ne l'identificador públic a js/config.js (vegeu _nube/LEEME.md).
// Només funcionen a l'adreça pública de l'app (https) o a localhost: Google no deixa iniciar sessió dins
// de l'app d'Android, i cap dels dos accepta adreces IP de la xarxa local. Allà es fa servir «Comparteix».
import * as config from './config.js';
import { isNative } from './native.js';

/** Adreces dels serveis (les proves les canvien per servidors simulats) */
export const ENDPOINTS = {
  dropboxAuth: 'https://www.dropbox.com/oauth2/authorize',
  dropboxApi: 'https://api.dropboxapi.com',
  dropboxContent: 'https://content.dropboxapi.com',
  gis: 'https://accounts.google.com/gsi/client',
  driveApi: 'https://www.googleapis.com/drive/v3',
  driveUpload: 'https://www.googleapis.com/upload/drive/v3',
};
export const TUNING = { dropboxChunk: 8 * 1024 * 1024, retries: 4 };

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_FOLDER = 'LarrysPiVideoOSC';

export class CloudError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code; // auth | gesture | popup | space | network | cancel | server | config
  }
}

const keep = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } },
  set(k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch { /* mode privat */ } },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Els comptes només es poden fer servir a l'app pública (https amb domini) o a localhost, i mai dins de l'APK */
export function cloudAllowed() {
  if (isNative) return false;
  const h = location.hostname;
  if (h === 'localhost' || h === '127.0.0.1') return true;
  return location.protocol === 'https:' && !/^\d+\.\d+\.\d+\.\d+$/.test(h) && !h.includes(':') && !h.endsWith('.local');
}

function randomString(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~'[b % 66]).join('');
}

async function sha256url(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Espera el resultat de la finestra d'inici de sessió (oauth.html), sigui pel canal o pel localStorage */
function waitOAuth(state, signal, ms = 5 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    let bc = null;
    let timer = null;
    const done = (fn, v) => {
      clearTimeout(timer);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('message', onMessage);
      if (bc) bc.close();
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(v);
    };
    const take = (m) => {
      if (!m || m.type !== 'larryspi-oauth' || m.state !== state) return;
      try { localStorage.removeItem('larryspi-oauth-result'); } catch { /* res */ }
      if (m.error) done(reject, new CloudError(m.error === 'access_denied' ? 'cancel' : 'auth', m.description || m.error));
      else done(resolve, m);
    };
    const onStorage = (e) => { if (e.key === 'larryspi-oauth-result' && e.newValue) { try { take(JSON.parse(e.newValue)); } catch { /* res */ } } };
    const onMessage = (e) => { if (e.origin === location.origin) take(e.data); };
    const onAbort = () => done(reject, new CloudError('cancel'));
    try { bc = new BroadcastChannel('larryspi-oauth'); bc.onmessage = (e) => take(e.data); } catch { bc = null; }
    window.addEventListener('storage', onStorage);
    window.addEventListener('message', onMessage);
    if (signal) signal.addEventListener('abort', onAbort);
    timer = setTimeout(() => done(reject, new CloudError('cancel', 'timeout')), ms);
  });
}

/** XHR amb progrés de pujada i cancel·lació */
export function request(method, url, { headers = {}, body = null, onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, url);
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    if (onProgress) x.upload.onprogress = (e) => onProgress(e.loaded);
    x.onload = () => resolve({ status: x.status, text: x.responseText, header: (h) => x.getResponseHeader(h) });
    x.onerror = () => reject(new CloudError('network'));
    x.onabort = () => reject(new CloudError('cancel'));
    if (signal) {
      if (signal.aborted) { reject(new CloudError('cancel')); return; }
      signal.addEventListener('abort', () => x.abort(), { once: true });
    }
    x.send(body);
  });
}

const json = (t) => { try { return JSON.parse(t); } catch { return null; } };

/* ------------------------------ Dropbox ------------------------------ */
class Dropbox {
  constructor() {
    this.id = 'dropbox';
    this.label = 'Dropbox';
    this.key = 'larryspi-cloud-dropbox';
    this.state = keep.get(this.key) || {};
  }

  get configured() { return Boolean(config.DROPBOX_APP_KEY) && cloudAllowed(); }
  get connected() { return Boolean(this.state.refresh); }
  get account() { return this.state.name || ''; }
  get canAuto() { return this.connected; }

  save() { keep.set(this.key, this.state); }

  redirectUri() { return new URL('oauth.html', location.href.split('#')[0].split('?')[0]).href; }

  /** Cal cridar-ho des d'un clic: obre la finestra d'inici de sessió de Dropbox */
  async connect(signal) {
    const popup = window.open('about:blank', 'larryspi-oauth', 'width=560,height=720');
    if (!popup) throw new CloudError('popup');
    try {
      const verifier = randomString(64);
      const state = randomString(24);
      const url = new URL(ENDPOINTS.dropboxAuth);
      url.search = new URLSearchParams({
        client_id: config.DROPBOX_APP_KEY, response_type: 'code', code_challenge: await sha256url(verifier),
        code_challenge_method: 'S256', token_access_type: 'offline', redirect_uri: this.redirectUri(), state,
      }).toString();
      popup.location.href = url.href;
      const { code } = await waitOAuth(state, signal);
      const tok = await this.tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: this.redirectUri() });
      this.state = { refresh: tok.refresh_token, access: tok.access_token, expires: Date.now() + (tok.expires_in || 14400) * 1000, name: '' };
      this.save();
      try {
        const acc = await this.rpc('/2/users/get_current_account');
        this.state.name = (acc && acc.name && acc.name.display_name) || (acc && acc.email) || '';
        this.save();
      } catch { /* el nom és opcional */ }
    } finally {
      try { popup.close(); } catch { /* res */ }
    }
  }

  async disconnect() {
    try { if (this.connected) await this.rpc('/2/auth/token/revoke'); } catch { /* ja no valia */ }
    this.state = {};
    keep.set(this.key, null);
  }

  async tokenRequest(params) {
    let res;
    try {
      res = await fetch(`${ENDPOINTS.dropboxApi}/oauth2/token`, {
        method: 'POST', body: new URLSearchParams({ client_id: config.DROPBOX_APP_KEY, ...params }),
      });
    } catch { throw new CloudError('network'); }
    const j = json(await res.text());
    if (!res.ok || !j || !j.access_token) {
      if (res.status === 400 || res.status === 401) throw new CloudError('auth', j && (j.error_description || j.error));
      throw new CloudError('server', `Dropbox ${res.status}`);
    }
    return j;
  }

  async token(force = false) {
    if (!this.connected) throw new CloudError('auth');
    if (!force && this.state.access && this.state.expires > Date.now() + 60000) return this.state.access;
    try {
      const tok = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: this.state.refresh });
      this.state.access = tok.access_token;
      this.state.expires = Date.now() + (tok.expires_in || 14400) * 1000;
      this.save();
      return this.state.access;
    } catch (err) {
      if (err.code === 'auth') { this.state = {}; this.save(); } // permís retirat: cal tornar a connectar
      throw err;
    }
  }

  /** Crida amb reintents: 401 → nou token; 429 i 5xx → espera */
  async call(fn) {
    for (let attempt = 0; ; attempt++) {
      const tok = await this.token(attempt > 0 && this.lastStatus === 401);
      const r = await fn(tok);
      this.lastStatus = r.status;
      if (r.status >= 200 && r.status < 300) return r;
      const body = json(r.text) || {};
      const tag = JSON.stringify(body.error || body.error_summary || '');
      if (/insufficient_space/.test(tag)) throw new CloudError('space');
      if (/missing_scope/.test(tag)) throw new CloudError('auth', 'missing_scope'); // falta files.content.write a l'App Console
      // Un tros que ja havia arribat abans que es tallés la connexió: el servidor diu on continuar
      const e = body.error || {};
      const off = e.correct_offset ?? (e.lookup_failed && e.lookup_failed.correct_offset);
      if (r.status === 409 && typeof off === 'number') {
        const err = new CloudError('server', body.error_summary || 'incorrect_offset');
        err.offset = off;
        throw err;
      }
      const retryable = r.status === 401 || r.status === 429 || r.status >= 500 || r.status === 0;
      if (!retryable || attempt >= TUNING.retries) {
        if (r.status === 401) throw new CloudError('auth');
        throw new CloudError('server', body.error_summary || `Dropbox ${r.status}`);
      }
      const wait = Number(r.header && r.header('Retry-After')) || 0;
      await sleep(r.status === 401 ? 0 : Math.max(wait * 1000, 800 * 2 ** attempt));
    }
  }

  async rpc(path) {
    const r = await this.call(async (tok) => {
      try {
        const res = await fetch(`${ENDPOINTS.dropboxApi}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: 'null' });
        return { status: res.status, text: await res.text(), header: (h) => res.headers.get(h) };
      } catch { return { status: 0, text: '' }; }
    });
    return json(r.text);
  }

  /** Puja per trossos (sessió de pujada): serveix per a fitxers de qualsevol mida */
  async upload(blob, name, { onProgress = () => {}, signal } = {}) {
    const arg = (o) => JSON.stringify(o).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const content = (path, argObj, body, base) => this.call((tok) => request('POST', `${ENDPOINTS.dropboxContent}${path}`, {
      headers: { Authorization: `Bearer ${tok}`, 'Dropbox-API-Arg': arg(argObj), 'Content-Type': 'application/octet-stream' },
      body, signal, onProgress: (n) => onProgress(base + n),
    }).catch((err) => { if (err.code === 'cancel') throw err; return { status: 0, text: '' }; }));
    const commit = { path: `/${name}`, mode: 'add', autorename: true, mute: false };
    const CH = TUNING.dropboxChunk;
    if (blob.size <= CH) {
      const r = await content('/2/files/upload', commit, blob, 0);
      onProgress(blob.size);
      return json(r.text) || {};
    }
    let r = await content('/2/files/upload_session/start', { close: false }, blob.slice(0, CH), 0);
    const session = (json(r.text) || {}).session_id;
    if (!session) throw new CloudError('server', 'Dropbox: sense sessió');
    // Si un tros arriba però es perd la resposta, el reintent rep «incorrect_offset» amb la posició bona
    const moved = (err, offset) => typeof err.offset === 'number' && err.offset > offset && err.offset <= blob.size;
    let offset = CH;
    while (blob.size - offset > CH) {
      try {
        await content('/2/files/upload_session/append_v2', { cursor: { session_id: session, offset }, close: false }, blob.slice(offset, offset + CH), offset);
        offset += CH;
      } catch (err) {
        if (!moved(err, offset)) throw err;
        offset = err.offset;
      }
    }
    for (let i = 0; ; i++) {
      try {
        r = await content('/2/files/upload_session/finish', { cursor: { session_id: session, offset }, commit }, blob.slice(offset), offset);
        break;
      } catch (err) {
        if (i > 1 || !moved(err, offset)) throw err;
        offset = err.offset;
      }
    }
    onProgress(blob.size);
    return json(r.text) || {};
  }
}

/* ------------------------------ Google Drive ------------------------------ */
class Drive {
  constructor() {
    this.id = 'gdrive';
    this.label = 'Google Drive';
    this.key = 'larryspi-cloud-gdrive';
    this.state = keep.get(this.key) || {};
    this.access = null;
    this.expires = 0;
    try {
      const s = JSON.parse(sessionStorage.getItem(this.key) || 'null');
      if (s && s.expires > Date.now()) { this.access = s.access; this.expires = s.expires; }
    } catch { /* res */ }
    this.gisReady = null;
  }

  get configured() { return Boolean(config.GOOGLE_CLIENT_ID) && cloudAllowed(); }
  get connected() { return Boolean(this.state.connected); }
  get account() { return ''; }
  /** Sense token vigent, Google demana un clic per tornar a obrir la finestra */
  get canAuto() { return this.connected && this.expires > Date.now() + 120000; }

  save() { keep.set(this.key, this.state); }

  /** Carrega el codi d'inici de sessió de Google (es fa abans, perquè el clic pugui obrir la finestra a temps) */
  preload() {
    if (!this.configured) return Promise.resolve(false);
    if (window.google && window.google.accounts && window.google.accounts.oauth2) return Promise.resolve(true);
    if (!this.gisReady) {
      this.gisReady = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = ENDPOINTS.gis;
        s.async = true;
        s.onload = () => resolve(true);
        s.onerror = () => { this.gisReady = null; resolve(false); };
        document.head.append(s);
      });
    }
    return this.gisReady;
  }

  /** Demana un token. Si cal finestra (primer cop o caducat), s'ha de cridar dins d'un clic. */
  token(interactive) {
    if (this.access && this.expires > Date.now() + 60000) return Promise.resolve(this.access);
    if (!interactive) return Promise.reject(new CloudError('gesture'));
    const oauth2 = window.google && window.google.accounts && window.google.accounts.oauth2;
    if (!oauth2) {
      this.preload();
      return Promise.reject(new CloudError('gesture', 'gis'));
    }
    return new Promise((resolve, reject) => {
      const client = oauth2.initTokenClient({
        client_id: config.GOOGLE_CLIENT_ID,
        scope: DRIVE_SCOPE,
        callback: (resp) => {
          if (!resp || resp.error || !resp.access_token) { reject(new CloudError(resp && resp.error === 'access_denied' ? 'cancel' : 'auth', resp && resp.error)); return; }
          this.access = resp.access_token;
          this.expires = Date.now() + (Number(resp.expires_in) || 3600) * 1000;
          try { sessionStorage.setItem(this.key, JSON.stringify({ access: this.access, expires: this.expires })); } catch { /* res */ }
          this.state.connected = true;
          this.save();
          resolve(this.access);
        },
        error_callback: (e) => reject(new CloudError(e && e.type === 'popup_closed' ? 'cancel' : 'popup', e && e.type)),
      });
      client.requestAccessToken({ prompt: this.connected ? '' : 'consent' });
    });
  }

  async connect() {
    await this.token(true);
    await this.folder(this.access).catch(() => null);
  }

  async disconnect() {
    const tok = this.access;
    this.access = null;
    this.expires = 0;
    this.state = {};
    keep.set(this.key, null);
    try { sessionStorage.removeItem(this.key); } catch { /* res */ }
    try { if (tok && window.google) window.google.accounts.oauth2.revoke(tok, () => {}); } catch { /* res */ }
  }

  async api(url, init, tok) {
    let res;
    try { res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${tok}`, ...(init.headers || {}) } }); } catch { throw new CloudError('network'); }
    if (res.status === 401) { this.access = null; this.expires = 0; throw new CloudError('gesture', 'expired'); }
    return res;
  }

  /** Carpeta «LarrysPiVideoOSC» del Drive (l'app només veu el que ha creat ella) */
  async folder(tok) {
    if (this.state.folder) return this.state.folder;
    const q = encodeURIComponent(`name='${DRIVE_FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    let res = await this.api(`${ENDPOINTS.driveApi}/files?q=${q}&fields=files(id,name)&spaces=drive&pageSize=5`, { method: 'GET' }, tok);
    const found = res.ok ? ((json(await res.text()) || {}).files || [])[0] : null;
    if (found) {
      this.state.folder = found.id;
    } else {
      res = await this.api(`${ENDPOINTS.driveApi}/files?fields=id`, {
        method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ name: DRIVE_FOLDER, mimeType: 'application/vnd.google-apps.folder' }),
      }, tok);
      const j = json(await res.text());
      if (!res.ok || !j || !j.id) throw new CloudError('server', `Drive ${res.status}`);
      this.state.folder = j.id;
    }
    this.save();
    return this.state.folder;
  }

  /** Pujada reprenible: si la xarxa falla, pregunta fins on ha arribat i continua */
  async upload(blob, name, { onProgress = () => {}, signal, interactive = false } = {}) {
    const tok = await this.token(interactive);
    const type = blob.type || 'application/octet-stream';
    const start = async (retryFolder = true) => {
      const parent = await this.folder(tok);
      const res = await this.api(`${ENDPOINTS.driveUpload}/files?uploadType=resumable&fields=id,name,webViewLink`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(blob.size) },
        body: JSON.stringify({ name, parents: [parent] }),
      }, tok);
      if (res.status === 404 && retryFolder) { delete this.state.folder; this.save(); return start(false); }
      if (res.status === 403) {
        const j = json(await res.text()) || {};
        if (/storageQuotaExceeded|quotaExceeded/i.test(JSON.stringify(j))) throw new CloudError('space');
        throw new CloudError('server', `Drive 403`);
      }
      const loc = res.headers.get('Location');
      if (!res.ok || !loc) throw new CloudError('server', `Drive ${res.status}`);
      return loc;
    };
    const session = await start();
    const size = blob.size;
    let offset = 0;
    for (let attempt = 0; ; attempt++) {
      if (signal && signal.aborted) throw new CloudError('cancel');
      let r;
      try {
        r = await request('PUT', session, {
          headers: { 'Content-Range': `bytes ${offset}-${size - 1}/${size}` },
          body: blob.slice(offset), signal, onProgress: (n) => onProgress(offset + n),
        });
      } catch (err) {
        if (err.code === 'cancel') throw err;
        r = { status: 0 };
      }
      if (r.status === 200 || r.status === 201) { onProgress(size); return json(r.text) || {}; }
      if (r.status === 404 || r.status === 410) throw new CloudError('server', 'Drive: sessió caducada');
      if (attempt >= TUNING.retries + 2) throw new CloudError(r.status ? 'server' : 'network', `Drive ${r.status}`);
      await sleep(Math.min(8000, 600 * 2 ** attempt));
      // On s'ha quedat?
      let q;
      try { q = await request('PUT', session, { headers: { 'Content-Range': `bytes */${size}` }, signal }); } catch (err) { if (err.code === 'cancel') throw err; continue; }
      if (q.status === 200 || q.status === 201) { onProgress(size); return json(q.text) || {}; }
      if (q.status === 308) {
        const range = q.header('Range');
        offset = range ? Number(range.split('-')[1]) + 1 : 0;
      }
    }
  }
}

export const dropbox = new Dropbox();
export const drive = new Drive();
export const clouds = [drive, dropbox];
