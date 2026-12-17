#!/usr/bin/env node
'use strict';
/**
 * Prueba rápida del puente ya compilado: versión, app web por HTTP y HTTPS, WebSocket, OSC por UDP
 * de ida y vuelta y la orden --send-test. Sale con código 1 si algo falla.
 *
 *   node tools/smoke-test.js dist/LarrysPi-Puente            (ejecutable)
 *   node tools/smoke-test.js node dist/LarrysPi-Puente.cjs   (archivo único, con Node)
 */
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cmd = process.argv.slice(2);
if (!cmd.length) { console.error('Uso: node tools/smoke-test.js <ejecutable> [argumentos…]'); process.exit(2); }
const [bin, ...pre] = cmd;
const HTTP = 18680 + Math.floor(Math.random() * 200);
const HTTPS = HTTP + 400;
const OSC = HTTP + 800;
const EXPECTED = (fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8').match(/const VERSION = '([^']+)'/) || [])[1];

let failed = 0;
const ok = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? `  [${detail}]` : ''}`);
  if (!cond) failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function get(url) {
  const lib = url.startsWith('https') ? https : http;
  return new Promise((resolve) => {
    const req = lib.get(url, { rejectUnauthorized: false, timeout: 4000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] || '', body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (err) => resolve({ status: 0, type: '', body: String(err.message) }));
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

function post(url, headers, body) {
  return new Promise((resolve) => {
    const r = http.request(url, { method: 'POST', headers: { ...headers, 'Content-Length': body.length } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* text */ } resolve({ status: res.statusCode, json }); });
    });
    r.on('error', (e) => resolve({ status: 0, json: null, error: e.message }));
    r.end(body);
  });
}

async function waitFor(url, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const r = await get(url);
    if (r.status === 200) return r;
    await sleep(300);
  }
  return null;
}

function oscPacket(address, int) {
  const pad = (b) => Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]);
  const n = Buffer.alloc(4);
  n.writeInt32BE(int, 0);
  return Buffer.concat([pad(Buffer.from(address)), pad(Buffer.from(',i')), n]);
}

async function main() {
  const version = execFileSync(bin, [...pre, '--version'], { encoding: 'utf8', timeout: 30000 }).trim();
  ok('--version', version === EXPECTED, `${version} (esperada ${EXPECTED})`);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'puente-home-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(home, '.config') };
  delete env.CERT_DIR;
  const child = spawn(bin, [...pre, '--http-port', String(HTTP), '--https-port', String(HTTPS), '--osc', String(OSC)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  let ws;
  try {
    const info = await waitFor(`http://127.0.0.1:${HTTP}/__bridge/info`);
    ok('arranca y responde /__bridge/info', Boolean(info), info ? '' : out.slice(-400));
    if (!info) return;
    const j = JSON.parse(info.body);
    ok('información del puente', j.version === EXPECTED && j.servesApp === true && j.httpsPort === HTTPS, `${j.version} app=${j.servesApp} https=${j.httpsPort} ${j.runtime}`);

    const index = await get(`http://127.0.0.1:${HTTP}/`);
    ok('sirve la app (index.html)', index.status === 200 && index.type.startsWith('text/html') && index.body.includes('LarrysPi'), `${index.status} ${index.type}`);
    const js = await get(`http://127.0.0.1:${HTTP}/js/main.js`);
    ok('sirve js/main.js', js.status === 200 && js.type.startsWith('text/javascript') && js.body.length > 1000, `${js.status} ${js.type}`);
    const sw = await get(`http://127.0.0.1:${HTTP}/sw.js`);
    ok('sirve sw.js', sw.status === 200 && sw.body.includes('VERSION'), String(sw.status));
    const oauth = await get(`http://127.0.0.1:${HTTP}/oauth.html`);
    ok('sirve oauth.html (Dropbox)', oauth.status === 200 && oauth.body.includes('larryspi-oauth'), String(oauth.status));
    const missing = await get(`http://127.0.0.1:${HTTP}/no-existe.txt`);
    ok('404 si no existe', missing.status === 404, String(missing.status));
    const sneaky = await get(`http://127.0.0.1:${HTTP}/../../etc/passwd`);
    ok('no sale de la app', sneaky.status === 404 || sneaky.status === 403, String(sneaky.status));
    const secure = await get(`https://127.0.0.1:${HTTPS}/__bridge/info`);
    ok('HTTPS con certificado propio', secure.status === 200, `${secure.status} ${secure.status ? '' : secure.body}`);
    const ca = await get(`http://127.0.0.1:${HTTP}/ca.crt`);
    ok('certificado CA descargable', ca.status === 200 && ca.body.includes('BEGIN CERTIFICATE'), String(ca.status));

    // WebSocket + OSC (puerto fijo --osc): lo que llega por UDP sale por el WebSocket
    if (typeof WebSocket === 'function') {
      const got = [];
      ws = new WebSocket(`ws://127.0.0.1:${HTTP}/osc`);
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('WebSocket')); setTimeout(() => reject(new Error('WebSocket: sin respuesta')), 5000); });
      ws.onmessage = (ev) => { try { got.push(JSON.parse(String(ev.data))); } catch { /* nada */ } };
      await sleep(500);
      ok('WebSocket: saludo con la información', got.some((m) => m.type === 'info' && m.version === EXPECTED));
      const udp = dgram.createSocket('udp4');
      await new Promise((r) => udp.send(oscPacket('/larryspi/prueba', 42), OSC, '127.0.0.1', r));
      udp.close();
      await sleep(700);
      const osc = got.find((m) => m.type === 'osc' && m.address === '/larryspi/prueba');
      ok('OSC por UDP → WebSocket', Boolean(osc) && osc.args && osc.args[0] && osc.args[0].v === 42, JSON.stringify(osc || got.map((m) => m.type)));
      execFileSync(bin, [...pre, '--send-test', '--port', String(OSC), '/larryspi/send-test', 'hola'], { timeout: 30000, stdio: 'ignore' });
      await sleep(700);
      ok('--send-test envía OSC', got.some((m) => m.type === 'osc' && m.address === '/larryspi/send-test'));
      // Guardar un vídeo enviado por la app (1.7): token del WebSocket, carpeta de Vídeos del usuario
      const hello = got.find((m) => m.type === 'info' && m.saveToken && m.save);
      ok('WebSocket: token para guardar vídeos', Boolean(hello), hello ? hello.save.dir : JSON.stringify(got.find((m) => m.type === 'info') || {}).slice(0, 200));
      if (hello) {
        const body = Buffer.from('prueba de vídeo');
        const r = await post(`http://127.0.0.1:${HTTP}/__bridge/save?name=${encodeURIComponent('Prueba ñ.webm')}`, { 'Content-Type': 'video/webm', 'X-LarrysPi-Token': hello.saveToken }, body);
        const file = path.join(hello.save.dir, 'Prueba ñ.webm');
        ok('guarda un vídeo de la app', r.status === 200 && r.json && r.json.ok && fs.existsSync(file) && fs.readFileSync(file).equals(body), `${r.status} ${JSON.stringify(r.json)}`);
        const bad = await post(`http://127.0.0.1:${HTTP}/__bridge/save?name=x.webm`, { 'X-LarrysPi-Token': 'mal' }, body);
        ok('sin token no guarda', bad.status === 403, String(bad.status));
      }
    } else {
      console.log('(sin WebSocket en esta versión de Node: se salta esa parte)');
    }
  } finally {
    if (ws) try { ws.close(); } catch { /* nada */ }
    child.kill();
    await sleep(500);
    const certs = [
      path.join(home, 'AppData', 'Roaming', 'LarrysPi-Puente', 'certs'),
      path.join(home, 'Library', 'Application Support', 'LarrysPi-Puente', 'certs'),
      path.join(home, '.config', 'larryspi-puente', 'certs'),
    ].find((d) => fs.existsSync(path.join(d, 'larryspi-ca.crt')));
    if (/Carpeta de certificados/.test(out) || certs) ok('certificados en la carpeta del usuario', Boolean(certs), certs || out.match(/Carpeta de certificados:\s*(.*)/)?.[1] || '');
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main()
  .catch((err) => { console.error(err); failed++; })
  .finally(() => {
    console.log(failed ? `\n${failed} FAIL` : '\nTODO OK');
    process.exit(failed ? 1 : 0);
  });
