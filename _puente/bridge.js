#!/usr/bin/env node
'use strict';
/**
 * LarrysPi OSC Bridge
 * Recibe OSC (UDP y TCP) de grandMA3, QLab u otros equipos y timecode Art-Net (ArtTimeCode, puerto 6454)
 * y lo reenvía por WebSocket a la app web LarrysPiVideoOSC. También sirve la propia app en la red local.
 *
 * Sin dependencias: basta con Node.js 18 o superior →  node bridge.js
 * También se distribuye como ejecutable de Windows, macOS y Linux (tools/build-exe.js), con la app dentro.
 */
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');
const { performance } = require('perf_hooks');
const { attachWebSocket } = require('./lib/ws');
const { decodePacket, encodeMessage } = require('./lib/osc');
const { ensureCertificates } = require('./lib/cert');

const VERSION = '1.12.2';

/* ------------------------------ Ejecutable (Node SEA) ------------------------------ */
// Dentro del ejecutable, Node, el puente y la app web viajan en un solo archivo (assets «app/…»).
let sea = null;
try {
  const mod = require('node:sea');
  if (mod && mod.isSea()) sea = mod;
} catch { /* Node sin soporte de ejecutables: se usa como siempre */ }
const IS_EXE = Boolean(sea);
const BASE_DIR = IS_EXE ? path.dirname(process.execPath) : __dirname;
const EXE_NAME = IS_EXE ? path.basename(process.execPath) : 'node bridge.js';
const EMBEDDED = 'embedded:app';

function hasEmbeddedApp() {
  if (!sea) return false;
  try { sea.getAsset('app/index.html'); return true; } catch { return false; }
}

/** Carpeta de certificados por defecto. Con Node, junto a bridge.js; en el ejecutable, en la carpeta del usuario
 *  (o junto al ejecutable si allí hay una carpeta certs de un puente anterior). */
function defaultCertDir() {
  if (!IS_EXE) return path.join(__dirname, 'certs');
  const beside = path.join(BASE_DIR, 'certs');
  if (fs.existsSync(path.join(beside, 'larryspi-ca.crt'))) return beside;
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'LarrysPi-Puente', 'certs');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'LarrysPi-Puente', 'certs');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'larryspi-puente', 'certs');
}

/** Carpeta donde se guardan los vídeos que envía la app (Vídeos o Películas del usuario) */
function defaultSaveDir() {
  return path.join(os.homedir(), process.platform === 'darwin' ? 'Movies' : 'Videos', 'LarrysPiVideoOSC');
}

/** En el ejecutable abierto con doble clic, la ventana espera antes de cerrarse para que se pueda leer el error. */
function pauseIfInteractive() {
  if (!IS_EXE || !process.stdin.isTTY) return Promise.resolve();
  process.stdout.write('\n  Pulsa Intro para cerrar…');
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('data', resolve);
  });
}

/* ------------------------------ Opciones ------------------------------ */
function parseArgs(argv) {
  const opts = {
    httpPort: Number(process.env.HTTP_PORT || 8080),
    httpsPort: Number(process.env.HTTPS_PORT || 8443),
    osc: (process.env.OSC_PORTS || '').split(',').map(Number).filter(Boolean),
    bind: process.env.OSC_BIND || '0.0.0.0',
    app: process.env.APP_DIR || null,
    certDir: process.env.CERT_DIR || defaultCertDir(),
    saveDir: process.env.SAVE_DIR || defaultSaveDir(),
    save: process.env.SAVE !== '0',
    tcp: true,
    verbose: false,
    quiet: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--http-port': opts.httpPort = Number(next()); break;
      case '--https-port': opts.httpsPort = Number(next()); break;
      case '--osc': opts.osc = String(next()).split(',').map(Number).filter(Boolean); break;
      case '--bind': opts.bind = next(); break;
      case '--app': opts.app = path.resolve(next()); break;
      case '--cert-dir': opts.certDir = path.resolve(next()); break;
      case '--save-dir': opts.saveDir = path.resolve(next()); break;
      case '--no-save': opts.save = false; break;
      case '--no-tcp': opts.tcp = false; break;
      case '-v': case '--verbose': opts.verbose = true; break;
      case '-q': case '--quiet': opts.quiet = true; break;
      case '-V': case '--version': console.log(VERSION); process.exit(0); break;
      case '-h': case '--help':
        console.log(`LarrysPi OSC Bridge ${VERSION}

Uso: ${EXE_NAME} [opciones]

  --osc 8000,8001     Puertos OSC abiertos siempre (además de los que pida la app)
  --bind 0.0.0.0      IP local donde escuchar OSC (0.0.0.0 = todas las interfaces)
  --http-port 8080    Puerto HTTP / ws://  (0 = desactivado)
  --https-port 8443   Puerto HTTPS / wss:// (0 = desactivado)
  --app <carpeta>     Carpeta de la app web a servir (${IS_EXE ? 'por defecto, la que lleva dentro el ejecutable' : 'por defecto ../app o ./public'})
  --cert-dir <dir>    Carpeta de certificados (por defecto ${defaultCertDir()})
  --save-dir <dir>    Carpeta donde se guardan los vídeos que envía la app (por defecto ${defaultSaveDir()})
  --no-save           No aceptar vídeos de la app
  --no-tcp            No abrir OSC por TCP (solo UDP)
  -v, --verbose       Mostrar cada mensaje OSC recibido
  -q, --quiet         Mostrar solo errores
  -V, --version       Mostrar la versión${IS_EXE ? `

  ${EXE_NAME} --send-test --demo     Envía OSC de prueba (MA3 al 8000, QLab al 8001)
  ${EXE_NAME} --send-test --help     Más opciones de prueba (como send-test.js)` : ''}`);
        process.exit(0);
        break;
      default:
        console.warn(`Opción desconocida: ${a} (usa --help)`);
    }
  }
  if (!opts.app) {
    if (IS_EXE) {
      // El ejecutable sirve siempre la app que lleva dentro (con --app se puede servir otra carpeta)
      opts.app = hasEmbeddedApp() ? EMBEDDED : null;
    } else {
      const candidates = [path.join(__dirname, 'public'), path.join(__dirname, '..', 'app')];
      opts.app = candidates.find((p) => fs.existsSync(path.join(p, 'index.html'))) || null;
    }
  }
  return opts;
}

const opts = parseArgs(process.argv);
const log = (...a) => { if (!opts.quiet) console.log(...a); };
const now = () => performance.timeOrigin + performance.now();

/* ------------------------------ Red ------------------------------ */
function localAddresses() {
  const out = [];
  let ifaces = {};
  // En alguns Android (Termux) el sistema no deixa llegir les interfícies: el pont continua igualment
  try { ifaces = os.networkInterfaces(); } catch { ifaces = { lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] }; }
  for (const [iface, list] of Object.entries(ifaces)) {
    for (const a of list || []) {
      if (a.family === 'IPv4' || a.family === 4) out.push({ iface, address: a.address, internal: a.internal });
    }
  }
  return out;
}

/* ------------------------------ Clientes WebSocket ------------------------------ */
const clients = new Set(); // { conn, ports:Set<number>, id, artnet:number|null, session, remote }
let clientSeq = 0;

function broadcast(obj, filterPort = null) {
  const text = JSON.stringify(obj);
  for (const c of clients) {
    if (filterPort !== null && !c.ports.has(filterPort) && !opts.osc.includes(filterPort)) continue;
    c.conn.send(text, true);
  }
}

/* ------------------------------ Escuchas OSC ------------------------------ */
const listeners = new Map(); // port → { udp, tcp, udpOk, tcpOk, error }
const reservedTcp = new Set([opts.httpPort, opts.httpsPort].filter(Boolean));
let oscCount = 0;

function handlePacket(buf, port, fromAddr, fromPort, proto) {
  const ts = now();
  let messages;
  try {
    messages = decodePacket(buf);
  } catch (err) {
    if (opts.verbose) console.warn(`[${port}] paquete no OSC de ${fromAddr}: ${err.message}`);
    broadcast({ type: 'raw', port, from: `${fromAddr}:${fromPort}`, proto, ts, text: buf.toString('utf8').replace(/\0+$/, '').slice(0, 500) }, port);
    return;
  }
  for (const m of messages) {
    oscCount++;
    const payload = { type: 'osc', port, from: `${fromAddr}:${fromPort}`, ip: fromAddr, proto, ts, address: m.address, args: m.args };
    if (m.timetag) payload.timetag = m.timetag;
    if (opts.verbose) {
      const args = m.args.map((a) => (typeof a.v === 'string' ? JSON.stringify(a.v) : JSON.stringify(a.v))).join(' ');
      console.log(`[${port}/${proto}] ${fromAddr}  ${m.address} ${args}`);
    }
    broadcast(payload, port);
  }
}

function openPort(port) {
  const existing = listeners.get(port);
  if (existing && !existing.error) return existing;
  if (existing) closePort(port); // reintento tras un error (p. ej. el puerto ya está libre)
  const entry = { port, udp: null, tcp: null, udpOk: false, tcpOk: false, error: null, code: null, sockets: new Set() };
  listeners.set(port, entry);

  const udp = dgram.createSocket({ type: 'udp4' });
  udp.on('message', (msg, rinfo) => handlePacket(msg, port, rinfo.address, rinfo.port, 'udp'));
  udp.on('error', (err) => {
    entry.udpOk = false;
    entry.code = err.code || null;
    entry.error = err.code === 'EADDRINUSE' ? `Puerto UDP ${port} ocupado por otra aplicación` : err.message;
    console.error(`✖ OSC UDP ${port}: ${entry.error}`);
    try { udp.close(); } catch { /* nada */ }
    notifyPorts();
  });
  udp.bind(port, opts.bind, () => {
    entry.udpOk = true;
    try { udp.setBroadcast(true); } catch { /* nada */ }
    log(`  ● OSC UDP escuchando en ${opts.bind}:${port}`);
    notifyPorts();
  });
  entry.udp = udp;

  if (opts.tcp && !reservedTcp.has(port)) {
    const { createTcpReader } = require('./lib/osc');
    const tcp = net.createServer((sock) => {
      entry.sockets.add(sock);
      const addr = String(sock.remoteAddress || '').replace(/^::ffff:/, '');
      const feed = createTcpReader((pkt) => handlePacket(pkt, port, addr, sock.remotePort, 'tcp'));
      sock.on('data', feed);
      sock.on('error', () => {});
      sock.on('close', () => entry.sockets.delete(sock));
    });
    tcp.on('error', (err) => {
      entry.tcpOk = false;
      if (opts.verbose) console.warn(`  (OSC TCP ${port} no disponible: ${err.code || err.message})`);
      notifyPorts();
    });
    tcp.listen(port, opts.bind, () => { entry.tcpOk = true; notifyPorts(); });
    entry.tcp = tcp;
  }
  return entry;
}

function closePort(port) {
  const entry = listeners.get(port);
  if (!entry) return;
  try { entry.udp && entry.udp.close(); } catch { /* nada */ }
  try { entry.tcp && entry.tcp.close(); } catch { /* nada */ }
  for (const s of entry.sockets) s.destroy();
  listeners.delete(port);
  log(`  ○ OSC ${port} cerrado`);
}

function wantedPorts() {
  const set = new Set(opts.osc);
  for (const c of clients) for (const p of c.ports) set.add(p);
  return set;
}

function syncPorts() {
  const wanted = wantedPorts();
  for (const p of wanted) openPort(p);
  for (const p of [...listeners.keys()]) if (!wanted.has(p)) closePort(p);
  notifyPorts();
}

function portsStatus() {
  return [...listeners.values()].map((e) => ({ port: e.port, udp: e.udpOk, tcp: e.tcpOk, error: e.error, code: e.code, bind: opts.bind }));
}

let notifyTimer = null;
function notifyPorts() {
  clearTimeout(notifyTimer);
  notifyTimer = setTimeout(() => broadcast({ type: 'ports', listening: portsStatus() }), 30);
}

/* ------------------------------ Timecode Art-Net ------------------------------ */
// ArtTimeCode (Art-Net 4): «Art-Net\0», OpCode 0x9700 (little-endian), versió, filler, StreamId,
// Frames, Seconds, Minutes, Hours, Type (0 Film 24, 1 EBU 25, 2 DF 29,97, 3 SMPTE 30)
const artnet = { port: null, sock: null, ok: false, error: null, code: null };
let tcCount = 0;

function parseArtTimeCode(buf) {
  if (buf.length < 19 || buf.toString('latin1', 0, 8) !== 'Art-Net\0') return null;
  if (buf.readUInt16LE(8) !== 0x9700) return null;
  const tc = { stream: buf[13], f: buf[14], s: buf[15], m: buf[16], h: buf[17], rate: buf[18] & 3 };
  if (tc.f > 29 || tc.s > 59 || tc.m > 59 || tc.h > 23) return null;
  return tc;
}

function artTimeCodePacket(h, m, s, f, type, stream = 0) {
  const b = Buffer.alloc(19);
  b.write('Art-Net\0', 0, 'latin1');
  b.writeUInt16LE(0x9700, 8);
  b[10] = 0; b[11] = 14; b[12] = 0; b[13] = stream;
  b[14] = f; b[15] = s; b[16] = m; b[17] = h; b[18] = type;
  return b;
}

function wantedArtnetPort() {
  for (const c of clients) if (c.artnet) return c.artnet;
  return null;
}

function artnetStatus() {
  return { type: 'artnet', listening: artnet.ok, port: artnet.port, error: artnet.error, code: artnet.code };
}

function notifyArtnet() {
  const text = JSON.stringify(artnetStatus());
  for (const c of clients) if (c.artnet) c.conn.send(text, true);
}

function syncArtnet() {
  const want = wantedArtnetPort();
  if (want === artnet.port && (artnet.ok || artnet.error)) { notifyArtnet(); return; }
  if (artnet.sock) { try { artnet.sock.close(); } catch { /* nada */ } log(`  ○ Art-Net ${artnet.port} cerrado`); }
  Object.assign(artnet, { port: want, sock: null, ok: false, error: null, code: null });
  if (!want) return;
  // reuseAddr: otros programas de Art-Net del mismo ordenador pueden seguir recibiendo los broadcast
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  artnet.sock = sock;
  sock.on('message', (msg, rinfo) => {
    const tc = parseArtTimeCode(msg);
    if (!tc) return;
    tcCount++;
    const payload = JSON.stringify({ type: 'tc', src: 'artnet', ts: now(), ip: rinfo.address, from: `${rinfo.address}:${rinfo.port}`, ...tc });
    if (opts.verbose) console.log(`[Art-Net TC] ${rinfo.address}  ${[tc.h, tc.m, tc.s, tc.f].map((x) => String(x).padStart(2, '0')).join(':')}  tipo ${tc.rate}`);
    for (const c of clients) if (c.artnet) c.conn.send(payload, true);
  });
  sock.on('error', (err) => {
    artnet.ok = false;
    artnet.code = err.code || null;
    artnet.error = err.code === 'EADDRINUSE' ? `Puerto UDP ${want} ocupado por otra aplicación` : err.message;
    console.error(`✖ Art-Net ${want}: ${artnet.error}`);
    try { sock.close(); } catch { /* nada */ }
    if (artnet.sock === sock) artnet.sock = null;
    notifyArtnet();
  });
  sock.bind(want, opts.bind, () => {
    artnet.ok = true;
    try { sock.setBroadcast(true); } catch { /* nada */ }
    log(`  ● Art-Net (timecode) escuchando en ${opts.bind}:${want}`);
    notifyArtnet();
  });
}

/* ------------------------------ Info ------------------------------ */
function info() {
  return {
    type: 'info',
    name: 'LarrysPi OSC Bridge',
    version: VERSION,
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.arch()}`,
    ips: localAddresses().filter((a) => !a.internal),
    httpPort: opts.httpPort || null,
    httpsPort: (httpsServer && opts.httpsPort) || null,
    wsPath: '/osc',
    bind: opts.bind,
    staticPorts: opts.osc,
    listening: portsStatus(),
    artnet: artnetStatus(),
    servesApp: Boolean(opts.app),
    remote: { path: '/remoto', urls: remoteUrls() },
    runtime: IS_EXE ? 'exe' : 'node',
    save: opts.save ? { dir: opts.saveDir } : null,
    time: now(),
  };
}

/** La información con el permiso para guardar archivos: solo para las apps conectadas por WebSocket */
function helloInfo() {
  return { ...info(), saveToken: opts.save ? SAVE_TOKEN : null };
}

/* ------------------------------ Mando remoto ------------------------------ */
// Una app que graba abre una sesión con un código; los móviles del mando remoto (/remoto) se unen con
// ese código y le mandan notas, órdenes y marcas. El puente solo reparte: quien graba decide y confirma.

/** Enlaces del mando remoto en esta red (http si se puede: así el móvil no ve el aviso del certificado) */
function remoteUrls() {
  const port = opts.httpPort || (httpsServer && opts.httpsPort) || null;
  if (!port || !opts.app) return [];
  const scheme = opts.httpPort ? 'http' : 'https';
  return localAddresses().filter((a) => !a.internal).map((a) => `${scheme}://${a.address}:${port}/remoto`);
}

const cleanCode = (v) => String(v || '').replace(/\D/g, '').slice(0, 8);
const short = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

function cleanInfo(info) {
  const i = info && typeof info === 'object' ? info : {};
  const tags = (Array.isArray(i.tags) ? i.tags : []).slice(0, 12).map((g) => ({
    id: short(g && g.id, 40), name: short(g && g.name, 40), color: /^#[0-9a-f]{6}$/i.test(String(g && g.color)) ? g.color : '#888888',
  })).filter((g) => g.id);
  return {
    name: short(i.name, 80), device: short(i.device, 60), recording: Boolean(i.recording), paused: Boolean(i.paused),
    elapsed: Number.isFinite(Number(i.elapsed)) ? Math.max(0, Number(i.elapsed)) : 0, tags,
  };
}

const recordersOf = (code) => [...clients].filter((c) => c.session && c.session.code === code);
const remotesOf = (code) => [...clients].filter((c) => c.remote && c.remote.code === code);
const sessionPublic = (c) => ({ id: c.id, ...c.session.info });

function sendPeers(code) {
  const peers = remotesOf(code).map((r) => ({ id: r.id, name: r.remote.name }));
  for (const rec of recordersOf(code)) rec.conn.sendJSON({ type: 'remote-peers', peers });
}

function sendSessionTo(remote) {
  remote.conn.sendJSON({ type: 'remote-state', sessions: recordersOf(remote.remote.code).map(sessionPublic) });
}

function onRemoteMessage(client, msg) {
  const { conn } = client;
  switch (msg.type) {
    case 'session': {
      const before = client.session && client.session.code;
      const code = cleanCode(msg.code);
      client.session = msg.on && code.length >= 4 ? { code, info: cleanInfo(msg.info) } : null;
      if (before && (!client.session || before !== code)) {
        for (const r of remotesOf(before)) sendSessionTo(r);
      }
      if (client.session) {
        for (const r of remotesOf(code)) sendSessionTo(r);
        sendPeers(code);
        if (!before) log(`→ Sesión de mando remoto abierta (#${client.id})`);
      }
      conn.sendJSON({ type: 'session-status', ok: Boolean(client.session), urls: remoteUrls() });
      return true;
    }
    case 'remote-join': {
      const code = cleanCode(msg.code);
      const name = short(msg.name, 40) || `#${client.id}`;
      const recs = code ? recordersOf(code) : [];
      if (!recs.length) {
        // Un poco de espera: probar códigos a ciegas no sale a cuenta
        setTimeout(() => conn.sendJSON({ type: 'remote-joined', ok: false, reason: 'code' }), 400);
        return true;
      }
      const prev = client.remote && client.remote.code;
      client.remote = { code, name };
      conn.sendJSON({ type: 'remote-joined', ok: true, sessions: recs.map(sessionPublic) });
      sendPeers(code);
      if (prev && prev !== code) sendPeers(prev);
      log(`→ Mando remoto «${name}» unido (#${client.id})`);
      return true;
    }
    case 'remote-send': {
      const uid = short(msg.uid, 40);
      const recs = client.remote ? recordersOf(client.remote.code) : [];
      if (!recs.length) { conn.sendJSON({ type: 'remote-ack', uid, ok: false, reason: 'nosession' }); return true; }
      const kind = ['note', 'order', 'marker'].includes(msg.kind) ? msg.kind : 'note';
      const out = {
        type: 'remote-in', from: client.id, by: client.remote.name, uid, kind,
        text: short(msg.text, 500), tags: (Array.isArray(msg.tags) ? msg.tags : []).slice(0, 12).map((x) => short(x, 40)),
        ago: Math.min(120000, Math.max(0, Number(msg.ago) || 0)),
      };
      for (const r of recs) r.conn.sendJSON(out);
      return true;
    }
    case 'remote-ack': {
      const to = [...clients].find((c) => c.id === Number(msg.to) && c.remote);
      if (to) to.conn.sendJSON({ type: 'remote-ack', uid: short(msg.uid, 40), ok: Boolean(msg.ok), reason: msg.reason ? short(msg.reason, 40) : null, t: Number.isFinite(msg.t) ? msg.t : null });
      return true;
    }
    default:
      return false;
  }
}

/* ------------------------------ Conexiones WebSocket ------------------------------ */
function onWsConnection(conn) {
  const client = { conn, ports: new Set(), id: ++clientSeq, artnet: null, session: null, remote: null };
  clients.add(client);
  log(`→ App conectada (#${client.id}) desde ${conn.remote}`);
  conn.sendJSON(helloInfo());

  conn.on('message', (text) => {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg && onRemoteMessage(client, msg)) return;
    switch (msg.type) {
      case 'hello':
        conn.sendJSON(helloInfo());
        break;
      case 'listen': {
        const ports = (Array.isArray(msg.ports) ? msg.ports : [])
          .map(Number).filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
        client.ports = new Set(ports);
        syncPorts();
        conn.sendJSON({ type: 'ports', listening: portsStatus() });
        break;
      }
      case 'ping':
        conn.sendJSON({ type: 'pong', id: msg.id, t0: msg.t0, ts: now() });
        break;
      case 'artnet': {
        const port = Number(msg.port) || 6454;
        client.artnet = msg.on && port > 0 && port < 65536 ? port : null;
        syncArtnet();
        conn.sendJSON(artnetStatus());
        break;
      }
      case 'selftest': {
        const port = Number(msg.port);
        if (!port) break;
        if (msg.kind === 'artnet') {
          // 2 segundos de timecode desde 10:00:00:00 a 25 fps, enviados a este mismo ordenador
          const s = dgram.createSocket('udp4');
          const target = opts.bind === '0.0.0.0' ? '127.0.0.1' : opts.bind;
          let n = 0;
          let error = null;
          const timer = setInterval(() => {
            const fr = 10 * 3600 * 25 + n;
            s.send(artTimeCodePacket(Math.floor(fr / 90000) % 24, Math.floor(fr / 1500) % 60, Math.floor(fr / 25) % 60, fr % 25, 1), port, target, (err) => { if (err) error = err.message; });
            if (++n >= 50) {
              clearInterval(timer);
              setTimeout(() => { s.close(); conn.sendJSON({ type: 'selftest', kind: 'artnet', port, ok: !error, error }); }, 50);
            }
          }, 40);
          break;
        }
        const pkt = encodeMessage(String(msg.address || '/larryspi/test'), Array.isArray(msg.args) ? msg.args : ['prueba', 1]);
        const s = dgram.createSocket('udp4');
        const target = opts.bind === '0.0.0.0' ? '127.0.0.1' : opts.bind;
        s.send(pkt, port, target, (err) => {
          conn.sendJSON({ type: 'selftest', port, ok: !err, error: err ? err.message : null });
          s.close();
        });
        break;
      }
      default:
        break;
    }
  });

  conn.on('close', () => {
    const remoteCode = client.remote && client.remote.code;
    const sessionCode = client.session && client.session.code;
    clients.delete(client);
    log(`← ${client.remote ? `Mando remoto «${client.remote.name}»` : 'App'} desconectado (#${client.id})`);
    if (remoteCode) sendPeers(remoteCode);
    if (sessionCode) for (const r of remotesOf(sessionCode)) sendSessionTo(r);
    syncPorts();
    syncArtnet();
  });
}

// Mantener vivas las conexiones (útil con móviles que ahorran batería)
setInterval(() => {
  const limit = Date.now() - 45000;
  for (const c of clients) {
    if (c.conn.lastSeen < limit) c.conn.close(1001, 'Sin respuesta');
    else c.conn.ping();
  }
}, 15000).unref();

/* ------------------------------ Servidor de la app ------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
};

let caCertPem = null;

const CERT_OK_TEXT = {
  ca: { lang: 'ca', title: 'Certificat acceptat', h1: 'Certificat del pont acceptat', p: 'Ja pots tornar a LarrysPiVideoOSC i prémer <b>Connecta</b>. Pots tancar aquesta pestanya.', close: 'Tanca' },
  es: { lang: 'es', title: 'Certificado aceptado', h1: 'Certificado del puente aceptado', p: 'Ya puedes volver a LarrysPiVideoOSC y pulsar <b>Conectar</b>. Puedes cerrar esta pestaña.', close: 'Cerrar' },
};

function certOkPage(lang) {
  const x = CERT_OK_TEXT[lang] || CERT_OK_TEXT.ca;
  return `<!doctype html><html lang="${x.lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${x.title}</title>
<body style="font-family:system-ui,sans-serif;background:#0A0A0A;color:#F2F2F2;display:grid;place-items:center;min-height:100vh;margin:0">
<div style="max-width:420px;padding:28px 24px;text-align:center;background:#191919;border:1px solid #292929;border-radius:16px;margin:16px">
<div style="height:6px;margin:-28px -24px 22px;border-radius:16px 16px 0 0;background:repeating-linear-gradient(-45deg,#FFC400 0 12px,#111 12px 24px)"></div>
<div style="font-size:44px;color:#FFC400">✓</div><h1 style="font-size:20px;text-transform:uppercase;letter-spacing:.04em">${x.h1}</h1>
<p style="color:#9A9A9A">${x.p}</p>
<p><button onclick="window.close()" style="font:800 14px system-ui,sans-serif;text-transform:uppercase;letter-spacing:.06em;padding:12px 22px;border-radius:10px;border:0;background:linear-gradient(#FBCC37,#E4AD08);color:#111">${x.close}</button></p>
</div></body></html>`;
}

/* ------------------------------ Guardar archivos de la app ------------------------------ */
// La app envía los vídeos (y registros) por POST /__bridge/save?name=…  con el token que recibe por el
// WebSocket. Se guardan en opts.saveDir, sin sobrescribir nunca: «nombre (2).mp4» si ya existe.
const SAVE_TOKEN = crypto.randomBytes(18).toString('hex');
const SAVE_EXT = new Set(['.mp4', '.webm', '.mov', '.ogv', '.mkv', '.json', '.csv', '.srt', '.vtt', '.ass', '.txt']);
const SAVE_MAX = 64 * 1024 ** 3;
let saveCount = 0;

function sameToken(a) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(SAVE_TOKEN);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Nombre de archivo seguro en Windows, macOS y Linux (sin carpetas ni caracteres reservados) */
function cleanSaveName(name) {
  let n = String(name || '').split(/[\\/]/).pop().normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 150);
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = `_${n}`;
  return n;
}

function uniquePath(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let p = path.join(dir, name);
  for (let i = 2; fs.existsSync(p); i++) p = path.join(dir, `${base} (${i})${ext}`);
  return p;
}

function handleSave(req, res, cors) {
  const reply = (code, obj) => {
    if (res.headersSent) return;
    res.writeHead(code, { ...cors, 'Content-Type': 'application/json; charset=utf-8', Connection: code === 200 ? 'keep-alive' : 'close' });
    res.end(JSON.stringify(obj));
  };
  const refuse = (code, error) => { reply(code, { ok: false, error }); req.resume(); };
  if (req.method !== 'POST') return refuse(405, 'method');
  if (!opts.save) return refuse(403, 'disabled');
  const q = new URL(req.url, 'http://x').searchParams;
  if (!sameToken(req.headers['x-larryspi-token'] || q.get('token'))) return refuse(403, 'token');
  const name = cleanSaveName(q.get('name'));
  if (!name) return refuse(400, 'name');
  if (!SAVE_EXT.has(path.extname(name).toLowerCase())) return refuse(415, 'type');
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > SAVE_MAX) return refuse(413, 'size');
  try { fs.mkdirSync(opts.saveDir, { recursive: true }); } catch (err) { return refuse(500, `dir: ${err.code || err.message}`); }

  const tmp = path.join(opts.saveDir, `.${name}.${crypto.randomBytes(4).toString('hex')}.part`);
  let size = 0;
  req.on('data', (c) => { size += c.length; if (size > SAVE_MAX) req.destroy(new Error('size')); });
  pipeline(req, fs.createWriteStream(tmp, { flags: 'wx' }), (err) => {
    const fail = (code, error) => { fs.rm(tmp, { force: true }, () => {}); reply(code, { ok: false, error }); };
    if (err) return fail(err.code === 'ENOSPC' ? 507 : 500, err.code === 'ENOSPC' ? 'space' : 'write');
    if (Number.isFinite(declared) && size !== declared) return fail(400, 'incomplete');
    const final = uniquePath(opts.saveDir, name);
    fs.rename(tmp, final, (err2) => {
      if (err2) return fail(500, 'write');
      saveCount++;
      log(`\n  ⤓ Guardado: ${final} (${(size / 1048576).toFixed(1)} MB)`);
      reply(200, { ok: true, name: path.basename(final), dir: opts.saveDir, size });
    });
  });
}

/** Archivo de la app que lleva dentro el ejecutable (assets «app/…»), o null */
const embeddedCache = new Map();
function embeddedFile(pathname) {
  let rel = path.posix.normalize(pathname).replace(/^\/+/, '');
  if (rel.startsWith('..')) return null;
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  const key = `app/${rel}`;
  let data = embeddedCache.get(key);
  if (!data) {
    try { data = Buffer.from(sea.getAsset(key)); } catch { return null; }
    embeddedCache.set(key, data);
  }
  return { data, ext: path.posix.extname(key).toLowerCase() };
}

function serve(req, res) {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Private-Network': 'true', 'Cache-Control': 'no-store' };

  if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, 'Access-Control-Allow-Headers': '*' }).end(); return; }
  if (pathname === '/__bridge/info') {
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(info()));
    return;
  }
  if (pathname === '/__bridge/cert-ok') {
    let lang = 'ca';
    try { lang = new URL(req.url, 'http://x').searchParams.get('lang') || 'ca'; } catch { /* per defecte */ }
    res.writeHead(200, { ...cors, 'Content-Type': 'text/html; charset=utf-8' }).end(certOkPage(lang));
    return;
  }
  if (pathname === '/__bridge/save') {
    handleSave(req, res, cors);
    return;
  }
  if (pathname === '/ca.crt' && caCertPem) {
    res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="larryspi-ca.crt"' }).end(caCertPem);
    return;
  }
  if (pathname === '/remoto' || pathname === '/remote' || pathname === '/remoto/') pathname = '/remote.html';
  if (!opts.app) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      .end('LarrysPi OSC Bridge funcionando. No se ha encontrado la carpeta de la app (usa --app).');
    return;
  }
  if (opts.app === EMBEDDED) {
    const found = embeddedFile(pathname);
    if (!found) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('No encontrado'); return; }
    res.writeHead(200, { 'Content-Type': MIME[found.ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Served-By': 'LarrysPi-OSC-Bridge' });
    res.end(found.data);
    return;
  }
  let file = path.normalize(path.join(opts.app, pathname));
  if (!file.startsWith(path.normalize(opts.app))) { res.writeHead(403).end(); return; }
  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) file = path.join(file, 'index.html');
    fs.readFile(file, (err2, data) => {
      if (err2) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('No encontrado'); return; }
      const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Served-By': 'LarrysPi-OSC-Bridge' });
      res.end(data);
    });
  });
}

/* ------------------------------ Arranque ------------------------------ */
let httpServer = null;
let httpsServer = null;

function listen(server, port, label) {
  return new Promise((resolve) => {
    server.once('error', (err) => {
      console.error(`✖ ${label} ${port}: ${err.code === 'EADDRINUSE' ? 'puerto ocupado (¿otro puente abierto?)' : err.message}`);
      resolve(false);
    });
    server.listen(port, '0.0.0.0', () => resolve(true));
  });
}

async function main() {
  const addrs = localAddresses();
  const lan = addrs.filter((a) => !a.internal);
  log(`\n  LarrysPi OSC Bridge ${VERSION}  ·  ${os.hostname()}  ·  ${IS_EXE ? `ejecutable (Node ${process.version})` : `Node ${process.version}`}\n`);

  if (opts.httpPort) {
    httpServer = http.createServer(serve);
    httpServer.requestTimeout = 0; // vídeos grandes: sin límite de 5 minutos por petición
    attachWebSocket(httpServer, ['/osc', '/remote'], onWsConnection);
    if (!(await listen(httpServer, opts.httpPort, 'HTTP'))) httpServer = null;
  }
  if (opts.httpsPort) {
    try {
      const host = os.hostname();
      const certs = ensureCertificates(opts.certDir, {
        ips: ['127.0.0.1', ...addrs.map((a) => a.address)],
        dns: ['localhost', host, host.endsWith('.local') ? host : `${host}.local`],
      });
      caCertPem = certs.caCertPem;
      httpsServer = https.createServer({ key: certs.key, cert: certs.cert }, serve);
      httpsServer.requestTimeout = 0;
      attachWebSocket(httpsServer, ['/osc', '/remote'], onWsConnection);
      if (!(await listen(httpsServer, opts.httpsPort, 'HTTPS'))) httpsServer = null;
      if (certs.regenerated) log('  (certificado HTTPS generado para las IP actuales)');
    } catch (err) {
      console.error('✖ No se pudo preparar HTTPS:', err.message);
      httpsServer = null;
    }
  }

  if ((opts.httpPort || opts.httpsPort) && !httpServer && !httpsServer) {
    console.error('\n✖ No se ha podido abrir ningún puerto web. Puede que ya haya otro puente abierto en este equipo.');
    await pauseIfInteractive();
    process.exit(1);
  }

  syncPorts();

  const ip = (lan[0] && lan[0].address) || '127.0.0.1';
  const line = (k, v) => log(`  ${k.padEnd(26)} ${v}`);
  log('');
  if (httpServer) line('App en este ordenador:', `http://localhost:${opts.httpPort}`);
  if (httpsServer) line('App en móvil / tablet:', `https://${ip}:${opts.httpsPort}   (acepta el aviso del certificado)`);
  if (httpServer) line('WebSocket (ws):', `ws://${ip}:${opts.httpPort}/osc`);
  if (httpsServer) line('WebSocket seguro (wss):', `wss://${ip}:${opts.httpsPort}/osc`);
  if (httpServer && httpsServer) line('Certificado CA (opcional):', `http://${ip}:${opts.httpPort}/ca.crt`);
  if (IS_EXE && httpsServer) line('Carpeta de certificados:', opts.certDir);
  if (opts.save && (httpServer || httpsServer)) line('Vídeos enviados por la app:', opts.saveDir);
  log('');
  log('  IP de este equipo (destino para MA3 / QLab):');
  for (const a of lan) log(`     ${a.address.padEnd(16)} (${a.iface})`);
  if (!lan.length) log('     (sin red: conecta el equipo a la red del show)');
  log(`\n  Puertos OSC: los abre la app al conectar${opts.osc.length ? ` + fijos: ${opts.osc.join(', ')}` : ''}.`);
  log('  Timecode Art-Net: se abre el puerto 6454 cuando la app lo pide (pestaña Timecode).');
  log('  Pulsa Ctrl+C para salir.\n');

  if (!opts.verbose && !opts.quiet) {
    let last = 0;
    setInterval(() => {
      if (oscCount + tcCount !== last) {
        process.stdout.write(`\r  OSC recibidos: ${oscCount}   Timecode Art-Net: ${tcCount}   Apps conectadas: ${clients.size}    `);
        last = oscCount + tcCount;
      }
    }, 1000).unref();
  }
}

function shutdown() {
  log('\n  Cerrando puente…');
  for (const c of clients) c.conn.close(1001, 'Puente cerrado');
  for (const p of [...listeners.keys()]) closePort(p);
  if (artnet.sock) { try { artnet.sock.close(); } catch { /* nada */ } }
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown); // Windows: se cierra la ventana

if (IS_EXE) process.title = 'LarrysPi Puente';

main().catch(async (err) => {
  console.error(err);
  await pauseIfInteractive();
  process.exit(1);
});
