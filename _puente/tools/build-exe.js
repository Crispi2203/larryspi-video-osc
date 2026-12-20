#!/usr/bin/env node
'use strict';
/**
 * Crea el puente como ejecutable de Windows, macOS o Linux: un solo archivo con Node.js, el puente
 * y la app web dentro («single executable applications» de Node.js). Quien lo usa no instala nada.
 *
 *   node tools/build-exe.js --app ../app                    → ejecutable para este sistema, en ./dist
 *   node tools/build-exe.js --app .. --target darwin-x64 --node /ruta/al/node-de-mac-intel
 *                                                           → para otro sistema (Node 25.5 o posterior)
 *   node tools/build-exe.js --app ../app --zip Puente.zip   → además lo mete en un zip (con permisos)
 *   node tools/build-exe.js --app ../app --source-zip       → LarrysPiVideoOSC-puente.zip (versión con Node)
 *   node tools/build-exe.js --app ../app --bundle-only      → solo el puente en un archivo .cjs (pruebas)
 *
 * Opciones: --out <carpeta> (dist), --name <nombre> (LarrysPi-Puente), --target <sistema-arquitectura>
 * (win-x64, darwin-arm64, darwin-x64, linux-x64, linux-arm64; por defecto el de este equipo).
 * El ejecutable de Mac se firma «ad hoc» si se compila en un Mac (codesign).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { writeZip } = require('./zip');

const ROOT = path.join(__dirname, '..');                       // carpeta del puente
const MODULES = ['bridge.js', 'send-test.js', 'lib/ws.js', 'lib/osc.js', 'lib/cert.js'];
const APP_ENTRIES = ['index.html', 'remote.html', 'manifest.webmanifest', 'sw.js', 'oauth.html', 'css', 'js', 'icons'];
const SOURCE_FILES = ['bridge.js', 'send-test.js', 'package.json', 'README.md', 'start-bridge.bat', 'start-bridge.command', 'larryspi-osc-bridge.service'];
const EXECUTABLE_FILES = new Set(['bridge.js', 'send-test.js', 'start-bridge.command']);
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

/* ------------------------------ Opciones ------------------------------ */
function parseArgs(argv) {
  const o = { app: null, out: 'dist', name: 'LarrysPi-Puente', target: `${hostPlatform()}-${process.arch}`, node: null, zip: null, sourceZip: false, bundleOnly: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--app': o.app = path.resolve(next()); break;
      case '--out': o.out = next(); break;
      case '--name': o.name = next(); break;
      case '--target': o.target = next(); break;
      case '--node': o.node = path.resolve(next()); break;
      case '--zip': o.zip = next(); break;
      case '--source-zip': o.sourceZip = true; break;
      case '--bundle-only': o.bundleOnly = true; break;
      case '-h': case '--help':
        console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^[\s\S]*?\/\*\*/, '').replace(/^ \* ?/gm, ''));
        process.exit(0);
        break;
      default: throw new Error(`Opción desconocida: ${a}`);
    }
  }
  o.out = path.resolve(o.out);
  if (!o.app) {
    o.app = [path.join(ROOT, 'public'), path.join(ROOT, '..', 'app')].find((p) => fs.existsSync(path.join(p, 'index.html'))) || null;
  }
  if (!o.app || !fs.existsSync(path.join(o.app, 'index.html'))) throw new Error('No encuentro la app web: indica la carpeta con --app (la que tiene index.html).');
  if (!/^(win|darwin|linux)-(x64|arm64)$/.test(o.target)) throw new Error(`Sistema no válido: ${o.target} (win-x64, darwin-arm64, darwin-x64, linux-x64, linux-arm64)`);
  return o;
}

function hostPlatform() {
  return process.platform === 'win32' ? 'win' : process.platform;
}

function log(...a) { console.log(...a); }

function run(cmd, args, opts = {}) {
  log(`  $ ${[cmd, ...args].map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(' ')}`);
  execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}

function readVersion() {
  const m = fs.readFileSync(path.join(ROOT, 'bridge.js'), 'utf8').match(/const VERSION = '([^']+)'/);
  return m ? m[1] : '0.0.0';
}

/* ------------------------------ Archivos de la app ------------------------------ */
function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

/** Solo los archivos de la app (nada más de la carpeta: ni el CNAME ni otras cosas del repositorio) */
function appFiles(appDir) {
  const files = [];
  for (const entry of APP_ENTRIES) {
    const p = path.join(appDir, entry);
    if (!fs.existsSync(p)) {
      if (entry === 'index.html' || entry === 'js') throw new Error(`Falta ${entry} en ${appDir}`);
      continue;
    }
    if (fs.statSync(p).isDirectory()) files.push(...walk(p));
    else files.push(p);
  }
  return files.map((abs) => ({ abs, rel: path.relative(appDir, abs).split(path.sep).join('/') })).sort((a, b) => a.rel.localeCompare(b.rel));
}

/* ------------------------------ Un solo archivo ------------------------------ */
// El ejecutable solo puede cargar un script: se juntan el puente y sus módulos en uno.
function bundle() {
  const defs = MODULES.map((rel) => {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^#!.*\r?\n/, '');
    return `${JSON.stringify(rel)}: function (module, exports, require, __filename, __dirname) {\n${src}\n}`;
  });
  return `'use strict';
// LarrysPi Puente ${readVersion()}: archivo generado por tools/build-exe.js a partir de bridge.js, send-test.js y lib/.
const __path = require('path');
const __builtin = require;
const __defs = {
${defs.join(',\n')}
};
const __cache = Object.create(null);
function __load(id) {
  if (__cache[id]) return __cache[id].exports;
  const module = { exports: {} };
  __cache[id] = module;
  const dir = __path.posix.dirname(id);
  const req = (spec) => {
    if (spec.startsWith('./') || spec.startsWith('../')) {
      let target = __path.posix.normalize(__path.posix.join(dir, spec));
      if (!target.endsWith('.js')) target += '.js';
      if (!__defs[target]) throw new Error('Módulo no incluido: ' + target);
      return __load(target);
    }
    return __builtin(spec);
  };
  __defs[id].call(module.exports, module, module.exports, req, __filename, __dirname);
  return module.exports;
}
// «--send-test …» hace lo mismo que send-test.js (mensajes OSC y timecode de prueba)
if (process.argv[2] === '--send-test') {
  process.argv.splice(2, 1);
  __load('send-test.js');
} else {
  __load('bridge.js');
}
`;
}

/* ------------------------------ Ejecutable ------------------------------ */
function supportsBuildSea() {
  const [maj, min] = process.versions.node.split('.').map(Number);
  return maj > 25 || (maj === 25 && min >= 5);
}

function findSigntool() {
  const base = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  try {
    const versions = fs.readdirSync(base).filter((v) => /^10\./.test(v)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) {
      const p = path.join(base, v, 'x64', 'signtool.exe');
      if (fs.existsSync(p)) return p;
    }
  } catch { /* sin Windows SDK */ }
  return null;
}

/** Copia del Node de destino sin su firma (la firma deja de valer en cuanto se inyecta la app) */
function unsignedNode(o, work) {
  const src = o.node || process.execPath;
  const os_ = o.target.split('-')[0];
  const copy = path.join(work, os_ === 'win' ? 'node.exe' : 'node');
  fs.copyFileSync(src, copy);
  fs.chmodSync(copy, 0o755);
  if (os_ === 'darwin' && process.platform === 'darwin') run('codesign', ['--remove-signature', copy]);
  if (os_ === 'win' && process.platform === 'win32') {
    const signtool = findSigntool();
    if (signtool) {
      try { run(signtool, ['remove', '/s', copy]); } catch { log('  (no se ha podido quitar la firma de node.exe: se sigue igualmente)'); }
    }
  }
  return copy;
}

function buildExecutable(o, work, bundlePath, files) {
  const os_ = o.target.split('-')[0];
  const exe = path.join(o.out, os_ === 'win' ? `${o.name}.exe` : o.name);
  const cross = o.target !== `${hostPlatform()}-${process.arch}`;
  if (cross && !o.node) throw new Error(`Para crear el ejecutable de ${o.target} desde ${hostPlatform()}-${process.arch} hace falta --node con el Node de ese sistema (misma versión: ${process.version}).`);
  const assets = {};
  for (const f of files) assets[`app/${f.rel}`] = f.abs;
  const base = { main: bundlePath, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false, assets };
  const node = unsignedNode(o, work);
  fs.rmSync(exe, { force: true });

  if (supportsBuildSea()) {
    const cfg = path.join(work, 'sea-config.json');
    fs.writeFileSync(cfg, JSON.stringify({ ...base, executable: node, output: exe }, null, 2));
    run(process.execPath, ['--build-sea', cfg]);
  } else {
    if (cross) throw new Error('Para crear ejecutables de otro sistema hace falta Node.js 25.5 o posterior.');
    // Método anterior: preparar el blob y añadirlo al binario de Node con postject
    const blob = path.join(work, 'sea-prep.blob');
    const cfg = path.join(work, 'sea-config.json');
    fs.writeFileSync(cfg, JSON.stringify({ ...base, output: blob }, null, 2));
    run(process.execPath, ['--experimental-sea-config', cfg]);
    fs.copyFileSync(node, exe);
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    run(npx, ['--yes', 'postject', exe, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', FUSE, ...(os_ === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : [])], { shell: process.platform === 'win32' });
  }

  if (os_ !== 'win') fs.chmodSync(exe, 0o755);
  if (os_ === 'darwin') {
    if (process.platform === 'darwin') run('codesign', ['--force', '--sign', '-', exe]);
    else log('  ⚠ El ejecutable de Mac se tiene que firmar en un Mac: codesign --force --sign - ' + path.basename(exe));
  }
  return exe;
}

/* ------------------------------ Paquetes ------------------------------ */
function readme(o, exeName) {
  const os_ = o.target.split('-')[0];
  const title = `LarrysPi Puente ${readVersion()} (LarrysPiVideoOSC)`;
  const common = `${title}
${'='.repeat(title.length)}

Recibe el OSC de grandMA3, QLab u otros equipos y el timecode Art-Net, y lo pasa a la app
LarrysPiVideoOSC. Lleva la app dentro: no hace falta instalar Node.js ni nada más.
`;
  const how = {
    win: `
Cómo se usa
1. Descomprime este zip en una carpeta (por ejemplo, el Escritorio).
2. Doble clic en ${exeName}.
3. La primera vez, Windows puede avisar «Windows protegió su PC»: pulsa «Más información» y
   después «Ejecutar de todas formas».
4. Cuando el Firewall de Windows pregunte, marca «Redes privadas» y pulsa «Permitir».
5. Deja la ventana abierta mientras grabas. En ella salen las direcciones para el móvil y la
   IP que hay que poner en la mesa. Para cerrar el puente, cierra la ventana o pulsa Ctrl+C.
`,
    darwin: `
Cómo se usa
1. Descomprime este zip (doble clic) y deja ${exeName} donde quieras.
2. Doble clic en ${exeName}: se abre una ventana de Terminal con el puente.
3. La primera vez, macOS dirá que no puede comprobar la app. Ve a Ajustes del Sistema →
   Privacidad y seguridad, baja hasta abajo y pulsa «Abrir igualmente» junto a ${exeName}.
   (Otra forma, en Terminal: xattr -d com.apple.quarantine ${exeName})
4. Si macOS pregunta si acepta conexiones entrantes, pulsa «Permitir».
5. Deja la ventana abierta mientras grabas. Para cerrar el puente, pulsa Ctrl+C o cierra la ventana.
`,
    linux: `
Cómo se usa
1. Descomprime este zip: unzip ${path.basename(o.zip || 'LarrysPi-Puente.zip')}
2. Arranca el puente: ./${exeName}
   (si no arranca, dale permiso de ejecución: chmod +x ${exeName})
3. Deja la terminal abierta mientras grabas. Para cerrar el puente, pulsa Ctrl+C.
`,
  }[os_];
  return `${common}${how}
Más opciones: ${os_ === 'win' ? exeName : `./${exeName}`} --help
OSC de prueba sin mesa: ${os_ === 'win' ? exeName : `./${exeName}`} --send-test --demo   (en otra ventana)

Los certificados HTTPS se guardan en la carpeta del usuario. Si ya usabas el puente con Node.js y
quieres que los móviles sigan aceptando el mismo certificado, copia su carpeta «certs» al lado del
ejecutable.

App web: https://video.larryspi.com
`.replace(/\n/g, os_ === 'win' ? '\r\n' : '\n');
}

function zipExecutable(o, exe) {
  const exeName = path.basename(exe);
  const folder = o.zip.replace(/\.zip$/i, '');
  const date = new Date();
  writeZip(path.join(o.out, o.zip), [
    { name: `${folder}/`, mode: 0o755, date },
    { name: `${folder}/${exeName}`, data: fs.readFileSync(exe), mode: 0o755, date },
    { name: `${folder}/LEEME.txt`, data: Buffer.from(readme(o, exeName), 'utf8'), mode: 0o644, date },
  ]);
  return path.join(o.out, o.zip);
}

/** LarrysPiVideoOSC-puente.zip: el puente para usar con Node.js, con la app en public/ */
function sourceZip(o, files) {
  const top = 'LarrysPiVideoOSC-puente';
  const date = new Date();
  const entries = [{ name: `${top}/`, mode: 0o755, date }];
  for (const rel of SOURCE_FILES) {
    entries.push({ name: `${top}/${rel}`, data: fs.readFileSync(path.join(ROOT, rel)), mode: EXECUTABLE_FILES.has(rel) ? 0o755 : 0o644, date });
  }
  entries.push({ name: `${top}/lib/`, mode: 0o755, date });
  for (const rel of MODULES.filter((m) => m.startsWith('lib/'))) entries.push({ name: `${top}/${rel}`, data: fs.readFileSync(path.join(ROOT, rel)), mode: 0o644, date });
  const dirs = new Set();
  for (const f of files) {
    const parts = f.rel.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  entries.push({ name: `${top}/public/`, mode: 0o755, date });
  for (const d of [...dirs].sort()) entries.push({ name: `${top}/public/${d}/`, mode: 0o755, date });
  for (const f of files) entries.push({ name: `${top}/public/${f.rel}`, data: fs.readFileSync(f.abs), mode: 0o644, date });
  const out = path.join(o.out, `${top}.zip`);
  writeZip(out, entries);
  return out;
}

/* ------------------------------ Principal ------------------------------ */
function main() {
  const o = parseArgs(process.argv);
  fs.mkdirSync(o.out, { recursive: true });
  const files = appFiles(o.app);
  log(`LarrysPi Puente ${readVersion()} · app: ${o.app} (${files.length} archivos) · Node ${process.version}`);

  if (o.sourceZip) {
    log(`✔ ${sourceZip(o, files)}`);
    return;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'larryspi-puente-'));
  try {
    const bundlePath = path.join(o.bundleOnly ? o.out : work, `${o.name}.cjs`);
    fs.writeFileSync(bundlePath, bundle());
    if (o.bundleOnly) {
      log(`✔ ${bundlePath}`);
      return;
    }
    log(`Ejecutable para ${o.target}…`);
    let exe;
    try {
      exe = buildExecutable(o, work, bundlePath, files);
    } catch (err) {
      // No dejar a medias un ejecutable que no funcionaría
      for (const name of [o.name, `${o.name}.exe`]) fs.rmSync(path.join(o.out, name), { force: true });
      throw err;
    }
    log(`✔ ${exe} (${(fs.statSync(exe).size / 1048576).toFixed(1)} MB)`);
    if (o.zip) log(`✔ ${zipExecutable(o, exe)}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`✖ ${err.message}`);
    process.exit(1);
  }
}

module.exports = { parseArgs, appFiles, bundle, readme, zipExecutable, sourceZip };
