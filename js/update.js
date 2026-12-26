// Actualitzacions de l'app d'Android (APK). En obrir-la i cada 6 hores, si hi ha internet, mira quina APK hi ha
// publicada a GitHub. Si és d'una versió més nova, ho pregunta amb una finestra; mai mentre es grava.
// La baixada, la comprovació (SHA-256, mateixa app, més nova) i l'instal·lador els fa la part nativa (Updater.java).
import { native } from './native.js';
import { APP_VERSION } from './version.js';
import { t } from './i18n.js';
import { store } from './store.js';
import { $, el, toast, progressToast, fmtDate } from './util.js';

const KEY = 'larryspi-update';
const EVERY = 6 * 3600 * 1000; // entre comprovacions automàtiques
const SNOOZE = 24 * 3600 * 1000; // «Ara no»: no torna a preguntar per aquesta versió fins demà
const FIRST = 5000; // primera comprovació, uns segons després d'obrir l'app
const ANSWER = 30000; // si la part nativa no respon, es dona per fallada

/** 1 si a és més nova que b, -1 si és més antiga, 0 si són iguals («1.12.1» davant «1.12.0») */
export function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

function load() {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
}

export class AppUpdater {
  constructor({ recorder }) {
    this.recorder = recorder;
    this.available = Boolean(native && native.updateCheck && native.updateDownload);
    this.state = load();
    this.offer = null; // versió nova pendent de preguntar
    this.checking = false;
    this.downloading = null;
    this.waitInstall = false;
  }

  save() {
    try { localStorage.setItem(KEY, JSON.stringify(this.state)); } catch { /* sense lloc */ }
  }

  start() {
    if (!this.available) return;
    window.__lpUpdate = this;
    this.render();
    $('#btnUpdateCheck').addEventListener('click', () => this.check(true));
    $('#btnUpdateNow').addEventListener('click', () => { if (this.latestNewer()) this.ask(this.state.latest, true); });
    // Quan s'acaba de gravar, és el moment de preguntar (o d'obrir l'instal·lador)
    this.recorder.addEventListener('state', () => this.whenIdle());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.auto(); });
    setTimeout(() => this.auto(), FIRST);
    setInterval(() => this.auto(), 30 * 60 * 1000);
  }

  idle() {
    return this.recorder.state === 'idle';
  }

  installed() {
    try { return JSON.parse(native.updateInfo()) || {}; } catch { return {}; }
  }

  /** La versió publicada és més nova que la que hi ha instal·lada? */
  isNewer(info) {
    if (!info || !info.version || !info.apk) return false;
    if (compareVersions(info.version, APP_VERSION) <= 0) return false;
    const code = Number(this.installed().versionCode) || 0;
    return !info.versionCode || !code || Number(info.versionCode) > code;
  }

  latestNewer() {
    return this.isNewer(this.state.latest);
  }

  /** Comprovació automàtica: si està activada, hi ha xarxa i ja toca */
  auto() {
    if (!store.get('update.auto') || this.checking) return;
    if (Date.now() - (this.state.checked || 0) < EVERY) {
      // Ja se sap que n'hi ha una de nova: es torna a preguntar quan toqui
      if (this.latestNewer()) this.consider(this.state.latest, false);
      return;
    }
    if (navigator.onLine === false) return;
    this.check(false);
  }

  check(manual) {
    if (this.checking) return;
    this.checking = true;
    this.manual = manual;
    this.render();
    clearTimeout(this.answerTimer);
    this.answerTimer = setTimeout(() => this.checked({ ok: false, error: 'timeout' }), ANSWER);
    try {
      native.updateCheck();
    } catch {
      this.checked({ ok: false, error: 'native' });
    }
  }

  /* ---------- Respostes de la part nativa (window.__lpUpdate) ---------- */

  checked(res) {
    if (!this.checking) return;
    clearTimeout(this.answerTimer);
    this.checking = false;
    const manual = this.manual;
    if (res && res.ok && res.info && res.info.version) {
      this.state.checked = Date.now();
      this.state.latest = res.info;
      this.save();
      if (this.isNewer(res.info)) this.consider(res.info, manual);
      else if (manual) toast(t('upd.upToDate', { v: APP_VERSION }), 'ok');
    } else if (manual) {
      toast(t('upd.failed'), 'error', 6000);
    }
    this.render();
  }

  progress(p) {
    if (!this.downloading || !p) return;
    const pct = p.total > 0 ? Math.min(100, Math.round((p.got / p.total) * 100)) : 0;
    this.downloading.toast.set(t('upd.downloading', { v: this.downloading.version, p: pct }));
  }

  downloaded(res) {
    const d = this.downloading;
    if (!d) return;
    d.toast.done();
    this.downloading = null;
    if (!res || !res.ok) {
      const err = res && res.error;
      const key = err === 'offline' || err === 'timeout' || err === 'network' ? 'upd.err.offline'
        : err === 'old' ? 'upd.err.old' : 'upd.err.bad';
      toast(t(key), 'error', 8000);
      this.render();
      return;
    }
    this.waitInstall = true;
    this.whenIdle();
  }

  opened(res) {
    if (res && res.ok) toast(t('upd.opening'), 'info', 5000);
    else toast(t('upd.err.installer'), 'error', 8000);
  }

  /* ---------- Preguntar i instal·lar ---------- */

  /** Hi ha una versió nova: es pregunta ara, o quan s'acabi de gravar */
  consider(info, manual) {
    if (!manual) {
      const s = this.state;
      if (s.skip === info.version && Date.now() < (s.skipUntil || 0)) return;
    }
    this.offer = { info, manual };
    this.whenIdle();
  }

  whenIdle() {
    if (!this.idle()) return;
    if (this.waitInstall) {
      this.waitInstall = false;
      if (!native.updateInstall()) toast(t('upd.err.bad'), 'error', 8000);
      return;
    }
    if (this.offer) {
      const { info, manual } = this.offer;
      this.offer = null;
      // No es posa a sobre d'una altra finestra: s'espera que es tanqui
      if (document.querySelector('dialog[open]')) {
        setTimeout(() => this.consider(info, manual), 4000);
        return;
      }
      this.ask(info, manual);
    }
  }

  ask(info, manual) {
    if (this.dialog || this.downloading) return;
    const canInstall = Boolean(this.installed().canInstall);
    const dlg = el('dialog', { class: 'dialog update-dialog', 'aria-labelledby': 'updTitle' },
      el('form', { method: 'dialog' },
        el('h2', { id: 'updTitle', class: 'update-title' }, t('upd.newTitle')),
        el('p', {}, t('upd.newText', { cur: APP_VERSION, v: info.version })),
        el('p', { class: 'help' }, t('upd.keep')),
        canInstall ? null : el('p', { class: 'help' }, t('upd.permission')),
        el('div', { class: 'dialog-actions' },
          el('button', { value: 'later', class: 'btn' }, t('upd.later')),
          el('button', { value: 'install', class: 'btn btn-primary' }, t('upd.install')))));
    this.dialog = dlg;
    document.body.append(dlg);
    dlg.addEventListener('close', () => {
      this.dialog = null;
      dlg.remove();
      if (dlg.returnValue === 'install') {
        this.download(info);
      } else {
        this.state.skip = info.version;
        this.state.skipUntil = Date.now() + SNOOZE;
        this.save();
        if (manual) this.render();
      }
    });
    dlg.showModal();
  }

  download(info) {
    if (this.downloading) return;
    const ok = native.updateDownload(info.apk, info.sha256 || '', Number(info.versionCode) || 0);
    if (!ok) { toast(t('upd.err.bad'), 'error', 8000); return; }
    this.downloading = { version: info.version, toast: progressToast(t('upd.downloading', { v: info.version, p: 0 })) };
  }

  /* ---------- Apartat «Actualitzacions de l'app» (pestanya Drivers des de la 1.12.3) ---------- */

  render() {
    const box = $('#updateStatus');
    if (!box) return;
    const parts = [t('upd.current', { v: APP_VERSION })];
    if (this.checking) parts.push(t('upd.checking'));
    else if (this.latestNewer()) parts.push(t('upd.available', { v: this.state.latest.version }));
    if (!this.checking && this.state.checked) parts.push(t('upd.lastCheck', { when: fmtDate(this.state.checked) }));
    box.textContent = parts.join(' ');
    $('#btnUpdateNow').hidden = !this.latestNewer() || this.checking;
    $('#btnUpdateCheck').disabled = this.checking;
  }

  relocalize() {
    if (this.available) this.render();
  }
}
