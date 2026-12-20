// Mando remoto (1.10): l'app que grava obre una sessió amb un codi i rep notes, ordres i marques
// d'altres dispositius de la xarxa, a través del pont o del mateix mòbil (APK). Mateix protocol en tots dos casos.
import { store, tagName, REMOTE_SOURCE } from './store.js';
import { t, tn } from './i18n.js';
import { $, el, nowMs, toast } from './util.js';
import { qrSvg } from './qr.js';
import { NOTE_SOURCE } from './notes.js';
import { isNative } from './native.js';

const newCode = () => String(Math.floor(Math.random() * 10000)).padStart(4, '0');

/** Nom curt d'aquest aparell per als mòbils del mando remoto (no se'n pot saber el model) */
function deviceName() {
  if (isNative) return 'Android';
  const ua = navigator.userAgent || '';
  const m = /(iPhone|iPad|Android|Macintosh|Windows|CrOS|Linux)/.exec(ua);
  return m ? m[1].replace('Macintosh', 'Mac').replace('CrOS', 'Chromebook') : '';
}

export class RemoteSession {
  /**
   * osc: OscClient (pont o APK); recorder: TakeRecorder; notes: NoteTaker;
   * addOrder(item) i addMarker(clientMs, by): desen i dibuixen una ordre o una marca; tornen l'esdeveniment
   */
  constructor({ osc, recorder, notes, addOrder, addMarker }) {
    this.osc = osc;
    this.recorder = recorder;
    this.notes = notes;
    this.addOrder = addOrder;
    this.addMarker = addMarker;
    this.peers = [];
    this.urls = [];
    this.error = null;
    this.sent = false;
    this.lastLink = '';
    this.ui = {
      body: $('#remoteBody'), code: $('#remoteCode'), links: $('#remoteLinks'), qr: $('#remoteQr'),
      status: $('#remoteStatus'), peers: $('#remotePeers'), badge: $('#remoteBadge'),
    };
    osc.addEventListener('status', () => this.publish());
    osc.addEventListener('info', () => this.publish());
    osc.addEventListener('remote', (e) => this.onMessage(e.detail || {}));
    recorder.addEventListener('state', () => this.publish());
    store.on('remote', () => { this.ensureCode(); this.publish(); });
    store.on('notes', () => this.publishSoon());
    store.on('project', () => this.publishSoon());
    $('#btnRemoteCode').addEventListener('click', () => store.set('remote.code', newCode()));
    $('#btnRemoteCopy').addEventListener('click', () => this.copyLink());
    // Mentre es grava, el temps dels mòbils es manté al dia
    setInterval(() => { if (this.on && this.recorder.active) this.publish(); }, 10000);
    this.ensureCode();
    this.render();
  }

  get on() { return Boolean(store.get('remote.on')); }

  get code() { return String(store.get('remote.code') || ''); }

  /** El pont o l'APK saben fer de punt de trobada (pont 1.10 o posterior) */
  get hubReady() { return this.osc.status === 'on' && Boolean(this.osc.info && this.osc.info.remote); }

  ensureCode() {
    if (this.on && !/^\d{4,8}$/.test(this.code)) store.set('remote.code', newCode());
  }

  info() {
    const r = this.recorder;
    const active = r.active;
    return {
      name: String(store.get('project.name') || ''),
      device: deviceName(),
      recording: active,
      paused: r.state === 'paused',
      elapsed: active ? Math.max(0, r.videoTimeAt(nowMs())) : 0,
      tags: (store.get('notes.tags') || []).map((g) => ({ id: g.id, name: tagName(g), color: g.color })),
    };
  }

  publishSoon() {
    clearTimeout(this.soonTimer);
    this.soonTimer = setTimeout(() => this.publish(), 300);
  }

  /** Envia l'estat de la sessió al punt de trobada (també en reconnectar, que l'oblida) */
  publish() {
    clearTimeout(this.soonTimer);
    if (this.osc.status !== 'on') { this.sent = false; this.peers = []; this.render(); return; }
    if (!this.on) {
      if (this.sent) this.osc.send({ type: 'session', on: false });
      this.sent = false;
      this.peers = [];
      this.urls = [];
      this.render();
      return;
    }
    if (this.hubReady) {
      this.osc.send({ type: 'session', on: true, code: this.code, info: this.info() });
      this.sent = true;
    }
    this.render();
  }

  onMessage(m) {
    switch (m.type) {
      case 'session-status':
        this.urls = Array.isArray(m.urls) ? m.urls : [];
        this.error = m.error || null;
        this.render();
        break;
      case 'remote-peers':
        this.peers = Array.isArray(m.peers) ? m.peers : [];
        this.render();
        break;
      case 'remote-in':
        this.receive(m);
        break;
      default:
        break;
    }
  }

  /** Nota, ordre o marca d'un mòbil: es desa a l'instant en què es va començar a escriure */
  receive(m) {
    const ack = (ok, extra = {}) => this.osc.send({ type: 'remote-ack', to: m.from, uid: m.uid, ok, ...extra });
    if (!this.on) { ack(false, { reason: 'off' }); return; }
    if (!this.recorder.active) { ack(false, { reason: 'idle' }); return; }
    const clientMs = nowMs() - Math.min(120000, Math.max(0, Number(m.ago) || 0));
    const by = String(m.by || '').trim().slice(0, 40);
    const text = String(m.text || '').trim().slice(0, 500);
    let ev = null;
    if (m.kind === 'note') {
      const known = new Set((store.get('notes.tags') || []).map((g) => g.id));
      const tags = (Array.isArray(m.tags) ? m.tags : []).filter((id) => known.has(id));
      if (!tags.length && !text) { ack(false, { reason: 'empty' }); return; }
      ev = this.recorder.addEvent({
        sourceId: NOTE_SOURCE, address: '/nota', args: text ? [{ t: 's', v: text }] : [], from: 'remoto', port: null,
        clientMs, tags, keep: true, by,
      });
      if (ev) this.notes.addRemote(ev);
    } else if (m.kind === 'order') {
      if (!text) { ack(false, { reason: 'empty' }); return; }
      ev = this.addOrder({ sourceId: REMOTE_SOURCE.id, address: '/remoto', args: [{ t: 's', v: text }], from: 'remoto', port: null, clientMs, by });
    } else if (m.kind === 'marker') {
      ev = this.addMarker(clientMs, by);
    }
    if (!ev) { ack(false, { reason: 'paused' }); return; }
    ack(true, { t: ev.t });
    if (m.kind === 'note') toast(t('rm.gotNote', { by: by || '?' }), 'ok', 1500);
  }

  link(url) { return `${url}#c=${this.code}`; }

  async copyLink() {
    const url = this.urls[0] ? this.link(this.urls[0]) : '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast(t('rm.copied'), 'ok', 1500);
    } catch {
      toast(url, 'info', 6000);
    }
  }

  render() {
    const { ui } = this;
    const on = this.on;
    ui.body.hidden = !on;
    ui.code.textContent = this.code;
    let st = '';
    if (on) {
      if (this.osc.status !== 'on') st = t(isNative ? 'rm.st.starting' : 'rm.st.noBridge');
      else if (!this.osc.info || !this.osc.info.remote) st = t('rm.st.oldBridge');
      else if (this.error) st = t('rm.st.error', { e: this.error });
      else if (!this.urls.length) st = t('rm.st.noIp');
      else if (this.peers.length) st = tn('rm.st.peers', this.peers.length, { names: this.peers.map((p) => p.name).join(', ') });
      else st = t('rm.st.waiting');
    }
    ui.status.textContent = st;
    const ready = on && this.hubReady && this.urls.length > 0 && !this.error;
    ui.links.replaceChildren(...(ready ? this.urls : []).map((u) => el('li', {}, el('a', { href: this.link(u), target: '_blank', rel: 'noopener' }, this.link(u)))));
    ui.links.hidden = !ready;
    $('#btnRemoteCopy').hidden = !ready;
    const link = ready ? this.link(this.urls[0]) : '';
    if (link !== this.lastLink) {
      this.lastLink = link;
      ui.qr.replaceChildren(...(link ? [qrSvg(link, { label: t('rm.qrAria') })] : []));
    }
    ui.qr.hidden = !link;
    ui.peers.replaceChildren(...(on ? this.peers : []).map((p) => el('li', {}, p.name)));
    ui.peers.hidden = !(on && this.peers.length);
    // Avís a la pestanya Gravar
    ui.badge.hidden = !(on && this.peers.length);
    ui.badge.textContent = on && this.peers.length ? tn('rm.badge', this.peers.length, { names: this.peers.map((p) => p.name).join(', ') }) : '';
  }
}
