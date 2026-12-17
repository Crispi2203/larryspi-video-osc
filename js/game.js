// Joc amagat de LarrysPiVideoOSC: «Invasió de focus».
// S'obre amb tres tocs seguits al logo. Els focus (caps mòbils, PAR i barres LED) baixen del pont de llums
// i s'han d'apagar des de l'escenari abans que hi arribin. Amb internet i un rànquing configurat a
// js/config.js, la puntuació es compara amb la de tothom; sense, es desa en aquest dispositiu.
import { t, tn } from './i18n.js';
import { el, uid } from './util.js';
import { LEADERBOARD_URL } from './config.js';
import { isNative } from './native.js';

/* ------------------------------ Mides, colors i dibuixos ------------------------------ */
const W = 224;
const H = 256;
const STEP_MS = 1000 / 60;
const C = {
  bg: '#050505', white: '#F2F2F2', y: '#FFC400', amber: '#FFB020', red: '#FF3B30',
  beam: '#FFF1A8', case: '#3A3A3A', trim: '#FFC400', truss: '#2E2E2E',
};

// Dibuixos propis en píxels: X = píxel, T = vora groga de la flight case
const ART = {
  head: [[
    '...XXXXXX...', '..XXXXXXXX..', '..X......X..', '.XX.XXXX.XX.',
    '.X.XXXXXX.X.', '.X.XXXXXX.X.', '.XX.X..X.XX.', '....XXXX....',
  ], [
    '...XXXXXX...', '..XXXXXXXX..', '..X......X..', '.XX.XXXX.XX.',
    '.X.XXXXXX.X.', '.X.XXXXXX.X.', '.XX.XXXX.XX.', '...X.XX.X...',
  ]],
  par: [[
    '.....XX.....', '....XXXX....', '...XXXXXX...', '..XXXXXXXX..',
    '..XXXXXXXX..', '..XX.XX.XX..', '.XXXXXXXXXX.', '.X........X.',
  ], [
    '.....XX.....', '....XXXX....', '...XXXXXX...', '..XXXXXXXX..',
    '..XXXXXXXX..', '..XXXXXXXX..', '.XXXXXXXXXX.', 'X..X....X..X',
  ]],
  led: [[
    '..X......X..', '..X......X..', 'XXXXXXXXXXXX', 'X.XX.XX.XX.X',
    'XXXXXXXXXXXX', '.X..X..X..X.', 'X..X..X..X..',
  ], [
    '..X......X..', '..X......X..', 'XXXXXXXXXXXX', 'XX.XX.XX.XX.',
    'XXXXXXXXXXXX', '..X..X..X..X', '.X..X..X..X.',
  ]],
  player: [[
    '......X......', '.....XXX.....', '.....XXX.....', '.XXXXXXXXXXX.',
    'XXXXXXXXXXXXX', 'XXXXXXXXXXXXX', 'XX.XX.X.XX.XX', 'XXXXXXXXXXXXX',
  ]],
  ball: [[
    '.....X.....', '.....X.....', '...XXXXX...', '..XX.X.XX..', '.XXXXXXXXX.',
    '.X.X.X.X.X.', '.XXXXXXXXX.', '..XX.X.XX..', '...XXXXX...',
  ]],
  boom: [[
    '....X..X....', '.X...XX...X.', '..X......X..', 'XX..XXXX..XX',
    '..X......X..', '.X...XX...X.', '....X..X....',
  ]],
  bolt: [['.X.', 'X..', '.X.', '..X', '.X.', 'X..'], ['.X.', '..X', '.X.', 'X..', '.X.', '..X']],
};

const CASE = [
  '..TXXXXXXXXXXXXXXXXT..', '.TTXXXXXXXXXXXXXXXXTT.', 'XXXXXXXXXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXXXXXXXXX',
  'XXXXXXXXXXXXXXXXXXXXXX', 'XXXXXX..........XXXXXX', 'XXXXX............XXXXX', 'TXXXX............XXXXT',
];

const KINDS = {
  head: { pts: 30, color: C.white },
  par: { pts: 20, color: C.y },
  led: { pts: 10, color: C.amber },
};

const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
/** replaceChildren sense els buits (null es convertiria en el text «null») */
const fill = (node, ...kids) => node.replaceChildren(...kids.filter(Boolean));
const hit = (x, y, w, h, r) => x < r.x + r.w && x + w > r.x && y < r.y + r.h && y + h > r.y;

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function paint(rows, color) {
  const c = canvas(rows[0].length, rows.length);
  const g = c.getContext('2d');
  g.fillStyle = color;
  rows.forEach((row, y) => [...row].forEach((ch, x) => { if (ch !== '.') g.fillRect(x, y, 1, 1); }));
  return c;
}

function makeSprites() {
  const s = {};
  for (const k of Object.keys(KINDS)) s[k] = ART[k].map((f) => paint(f, KINDS[k].color));
  s.player = ART.player.map((f) => paint(f, C.y));
  s.ball = ART.ball.map((f) => paint(f, C.white));
  s.bolt = ART.bolt.map((f) => paint(f, C.red));
  s.boom = {};
  for (const col of [C.white, C.y, C.amber, C.red]) s.boom[col] = paint(ART.boom[0], col);
  // Pont de llums (truss) a dalt i franja de perill a terra
  const truss = canvas(W, 7);
  const g = truss.getContext('2d');
  g.fillStyle = C.truss;
  g.fillRect(0, 0, W, 1);
  g.fillRect(0, 6, W, 1);
  for (let x = 0; x < W; x += 6) { for (let i = 0; i < 6; i++) g.fillRect(x + i, ((x / 6) % 2 ? i : 5 - i) + 0.5 | 0, 1, 1); }
  s.truss = truss;
  const ground = canvas(W, 4);
  const gg = ground.getContext('2d');
  for (let x = -8; x < W; x++) for (let y = 0; y < 4; y++) {
    gg.fillStyle = Math.floor((x + y) / 4) % 2 ? C.y : '#111111';
    gg.fillRect(x, y, 1, 1);
  }
  s.ground = ground;
  return s;
}

/* ------------------------------ Partida ------------------------------ */
export class Invaders {
  constructor(hooks = {}) {
    this.hooks = { hud() {}, sound() {}, over() {}, wave() {}, ...hooks };
    this.state = 'ready';
    this.reset();
  }

  reset() {
    this.score = 0;
    this.lives = 3;
    this.wave = 1;
    this.extra = false;
    this.playFrames = 0;
    this.popups = [];
    this.newWave();
  }

  start() {
    this.reset();
    this.state = 'play';
    this.hooks.hud();
  }

  newWave() {
    const drop = Math.min(this.wave - 1, 6) * 6;
    this.aliens = [];
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 8; c++) {
        const kind = r === 0 ? 'head' : r < 3 ? 'par' : 'led';
        this.aliens.push({ kind, col: c, x: 48 + c * 16 + 2, y: 40 + drop + r * 14, w: 12, h: ART[kind][0].length, alive: true });
      }
    }
    this.total = this.aliens.length;
    this.dir = 1;
    this.anim = 0;
    this.stepTimer = 30;
    this.bolts = [];
    this.booms = [];
    this.beam = null;
    this.cooldown = 0;
    this.player = { x: (W - 13) / 2, y: H - 30, w: 13, h: 8, alive: true, dead: 0 };
    this.ufo = null;
    this.ufoTimer = rand(1200, 2100);
    this.clearTimer = 0;
    this.makeCases();
  }

  makeCases() {
    this.cases = [];
    const gap = (W - 4 * 22) / 5;
    for (let i = 0; i < 4; i++) {
      const mask = new Uint8Array(22 * 16);
      CASE.forEach((row, r) => [...row].forEach((ch, c) => { mask[r * 22 + c] = ch === 'X' ? 1 : ch === 'T' ? 2 : 0; }));
      this.cases.push({ x: Math.round(gap + i * (22 + gap)), y: H - 62, w: 22, h: 16, mask, dirty: true, canvas: null });
    }
  }

  get alive() { return this.aliens.filter((a) => a.alive).length; }

  /** Un pas de 1/60 s. input = { left, right, fire } */
  update(input) {
    if (this.state !== 'play') return;
    this.playFrames++;
    this.updatePopups();
    this.updateBooms();
    if (this.clearTimer > 0) {
      if (--this.clearTimer === 0) {
        this.wave++;
        this.newWave();
        this.hooks.hud();
      }
      return;
    }
    const p = this.player;
    if (p.dead > 0) {
      if (--p.dead === 0) {
        if (this.lives <= 0) { this.end(); return; }
        p.alive = true;
        p.x = (W - p.w) / 2;
        this.bolts = [];
      }
      return;
    }
    if (input.left) p.x = Math.max(6, p.x - 1.5);
    if (input.right) p.x = Math.min(W - 6 - p.w, p.x + 1.5);
    if (this.cooldown > 0) this.cooldown--;
    if (input.fire && !this.beam && this.cooldown === 0) {
      this.beam = { x: Math.round(p.x + 6), y: p.y - 4 };
      this.cooldown = 8;
      this.hooks.sound('shoot');
    }
    this.updateBeam();
    if (this.state !== 'play' || this.clearTimer > 0) return;
    this.updateAliens();
    if (this.state !== 'play') return;
    this.enemyFire();
    this.updateBolts();
    this.updateUfo();
    if (!this.extra && this.score >= 1500) {
      this.extra = true;
      this.lives++;
      this.hooks.sound('extra');
      this.popups.push({ x: W / 2, y: H / 2, text: t('game.extraLife'), t: 90 });
      this.hooks.hud();
    }
  }

  updateBeam() {
    const b = this.beam;
    if (!b) return;
    b.y -= 5;
    if (b.y < 15) { this.beam = null; return; }
    for (const a of this.aliens) {
      if (a.alive && hit(b.x, b.y, 1, 5, a)) {
        a.alive = false;
        this.beam = null;
        this.addScore(KINDS[a.kind].pts);
        this.booms.push({ x: a.x, y: a.y, t: 14, color: KINDS[a.kind].color });
        this.hooks.sound('hit');
        if (!this.aliens.some((x) => x.alive)) this.waveCleared();
        return;
      }
    }
    const u = this.ufo;
    if (u && hit(b.x, b.y, 1, 5, u)) {
      this.addScore(u.pts);
      this.popups.push({ x: u.x + u.w / 2, y: u.y + 5, text: String(u.pts), t: 70 });
      this.booms.push({ x: u.x, y: u.y, t: 20, color: C.white });
      this.ufo = null;
      this.ufoTimer = rand(1200, 2100);
      this.beam = null;
      this.hooks.sound('ufohit');
      return;
    }
    for (let i = 0; i < this.bolts.length; i++) {
      const k = this.bolts[i];
      if (hit(b.x, b.y, 1, 5, { x: k.x, y: k.y, w: 3, h: 6 })) { this.bolts.splice(i, 1); this.beam = null; return; }
    }
    if (this.caseHit(b.x, b.y, 1, 5)) this.beam = null;
  }

  stepFrames() {
    const ratio = this.alive / this.total;
    return Math.max(2, Math.round((3 + 42 * ratio) * 0.9 ** (this.wave - 1)));
  }

  updateAliens() {
    if (--this.stepTimer > 0) return;
    const alive = this.aliens.filter((a) => a.alive);
    if (!alive.length) return;
    this.stepTimer = this.stepFrames();
    let minX = Infinity;
    let maxX = -Infinity;
    for (const a of alive) { minX = Math.min(minX, a.x); maxX = Math.max(maxX, a.x + a.w); }
    const dx = 2 * this.dir;
    if (maxX + dx > W - 6 || minX + dx < 6) {
      for (const a of alive) a.y += 6;
      this.dir = -this.dir;
    } else {
      for (const a of alive) a.x += dx;
    }
    this.anim ^= 1;
    this.hooks.sound('step');
    for (const a of alive) {
      this.caseErase(a);
      if (a.y + a.h >= this.player.y) { this.invaded(); return; }
    }
  }

  enemyFire() {
    const max = Math.min(4, 1 + this.wave);
    if (this.bolts.length >= max || !this.player.alive) return;
    const chance = Math.min(0.05, 0.018 + 0.005 * (this.wave - 1));
    if (Math.random() > chance) return;
    const bottom = new Map();
    for (const a of this.aliens) {
      if (!a.alive) continue;
      const cur = bottom.get(a.col);
      if (!cur || a.y > cur.y) bottom.set(a.col, a);
    }
    const list = [...bottom.values()];
    if (!list.length) return;
    const px = this.player.x + this.player.w / 2;
    let shooter = list[Math.floor(Math.random() * list.length)];
    if (Math.random() < 0.35) shooter = list.reduce((m, a) => (Math.abs(a.x + 6 - px) < Math.abs(m.x + 6 - px) ? a : m), list[0]);
    this.bolts.push({ x: Math.round(shooter.x + shooter.w / 2 - 1), y: shooter.y + shooter.h, f: 0 });
  }

  updateBolts() {
    const speed = Math.min(3, 1.6 + 0.15 * (this.wave - 1));
    for (let i = this.bolts.length - 1; i >= 0; i--) {
      const k = this.bolts[i];
      k.y += speed;
      k.f = (k.f + 1) % 16;
      if (k.y > H - 16) { this.bolts.splice(i, 1); continue; }
      if (this.caseHit(k.x, k.y, 3, 6)) { this.bolts.splice(i, 1); continue; }
      const p = this.player;
      if (p.alive && hit(k.x, k.y, 3, 6, p)) {
        this.bolts.splice(i, 1);
        this.killPlayer();
      }
    }
  }

  updateUfo() {
    if (!this.ufo) {
      if (--this.ufoTimer <= 0) {
        if (this.alive > 6) {
          const dir = Math.random() < 0.5 ? 1 : -1;
          this.ufo = { x: dir > 0 ? -11 : W, y: 18, w: 11, h: 9, dir, pts: [50, 100, 150, 300][rand(0, 3)] };
          this.hooks.sound('ufo');
        } else {
          this.ufoTimer = rand(600, 1200);
        }
      }
      return;
    }
    const u = this.ufo;
    u.x += 0.8 * u.dir;
    if (u.x < -12 || u.x > W + 1) { this.ufo = null; this.ufoTimer = rand(1200, 2100); }
  }

  updateBooms() {
    for (let i = this.booms.length - 1; i >= 0; i--) if (--this.booms[i].t <= 0) this.booms.splice(i, 1);
  }

  updatePopups() {
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const p = this.popups[i];
      p.y -= 0.15;
      if (--p.t <= 0) this.popups.splice(i, 1);
    }
  }

  killPlayer() {
    const p = this.player;
    if (!p.alive) return;
    p.alive = false;
    p.dead = 75;
    this.lives = Math.max(0, this.lives - 1);
    this.beam = null;
    this.booms.push({ x: p.x, y: p.y, t: 60, color: C.red });
    this.hooks.sound('die');
    this.hooks.hud();
  }

  /** Els focus han arribat a l'escenari: s'acaba la funció */
  invaded() {
    this.lives = 1;
    this.killPlayer();
  }

  waveCleared() {
    this.clearTimer = 100;
    this.bolts = [];
    this.ufo = null;
    this.popups.push({ x: W / 2, y: H / 2 - 10, text: t('game.waveClear', { n: this.wave }), t: 100 });
    this.hooks.sound('wave');
  }

  addScore(n) {
    this.score += n;
    this.hooks.hud();
  }

  end() {
    this.state = 'over';
    this.hooks.over({ score: this.score, wave: this.wave, secs: Math.round((this.playFrames / 60) * 10) / 10 });
  }

  caseHit(x, y, w, h) {
    for (const s of this.cases) {
      if (!hit(x, y, w, h, s)) continue;
      const x0 = Math.max(0, Math.floor(x - s.x));
      const x1 = Math.min(s.w, Math.ceil(x + w - s.x));
      const y0 = Math.max(0, Math.floor(y - s.y));
      const y1 = Math.min(s.h, Math.ceil(y + h - s.y));
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          if (s.mask[yy * s.w + xx]) { this.erode(s, xx, yy); return true; }
        }
      }
    }
    return false;
  }

  erode(s, cx, cy) {
    for (let yy = cy - 3; yy <= cy + 3; yy++) {
      for (let xx = cx - 2; xx <= cx + 2; xx++) {
        if (xx < 0 || yy < 0 || xx >= s.w || yy >= s.h) continue;
        const d = Math.abs(xx - cx) + Math.abs(yy - cy);
        if (d <= 2 || (d <= 4 && Math.random() < 0.5)) s.mask[yy * s.w + xx] = 0;
      }
    }
    s.dirty = true;
  }

  caseErase(a) {
    for (const s of this.cases) {
      if (!hit(a.x, a.y, a.w, a.h, s)) continue;
      for (let yy = Math.max(0, Math.floor(a.y - s.y)); yy < Math.min(s.h, Math.ceil(a.y + a.h - s.y)); yy++) {
        for (let xx = Math.max(0, Math.floor(a.x - s.x)); xx < Math.min(s.w, Math.ceil(a.x + a.w - s.x)); xx++) s.mask[yy * s.w + xx] = 0;
      }
      s.dirty = true;
    }
  }

  /** Dibuixa a la mida lògica (224 × 256) */
  render(g, sp) {
    g.fillStyle = C.bg;
    g.fillRect(0, 0, W, H);
    g.drawImage(sp.truss, 0, 5);
    for (const s of this.cases) {
      if (s.dirty || !s.canvas) {
        s.canvas = s.canvas || canvas(s.w, s.h);
        const cg = s.canvas.getContext('2d');
        cg.clearRect(0, 0, s.w, s.h);
        for (let i = 0; i < s.mask.length; i++) {
          if (!s.mask[i]) continue;
          cg.fillStyle = s.mask[i] === 2 ? C.trim : C.case;
          cg.fillRect(i % s.w, Math.floor(i / s.w), 1, 1);
        }
        s.dirty = false;
      }
      g.drawImage(s.canvas, s.x, s.y);
    }
    for (const a of this.aliens) if (a.alive) g.drawImage(sp[a.kind][this.anim], Math.round(a.x), Math.round(a.y));
    if (this.ufo) g.drawImage(sp.ball[0], Math.round(this.ufo.x), this.ufo.y);
    if (this.player.alive) g.drawImage(sp.player[0], Math.round(this.player.x), this.player.y);
    if (this.beam) {
      g.fillStyle = C.beam;
      g.fillRect(this.beam.x, Math.round(this.beam.y), 1, 5);
    }
    for (const k of this.bolts) g.drawImage(sp.bolt[(k.f >> 3) & 1], k.x, Math.round(k.y));
    for (const b of this.booms) g.drawImage(sp.boom[b.color] || sp.boom[C.y], Math.round(b.x), Math.round(b.y));
    g.drawImage(sp.ground, 0, H - 12);
  }
}

/* ------------------------------ So ------------------------------ */
class Sfx {
  constructor(on) {
    this.on = on;
    this.ac = null;
    this.n = 0;
  }

  ensure() {
    if (!this.ac) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) { try { this.ac = new AC(); } catch { this.ac = null; } }
    }
    if (this.ac && this.ac.state === 'suspended') this.ac.resume().catch(() => {});
  }

  /** En tancar el joc, l'àudio es deixa de fer servir (estalvia bateria) */
  pause() {
    if (this.ac && this.ac.state === 'running') this.ac.suspend().catch(() => {});
  }

  play(name) {
    if (!this.on || !this.ac || this.ac.state !== 'running') return;
    const ac = this.ac;
    const t0 = ac.currentTime;
    const tone = (type, f0, f1, dur, vol) => {
      const o = ac.createOscillator();
      const g = ac.createGain();
      o.type = type;
      o.frequency.setValueAtTime(f0, t0);
      if (f1) o.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
      g.gain.setValueAtTime(vol, t0);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g).connect(ac.destination);
      o.start(t0);
      o.stop(t0 + dur + 0.03);
    };
    const noise = (dur, vol) => {
      const len = Math.floor(ac.sampleRate * dur);
      const buf = ac.createBuffer(1, len, ac.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const src = ac.createBufferSource();
      const g = ac.createGain();
      g.gain.value = vol;
      src.buffer = buf;
      src.connect(g).connect(ac.destination);
      src.start(t0);
    };
    switch (name) {
      case 'step': tone('square', [110, 98, 87, 82][this.n++ & 3], 0, 0.07, 0.04); break;
      case 'shoot': tone('square', 1100, 320, 0.09, 0.03); break;
      case 'hit': noise(0.12, 0.08); break;
      case 'die': noise(0.6, 0.12); tone('sawtooth', 420, 40, 0.6, 0.04); break;
      case 'ufo': tone('sine', 620, 940, 0.35, 0.035); break;
      case 'ufohit': tone('square', 880, 1760, 0.25, 0.04); break;
      case 'wave': tone('triangle', 440, 880, 0.35, 0.06); break;
      case 'extra': tone('triangle', 660, 1320, 0.3, 0.06); break;
      default: break;
    }
  }
}

/* ------------------------------ Puntuacions ------------------------------ */
const LS = {
  id: 'larryspi-game-id', name: 'larryspi-game-name', local: 'larryspi-game-scores', queue: 'larryspi-game-queue',
  best: 'larryspi-game-best', sound: 'larryspi-game-sound', cache: 'larryspi-game-board',
};
const keep = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sense espai o mode privat */ } },
};

/** Mateixa neteja que fa el servidor: lletres, xifres, espai i . _ ' · - (12 com a molt) */
export function cleanName(s) {
  return String(s || '').normalize('NFC').replace(/[^\p{L}\p{N} ._'\u00B7-]/gu, '').replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/\s+/g, ' ').trim().slice(0, 12).trim();
}

/** Només https (o http a aquest mateix ordinador, per a proves) */
export function boardUrlOk(url) {
  return /^https:\/\/\S+$/.test(url) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/\S*$/.test(url);
}

export class Leaderboard {
  constructor(url) { this.url = String(url || '').trim(); }

  get enabled() { return boardUrlOk(this.url); }

  get deviceId() {
    let id = keep.get(LS.id, '');
    if (!id) { id = uid(); keep.set(LS.id, id); }
    return id;
  }

  async call(method, query = '', body = null, timeout = 10000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
      // Sense capçaleres pròpies: és una petició «simple» (text/plain), que Apps Script accepta sense preflight
      const opts = { method, signal: ctl.signal, cache: 'no-store', redirect: 'follow' };
      if (body) opts.body = JSON.stringify(body);
      const res = await fetch(this.url + query, opts);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async top(n = 10) {
    const sep = this.url.includes('?') ? '&' : '?';
    const r = await this.call('GET', `${sep}action=top&n=${n}&id=${encodeURIComponent(this.deviceId)}`);
    if (!r || !r.ok) throw new Error((r && r.error) || 'error');
    keep.set(LS.cache, { at: Date.now(), top: r.top || [], total: r.total || 0 });
    return r;
  }

  cached() { return keep.get(LS.cache, null); }

  async send(entry) {
    const r = await this.call('POST', '', { ...entry, id: this.deviceId, platform: isNative ? 'android' : 'web' });
    if (!r) throw new Error('error');
    return r;
  }

  queue(entry) {
    const q = keep.get(LS.queue, []);
    q.push(entry);
    keep.set(LS.queue, q.slice(-20));
  }

  pending() { return keep.get(LS.queue, []).length; }

  /** Puja les puntuacions que s'havien desat sense connexió. Torna quantes s'han enviat. */
  async flush() {
    if (!this.enabled || (typeof navigator !== 'undefined' && navigator.onLine === false)) return 0;
    let q = keep.get(LS.queue, []);
    let sent = 0;
    while (q.length) {
      let r;
      try { r = await this.send(q[0]); } catch { break; }
      if (!r.ok && (r.error === 'wait' || r.error === 'busy')) break;
      q = q.slice(1);
      keep.set(LS.queue, q);
      sent++;
    }
    return sent;
  }
}

function addLocal(entry) {
  const list = keep.get(LS.local, []);
  list.push(entry);
  list.sort((a, b) => b.score - a.score || a.date - b.date);
  const rank = list.indexOf(entry) + 1;
  keep.set(LS.local, list.slice(0, 10));
  return rank;
}

/* ------------------------------ Finestra del joc ------------------------------ */
const ICON = {
  sound: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  mute: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 9.5l5 5M21.5 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12-7.5z"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>',
  left: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.5 5 8 12l7.5 7z"/></svg>',
  right: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 5 16 12l-7.5 7z"/></svg>',
};

export class GameDialog {
  constructor() {
    this.board = new Leaderboard(LEADERBOARD_URL);
    this.sfx = new Sfx(keep.get(LS.sound, true));
    this.best = Number(keep.get(LS.best, 0)) || 0;
    this.keys = { left: false, right: false, fire: false };
    this.paused = false;
    this.running = false;
    this.acc = 0;
    this.last = null;
    this.screen = 'title';
    this.back = 'title';
    this.tab = this.board.enabled ? 'all' : 'device';
    this.lastEntry = null;
    this.lastResult = null;
    this.sendResult = null;
    this.msg = null;
    this.sprites = makeSprites();
    this.buf = canvas(W, H);
    this.bctx = this.buf.getContext('2d');
    this.game = new Invaders({
      hud: () => this.hud(),
      sound: (n) => this.sfx.play(n),
      over: (r) => this.onOver(r),
    });
    this.build();
    this.bind();
  }

  /* ---------- Construcció ---------- */
  build() {
    const iconBtn = (act, svg) => el('button', { class: 'game-icon', type: 'button', dataset: { act }, html: svg });
    this.title = el('span', { class: 'game-title' });
    this.btnSound = iconBtn('sound', this.sfx.on ? ICON.sound : ICON.mute);
    this.btnPause = iconBtn('pause', ICON.pause);
    this.btnClose = iconBtn('close', ICON.close);
    this.hudScore = el('b', {}, '0');
    this.hudBest = el('b', {}, String(this.best));
    this.hudLives = el('b', {}, '3');
    this.hudWave = el('b', {}, '1');
    this.hudLabels = [el('span', {}), el('span', {}), el('span', {}), el('span', {})];
    this.hudEl = el('div', { class: 'game-hud' },
      el('span', {}, this.hudLabels[0], this.hudScore), el('span', {}, this.hudLabels[1], this.hudBest),
      el('span', {}, this.hudLabels[2], this.hudLives), el('span', {}, this.hudLabels[3], this.hudWave));
    this.cv = el('canvas', { class: 'game-canvas', width: W, height: H });
    this.ctx = this.cv.getContext('2d');
    this.overlay = el('div', { class: 'game-overlay' });
    this.stage = el('div', { class: 'game-stage' }, this.hudEl, this.cv, this.overlay);
    const padBtn = (key, content) => el('button', { class: `game-pad-btn game-pad-${key}`, type: 'button', dataset: { key }, html: content });
    this.padLeft = padBtn('left', ICON.left);
    this.padFire = padBtn('fire', '');
    this.padRight = padBtn('right', ICON.right);
    this.head = el('header', { class: 'game-head' }, this.title, this.btnSound, this.btnPause, this.btnClose);
    this.dlg = el('dialog', { class: 'game', tabindex: '-1' },
      el('div', { class: 'game-wrap' },
        el('div', { class: 'hazard', 'aria-hidden': 'true' }),
        this.head,
        this.stage,
        el('div', { class: 'game-pad' }, this.padLeft, this.padFire, this.padRight)));
    document.body.append(this.dlg);
    this.texts();
  }

  texts() {
    this.dlg.setAttribute('aria-label', t('game.aria'));
    this.title.textContent = t('game.title');
    this.btnSound.setAttribute('aria-label', t('game.sound'));
    this.btnSound.setAttribute('aria-pressed', String(this.sfx.on));
    this.btnClose.setAttribute('aria-label', t('game.close'));
    ['game.score', 'game.best', 'game.lives', 'game.wave'].forEach((k, i) => { this.hudLabels[i].textContent = `${t(k)} `; });
    this.padLeft.setAttribute('aria-label', t('game.left'));
    this.padRight.setAttribute('aria-label', t('game.right'));
    this.padFire.textContent = t('game.fire');
    this.pauseIcon();
  }

  relocalize() {
    this.texts();
    this.showScreen(this.screen, true);
  }

  bind() {
    this.dlg.addEventListener('close', () => this.stop());
    this.dlg.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'close') this.close();
      else if (act === 'sound') this.toggleSound();
      else if (act === 'pause') this.togglePause();
      else if (act === 'play') this.play();
      else if (act === 'resume') this.togglePause(false);
      else if (act === 'save') this.save();
      else if (act === 'board') this.openBoard();
      else if (act === 'back') this.showScreen(this.back);
      else if (act === 'tab-all' || act === 'tab-device') { this.tab = act === 'tab-all' ? 'all' : 'device'; this.renderBoard(); }
    });
    const keyOf = (e) => {
      switch (e.code) {
        case 'ArrowLeft': case 'KeyA': return 'left';
        case 'ArrowRight': case 'KeyD': return 'right';
        case 'Space': case 'ArrowUp': case 'KeyW': return 'fire';
        default: return null;
      }
    };
    // Al document i en fase de captura: les tecles arriben encara que el focus no sigui dins del joc,
    // i les dreceres de l'app (R per gravar…) no les veuen mentre el joc és obert
    document.addEventListener('keydown', (e) => {
      if (!this.dlg.open || e.key === 'Escape') return;
      const target = e.target instanceof Element ? e.target : null;
      if (target && target.closest('input')) {
        if (e.key === 'Enter') { e.preventDefault(); this.save(); }
        e.stopPropagation();
        return;
      }
      const k = keyOf(e);
      const onButton = Boolean(target && target.closest('button'));
      if (k && this.game.state === 'play' && !this.paused) { this.keys[k] = true; e.preventDefault(); }
      else if (e.code === 'KeyP') { this.togglePause(); e.preventDefault(); }
      else if (e.key === 'Enter' && !onButton && (this.screen === 'title' || this.screen === 'over')) { e.preventDefault(); this.play(); }
      e.stopPropagation();
    }, true);
    document.addEventListener('keyup', (e) => {
      if (!this.dlg.open) return;
      const k = keyOf(e);
      if (k) { this.keys[k] = false; if (this.game.state === 'play') e.preventDefault(); }
      e.stopPropagation();
    }, true);
    // Botons tàctils: es mantenen premuts
    for (const b of [this.padLeft, this.padFire, this.padRight]) {
      const k = b.dataset.key;
      const on = (e) => { e.preventDefault(); this.keys[k] = true; this.sfx.ensure(); try { b.setPointerCapture(e.pointerId); } catch { /* res */ } b.classList.add('on'); };
      const off = () => { this.keys[k] = false; b.classList.remove('on'); };
      b.addEventListener('pointerdown', on);
      b.addEventListener('pointerup', off);
      b.addEventListener('pointercancel', off);
      b.addEventListener('lostpointercapture', off);
      b.addEventListener('contextmenu', (e) => e.preventDefault());
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden && this.game.state === 'play') this.togglePause(true); });
    window.addEventListener('online', () => { if (this.dlg.open) this.board.flush().then((n) => { if (n || this.screen === 'board') this.loadBoard(); }); });
    window.addEventListener('offline', () => { if (this.screen === 'board') this.renderBoard(); });
    if ('ResizeObserver' in window) new ResizeObserver(() => this.resize()).observe(this.dlg);
    window.addEventListener('resize', () => this.resize());
  }

  /* ---------- Obrir i tancar ---------- */
  open() {
    if (this.dlg.open) return;
    const r = this.lastResult;
    if (this.game.state === 'play') { this.paused = true; this.showScreen('pause'); this.pauseIcon(); }
    else if (this.game.state === 'over' && r && r.score > 0 && !this.lastEntry) this.showScreen('over');
    else this.showScreen('title');
    this.dlg.showModal();
    this.dlg.focus();
    if (this.sfx.ac) this.sfx.ensure();
    this.resize();
    this.start();
    this.board.flush().then(() => this.loadBoard());
  }

  close() {
    if (!this.dlg.open) return;
    if (this.game.state === 'play') this.paused = true;
    this.dlg.close();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.last = null;
    const loop = (ts) => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      const dt = this.last === null ? 0 : Math.min(100, ts - this.last);
      this.last = ts;
      if (this.game.state === 'play' && !this.paused) {
        this.acc += dt;
        while (this.acc >= STEP_MS) { this.game.update(this.keys); this.acc -= STEP_MS; }
      } else {
        this.acc = 0;
      }
      this.draw();
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.sfx.pause();
    this.keys = { left: false, right: false, fire: false };
    if (this.game.state === 'play') { this.paused = true; this.showScreen('pause'); this.pauseIcon(); }
  }

  /** Pantalla completa als mòbils (mateixa condició que el CSS) */
  get full() { return matchMedia('(max-width: 600px), (max-height: 700px)').matches; }

  /** Mida del joc: els píxels del joc han de caure sobre píxels reals perquè el pixel art es vegi net */
  resize() {
    if (!this.dlg.open) return;
    const dpr = window.devicePixelRatio || 1;
    const cs = getComputedStyle(this.stage);
    const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.rowGap || '0');
    const hudH = this.hudEl.offsetHeight;
    let w;
    let h;
    if (this.full) {
      w = this.stage.clientWidth - padX;
      h = this.stage.clientHeight - padY - hudH;
    } else {
      // Finestra: el joc decideix la mida i la finestra s'hi ajusta
      const chrome = this.dlg.offsetHeight - this.stage.offsetHeight;
      w = Math.min(window.innerWidth - 26, 760) - padX;
      h = window.innerHeight - 26 - chrome - padY - hudH;
    }
    // Pantalles normals: múltiple enter. Pantalles denses (mòbils): quarts de píxel real, la diferència no es veu
    const fit = Math.min(w / W, h / H) * dpr;
    const k = Math.max(1, dpr >= 2 ? Math.floor(fit * 4) / 4 : Math.floor(fit));
    if (this.cv.width !== W * k) { this.cv.width = W * k; this.cv.height = H * k; }
    const cssW = `${(W * k) / dpr}px`;
    if (this.cv.style.width !== cssW) {
      this.cv.style.width = cssW;
      this.cv.style.height = `${(H * k) / dpr}px`;
      this.hudEl.style.width = cssW;
    }
    this.draw();
  }

  draw() {
    this.game.render(this.bctx, this.sprites);
    const ctx = this.ctx;
    const k = this.cv.width / W;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.buf, 0, 0, this.cv.width, this.cv.height);
    // Textos nítids (punts de la bola, onada superada)
    if (this.game.popups.length) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const p of this.game.popups) {
        ctx.globalAlpha = Math.min(1, p.t / 20);
        ctx.font = `800 ${Math.round(9 * k)}px Inter, system-ui, sans-serif`;
        ctx.fillStyle = C.y;
        ctx.fillText(p.text, p.x * k, p.y * k);
      }
      ctx.restore();
    }
  }

  /* ---------- Partida ---------- */
  play() {
    this.sfx.ensure();
    this.game.start();
    this.paused = false;
    this.lastEntry = null;
    this.lastResult = null;
    this.sendResult = null;
    this.msg = null;
    this.showScreen('none');
    this.dlg.focus();
    this.pauseIcon();
  }

  pauseIcon() {
    const p = this.paused && this.game.state === 'play';
    this.btnPause.innerHTML = p ? ICON.play : ICON.pause;
    this.btnPause.setAttribute('aria-label', t(p ? 'game.resume' : 'game.pause'));
    this.btnPause.disabled = this.game.state !== 'play';
  }

  togglePause(force) {
    if (this.game.state !== 'play') return;
    this.paused = force === undefined ? !this.paused : force;
    this.keys = { left: false, right: false, fire: false };
    this.pauseIcon();
    this.showScreen(this.paused ? 'pause' : 'none');
    if (!this.paused) { this.sfx.ensure(); this.dlg.focus(); }
  }

  toggleSound() {
    this.sfx.on = !this.sfx.on;
    keep.set(LS.sound, this.sfx.on);
    if (this.sfx.on) this.sfx.ensure();
    this.btnSound.innerHTML = this.sfx.on ? ICON.sound : ICON.mute;
    this.btnSound.setAttribute('aria-pressed', String(this.sfx.on));
  }

  hud() {
    const g = this.game;
    if (g.score > this.best) this.best = g.score;
    this.hudScore.textContent = String(g.score);
    this.hudBest.textContent = String(this.best);
    this.hudLives.textContent = String(g.lives);
    this.hudWave.textContent = String(g.wave);
  }

  onOver(r) {
    this.lastResult = r;
    this.newBest = r.score > (Number(keep.get(LS.best, 0)) || 0);
    if (this.newBest) keep.set(LS.best, r.score);
    this.keys = { left: false, right: false, fire: false };
    this.hud();
    this.pauseIcon();
    this.showScreen('over');
  }

  /* ---------- Pantalles ---------- */
  showScreen(name, refresh = false) {
    if (!refresh && name !== 'over' && name !== 'board') this.msg = null;
    this.screen = name;
    const o = this.overlay;
    o.hidden = name === 'none';
    o.dataset.screen = name;
    this.boardEl = null;
    if (name === 'none') { fill(o); return; }
    const btn = (act, text, primary = false) => el('button', { class: `btn${primary ? ' btn-primary' : ''}`, type: 'button', dataset: { act } }, text);
    if (name === 'title') {
      fill(o,
        el('h2', { class: 'game-big' }, t('game.title')),
        el('p', { class: 'game-text' }, t('game.tagline')),
        el('p', { class: 'game-help' }, t('game.points')),
        el('p', { class: 'game-help' }, t(this.touch() ? 'game.touch' : 'game.keys')),
        el('div', { class: 'row game-row' }, btn('play', t('game.play'), true), btn('board', t('game.board'))));
    } else if (name === 'pause') {
      fill(o,
        el('h2', { class: 'game-big' }, t('game.paused')),
        el('div', { class: 'row game-row' }, btn('resume', t('game.resume'), true), btn('close', t('game.close'))));
    } else if (name === 'board') {
      this.boardEl = el('div', { class: 'game-board' });
      fill(o,
        el('h2', { class: 'game-big' }, t('game.board')),
        this.boardEl,
        el('div', { class: 'row game-row' }, btn('back', t('game.back'), true)));
      this.renderBoard();
    } else if (name === 'over') {
      const r = this.lastResult || { score: 0, wave: 1 };
      const saved = Boolean(this.lastEntry);
      const canSave = !saved && r.score > 0;
      const prev = this.nameInput && this.nameInput.isConnected ? this.nameInput.value : keep.get(LS.name, '');
      this.nameInput = el('input', {
        class: 'input', maxlength: '12', autocomplete: 'nickname', spellcheck: 'false', enterkeyhint: 'done',
        value: prev, placeholder: t('game.namePh'), 'aria-label': t('game.name'), disabled: !canSave,
      });
      const saveBtn = btn('save', t(saved ? 'game.saved' : 'game.save'), canSave);
      saveBtn.disabled = !canSave;
      fill(o,
        el('h2', { class: 'game-big' }, t('game.over')),
        el('p', { class: 'game-score' }, t('game.yourScore', { score: r.score })),
        el('p', { class: 'game-sub' }, t('game.reached', { n: r.wave })),
        this.newBest && r.score > 0 ? el('p', { class: 'game-new' }, t('game.newBest')) : null,
        r.score > 0 ? el('div', { class: 'row game-row game-name' }, this.nameInput, saveBtn) : null,
        el('p', { class: 'game-help game-msg', role: 'status' }, this.msg ? t(this.msg.key, this.msg.params) : ''),
        el('div', { class: 'row game-row' }, btn('play', t('game.again'), !canSave), btn('board', t('game.board'))));
      if (!refresh && canSave && !this.touch()) setTimeout(() => { if (this.nameInput && this.nameInput.isConnected) this.nameInput.focus(); }, 60);
    }
  }

  touch() { return matchMedia('(hover: none), (pointer: coarse)').matches; }

  openBoard() {
    if (this.screen !== 'board') this.back = this.screen === 'over' ? 'over' : 'title';
    this.showScreen('board');
    this.loadBoard();
  }

  async loadBoard() {
    if (!this.board.enabled) return;
    if (navigator.onLine === false) { this.boardState = 'offline'; this.renderBoard(); return; }
    this.boardState = 'loading';
    this.renderBoard();
    try {
      this.global = await this.board.top(10);
      this.boardState = 'ok';
    } catch {
      this.boardState = 'error';
    }
    this.renderBoard();
  }

  renderBoard() {
    const box = this.boardEl;
    if (!box) return;
    const local = () => keep.get(LS.local, []).map((x, i) => ({ rank: i + 1, name: x.name, score: x.score, mine: Boolean(this.lastEntry && x.date === this.lastEntry.date) }));
    const list = (rows) => (rows.length ? el('ol', { class: 'game-list' }, ...rows.map((r) => el('li', { class: [r.mine && 'mine', r.gap && 'gap'].filter(Boolean).join(' ') || null },
      el('span', { class: 'rk' }, String(r.rank)), el('span', { class: 'nm' }, r.name), el('span', { class: 'sc' }, String(r.score))))) : null);
    const note = (text) => (text ? el('p', { class: 'game-help' }, text) : null);
    // Sense rànquing comú configurat: només les puntuacions d'aquest dispositiu
    if (!this.board.enabled) {
      const rows = local();
      fill(box, list(rows), note(rows.length ? '' : t('game.empty')), note(t('game.noServer')));
      return;
    }
    const tabs = el('div', { class: 'game-tabs', role: 'tablist' },
      el('button', { type: 'button', role: 'tab', dataset: { act: 'tab-all' }, 'aria-selected': String(this.tab === 'all') }, t('game.tabAll')),
      el('button', { type: 'button', role: 'tab', dataset: { act: 'tab-device' }, 'aria-selected': String(this.tab === 'device') }, t('game.tabDevice')));
    if (this.tab === 'device') {
      const rows = local();
      fill(box, tabs, list(rows), note(rows.length ? '' : t('game.empty')));
      return;
    }
    let rows = [];
    let text = '';
    const data = this.global || this.board.cached();
    if (data && data.top) rows = data.top.map((x, i) => ({ rank: i + 1, name: x.name, score: x.score, mine: x.mine }));
    const res = this.sendResult;
    if (res && res.ok && res.rank > rows.length && this.lastEntry) rows.push({ rank: res.rank, name: this.lastEntry.name, score: res.best || this.lastEntry.score, mine: true, gap: true });
    if (this.boardState === 'loading' && !rows.length) text = t('game.loading');
    else if (this.boardState === 'offline' || navigator.onLine === false) text = t('game.offlineBoard');
    else if (this.boardState === 'error') text = t('game.serverError');
    else if (!rows.length) text = t('game.empty');
    else if (res && res.ok && res.rank) text = t('game.rank', { rank: res.rank, total: res.total });
    const waiting = this.board.pending();
    if (waiting) text = `${text ? `${text} ` : ''}${tn('game.pending', waiting)}`;
    fill(box, tabs, list(rows), note(text));
  }

  async save() {
    const r = this.lastResult;
    if (!r || this.lastEntry || !r.score || this.saving) return;
    const name = cleanName(this.nameInput ? this.nameInput.value : '');
    if (!name) { this.msg = { key: 'game.needName' }; this.showScreen('over', true); return; }
    keep.set(LS.name, name);
    const entry = { name, score: r.score, wave: r.wave, secs: r.secs, date: Date.now() };
    this.lastEntry = entry;
    addLocal(entry);
    this.sendResult = null;
    if (!this.board.enabled) {
      this.msg = { key: 'game.savedDevice' };
      this.tab = 'device';
      this.showScreen('over', true);
      return;
    }
    this.tab = 'all';
    if (navigator.onLine === false) {
      this.board.queue(entry);
      this.msg = { key: 'game.offline' };
      this.boardState = 'offline';
      this.showScreen('over', true);
      return;
    }
    this.msg = { key: 'game.sending' };
    this.showScreen('over', true);
    this.saving = true;
    try {
      const res = await this.board.send(entry);
      if (res.ok) {
        this.sendResult = res;
        this.global = { top: res.top || [], total: res.total };
        this.boardState = 'ok';
        this.msg = { key: 'game.rank', params: { rank: res.rank, total: res.total } };
      } else if (res.error === 'wait' || res.error === 'busy') {
        this.board.queue(entry);
        this.msg = { key: 'game.later' };
      } else {
        this.msg = { key: 'game.rejected' };
      }
    } catch {
      this.board.queue(entry);
      this.msg = { key: 'game.serverError' };
      this.boardState = 'error';
    } finally {
      this.saving = false;
    }
    if (this.screen === 'over') this.showScreen('over', true);
  }
}
