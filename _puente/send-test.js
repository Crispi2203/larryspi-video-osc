#!/usr/bin/env node
'use strict';
/**
 * Envía mensajes OSC de prueba (simula grandMA3 / QLab).
 *
 *   node send-test.js /gma3/cmd "Go+ Exec 201"                 → UDP a 127.0.0.1:8000
 *   node send-test.js --port 8001 /cue/12/start                 → otro puerto
 *   node send-test.js --host 192.168.1.50 --tcp /test 1 2.5 hola → por TCP (SLIP)
 *   node send-test.js --demo                                    → MA3 en 8000 y QLab en 8001 cada pocos segundos
 *   node send-test.js --artnet-tc                               → timecode Art-Net a 127.0.0.1:6454 (25 fps)
 *   node send-test.js --artnet-tc --host 192.168.1.255 --fps 30 --start 01:00:00:00   → en broadcast
 */
const dgram = require('dgram');
const net = require('net');
const { encodeMessage, slipEncode } = require('./lib/osc');

const args = process.argv.slice(2);
let host = '127.0.0.1';
let port = 8000;
let tcp = false;
let demo = false;
let artnetTc = false;
let fps = 25;
let start = '10:00:00:00';
let seconds = 0;
const rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--host') host = args[++i];
  else if (a === '--port') port = Number(args[++i]);
  else if (a === '--tcp') tcp = true;
  else if (a === '--demo') demo = true;
  else if (a === '--artnet-tc') artnetTc = true;
  else if (a === '--fps') fps = Number(args[++i]);
  else if (a === '--start') start = args[++i];
  else if (a === '--seconds') seconds = Number(args[++i]);
  else rest.push(a);
}

function parseArg(s) {
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d*\.\d+$/.test(s)) return { t: 'f', v: Number(s) };
  return s;
}

const udp = dgram.createSocket('udp4');

function send(p, address, values) {
  const pkt = encodeMessage(address, values);
  return new Promise((resolve) => {
    if (tcp) {
      const sock = net.connect(p, host, () => {
        sock.end(slipEncode(pkt), resolve);
      });
      sock.on('error', (e) => { console.error('TCP:', e.message); resolve(); });
    } else {
      udp.send(pkt, p, host, (err) => { if (err) console.error('UDP:', err.message); resolve(); });
    }
  });
}

async function runDemo() {
  console.log(`Demo: MA3 → ${host}:8000   QLab → ${host}:8001   (Ctrl+C para parar)`);
  let cue = 1;
  let qcue = 1;
  const ma3 = ['Go+ Exec 201', 'Go+ Exec 202', 'Goto Cue 5', 'Off Exec 203', 'Go+ Sequence 1'];
  setInterval(async () => {
    const cmd = cue % 3 === 0 ? ma3[cue % ma3.length] : `Go+ Sequence 1 Cue ${cue}`;
    await send(8000, '/gma3/cmd', [cmd]);
    console.log('MA3  /gma3/cmd', JSON.stringify(cmd));
    cue++;
  }, 3200);
  setInterval(async () => {
    await send(8001, `/cue/${qcue}/start`, []);
    console.log(`QLab /cue/${qcue}/start`);
    if (qcue % 2 === 0) await send(8001, '/qlab/fade', [`Música ${qcue}`, { t: 'f', v: 0.75 }]);
    qcue++;
  }, 4700);
}

/* Timecode Art-Net (ArtTimeCode). Tipo: 0 = 24, 1 = 25, 2 = 29,97 DF, 3 = 30 */
function runArtnetTc() {
  const type = fps === 24 ? 0 : fps === 25 ? 1 : fps === 29.97 ? 2 : 3;
  const nominal = fps === 29.97 ? 30 : fps;
  const target = port === 8000 ? 6454 : port;
  const [h0, m0, s0, f0] = String(start).split(/[:;.]/).map(Number);
  let total = ((h0 * 60 + m0) * 60 + s0) * nominal + f0;
  udp.bind(() => {
    udp.setBroadcast(true);
    console.log(`Timecode Art-Net → ${host}:${target}, ${fps} fps desde ${start}   (Ctrl+C para parar)`);
    const t0 = Date.now();
    let sent = 0;
    const tick = () => {
      const due = Math.floor(((Date.now() - t0) / 1000) * (fps === 29.97 ? 30000 / 1001 : fps));
      while (sent <= due) {
        let n = total + sent;
        if (fps === 29.97) { // drop frame: los minutos que no son múltiplo de 10 empiezan en ;02
          const d = Math.floor(n / 17982); const m = n % 17982;
          n += 18 * d + (m > 2 ? 2 * Math.floor((m - 2) / 1798) : 0);
        }
        const f = n % nominal, s = Math.floor(n / nominal) % 60, m = Math.floor(n / (nominal * 60)) % 60, h = Math.floor(n / (nominal * 3600)) % 24;
        const b = Buffer.alloc(19);
        b.write('Art-Net\0', 0, 'latin1'); b.writeUInt16LE(0x9700, 8); b[11] = 14;
        b[14] = f; b[15] = s; b[16] = m; b[17] = h; b[18] = type;
        udp.send(b, target, host);
        if (f === 0) process.stdout.write(`\r  ${[h, m, s, f].map((x) => String(x).padStart(2, '0')).join(':')}   `);
        sent++;
      }
      if (seconds && Date.now() - t0 >= seconds * 1000) { console.log(''); udp.close(); return; }
      setTimeout(tick, 5);
    };
    tick();
  });
}

(async () => {
  if (demo) return runDemo();
  if (artnetTc) return runArtnetTc();
  if (!rest.length || !rest[0].startsWith('/')) {
    console.log('Uso: node send-test.js [--host IP] [--port 8000] [--tcp] /direccion [args...]   |   --demo   |   --artnet-tc [--fps 25] [--start 10:00:00:00]');
    process.exit(1);
  }
  const [address, ...vals] = rest;
  await send(port, address, vals.map(parseArg));
  console.log(`Enviado ${tcp ? 'TCP' : 'UDP'} → ${host}:${port}  ${address} ${vals.join(' ')}`);
  udp.close();
})();
