// Cámara (frontal, trasera, externa) y audio (interno, externo, mezcla) con medidor de nivel
import { store } from './store.js';
import { t } from './i18n.js';

const RES = { '480': [854, 480], '720': [1280, 720], '1080': [1920, 1080], '1440': [2560, 1440], '2160': [3840, 2160] };

export class Media extends EventTarget {
  constructor() {
    super();
    this.stream = null;
    this.videoTrack = null;
    this.rawAudio = null;
    this.mixStream = null;
    this.recAudioTrack = null;
    this.ac = null;
    this.nodes = [];
    this.analyser = null;
    this.gainNode = null;
    this.mixGainNode = null;
    this.meterBuf = null;
    this.error = null;
    this.ltcExclude = null; // canal (0 o 1) que porta LTC i no s'ha de gravar
  }

  /** Torna true si ha canviat (cal refer el gràfic d'àudio) */
  setLtcExclude(ch) {
    const v = ch === 0 || ch === 1 ? ch : null;
    if (v === this.ltcExclude) return false;
    this.ltcExclude = v;
    return true;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  static supported() {
    return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  resolution() {
    const q = store.get('quality');
    const [w, h] = q.resolution === 'custom' ? [Number(q.customW) || 1920, Number(q.customH) || 1080] : (RES[q.resolution] || RES['1080']);
    return { w, h, fps: Number(q.fps) || 30 };
  }

  videoConstraints(withDevice = true) {
    const c = store.get('camera');
    const { w, h, fps } = this.resolution();
    const base = { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: fps } };
    if (c.mode === 'device' && c.deviceId && withDevice) return { ...base, deviceId: { exact: c.deviceId } };
    return { ...base, facingMode: { ideal: c.mode === 'user' ? 'user' : 'environment' } };
  }

  audioConstraints(withDevice = true) {
    const a = store.get('audio');
    if (a.mode === 'none') return false;
    const base = {
      echoCancellation: Boolean(a.echoCancellation),
      noiseSuppression: Boolean(a.noiseSuppression),
      autoGainControl: Boolean(a.autoGainControl),
      channelCount: { ideal: Number(a.channels) || 2 },
      sampleRate: { ideal: 48000 },
    };
    if (a.mode === 'device' && a.deviceId && withDevice) base.deviceId = { exact: a.deviceId };
    return base;
  }

  async start() {
    this.stop();
    this.error = null;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: this.videoConstraints(), audio: this.audioConstraints() });
    } catch (err) {
      if (['OverconstrainedError', 'NotFoundError', 'NotReadableError'].includes(err.name)) {
        // El dispositivo elegido no está (desenchufado): se prueba con los predeterminados
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: this.videoConstraints(false), audio: this.audioConstraints(false) });
          this.emit('fallback', { reason: err.name });
        } catch (err2) {
          this.error = err2;
          throw err2;
        }
      } else {
        this.error = err;
        throw err;
      }
    }
    this.stream = stream;
    this.videoTrack = stream.getVideoTracks()[0] || null;
    this.rawAudio = stream.getAudioTracks()[0] || null;
    if (this.videoTrack) this.videoTrack.addEventListener('ended', () => this.emit('ended', { kind: 'video' }));
    await this.buildAudioGraph();
    this.emit('started', this.describe());
    return stream;
  }

  async buildAudioGraph() {
    this.teardownGraph();
    const a = store.get('audio');
    this.recAudioTrack = this.rawAudio;
    if (!this.rawAudio) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!this.ac || this.ac.state === 'closed') this.ac = new AC({ latencyHint: 'interactive' });
    const ac = this.ac;
    const src = ac.createMediaStreamSource(new MediaStream([this.rawAudio]));
    this.gainNode = ac.createGain();
    this.gainNode.gain.value = Number(a.gain) || 1;
    // Si un canal porta el LTC, al vídeo només hi va l'altre (als dos costats)
    const st = this.rawAudio.getSettings ? this.rawAudio.getSettings() : {};
    const excl = this.ltcExclude !== null && (Number(st.channelCount) || 1) >= 2 ? this.ltcExclude : null;
    if (excl !== null) {
      const split = ac.createChannelSplitter(2);
      const merge = ac.createChannelMerger(2);
      src.connect(split);
      const keep = excl === 0 ? 1 : 0;
      split.connect(merge, keep, 0);
      split.connect(merge, keep, 1);
      merge.connect(this.gainNode);
      this.nodes.push(split, merge);
    } else {
      src.connect(this.gainNode);
    }
    const mixBus = ac.createGain();
    this.gainNode.connect(mixBus);
    this.nodes.push(src, this.gainNode, mixBus);

    if (a.mixDeviceId && a.mode !== 'none') {
      try {
        this.mixStream = await navigator.mediaDevices.getUserMedia({
          audio: { deviceId: { exact: a.mixDeviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
        const mixSrc = ac.createMediaStreamSource(this.mixStream);
        this.mixGainNode = ac.createGain();
        this.mixGainNode.gain.value = Number(a.mixGain) || 1;
        mixSrc.connect(this.mixGainNode).connect(mixBus);
        this.nodes.push(mixSrc, this.mixGainNode);
      } catch (err) {
        this.emit('warning', { message: t('toast.mixFail', { msg: err.message }) });
      }
    }

    this.analyser = ac.createAnalyser();
    this.analyser.fftSize = 1024;
    mixBus.connect(this.analyser);
    const dest = ac.createMediaStreamDestination();
    dest.channelCount = Number(a.channels) === 1 ? 1 : 2;
    mixBus.connect(dest);
    if (a.monitor) mixBus.connect(ac.destination);
    this.nodes.push(this.analyser, dest);
    this.meterBuf = new Float32Array(this.analyser.fftSize);

    // Con ganancia 1 y sin mezcla se graba la pista original (más fiable en móviles)
    const needsGraph = Math.abs((Number(a.gain) || 1) - 1) > 0.001 || Boolean(this.mixStream) || excl !== null;
    this.recAudioTrack = needsGraph ? dest.stream.getAudioTracks()[0] : this.rawAudio;
    if (ac.state === 'suspended') ac.resume().catch(() => {});
  }

  teardownGraph() {
    for (const n of this.nodes) { try { n.disconnect(); } catch { /* nada */ } }
    this.nodes = [];
    this.analyser = null;
    if (this.mixStream) { this.mixStream.getTracks().forEach((t) => t.stop()); this.mixStream = null; }
  }

  async resumeAudio() {
    if (this.ac && this.ac.state === 'suspended') { try { await this.ac.resume(); } catch { /* nada */ } }
  }

  setGain(v) {
    if (this.gainNode) this.gainNode.gain.value = Number(v) || 0;
  }

  /** Nivel de pico en dBFS (−∞ … 0) */
  level() {
    if (!this.analyser || !this.meterBuf) return -Infinity;
    this.analyser.getFloatTimeDomainData(this.meterBuf);
    let peak = 0;
    for (let i = 0; i < this.meterBuf.length; i++) { const v = Math.abs(this.meterBuf[i]); if (v > peak) peak = v; }
    return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  }

  recordStream() {
    const tracks = [];
    if (this.videoTrack) tracks.push(this.videoTrack);
    if (this.recAudioTrack) tracks.push(this.recAudioTrack);
    return new MediaStream(tracks);
  }

  capabilities() {
    try { return (this.videoTrack && this.videoTrack.getCapabilities && this.videoTrack.getCapabilities()) || {}; } catch { return {}; }
  }

  settings() {
    try { return (this.videoTrack && this.videoTrack.getSettings()) || {}; } catch { return {}; }
  }

  async setZoom(z) {
    if (!this.videoTrack) return;
    await this.videoTrack.applyConstraints({ advanced: [{ zoom: Number(z) }] });
  }

  async setTorch(on) {
    if (!this.videoTrack) return;
    await this.videoTrack.applyConstraints({ advanced: [{ torch: Boolean(on) }] });
  }

  describe() {
    const s = this.settings();
    const a = this.rawAudio ? (this.rawAudio.getSettings ? this.rawAudio.getSettings() : {}) : null;
    return {
      videoLabel: this.videoTrack ? this.videoTrack.label : '',
      width: s.width, height: s.height, fps: s.frameRate, facing: s.facingMode || '',
      audioLabel: this.rawAudio ? this.rawAudio.label : '',
      audio: a,
    };
  }

  async devices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return { video: [], audio: [] };
    const list = await navigator.mediaDevices.enumerateDevices();
    return {
      video: list.filter((d) => d.kind === 'videoinput'),
      audio: list.filter((d) => d.kind === 'audioinput'),
    };
  }

  stop() {
    this.teardownGraph();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.videoTrack = null;
    this.rawAudio = null;
    this.recAudioTrack = null;
  }
}

/** Mensaje claro para los errores de getUserMedia */
export function mediaErrorText(err) {
  if (!err) return '';
  switch (err.name) {
    case 'NotAllowedError':
    case 'NotFoundError':
    case 'NotReadableError':
    case 'OverconstrainedError':
    case 'SecurityError':
      return t(`media.${err.name}`);
    default: return err.message || String(err);
  }
}
