// Descodificador de LTC (timecode SMPTE lineal) per a l'entrada d'àudio.
// El mateix fitxer serveix com a mòdul d'AudioWorklet al navegador i com a mòdul normal (proves amb Node).
//
// LTC: 80 bits per fotograma en codi bifase (biphase mark). Cada bit comença amb un canvi de nivell;
// un «1» té un canvi més a la meitat. Els bits 64-79 són la paraula de sincronia 0011 1111 1111 1101.

const SYNC = [0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1];

export class LtcDecoder {
  /**
   * @param {number} sampleRate
   * @param {(frame) => void} onFrame  frame = { h, m, s, f, df, cf, ub, nominal, fps, start, end, fpsMeasured }
   *   start/end = posició (en mostres absolutes) del començament i el final de la paraula de 80 bits
   */
  constructor(sampleRate, onFrame) {
    this.sr = sampleRate;
    this.onFrame = onFrame;
    this.reset();
  }

  reset() {
    this.minT = this.sr / (80 * 38); // ~38 fps
    this.maxT = this.sr / (80 * 18); // ~18 fps
    this.bitT = this.sr / 2000; // primera suposició: 25 fps (va bé de 24 a 30)
    this.half = false;
    this.halfStart = 0;
    this.halfLen = 0;
    this.bits = new Uint8Array(80);
    this.starts = new Float64Array(80);
    this.idx = 0;
    this.count = 0;
    this.ints = new Float64Array(256);
    this.nInts = 0;
    this.sinceGood = 0;
    // Detector de flancs amb histèresi sobre un nivell mitjà que segueix el senyal
    this.hi = 0;
    this.lo = 0;
    this.level = 0;
    this.prev = 0;
    this.lastEdge = null;
    this.decay = 1 / (0.02 * this.sr);
    // Estat del timecode
    this.lastStart = null;
    this.durs = [];
    this.recent = [];
    this.frames = 0;
    this.errors = 0;
  }

  /** Processa un bloc de mostres (Float32Array, −1…1). start = índex absolut de la primera mostra. */
  process(samples, start) {
    const n = samples.length;
    for (let i = 0; i < n; i++) {
      const x = samples[i];
      // Envolupant: puja de cop i baixa a poc a poc cap al senyal
      if (x > this.hi) this.hi = x; else this.hi -= (this.hi - x) * this.decay;
      if (x < this.lo) this.lo = x; else this.lo += (x - this.lo) * this.decay;
      const span = this.hi - this.lo;
      if (span < 0.002) { this.prev = x; continue; } // sense senyal (≈ −54 dBFS)
      const mid = (this.hi + this.lo) / 2;
      const hyst = span * 0.15;
      let edge = false;
      if (this.level >= 0 && x < mid - hyst) { this.level = -1; edge = true; }
      else if (this.level <= 0 && x > mid + hyst) { this.level = 1; edge = true; }
      if (edge) {
        // Moment exacte del pas pel nivell mitjà (amb fracció de mostra)
        const p = this.prev;
        let frac = 1;
        if ((p - mid) * (x - mid) < 0 && x !== p) frac = (mid - p) / (x - p);
        this.edge(start + i - 1 + Math.min(1, Math.max(0, frac)));
      }
      this.prev = x;
    }
  }

  edge(pos) {
    if (this.lastEdge === null) { this.lastEdge = pos; return; }
    const d = pos - this.lastEdge;
    this.lastEdge = pos;
    this.ints[this.nInts++ & 255] = d;
    if (++this.sinceGood > 480) this.relock();
    const T = this.bitT;
    if (d < T * 0.28 || d > T * 1.6) {
      // Soroll o un tall del senyal: es torna a començar a comptar bits
      this.half = false;
      this.count = 0;
      return;
    }
    if (d > T * 0.75) {
      // Bit «0»: un sol interval llarg
      if (this.half) { this.half = false; this.errors++; }
      this.bitT = Math.min(this.maxT, Math.max(this.minT, T * 0.85 + d * 0.15));
      this.push(0, pos - d, pos);
    } else if (!this.half) {
      this.half = true;
      this.halfStart = pos - d;
      this.halfLen = d;
    } else {
      // Bit «1»: dos intervals curts
      this.half = false;
      const full = this.halfLen + d;
      this.bitT = Math.min(this.maxT, Math.max(this.minT, T * 0.85 + full * 0.15));
      this.push(1, this.halfStart, pos);
    }
  }

  /** Sense fotogrames bons durant una estona: es busca de nou la durada del bit amb els intervals recents. */
  relock() {
    this.sinceGood = 0;
    this.half = false;
    this.count = 0;
    const n = Math.min(this.nInts, 256);
    if (n < 64) return;
    let best = this.bitT;
    let bestScore = -1;
    for (let c = this.minT; c <= this.maxT; c *= 1.02) {
      let score = 0;
      for (let i = 0; i < n; i++) {
        const d = this.ints[i];
        if (Math.abs(d - c) < c * 0.2 || Math.abs(d - c / 2) < c * 0.1) score++;
      }
      if (score > bestScore) { bestScore = score; best = c; }
    }
    this.bitT = best;
  }

  bitAt(k) { return this.bits[(this.idx + k) % 80]; } // k = 0 és el més antic dels 80 darrers bits

  push(bit, startPos, endPos) {
    this.bits[this.idx] = bit;
    this.starts[this.idx] = startPos;
    this.idx = (this.idx + 1) % 80;
    if (this.count < 80) this.count++;
    if (this.count < 80) return;
    for (let k = 0; k < 16; k++) if (this.bitAt(64 + k) !== SYNC[k]) return;
    this.decode(endPos);
  }

  decode(endPos) {
    const v = (from, len) => { let r = 0; for (let i = 0; i < len; i++) r |= this.bitAt(from + i) << i; return r; };
    const fu = v(0, 4), ft = v(8, 2), su = v(16, 4), st = v(24, 3), mu = v(32, 4), mt = v(40, 3), hu = v(48, 4), ht = v(56, 2);
    if (fu > 9 || su > 9 || mu > 9 || hu > 9) { this.errors++; return; }
    const f = ft * 10 + fu, s = st * 10 + su, m = mt * 10 + mu, h = ht * 10 + hu;
    if (f > 29 || s > 59 || m > 59 || h > 23) { this.errors++; return; }
    this.sinceGood = 0;
    const df = this.bitAt(10);
    const start = this.starts[this.idx];
    // Velocitat real a partir de la durada de cada paraula
    if (this.lastStart !== null) {
      const dur = start - this.lastStart;
      if (dur > 80 * this.minT && dur < 80 * this.maxT) {
        this.durs.push(dur);
        if (this.durs.length > 25) this.durs.shift();
      }
    }
    this.lastStart = start;
    const fpsMeasured = this.durs.length ? this.sr / (this.durs.reduce((a, b) => a + b, 0) / this.durs.length) : this.sr / (80 * this.bitT);
    this.recent.push(f);
    if (this.recent.length > 90) this.recent.shift();
    let maxF = 0;
    for (const x of this.recent) if (x > maxF) maxF = x;
    let nominal = fpsMeasured < 24.5 ? 24 : fpsMeasured < 27.5 ? 25 : 30;
    if (maxF >= 25) nominal = 30;
    else if (maxF === 24 && nominal === 24) nominal = 25;
    if (df) nominal = 30;
    this.frames++;
    const ub = [v(4, 4), v(12, 4), v(20, 4), v(28, 4), v(36, 4), v(44, 4), v(52, 4), v(60, 4)];
    this.onFrame({
      h, m, s, f, df: Boolean(df), cf: Boolean(this.bitAt(11)), ub,
      nominal, fps: df ? 29.97 : nominal, start, end: endPos, fpsMeasured,
    });
  }
}

/* ------------------------------ AudioWorklet ------------------------------ */
// Només existeix dins d'un AudioWorkletGlobalScope (al fil d'àudio del navegador)
if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class LtcProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const o = (options && options.processorOptions) || {};
      this.channel = o.channel ?? 'auto';
      this.decs = [0, 1].map((ch) => new LtcDecoder(sampleRate, (fr) => this.port.postMessage({ type: 'frame', ch, fr, at: this.blockEnd })));
      this.peaks = [0, 0];
      this.nextLevel = 0;
      this.blockEnd = 0;
      this.port.onmessage = (e) => {
        const d = e.data || {};
        if (d.channel !== undefined) this.channel = d.channel;
        if (d.reset) this.decs.forEach((x) => x.reset());
      };
    }

    process(inputs) {
      const input = inputs[0] || [];
      const len = input.length ? input[0].length : 128;
      this.blockEnd = currentFrame + len;
      for (let ch = 0; ch < Math.min(2, input.length); ch++) {
        const data = input[ch];
        let pk = this.peaks[ch];
        for (let i = 0; i < data.length; i++) { const a = data[i] < 0 ? -data[i] : data[i]; if (a > pk) pk = a; }
        this.peaks[ch] = pk;
        if (this.channel === 'auto' || Number(this.channel) === ch) this.decs[ch].process(data, currentFrame);
      }
      if (currentFrame >= this.nextLevel) {
        this.port.postMessage({ type: 'level', peaks: this.peaks.slice(), channels: input.length, at: this.blockEnd });
        this.peaks = [0, 0];
        this.nextLevel = currentFrame + Math.round(sampleRate / 12);
      }
      return true;
    }
  }
  registerProcessor('ltc-decoder', LtcProcessor);
}
