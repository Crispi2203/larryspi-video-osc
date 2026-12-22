// Pestanya «Drivers»: baixades del pont (Windows, Mac, Linux, Raspberry Pi, Node.js) i de l'APK d'Android.
// Destaca la que toca a aquest equip, mostra la mida i la data de GitHub (si hi ha internet) i avisa si el
// pont connectat és d'una versió més antiga que l'app.
import { APP_VERSION } from './version.js';
import { t } from './i18n.js';
import { $, el, fmtBytes, fmtDate } from './util.js';
import { isNative } from './native.js';
import { compareVersions } from './update.js';

const REPO = 'Crispi2203/larryspi-video-osc';
const DL = `https://github.com/${REPO}/releases/download`;
export const RELEASES_URL = `https://github.com/${REPO}/releases/tag/puente`;
const API = `https://api.github.com/repos/${REPO}/releases?per_page=10`;
const CACHE_KEY = 'larryspi-drivers';
const CACHE_MS = 10 * 60 * 1000;

export const DRIVERS = [
  { id: 'win', tag: 'puente', file: 'LarrysPi-Puente-Windows.zip', icon: 'desktop' },
  { id: 'macArm', tag: 'puente', file: 'LarrysPi-Puente-Mac-AppleSilicon.zip', icon: 'laptop' },
  { id: 'macIntel', tag: 'puente', file: 'LarrysPi-Puente-Mac-Intel.zip', icon: 'laptop' },
  { id: 'linux', tag: 'puente', file: 'LarrysPi-Puente-Linux-x64.zip', icon: 'desktop' },
  { id: 'rpi', tag: 'puente', file: 'LarrysPi-Puente-Linux-arm64.zip', icon: 'board' },
  { id: 'node', tag: 'puente', file: 'LarrysPiVideoOSC-puente.zip', icon: 'terminal' },
  { id: 'apk', tag: 'apk', file: 'LarrysPiVideoOSC.apk', icon: 'phone', android: true },
];

export const driverUrl = (d) => `${DL}/${d.tag}/${d.file}`;

// Icones genèriques (sense logotips de marques)
const ICONS = {
  desktop: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M9 20h6M12 16v4"/>',
  laptop: '<rect x="5" y="5" width="14" height="10" rx="1.5"/><path d="M3 19h18"/>',
  board: '<rect x="4" y="6" width="16" height="12" rx="1.5"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M7 3v3M12 3v3M17 3v3M7 18v3M12 18v3M17 18v3"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="1.5"/><path d="m7 9 3 3-3 3M12 15h5"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18h2"/>',
};

function icon(name) {
  const svg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.desktop}</svg>`;
  return el('span', { class: 'dest-icon', html: svg });
}

/**
 * Quin equip és aquest: { os, arch, pick, hint }.
 * pick = la baixada que li toca (o null); hint = clau del text que ho explica.
 */
export async function detectPlatform(nav = navigator) {
  const ua = nav.userAgent || '';
  const uad = nav.userAgentData;
  let os = '';
  let arch = '';
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && nav.maxTouchPoints > 1)) os = 'iOS';
  else if (uad && uad.platform) os = uad.platform;
  if (!os) {
    if (/Android/i.test(ua)) os = 'Android';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
    else if (/CrOS/i.test(ua)) os = 'Chrome OS';
    else if (/Linux/i.test(ua)) os = 'Linux';
  }
  if (uad && uad.getHighEntropyValues && (os === 'macOS' || os === 'Linux' || os === 'Windows')) {
    try {
      const h = await uad.getHighEntropyValues(['architecture']);
      arch = h.architecture || '';
    } catch { /* res */ }
  }
  if (os === 'Linux' && !arch) {
    if (/aarch64|arm64|armv8|armv7/i.test(ua)) arch = 'arm';
    else if (/x86_64|x64|amd64|i686/i.test(ua)) arch = 'x86';
  }
  if (os === 'macOS' && !arch) {
    // Safari i Firefox no diuen el processador; la targeta gràfica sí («Apple M1», «Apple GPU»)
    try {
      const gl = document.createElement('canvas').getContext('webgl');
      const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
      const r = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
      if (/Apple (M\d|GPU)/i.test(r)) arch = 'arm';
      else if (/Intel|AMD|Radeon|NVIDIA/i.test(r)) arch = 'x86';
    } catch { /* res */ }
  }
  let pick = null;
  let hint = '';
  if (os === 'Windows') { pick = 'win'; hint = 'drv.this.win'; }
  else if (os === 'macOS') {
    if (arch === 'arm') { pick = 'macArm'; hint = 'drv.this.macArm'; }
    else if (arch === 'x86') { pick = 'macIntel'; hint = 'drv.this.macIntel'; }
    else hint = 'drv.this.mac';
  } else if (os === 'Linux') {
    if (arch === 'arm') { pick = 'rpi'; hint = 'drv.this.rpi'; }
    else { pick = 'linux'; hint = 'drv.this.linux'; }
  } else if (os === 'Android') { pick = 'apk'; hint = 'drv.this.android'; }
  else if (os === 'iOS') hint = 'drv.this.ios';
  return { os, arch, pick, hint };
}

function cached() {
  try {
    const c = JSON.parse(sessionStorage.getItem(CACHE_KEY));
    if (c && Date.now() - c.at < CACHE_MS) return c.assets;
  } catch { /* res */ }
  return null;
}

export class Drivers {
  constructor({ osc }) {
    this.osc = osc;
    this.platform = null;
    this.assets = cached(); // { "puente/LarrysPi-Puente-Windows.zip": { size, updated } }
    this.offline = false;
    this.loading = null;
  }

  bind() {
    this.osc.addEventListener('status', () => this.renderStatus());
    this.osc.addEventListener('info', () => this.renderStatus());
    window.addEventListener('online', () => { this.offline = false; this.renderStatus(); this.load(); });
    window.addEventListener('offline', () => { this.offline = true; this.renderStatus(); });
  }

  /** En obrir la pestanya */
  async open() {
    if (!this.platform) {
      this.platform = await detectPlatform();
      this.render();
    }
    this.load();
  }

  /** Mida i data de cada baixada, de l'API de GitHub (si no hi ha internet, sense) */
  load() {
    if (this.assets || this.loading) return this.loading;
    this.loading = fetch(API, { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((list) => {
        const assets = {};
        for (const rel of list || []) {
          for (const a of rel.assets || []) assets[`${rel.tag_name}/${a.name}`] = { size: a.size, updated: Date.parse(a.updated_at) || 0 };
        }
        this.assets = assets;
        this.offline = false;
        try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), assets })); } catch { /* res */ }
      })
      .catch(() => { this.offline = navigator.onLine === false || !this.assets; })
      .finally(() => { this.loading = null; this.render(); });
    return this.loading;
  }

  row(d) {
    const pick = this.platform && this.platform.pick === d.id;
    const a = this.assets && this.assets[`${d.tag}/${d.file}`];
    const meta = [t(`drv.${d.id}.req`)];
    if (a) meta.push(fmtBytes(a.size), t('drv.updated', { when: fmtDate(a.updated) }));
    return el('div', { class: `dest-row drv-row${pick ? ' is-pick' : ''}`, dataset: { driver: d.id } },
      icon(d.icon),
      el('div', { class: 'dest-text' },
        el('b', {}, t(`drv.${d.id}`), pick ? el('span', { class: 'drv-pick' }, t('drv.recommended')) : null),
        el('small', {}, meta.join(' · ')),
        el('small', { class: 'drv-tip' }, t(`drv.${d.id}.tip`))),
      el('div', { class: 'dest-actions' },
        el('a', { class: `btn${pick ? ' btn-primary' : ''}`, href: driverUrl(d), rel: 'noopener', 'aria-label': `${t('drv.download')} ${t(`drv.${d.id}`)}` },
          el('span', { html: '<svg aria-hidden="true"><use href="#i-down"/></svg>' }), t('drv.download'))));
  }

  render() {
    const list = $('#driversList');
    if (!list) return;
    list.replaceChildren(...DRIVERS.filter((d) => !d.android).map((d) => this.row(d)));
    $('#driversAndroid').replaceChildren(...DRIVERS.filter((d) => d.android).map((d) => this.row(d)));
    $('#driversAll').href = RELEASES_URL;
    this.renderStatus();
  }

  /** Què és aquest equip, quin pont hi ha connectat i si cal internet */
  renderStatus() {
    const box = $('#driversStatus');
    if (!box) return;
    const lines = [];
    let state = 'idle';
    // A l'APK ja se sap que és un Android: només cal dir que no li fa falta pont
    if (!isNative && this.platform && this.platform.hint) lines.push(t(this.platform.hint));
    const info = this.osc.info;
    if (isNative) {
      lines.push(t('drv.native'));
    } else if (info && info.name === 'LarrysPi OSC Bridge' && info.version && (this.osc.status === 'on' || this.osc.servedByBridge)) {
      const older = compareVersions(info.version, APP_VERSION) < 0;
      lines.push(`${t('drv.connected', { v: info.version, host: info.hostname || '—' })} ${t(older ? 'drv.older' : 'drv.current', { v: APP_VERSION })}`);
      state = older ? 'connecting' : 'on';
    } else {
      lines.push(t('drv.none'));
    }
    if (this.offline) {
      lines.push(t('drv.offline'));
      state = 'error';
    }
    box.dataset.state = state;
    box.replaceChildren(...lines.map((l) => el('div', {}, l)));
  }

  relocalize() {
    if (this.platform) this.render();
  }
}
