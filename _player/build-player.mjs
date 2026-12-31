#!/usr/bin/env node
// Genera LarrysPiVideoOSC Player a partir de l'app de LarrysPiVideoOSC (mateix codi i mateixa versió).
// El Player només té Revisió, Marques, Render i Desar: obre les preses gravades amb LarrysPiVideoOSC
// (vídeo + projecte .json) per revisar-les, anotar-les, corregir-les, fer-ne el render i exportar-les.
//
// Ús:   node _player/build-player.mjs [--app <carpeta de l'app>] [--out <carpeta del Player>]
// Per defecte: --app ../app (o l'arrel del repositori, si s'executa des de GitHub) i --out ../../LarrysPiVideoOSCPlayer
//
// No esborra la carpeta .git ni el fitxer CNAME (domini propi) de la sortida. Sense dependències.

import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
};

function findApp() {
  if (arg('--app')) return path.resolve(arg('--app'));
  // Projecte local: app/ al costat de _player/. Repositori de GitHub: l'app és a l'arrel.
  for (const dir of [path.join(here, '..', 'app'), path.join(here, '..')]) {
    if (fs.existsSync(path.join(dir, 'index.html')) && fs.existsSync(path.join(dir, 'js', 'edition.js'))) return path.resolve(dir);
  }
  throw new Error("No trobo l'app (index.html i js/edition.js). Indica-la amb --app.");
}

const APP = findApp();
const OUT = path.resolve(arg('--out') || path.join(here, '..', '..', 'LarrysPiVideoOSCPlayer'));
const KEEP = new Set(['.git', 'CNAME']); // no es toquen a la sortida
// Fitxers i carpetes de l'app que el Player no porta: la pàgina del comandament remot (no es grava)
// i, si s'executa des de l'arrel del repositori de l'app, tot el que no és la web.
const SKIP = new Set(['remote.html', 'CNAME', 'README.md', '_puente', '_android', '_nube', '_puntuacions', '_player', '.github', '.git',
  'LarrysPiVideoOSC-puente.zip', 'node_modules']);

const read = (f) => fs.readFileSync(path.join(OUT, f), 'utf8');
const write = (f, s) => fs.writeFileSync(path.join(OUT, f), s);

/** Substitueix exactament un cop (si no hi és, el build falla: vol dir que l'app ha canviat) */
function once(s, from, to, file) {
  const n = s.split(from).length - 1;
  if (n !== 1) throw new Error(`${file}: s'esperava trobar una vegada «${from.slice(0, 60)}» i hi és ${n} vegades`);
  return s.replace(from, to);
}

function copyDir(src, dst, top = true) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (top && SKIP.has(e.name)) continue;
    if (e.name.startsWith('.') && e.name !== '.nojekyll') continue;
    const a = path.join(src, e.name);
    const b = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(a, b, false);
    else fs.copyFileSync(a, b);
  }
}

// 1. Sortida neta (menys .git i CNAME) i còpia de l'app
fs.mkdirSync(OUT, { recursive: true });
for (const e of fs.readdirSync(OUT)) {
  if (!KEEP.has(e)) fs.rmSync(path.join(OUT, e), { recursive: true, force: true });
}
copyDir(APP, OUT);

// 1b. Icones pròpies (el botó de reproduir en lloc del de gravar), si n'hi ha a _player/icons
const ICONS = path.join(here, 'icons');
if (fs.existsSync(ICONS)) for (const f of fs.readdirSync(ICONS)) fs.copyFileSync(path.join(ICONS, f), path.join(OUT, 'icons', f));

// 2. index.html: edició «player», títol i descripció
const DESC = "Obre les preses gravades amb LarrysPiVideoOSC per revisar-les, anotar-les, corregir-les, fer-ne el render i desar-les.";
let html = read('index.html');
html = once(html, '<html lang="ca">', '<html lang="ca" data-edition="player">', 'index.html');
html = once(html, '<title>LarrysPiVideoOSC</title>', '<title>LarrysPiVideoOSC Player</title>', 'index.html');
html = once(html, '<meta name="apple-mobile-web-app-title" content="VideoOSC">', '<meta name="apple-mobile-web-app-title" content="OSC Player">', 'index.html');
html = html.replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${DESC}">`);
write('index.html', html);

// 3. Manifest: una altra app instal·lable
const manifest = JSON.parse(read('manifest.webmanifest'));
Object.assign(manifest, {
  name: 'LarrysPiVideoOSC Player',
  short_name: 'OSC Player',
  description: DESC,
  start_url: './#revision',
});
write('manifest.webmanifest', `${JSON.stringify(manifest, null, 2)}\n`);

// 4. Service worker: memòria cau pròpia i sense la pàgina del comandament remot
let sw = read('sw.js');
sw = once(sw, '// LarrysPiVideoOSC: guarda la app', '// LarrysPiVideoOSC Player: guarda la app', 'sw.js');
sw = once(sw, 'const CACHE = `larryspi-videoosc-${VERSION}`;', 'const CACHE = `larryspi-videoosc-player-${VERSION}`;', 'sw.js');
sw = once(sw, "  './remote.html',\n", '', 'sw.js');
write('sw.js', sw);

// 5. Comprovacions: tot el que el service worker desa existeix, i la versió és la de l'app
const files = [...sw.matchAll(/^\s+'\.\/([^']*)',$/gm)].map((m) => m[1]).filter(Boolean);
const missing = files.filter((f) => !fs.existsSync(path.join(OUT, f)));
if (missing.length) throw new Error(`Falten fitxers que el service worker vol desar: ${missing.join(', ')}`);
const version = (read('js/version.js').match(/APP_VERSION = '([^']+)'/) || [])[1];
const swVersion = (sw.match(/const VERSION = '([^']+)'/) || [])[1];
if (!version || version !== swVersion) throw new Error(`Versions diferents: version.js ${version}, sw.js ${swVersion}`);

// 6. README del Player
const tpl = fs.readFileSync(path.join(here, 'README.md'), 'utf8');
write('README.md', tpl.replaceAll('{VERSION}', version));

console.log(`LarrysPiVideoOSC Player ${version} generat a ${OUT} (${files.length} fitxers a la memòria cau)`);
