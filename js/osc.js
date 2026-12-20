// Cliente del puente OSC (WebSocket), sincronía de reloj, asignación a fuentes y modo demostración
import { APP_VERSION } from './version.js';
import { nowMs, isPrivateHost } from './util.js';
import { store } from './store.js';
import { t, getLang } from './i18n.js';
import { isNative, NativeSocket } from './native.js';

/** Missatge traduïble: 'clau', {key, params} o {raw: 'text'} */
export function msgText(m) {
  if (!m) return '';
  if (typeof m === 'string') return t(m);
  return m.raw !== undefined ? m.raw : t(m.key, m.params);
}

export class OscClient extends EventTarget {
  constructor() {
    super();
    this.ws = null;
    this.status = 'off'; // off | connecting | on | error
    this.statusMsg = null;
    this.info = null;
    this.ports = [];
    this.url = null;
    this.servedByBridge = false;
    this.manualClose = true;
    this.retry = 0;
    this.offset = 0;
    this.rtt = null;
    this.samples = [];
    this.lastError = null;
    this.demoTimers = [];
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  /** Text de l'estat en l'idioma actual */
  get statusText() { return msgText(this.statusMsg); }

  setStatus(status, msg = null) {
    this.status = status;
    this.statusMsg = msg;
    this.emit('status', { status });
  }

  /** ¿La app la está sirviendo el propio puente? (modo sin internet) */
  async detectBridgeOrigin() {
    if (isNative) return false;
    // Solo tiene sentido en la red local (en GitHub Pages u otro hosting público no existe)
    if (!isPrivateHost(location.hostname)) return false;
    try {
      const r = await fetch('/__bridge/info', { cache: 'no-store' });
      if (r.ok) {
        const j = await r.json();
        if (j && j.name === 'LarrysPi OSC Bridge') {
          this.servedByBridge = true;
          this.info = j;
        }
      }
    } catch { /* no es el puente */ }
    return this.servedByBridge;
  }

  hostParts() {
    const s = store.get('osc');
    let host = String(s.host || '').trim().replace(/^\w+:\/\//, '').replace(/\/.*$/, '');
    let port = null;
    const m = host.match(/^([^\]]*):(\d+)$/);
    if (m) { host = m[1]; port = Number(m[2]); }
    if (!host && this.servedByBridge) host = location.hostname;
    return { host, port };
  }

  /** Direcciones a probar, en orden, según la página y el protocolo elegido. */
  candidates() {
    const s = store.get('osc');
    const pageSecure = location.protocol === 'https:';
    const { host, port } = this.hostParts();
    if (this.servedByBridge && host === location.hostname && !port) {
      return [`${pageSecure ? 'wss' : 'ws'}://${location.host}/osc`];
    }
    if (!host) return [];
    const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const ws = `ws://${h}:${port || s.httpPort}/osc`;
    const wss = `wss://${h}:${port || s.httpsPort}/osc`;
    if (s.protocol === 'ws') return [ws];
    if (s.protocol === 'wss') return [wss];
    if (!pageSecure) return [ws, wss];
    // Desde https: Chrome permite ws:// a IP privadas tras el permiso de "red local"; si no, wss://
    return isPrivateHost(host) ? [ws, wss] : [wss];
  }

  certUrl() {
    const s = store.get('osc');
    const { host } = this.hostParts();
    if (!host) return null;
    const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return `https://${h}:${s.httpsPort}/__bridge/cert-ok?lang=${getLang()}`;
  }

  caUrl() {
    const s = store.get('osc');
    const { host } = this.hostParts();
    if (!host) return null;
    return `http://${host}:${s.httpPort}/ca.crt`;
  }

  async connect() {
    this.manualClose = false;
    clearTimeout(this.retryTimer);
    if (this.ws) return true;
    if (isNative) {
      // App d'Android: el mateix mòbil obre els ports UDP, sense pont
      this.attach(new NativeSocket(), 'native');
      return true;
    }
    const urls = this.candidates();
    if (!urls.length) {
      this.setStatus('off', 'osc.err.noHost');
      return false;
    }
    this.setStatus('connecting', 'link.connecting');
    for (const url of urls) {
      if (this.manualClose) return false;
      const slow = url.startsWith('ws:') && location.protocol === 'https:';
      if (await this.tryUrl(url, slow ? 15000 : 7000)) return true;
    }
    this.setStatus('error', this.lastError || 'osc.err.generic');
    this.scheduleReconnect();
    return false;
  }

  tryUrl(url, timeout) {
    return new Promise((resolve) => {
      let ws;
      try {
        ws = new WebSocket(url);
      } catch (e) {
        this.lastError = e && e.name === 'SecurityError'
          ? { key: 'osc.err.blocked' }
          : { raw: String(e && e.message || e) };
        resolve(false);
        return;
      }
      let done = false;
      const finish = (ok, err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) this.lastError = err;
        resolve(ok);
      };
      const timer = setTimeout(() => { try { ws.close(); } catch { /* nada */ } finish(false, { key: 'osc.err.timeout' }); }, timeout);
      ws.onopen = () => {
        if (done) { ws.close(); return; }
        finish(true);
        this.attach(ws, url);
      };
      ws.onerror = () => finish(false, url.startsWith('wss')
        ? { key: 'osc.err.wss' }
        : { key: 'osc.err.noReply', params: { url: url.replace('/osc', '') } });
      ws.onclose = () => finish(false);
    });
  }

  attach(ws, url) {
    this.ws = ws;
    this.url = url;
    this.retry = 0;
    ws.onmessage = (e) => this.onMessage(e.data);
    ws.onerror = () => {};
    ws.onclose = () => {
      this.ws = null;
      this.stopPing();
      if (this.manualClose) this.setStatus('off', 'osc.st.disconnected');
      else {
        this.setStatus('error', 'osc.err.lost');
        this.scheduleReconnect();
      }
    };
    this.send({ type: 'hello', client: 'LarrysPiVideoOSC', version: APP_VERSION });
    this.sendPorts();
    this.startPing();
    this.setStatus('on', 'osc.st.connected');
    store.set('osc.lastOk', true, { silent: true });
  }

  scheduleReconnect() {
    if (this.manualClose) return;
    clearTimeout(this.retryTimer);
    const delay = Math.min(10000, 1000 * 2 ** this.retry++);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  disconnect() {
    this.manualClose = true;
    clearTimeout(this.retryTimer);
    this.stopPing();
    if (this.ws) { try { this.ws.close(1000); } catch { /* nada */ } }
    this.ws = null;
    this.setStatus('off', 'osc.st.disconnected');
  }

  send(obj) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  sendPorts() {
    const ports = [...new Set(store.get('sources')
      .filter((s) => s.enabled && Number(s.port) > 0)
      .map((s) => Number(s.port)))];
    this.send({ type: 'listen', ports });
  }

  selftest(port) {
    this.send({ type: 'selftest', port: Number(port), address: '/larryspi/test', args: [t('test.fromApp'), port] });
  }

  /* ---- Sincronía de reloj tipo NTP: se queda con la muestra de menor ida y vuelta ---- */
  startPing() {
    this.samples = [];
    let id = 0;
    const tick = () => this.send({ type: 'ping', id: ++id, t0: nowMs() });
    tick();
    this.pingBurst = [setTimeout(tick, 250), setTimeout(tick, 600), setTimeout(tick, 1100)];
    this.pingTimer = setInterval(tick, 4000);
  }

  stopPing() {
    clearInterval(this.pingTimer);
    (this.pingBurst || []).forEach(clearTimeout);
  }

  onPong(m) {
    const t1 = nowMs();
    const rtt = t1 - m.t0;
    if (!(rtt >= 0 && rtt < 5000)) return;
    this.samples.push({ rtt, off: m.ts - (m.t0 + t1) / 2 });
    if (this.samples.length > 15) this.samples.shift();
    const best = this.samples.reduce((a, b) => (a.rtt <= b.rtt ? a : b));
    this.offset = best.off;
    this.rtt = best.rtt;
    this.emit('sync', { offset: this.offset, rtt: this.rtt });
  }

  onMessage(text) {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    switch (m.type) {
      case 'info':
        this.info = m;
        if (m.listening) this.ports = m.listening;
        this.emit('info', m);
        break;
      case 'ports':
        this.ports = m.listening || [];
        this.emit('ports', this.ports);
        break;
      case 'pong':
        this.onPong(m);
        break;
      case 'osc': {
        const arrival = nowMs();
        let ts = arrival;
        if (this.samples.length) {
          const corrected = m.ts - this.offset; // hora de llegada al puente, en el reloj de este dispositivo
          if (Math.abs(corrected - arrival) < 2000) ts = Math.min(corrected, arrival);
        }
        this.emit('osc', { ...m, ts, arrival });
        break;
      }
      case 'tc': {
        // Timecode (Art-Net o LTC del mòbil): mateixa correcció de rellotge que l'OSC
        const arrival = nowMs();
        let ts = arrival;
        if (this.samples.length && Number.isFinite(m.ts)) {
          const corrected = m.ts - this.offset;
          if (Math.abs(corrected - arrival) < 2000) ts = Math.min(corrected, arrival);
        }
        this.emit('tc', { ...m, ts, arrival });
        break;
      }
      case 'artnet':
        this.emit('artnet', m);
        break;
      case 'ltc':
        this.emit('ltc', m);
        break;
      case 'raw':
        this.emit('raw', m);
        break;
      case 'selftest':
        this.emit('selftest', m);
        break;
      case 'remote-in':
      case 'remote-peers':
      case 'session-status':
        this.emit('remote', m);
        break;
      default:
        break;
    }
  }

  /* ---- Modo demostración: genera órdenes falsas sin puente ---- */
  startDemo() {
    this.stopDemo();
    const srcs = store.get('sources').filter((s) => s.enabled);
    const p1 = Number(srcs[0] && srcs[0].port) || 8000;
    const p2 = Number(srcs[1] && srcs[1].port) || 8001;
    let cue = 1;
    let q = 1;
    const emit = (port, ip, address, args) => {
      const ts = nowMs();
      this.emit('osc', { type: 'osc', port, ip, from: `${ip}:5000`, proto: 'demo', ts, arrival: ts, address, args, demo: true });
    };
    // Retorn de la MA3 (Send a In & Out › OSC): tecla premuda i deixada anar, i de tant en tant un fader
    const key = (seq, fn, on, info) => emit(p1, '192.168.1.10', `/14.14.1.7.${seq}`,
      [{ t: 's', v: fn }, { t: 'i', v: on ? 1 : 0 }, ...(info ? [{ t: 's', v: info }] : [])]);
    this.demoTimers.push(setInterval(() => {
      const seq = cue % 4 === 0 ? 201 : 1;
      const fn = cue % 4 === 0 ? 'Flash' : 'Go+';
      const info = seq === 1 ? `Main ${cue} Cue ${cue}` : 'Strobe 1 Cue 1';
      key(seq, fn, true, info);
      this.demoTimers.push(setTimeout(() => key(seq, fn, false, info), 180));
      if (cue % 3 === 0) emit(p1, '192.168.1.10', '/14.14.1.7.5', [{ t: 's', v: 'FaderMaster' }, { t: 'i', v: 3 }, { t: 'f', v: 40 + (cue % 5) * 10 }]);
      cue++;
    }, 2900));
    this.demoTimers.push(setInterval(() => {
      emit(p2, '192.168.1.20', `/cue/${q}/start`, []);
      q++;
    }, 4100));
    this.demoTimers.push(setTimeout(() => key(1, 'Go+', true, 'Main 0.5 Preset'), 400));
  }

  stopDemo() {
    this.demoTimers.forEach((t) => { clearInterval(t); clearTimeout(t); });
    this.demoTimers = [];
  }
}

/** Primera fuente que encaja con el mensaje (puerto, IP del emisor y prefijo), o null. */
export function matchSource(msg, sources) {
  for (const s of sources) {
    if (!s.enabled) continue;
    if (Number(s.port) > 0 && Number(s.port) !== Number(msg.port)) continue;
    if (s.ipFilter && s.ipFilter.trim()) {
      const ips = s.ipFilter.split(/[\s,;]+/).filter(Boolean);
      const ok = ips.some((ip) => (ip.endsWith('*') ? String(msg.ip).startsWith(ip.slice(0, -1)) : msg.ip === ip));
      if (!ok) continue;
    }
    if (s.prefix && s.prefix.trim()) {
      const p = s.prefix.trim().startsWith('/') ? s.prefix.trim() : '/' + s.prefix.trim();
      if (!String(msg.address).startsWith(p)) continue;
    }
    return s;
  }
  return null;
}

export function isIgnored(address, ignoreText) {
  if (!ignoreText) return false;
  const pats = String(ignoreText).split(/[\n,]+/).map((p) => p.trim()).filter(Boolean);
  return pats.some((p) => String(address).includes(p));
}

/** Estado del permiso de red local de Chrome (si el navegador lo expone). */
export async function localNetworkPermission() {
  if (!navigator.permissions || !navigator.permissions.query) return 'unknown';
  for (const name of ['local-network', 'local-network-access']) {
    try {
      const st = await navigator.permissions.query({ name });
      return st.state;
    } catch { /* nombre no soportado */ }
  }
  return 'unknown';
}
