// Mode app d'Android: el mateix mòbil rep l'OSC per UDP (sense pont).
// L'APK injecta window.LarrysPiNative; aquí es fa servir amb la mateixa forma que el WebSocket del pont.

export const native = typeof window !== 'undefined' && window.LarrysPiNative ? window.LarrysPiNative : null;
export const isNative = Boolean(native);

/* ------------------------------ OSC (mateix format que el pont) ------------------------------ */
const OSC_EPOCH_OFFSET = 2208988800;
const utf8 = new TextDecoder();
const utf8enc = new TextEncoder();
const pad4 = (n) => (n + 3) & ~3;

function readString(u8, off) {
  let end = off;
  while (end < u8.length && u8[end] !== 0) end++;
  if (end >= u8.length) throw new Error('OSC: cadena sense final');
  return [utf8.decode(u8.subarray(off, end)), off + pad4(end - off + 1)];
}

function readTimetag(dv, off) {
  const secs = dv.getUint32(off);
  const frac = dv.getUint32(off + 4);
  if (secs === 0 && frac === 1) return { immediate: true };
  return { ms: (secs - OSC_EPOCH_OFFSET) * 1000 + Math.round((frac / 4294967296) * 1000) };
}

export function bytesToB64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}

export function b64ToBytes(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

function decodeMessage(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let [address, off] = readString(u8, 0);
  if (!address.startsWith('/')) throw new Error('OSC: adreça no vàlida');
  const args = [];
  if (off >= u8.length) return { address, args };
  if (u8[off] !== 0x2c) {
    args.push({ t: 'b', v: bytesToB64(u8.subarray(off)) });
    return { address, args };
  }
  let tags;
  [tags, off] = readString(u8, off);
  const stack = [args];
  for (let i = 1; i < tags.length; i++) {
    const t = tags[i];
    const cur = stack[stack.length - 1];
    switch (t) {
      case 'i': cur.push({ t, v: dv.getInt32(off) }); off += 4; break;
      case 'f': cur.push({ t, v: Number(dv.getFloat32(off).toPrecision(7)) }); off += 4; break;
      case 'd': cur.push({ t, v: dv.getFloat64(off) }); off += 8; break;
      case 'h': {
        const big = dv.getBigInt64(off); off += 8;
        const v = (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) ? Number(big) : big.toString();
        cur.push({ t, v });
        break;
      }
      case 's': case 'S': { let s; [s, off] = readString(u8, off); cur.push({ t: 's', v: s }); break; }
      case 'c': cur.push({ t, v: String.fromCharCode(dv.getInt32(off)) }); off += 4; break;
      case 'b': {
        const len = dv.getInt32(off); off += 4;
        cur.push({ t, v: bytesToB64(u8.subarray(off, off + len)) });
        off += pad4(len);
        break;
      }
      case 't': cur.push({ t, v: readTimetag(dv, off) }); off += 8; break;
      case 'r': { const v = dv.getUint32(off); off += 4; cur.push({ t, v: '#' + v.toString(16).padStart(8, '0') }); break; }
      case 'm': cur.push({ t, v: Array.from(u8.subarray(off, off + 4)) }); off += 4; break;
      case 'T': cur.push({ t, v: true }); break;
      case 'F': cur.push({ t, v: false }); break;
      case 'N': cur.push({ t, v: null }); break;
      case 'I': cur.push({ t, v: 'Infinitum' }); break;
      case '[': { const arr = []; cur.push({ t: '[', v: arr }); stack.push(arr); break; }
      case ']': if (stack.length > 1) stack.pop(); break;
      default:
        cur.push({ t: '?', v: `tipus '${t}' no admès` });
        return { address, args };
    }
  }
  return { address, args };
}

/** Paquet OSC (missatge o bundle) → llista plana de missatges, com fa el pont */
export function decodePacket(u8, out = [], timetag = null) {
  if (u8.length >= 8 && u8[7] === 0 && utf8.decode(u8.subarray(0, 7)) === '#bundle') {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const tt = readTimetag(dv, 8);
    let off = 16;
    while (off + 4 <= u8.length) {
      const size = dv.getInt32(off); off += 4;
      if (size <= 0 || off + size > u8.length) break;
      decodePacket(u8.subarray(off, off + size), out, tt);
      off += size;
    }
    return out;
  }
  const msg = decodeMessage(u8);
  if (timetag) msg.timetag = timetag;
  out.push(msg);
  return out;
}

function encString(s) {
  const b = utf8enc.encode(String(s));
  const out = new Uint8Array(pad4(b.length + 1));
  out.set(b);
  return out;
}

/** Missatge OSC simple (text, enters, decimals) per a la prova de port */
export function encodeMessage(address, args = []) {
  let tags = ',';
  const parts = [];
  for (const v of args) {
    if (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) < 2 ** 31) {
      tags += 'i';
      const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v); parts.push(b);
    } else if (typeof v === 'number') {
      tags += 'f';
      const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v); parts.push(b);
    } else {
      tags += 's';
      parts.push(encString(v));
    }
  }
  const chunks = [encString(address), encString(tags), ...parts];
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

/** Paquet ArtTimeCode (Art-Net 4, OpCode 0x9700). type: 0 = 24, 1 = 25, 2 = 29,97 DF, 3 = 30 */
export function artTimeCode(h, m, s, f, type, stream = 0) {
  const u8 = new Uint8Array(19);
  u8.set([65, 114, 116, 45, 78, 101, 116, 0], 0); // «Art-Net\0»
  u8[8] = 0x00; u8[9] = 0x97; // OpCode en little-endian
  u8[10] = 0; u8[11] = 14; // versió del protocol
  u8[12] = 0; u8[13] = stream;
  u8[14] = f; u8[15] = s; u8[16] = m; u8[17] = h; u8[18] = type;
  return u8;
}

/** La informació de la sessió que es pot ensenyar als mòbils del mando remoto */
export function cleanSessionInfo(info) {
  const i = info && typeof info === 'object' ? info : {};
  const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  return {
    name: str(i.name, 80), device: str(i.device, 60), recording: Boolean(i.recording), paused: Boolean(i.paused),
    elapsed: Number.isFinite(Number(i.elapsed)) ? Math.max(0, Number(i.elapsed)) : 0,
    tags: (Array.isArray(i.tags) ? i.tags : []).slice(0, 12)
      .map((g) => ({ id: str(g && g.id, 40), name: str(g && g.name, 40), color: /^#[0-9a-f]{6}$/i.test(String(g && g.color)) ? g.color : '#888888' }))
      .filter((g) => g.id),
  };
}

/* ------------------------------ «Socket» natiu ------------------------------ */
/**
 * Fa de WebSocket per a OscClient: rep les mateixes ordres (hello, listen, ping, selftest)
 * i torna els mateixos missatges que el pont (info, ports, pong, osc, selftest).
 */
export class NativeSocket {
  constructor() {
    this.readyState = 1;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.ports = [];
    this.lastIps = '';
    // Mando remoto: el mòbil fa de punt de trobada (servidor /remoto de l'APK)
    this.rh = { running: false, port: 0, error: null, code: null, info: null, remotes: new Map() };
    window.__lpNative = this;
    setTimeout(() => this.deliver(this.info()), 0);
    // Si canvia la wifi, la IP que es mostra s'actualitza sola
    this.ipTimer = setInterval(() => {
      const info = this.info();
      const ips = JSON.stringify(info.ips);
      if (ips !== this.lastIps) this.deliver(info);
    }, 5000);
  }

  info() {
    let i = {};
    try { i = JSON.parse(native.info()) || {}; } catch { i = {}; }
    const ips = Array.isArray(i.ips) ? i.ips : [];
    this.lastIps = JSON.stringify(ips);
    return {
      type: 'info', name: 'LarrysPi VideoOSC Android', native: true,
      version: i.version || '', hostname: i.hostname || '', platform: i.platform || 'Android',
      ips, httpPort: null, httpsPort: null, wsPath: null, listening: this.ports,
      remote: typeof native.hubStart === 'function' ? { native: true, urls: this.hubUrls(ips) } : null,
    };
  }

  deliver(obj) {
    if (this.readyState !== 1 || !this.onmessage) return;
    this.onmessage({ data: JSON.stringify(obj) });
  }

  send(text) {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    switch (m.type) {
      case 'hello':
        setTimeout(() => this.deliver(this.info()), 0);
        break;
      case 'listen': {
        const ports = (Array.isArray(m.ports) ? m.ports : []).map(Number).filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
        let status = [];
        try { status = JSON.parse(native.listen(JSON.stringify(ports))) || []; } catch { status = []; }
        this.ports = status;
        setTimeout(() => this.deliver({ type: 'ports', listening: status }), 0);
        break;
      }
      case 'ping': {
        const ts = Number(native.now());
        setTimeout(() => this.deliver({ type: 'pong', id: m.id, t0: m.t0, ts }), 0);
        break;
      }
      case 'selftest': {
        const port = Number(m.port);
        if (!port) break;
        if (m.kind === 'artnet') { this.artnetSelftest(port); break; }
        const pkt = encodeMessage(String(m.address || '/larryspi/test'), Array.isArray(m.args) ? m.args : ['test', 1]);
        let err = '';
        try { err = native.sendUdp('127.0.0.1', port, bytesToB64(pkt)) || ''; } catch (e) { err = String(e && e.message || e); }
        setTimeout(() => this.deliver({ type: 'selftest', port, ok: !err, error: err || null }), 0);
        break;
      }
      case 'artnet': {
        // Timecode Art-Net: el mòbil escolta el port 6454 (o el que es triï)
        let st = null;
        try { st = JSON.parse(native.artnet(JSON.stringify({ on: Boolean(m.on), port: Number(m.port) || 6454 }))); } catch (e) { st = { listening: false, port: Number(m.port) || 6454, error: String(e && e.message || e) }; }
        setTimeout(() => this.deliver({ type: 'artnet', ...(st || {}) }), 0);
        break;
      }
      case 'session':
        this.hubSession(m);
        break;
      case 'remote-ack': {
        const r = this.rh.remotes.get(Number(m.to));
        if (r) this.hubSend(r.id, { type: 'remote-ack', uid: String(m.uid || '').slice(0, 40), ok: Boolean(m.ok), reason: m.reason || null, t: Number.isFinite(m.t) ? m.t : null });
        break;
      }
      case 'ltc': {
        // LTC per una entrada d'àudio del mòbil (també una targeta de so USB per OTG)
        let st = null;
        try {
          st = m.on
            ? JSON.parse(native.ltcStart(JSON.stringify({ deviceId: Number(m.deviceId) || 0, channel: m.channel ?? 'auto' })))
            : JSON.parse(native.ltcStop());
        } catch (e) { st = { state: 'error', error: 'generic', message: String(e && e.message || e) }; }
        setTimeout(() => this.deliver({ type: 'ltc', ...(st || {}) }), 0);
        break;
      }
      default:
        break;
    }
  }

  /** Cridat des de Java: [[port, ip, portRemot, ts, base64], ...] */
  packets(list) {
    for (const [port, ip, rport, ts, b64] of list || []) {
      const from = `${ip}:${rport}`;
      let u8;
      try { u8 = b64ToBytes(b64); } catch { continue; }
      let messages;
      try {
        messages = decodePacket(u8);
      } catch {
        this.deliver({ type: 'raw', port, from, proto: 'udp', ts, text: utf8.decode(u8).replace(/\0+$/, '').slice(0, 500) });
        continue;
      }
      for (const msg of messages) {
        const payload = { type: 'osc', port, from, ip, proto: 'udp', ts, address: msg.address, args: msg.args };
        if (msg.timetag) payload.timetag = msg.timetag;
        this.deliver(payload);
      }
    }
  }

  /** Prova: el mòbil s'envia 2 segons de timecode Art-Net a si mateix (10:00:00:00, 25 fps) */
  artnetSelftest(port) {
    let n = 0;
    let err = '';
    const timer = setInterval(() => {
      const fr = 10 * 3600 * 25 + n;
      const pkt = artTimeCode(Math.floor(fr / 90000) % 24, Math.floor(fr / 1500) % 60, Math.floor(fr / 25) % 60, fr % 25, 1);
      try { err = native.sendUdp('127.0.0.1', port, bytesToB64(pkt)) || err; } catch (e) { err = String(e && e.message || e); }
      if (++n >= 50) {
        clearInterval(timer);
        this.deliver({ type: 'selftest', kind: 'artnet', port, ok: !err, error: err || null });
      }
    }, 40);
  }

  /** Cridat des de Java: timecode rebut, [{ src, ts, ip, h, m, s, f, rate, stream, ch, df, nominal }] */
  tc(list) {
    for (const t of list || []) this.deliver({ type: 'tc', ...t });
  }

  /** Cridat des de Java: estat de l'entrada LTC (nivells, dispositiu, errors) */
  ltcState(st) {
    this.deliver({ type: 'ltc', ...(st || {}) });
  }

  /* ---- Mando remoto (mateix protocol que el pont) ---- */
  hubUrls(ips) {
    if (!this.rh || !this.rh.running) return [];
    return (ips || []).map((a) => `http://${a.address || a}:${this.rh.port}/remoto`);
  }

  hubSend(id, obj) {
    try { native.hubSend(id, JSON.stringify(obj)); } catch { /* el mòbil ja no hi és */ }
  }

  hubPublic() {
    return { id: 0, ...(this.rh.info || {}) };
  }

  hubPeers() {
    const peers = [...this.rh.remotes.values()].filter((r) => r.code && r.code === this.rh.code).map((r) => ({ id: r.id, name: r.name }));
    this.deliver({ type: 'remote-peers', peers });
  }

  hubState(r) {
    this.hubSend(r.id, { type: 'remote-state', sessions: this.rh.code && r.code === this.rh.code ? [this.hubPublic()] : [] });
  }

  /** L'app obre, actualitza o tanca la sessió: {type:'session', on, code, info} */
  hubSession(m) {
    const h = this.rh;
    const code = String(m.code || '').replace(/\D/g, '').slice(0, 8);
    const on = Boolean(m.on) && code.length >= 4;
    const before = h.code;
    if (on && !h.running) {
      let st = null;
      try { st = JSON.parse(native.hubStart(8080)); } catch (e) { st = { ok: false, error: String(e && e.message || e) }; }
      h.running = Boolean(st && st.ok);
      h.port = h.running ? st.port : 0;
      h.error = h.running ? null : (st && st.error) || 'error';
    }
    h.code = on && h.running ? code : null;
    h.info = on ? cleanSessionInfo(m.info) : null;
    for (const r of h.remotes.values()) if (r.code && (r.code === before || r.code === h.code)) this.hubState(r);
    if (h.code) this.hubPeers();
    if (!on && h.running) {
      try { native.hubStop(); } catch { /* res */ }
      h.running = false;
      h.remotes.clear();
    }
    const ips = this.info().ips;
    this.deliver({ type: 'session-status', ok: Boolean(h.code), urls: this.hubUrls(ips), error: on && !h.running ? h.error : null });
  }

  /** Cridat des de Java: [{ev:'open'|'msg'|'close', id, ip?, text?}] */
  hub(list) {
    const h = this.rh;
    for (const e of list || []) {
      if (e.ev === 'open') { h.remotes.set(e.id, { id: e.id, ip: e.ip || '', name: '', code: null }); continue; }
      const r = h.remotes.get(e.id);
      if (e.ev === 'close') {
        if (r) { h.remotes.delete(e.id); if (r.code && r.code === h.code) this.hubPeers(); }
        continue;
      }
      if (e.ev !== 'msg' || !r) continue;
      let m;
      try { m = JSON.parse(e.text); } catch { continue; }
      if (m.type === 'remote-join') {
        const code = String(m.code || '').replace(/\D/g, '').slice(0, 8);
        if (!h.code || code !== h.code) {
          setTimeout(() => this.hubSend(r.id, { type: 'remote-joined', ok: false, reason: 'code' }), 400);
          continue;
        }
        r.code = code;
        r.name = String(m.name || '').trim().slice(0, 40) || `#${r.id}`;
        this.hubSend(r.id, { type: 'remote-joined', ok: true, sessions: [this.hubPublic()] });
        this.hubPeers();
      } else if (m.type === 'remote-send') {
        const uid = String(m.uid || '').slice(0, 40);
        if (!h.code || r.code !== h.code) { this.hubSend(r.id, { type: 'remote-ack', uid, ok: false, reason: 'nosession' }); continue; }
        this.deliver({
          type: 'remote-in', from: r.id, by: r.name, uid, kind: ['note', 'order', 'marker'].includes(m.kind) ? m.kind : 'note',
          text: String(m.text || '').trim().slice(0, 500), tags: (Array.isArray(m.tags) ? m.tags : []).slice(0, 12).map((x) => String(x).slice(0, 40)),
          ago: Math.min(120000, Math.max(0, Number(m.ago) || 0)),
        });
      } else if (m.type === 'ping') {
        this.hubSend(r.id, { type: 'pong', id: m.id });
      }
    }
  }

  /** Cridat des de Java si un port canvia d'estat */
  portStatus(list) {
    this.ports = list || [];
    this.deliver({ type: 'ports', listening: this.ports });
  }

  close() {
    if (this.readyState === 3) return;
    try { native.listen('[]'); } catch { /* res */ }
    try { native.artnet(JSON.stringify({ on: false })); } catch { /* res */ }
    try { native.ltcStop(); } catch { /* res */ }
    if (this.rh.running) { try { native.hubStop(); } catch { /* res */ } this.rh.running = false; }
    clearInterval(this.ipTimer);
    this.readyState = 3;
    if (window.__lpNative === this) window.__lpNative = null;
    setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 0);
  }
}

/* ------------------------------ Desar fitxers ------------------------------ */
/**
 * Desa un Blob per trossos (l'APK no admet <a download>). Destinacions: 'downloads' (Baixades/LarrysPiVideoOSC),
 * 'folder' (la carpeta triada, també memòries USB) i 'share' (obre «Comparteix» d'Android en acabar).
 */
export async function nativeSave(blob, name, { target = 'downloads', onProgress, signal } = {}) {
  const mime = blob.type || 'application/octet-stream';
  const id = target === 'downloads' || typeof native.saveStartTo !== 'function'
    ? native.saveStart(String(name), mime)
    : native.saveStartTo(String(name), mime, target);
  if (!id) {
    const err = new Error(target === 'folder' ? 'nofolder' : 'no es pot crear el fitxer');
    err.code = target === 'folder' ? 'nofolder' : 'denied';
    throw err;
  }
  const CHUNK = 1024 * 1024;
  try {
    for (let off = 0; off < blob.size; off += CHUNK) {
      if (signal && signal.aborted) { const e = new Error('cancel'); e.code = 'cancel'; throw e; }
      const part = new Uint8Array(await blob.slice(off, off + CHUNK).arrayBuffer());
      if (!native.saveChunk(id, bytesToB64(part))) { const e = new Error('error en escriure'); e.code = 'space'; throw e; }
      if (onProgress) onProgress(Math.min(blob.size, off + CHUNK));
    }
  } catch (err) {
    try { native.saveAbort(id); } catch { /* res */ }
    throw err;
  }
  return native.saveEnd(id) || name;
}
