// Timecode extern: Art-Net (pel pont o per l'app d'Android) i LTC (entrada d'àudio, també USB).
// Manté un rellotge amb el darrer fotograma rebut i avisa cada vegada que n'arriba un.
import { store } from './store.js';
import { nowMs } from './util.js';
import { isNative } from './native.js';
import { RATES, ARTNET_RATES, rateKey, rateLabel, tcToFrames, fmtFrames, framesPerDay } from './tcmath.js';

const STALE_MS = 400; // sense fotogrames durant aquest temps = timecode aturat
const CH_KEEP_MS = 1500; // en mode automàtic, temps que es manté el canal on s'ha trobat el LTC

/* ------------------------------ LTC al navegador ------------------------------ */
export class LtcInput extends EventTarget {
  constructor() {
    super();
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.offsets = [];
    this.offset = null;
    this.sr = 48000;
    this.levels = [-Infinity, -Infinity];
    this.channels = 0;
    this.track = null;
    this.settings = {};
    this.inputLatencyMs = 0;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  async start({ deviceId, channel }) {
    await this.stop();
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 }, sampleRate: { ideal: 48000 } };
    if (deviceId) audio.deviceId = { exact: deviceId };
    this.stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    this.track = this.stream.getAudioTracks()[0] || null;
    this.settings = (this.track && this.track.getSettings && this.track.getSettings()) || {};
    this.inputLatencyMs = Number.isFinite(this.settings.latency) ? this.settings.latency * 1000 : 10;
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC({ latencyHint: 'interactive' });
    this.sr = this.ctx.sampleRate;
    this.offsets = [];
    this.offset = null;
    const src = this.ctx.createMediaStreamSource(this.stream);
    const sink = this.ctx.createGain();
    sink.gain.value = 0; // el LTC no ha de sonar mai pels altaveus
    sink.connect(this.ctx.destination);
    let node = null;
    if (this.ctx.audioWorklet && typeof AudioWorkletNode === 'function') {
      try {
        await this.ctx.audioWorklet.addModule(new URL('./ltc.js', import.meta.url).href);
        node = new AudioWorkletNode(this.ctx, 'ltc-decoder', {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
          channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'discrete',
          processorOptions: { channel },
        });
        node.port.onmessage = (e) => this.onMsg(e.data);
        this.kind = 'worklet';
      } catch (err) {
        console.warn('AudioWorklet no disponible, es fa servir ScriptProcessor', err);
        node = null;
      }
    }
    if (!node) node = await this.scriptProcessor(channel);
    src.connect(node);
    node.connect(sink);
    this.node = node;
    this.src = src;
    this.sink = sink;
    if (this.track) this.track.addEventListener('ended', () => this.emit('ended', {}));
    if (this.ctx.state === 'suspended') { try { await this.ctx.resume(); } catch { /* cal un toc */ } }
    return this.describe();
  }

  /** Navegadors sense AudioWorklet (o pàgines http): el mateix descodificador al fil principal */
  async scriptProcessor(channel) {
    const { LtcDecoder } = await import('./ltc.js');
    const sp = this.ctx.createScriptProcessor(2048, 2, 1);
    let pos = 0;
    let peaks = [0, 0];
    let nextLevel = 0;
    this.spChannel = channel;
    const decs = [0, 1].map((ch) => new LtcDecoder(this.sr, (fr) => this.onMsg({ type: 'frame', ch, fr, at: pos })));
    sp.onaudioprocess = (ev) => {
      const ib = ev.inputBuffer;
      const n = ib.length;
      const startPos = pos;
      pos += n;
      for (let ch = 0; ch < Math.min(2, ib.numberOfChannels); ch++) {
        const data = ib.getChannelData(ch);
        for (let i = 0; i < n; i++) { const a = Math.abs(data[i]); if (a > peaks[ch]) peaks[ch] = a; }
        if (this.spChannel === 'auto' || Number(this.spChannel) === ch) decs[ch].process(data, startPos);
      }
      if (pos >= nextLevel) {
        this.onMsg({ type: 'level', peaks, channels: ib.numberOfChannels, at: pos });
        peaks = [0, 0];
        nextLevel = pos + Math.round(this.sr / 12);
      }
    };
    this.kind = 'script';
    return sp;
  }

  setChannel(channel) {
    if (this.node && this.node.port) this.node.port.postMessage({ channel });
    this.spChannel = channel;
  }

  async resume() {
    if (this.ctx && this.ctx.state === 'suspended') { try { await this.ctx.resume(); } catch { /* res */ } }
  }

  get suspended() { return Boolean(this.ctx && this.ctx.state === 'suspended'); }

  onMsg(d) {
    // Relació entre el comptador de mostres i el rellotge de l'app: el missatge que arriba més aviat mana
    const cand = nowMs() - (d.at / this.sr) * 1000;
    this.offsets.push(cand);
    if (this.offsets.length > 60) this.offsets.shift();
    let min = Infinity;
    for (const o of this.offsets) if (o < min) min = o;
    this.offset = min;
    if (d.type === 'level') {
      this.levels = d.peaks.map((p) => (p > 0 ? 20 * Math.log10(p) : -Infinity));
      this.channels = d.channels;
      this.emit('level', { levels: this.levels, channels: this.channels });
    } else if (d.type === 'frame') {
      const atMs = this.offset + (d.fr.start / this.sr) * 1000 - this.inputLatencyMs;
      this.emit('frame', { ...d.fr, ch: d.ch, atMs });
    }
  }

  describe() {
    return {
      label: this.track ? this.track.label : '',
      deviceId: this.settings.deviceId || '',
      groupId: this.settings.groupId || '',
      channels: this.settings.channelCount || this.channels || 0,
      sampleRate: this.sr,
      kind: this.kind,
    };
  }

  async stop() {
    try { if (this.src) this.src.disconnect(); } catch { /* res */ }
    try { if (this.node) { this.node.disconnect(); if (this.node.port) this.node.port.onmessage = null; else this.node.onaudioprocess = null; } } catch { /* res */ }
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    if (this.ctx) { try { await this.ctx.close(); } catch { /* res */ } }
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.src = null;
    this.track = null;
    this.levels = [-Infinity, -Infinity];
    this.channels = 0;
  }
}

/* ------------------------------ Gestor del timecode ------------------------------ */
export class Timecode extends EventTarget {
  constructor(osc) {
    super();
    this.osc = osc;
    this.web = null;
    this.webKey = '';
    this.anchor = null;
    this.lastRx = 0;
    this.running = false;
    this.error = null; // { key, params }
    this.ltcInfo = null;
    this.levels = [-Infinity, -Infinity];
    this.channels = 0;
    this.ltcCh = null; // canal on s'ha trobat el LTC
    this.chAt = [0, 0];
    this.artnet = null; // estat del port Art-Net (pont o Android)
    this.ignoredFrom = '';
    this.fpsMeasured = null;
    this.frames = 0;
    osc.addEventListener('tc', (e) => this.onRemote(e.detail));
    osc.addEventListener('artnet', (e) => { this.artnet = e.detail; this.emitStatus(); });
    osc.addEventListener('ltc', (e) => this.onNativeLtc(e.detail));
    osc.addEventListener('status', () => this.onLink());
    osc.addEventListener('selftest', (e) => { if (e.detail && e.detail.kind === 'artnet') this.emit('selftest', e.detail); });
    let lastCfg = JSON.stringify(this.cfg);
    store.on('tc', () => {
      const now = JSON.stringify(this.cfg);
      if (now === lastCfg) return;
      lastCfg = now;
      this.apply();
    });
    setInterval(() => this.watch(), 150);
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  get cfg() { return store.get('tc'); }

  get source() { return this.cfg.source || 'off'; }

  /** Arrenca o atura les fonts segons els ajustos. Es pot cridar tantes vegades com calgui. */
  async apply() {
    const c = this.cfg;
    this.sendArtnet();
    if (c.source === 'ltc') {
      if (isNative) this.startNativeLtc();
      else await this.startWebLtc();
    } else {
      await this.stopLtc();
    }
    if (c.source === 'off') { this.anchor = null; this.running = false; }
    if (this.anchor && this.anchor.src !== c.source) { this.anchor = null; this.running = false; }
    this.emitStatus();
  }

  /* ---------- Art-Net ---------- */
  sendArtnet() {
    if (this.osc.status !== 'on') return;
    const c = this.cfg;
    this.osc.send({ type: 'artnet', on: c.source === 'artnet', port: Number(c.artnetPort) || 6454 });
  }

  selftest() {
    this.osc.send({ type: 'selftest', kind: 'artnet', port: Number(this.cfg.artnetPort) || 6454 });
  }

  onLink() {
    if (this.osc.status === 'on') {
      this.sendArtnet();
      if (isNative && this.source === 'ltc') this.startNativeLtc();
    } else {
      this.artnet = null;
    }
    this.emitStatus();
  }

  /** Fotograma que arriba pel pont o per l'app d'Android */
  onRemote(m) {
    const c = this.cfg;
    if (m.src === 'artnet') {
      if (c.source !== 'artnet') return;
      const want = String(c.artnetIp || '').trim();
      if (want && m.ip !== want) { this.ignoredFrom = m.ip; return; }
      this.feed({ h: m.h, m: m.m, s: m.s, f: m.f, key: ARTNET_RATES[m.rate] || '25', atMs: m.ts, src: 'artnet', from: m.ip, stream: m.stream || 0 });
    } else if (m.src === 'ltc') {
      if (c.source !== 'ltc') return;
      this.noteChannel(m.ch);
      if (this.ltcCh !== null && m.ch !== this.ltcCh) return;
      if (m.fpsMeasured) this.fpsMeasured = m.fpsMeasured;
      this.feed({ h: m.h, m: m.m, s: m.s, f: m.f, key: m.df ? '29.97' : (rateKey(m.nominal) || '25'), atMs: m.ts, src: 'ltc', ch: m.ch });
    }
  }

  /* ---------- LTC ---------- */
  async startWebLtc() {
    const c = this.cfg;
    const channel = c.ltcChannel === 'auto' || c.ltcChannel === undefined ? 'auto' : Number(c.ltcChannel);
    const key = `${c.ltcDeviceId || ''}`;
    if (this.web && this.webKey === key) {
      this.web.setChannel(channel);
      this.ltcCh = channel === 'auto' ? null : channel;
      return;
    }
    await this.stopLtc();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { this.error = { key: 'tc.err.noAudio' }; return; }
    if (!window.isSecureContext) { this.error = { key: 'tc.err.insecure' }; return; }
    const web = new LtcInput();
    this.web = web;
    this.webKey = key;
    this.error = null;
    this.ltcCh = channel === 'auto' ? null : channel;
    web.addEventListener('frame', (e) => {
      if (this.web !== web) return;
      const fr = e.detail;
      this.noteChannel(fr.ch);
      if (this.ltcCh !== null && fr.ch !== this.ltcCh) return;
      this.fpsMeasured = fr.fpsMeasured;
      this.feed({ h: fr.h, m: fr.m, s: fr.s, f: fr.f, key: fr.df ? '29.97' : (rateKey(fr.nominal) || '25'), atMs: fr.atMs, src: 'ltc', ch: fr.ch });
    });
    web.addEventListener('level', (e) => { if (this.web === web) { this.levels = e.detail.levels; this.channels = e.detail.channels; } });
    web.addEventListener('ended', () => { if (this.web === web) { this.error = { key: 'tc.err.ended' }; this.emitStatus(); } });
    try {
      this.ltcInfo = await web.start({ deviceId: c.ltcDeviceId || '', channel });
      this.emit('ltc-device', this.ltcInfo);
    } catch (err) {
      if (this.web !== web) return;
      this.web = null;
      this.webKey = '';
      this.ltcInfo = null;
      const name = err && err.name;
      this.error = name === 'NotAllowedError' ? { key: 'tc.err.permission' }
        : name === 'NotFoundError' || name === 'OverconstrainedError' ? { key: 'tc.err.noDevice' }
          : name === 'NotReadableError' ? { key: 'tc.err.busy' }
            : { key: 'tc.err.generic', params: { msg: (err && err.message) || String(err) } };
    }
    this.emitStatus();
  }

  startNativeLtc() {
    const c = this.cfg;
    if (this.osc.status !== 'on') return;
    const channel = c.ltcChannel === 'auto' || c.ltcChannel === undefined ? 'auto' : Number(c.ltcChannel);
    this.ltcCh = channel === 'auto' ? null : channel;
    this.nativeLtcOn = true;
    this.osc.send({ type: 'ltc', on: true, deviceId: Number(c.ltcDeviceId) || 0, channel });
  }

  onNativeLtc(st) {
    this.ltcInfo = st;
    if (Array.isArray(st.levels)) this.levels = st.levels.map((x) => (Number.isFinite(x) ? x : -Infinity));
    if (st.channels) this.channels = st.channels;
    const keys = { permission: 'tc.err.permission', nodevice: 'tc.err.noDevice', busy: 'tc.err.busy', ended: 'tc.err.ended' };
    this.error = st.error ? { key: keys[st.error] || 'tc.err.generic', params: { msg: st.message || st.error } } : null;
    if (st.state === 'off') this.ltcInfo = null;
    this.emitStatus();
  }

  async stopLtc() {
    if (this.web) {
      const w = this.web;
      this.web = null;
      this.webKey = '';
      await w.stop();
    }
    if (isNative && this.nativeLtcOn && this.osc.status === 'on') { this.osc.send({ type: 'ltc', on: false }); this.nativeLtcOn = false; }
    this.ltcInfo = null;
    this.levels = [-Infinity, -Infinity];
    this.channels = 0;
    this.error = null;
  }

  /** En mode automàtic es fa servir el canal que dona fotogrames bons */
  noteChannel(ch) {
    if (!Number.isInteger(ch)) return;
    const now = nowMs();
    this.chAt[ch] = now;
    const auto = this.cfg.ltcChannel === 'auto' || this.cfg.ltcChannel === undefined;
    if (!auto) return;
    if (this.ltcCh === null || now - this.chAt[this.ltcCh] > CH_KEEP_MS) {
      if (this.ltcCh !== ch) { this.ltcCh = ch; this.emit('ltc-channel', { ch }); }
    }
  }

  async resumeAudio() { if (this.web) await this.web.resume(); }

  get needsGesture() { return Boolean(this.web && this.web.suspended); }

  /* ---------- Rellotge ---------- */
  feed({ h, m, s, f, key, atMs, src, from = '', ch = null, stream = 0 }) {
    const c = this.cfg;
    const k = rateKey(c.rate) || key;
    const R = RATES[k];
    if (!R || f >= R.nominal) return;
    const frames = tcToFrames(h, m, s, f, k);
    const at = atMs - (Number(c.offsetMs) || 0);
    const prev = this.anchor;
    let jumped = true;
    if (prev && prev.rate === k) {
      const day = framesPerDay(k);
      const pred = prev.frames + Math.round(((at - prev.atMs) * R.fps) / 1000);
      let diff = (frames - pred) % day;
      if (diff > day / 2) diff -= day;
      if (diff < -day / 2) diff += day;
      jumped = Math.abs(diff) > 1;
    }
    this.anchor = { frames, rate: k, atMs: at, src, from, ch, stream };
    this.lastRx = nowMs();
    this.frames++;
    const wasRunning = this.running;
    this.running = true;
    this.error = null;
    this.emit('frame', { frames, rate: k, atMs: at, src, jumped });
    if (!wasRunning) this.emitStatus();
  }

  watch() {
    if (this.running && nowMs() - this.lastRx > STALE_MS) {
      this.running = false;
      const a = this.anchor;
      if (a) this.emit('lost', { atMs: a.atMs + 1000 / RATES[a.rate].fps });
      this.emitStatus();
    }
  }

  /** Timecode ara (o a l'instant ms del rellotge de l'app) → { frames, rate, state, text, tag } o null */
  at(ms = nowMs()) {
    const a = this.anchor;
    if (!a || this.source === 'off') return null;
    const R = RATES[a.rate];
    const fresh = this.running && ms - this.lastRx <= STALE_MS;
    let frames = a.frames;
    if (fresh) frames += Math.min(2, Math.max(0, Math.floor(((ms - a.atMs) * R.fps) / 1000 + 1e-6)));
    frames %= framesPerDay(a.rate);
    return {
      frames, rate: a.rate, state: fresh ? 'run' : 'lost',
      text: fmtFrames(frames, a.rate), tag: `${a.src === 'ltc' ? 'LTC' : 'ART-NET'} ${rateLabel(a.rate)}`,
    };
  }

  /** Estat per a la pantalla */
  status() {
    const c = this.cfg;
    const s = { source: c.source || 'off', running: this.running, anchor: this.anchor, error: this.error, levels: this.levels, channels: this.channels, ltcCh: this.ltcCh, ltcInfo: this.ltcInfo, artnet: this.artnet, ignoredFrom: this.ignoredFrom, fpsMeasured: this.fpsMeasured, needsGesture: this.needsGesture };
    if (s.source === 'off') s.state = 'off';
    else if (s.source === 'artnet' && !isNative && this.osc.status !== 'on') s.state = 'needBridge';
    else if (this.error) s.state = 'error';
    else if (this.running) s.state = 'run';
    else if (this.anchor) s.state = 'lost';
    else s.state = 'waiting';
    return s;
  }

  emitStatus() { this.emit('status', this.status()); }

  /** Entrades d'àudio per al LTC: [{ id, label }] */
  async devices() {
    if (isNative) {
      try {
        const list = JSON.parse(window.LarrysPiNative.audioInputs ? window.LarrysPiNative.audioInputs() : '[]') || [];
        return list.map((d) => ({ id: String(d.id), label: d.name, type: d.type, channels: d.channels || [] }));
      } catch { return []; }
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    const list = await navigator.mediaDevices.enumerateDevices();
    return list.filter((d) => d.kind === 'audioinput').map((d) => ({ id: d.deviceId, label: d.label, groupId: d.groupId }));
  }
}
