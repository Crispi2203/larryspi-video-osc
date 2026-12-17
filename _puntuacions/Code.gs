/**
 * @OnlyCurrentDoc
 *
 * Rànquing del joc amagat de LarrysPiVideoOSC («Invasió de focus»).
 * Google Apps Script vinculat a un full de càlcul de Google: cada partida desada és una fila
 * de la pestanya «Puntuacions». Instruccions d'instal·lació: LEEME.md (en castellà).
 *
 *   GET  …/exec?action=top&n=10&id=<dispositiu>  → { ok, total, top: [{ name, score, wave, date, mine }] }
 *   POST …/exec  (cos JSON en text/plain)         → { ok, rank, total, best, top }  o  { ok:false, error }
 *       { name, score, wave, secs, id, platform }
 *
 * Errors: json, name, score, id (dades no vàlides), wait (el mateix dispositiu ha enviat fa menys
 * de 15 s), busy (massa partides en un minut o el full està ocupat). L'app torna a provar «wait» i
 * «busy» més tard.
 */

var SHEET = 'Puntuacions';
var HEADERS = ['Data', 'Nom', 'Punts', 'Onada', 'Segons', 'Plataforma', 'Dispositiu'];
var MAX_SCORE = 999999;
var MAX_TOP = 50;
var PER_DEVICE_S = 15;   // segons entre dues partides del mateix dispositiu
var PER_MINUTE = 60;     // partides per minut entre tothom
var CACHE_KEY = 'ranking-v1';

// Lletres de qualsevol idioma, xifres, espai i . _ ' · - (com fa l'app)
var NAME_BAD;
var NAME_LEAD;
try {
  NAME_BAD = new RegExp("[^\\p{L}\\p{N} ._'\u00B7-]", 'gu');
  NAME_LEAD = new RegExp('^[^\\p{L}\\p{N}]+', 'u');
} catch (err) {
  NAME_BAD = /[^0-9A-Za-z\u00C0-\u024F ._'\u00B7-]/g;
  NAME_LEAD = /^[^0-9A-Za-z\u00C0-\u024F]+/;
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action === 'top') {
    var n = clampInt(p.n, 1, MAX_TOP, 10);
    var id = cleanId(p.id);
    var r = cachedRanking();
    return json({ ok: true, total: r.total, top: r.list.slice(0, n).map(function (x) { return publicRow(x, id); }) });
  }
  return json({ ok: true, name: 'LarrysPiVideoOSC ranking', version: 1 });
}

function doPost(e) {
  var data;
  try {
    data = JSON.parse((e && e.postData && e.postData.contents) || '');
  } catch (err) {
    return json({ ok: false, error: 'json' });
  }
  if (!data || typeof data !== 'object') return json({ ok: false, error: 'json' });

  var name = cleanName(data.name);
  var score = Math.floor(Number(data.score));
  var wave = Math.floor(Number(data.wave)) || 1;
  var secs = Number(data.secs) || 0;
  var id = cleanId(data.id);
  var platform = data.platform === 'android' ? 'android' : 'web';

  if (!name) return json({ ok: false, error: 'name' });
  if (!id) return json({ ok: false, error: 'id' });
  if (!(score > 0 && score <= MAX_SCORE)) return json({ ok: false, error: 'score' });
  // Una partida de veritat no fa més d'uns 70 punts per segon: deixem molt de marge
  if (secs < 5 || secs > 86400 || score > secs * 200 + 1000) return json({ ok: false, error: 'score' });
  wave = Math.max(1, Math.min(wave, 999));

  var cache = CacheService.getScriptCache();
  if (cache.get('id:' + id)) return json({ ok: false, error: 'wait' });
  var minuteKey = 'min:' + Math.floor(Date.now() / 60000);
  var count = Number(cache.get(minuteKey) || 0);
  if (count >= PER_MINUTE) return json({ ok: false, error: 'busy' });

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return json({ ok: false, error: 'busy' });
  var r;
  try {
    sheet().appendRow([new Date(), name, score, wave, Math.round(secs), platform, id]);
    cache.put('id:' + id, '1', PER_DEVICE_S);
    cache.put(minuteKey, String(count + 1), 120);
    r = ranking();
    storeRanking(cache, r);
  } finally {
    lock.releaseLock();
  }

  var key = name.toLowerCase();
  var rank = 0;
  var best = score;
  for (var i = 0; i < r.list.length; i++) {
    if (r.list[i].key === key) { rank = i + 1; best = r.list[i].score; break; }
  }
  return json({
    ok: true, rank: rank, total: r.total, best: best,
    top: r.list.slice(0, 10).map(function (x) { return publicRow(x, id); }),
  });
}

/** Opcional: crea la pestanya «Puntuacions» i demana els permisos des de l'editor. */
function preparar() {
  sheet();
  Logger.log('Pestanya «' + SHEET + '» a punt.');
}

/* ------------------------------ Full ------------------------------ */

function sheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET);
  if (!sh) {
    sh = ss.insertSheet(SHEET);
    sh.appendRow(HEADERS);
    sh.setFrozenRows(1);
    sh.getRange('B:B').setNumberFormat('@'); // els noms sempre com a text
  }
  return sh;
}

/** Millor puntuació de cada nom (sense distingir majúscules), de més a menys punts. */
function ranking() {
  var sh = sheet();
  var last = sh.getLastRow();
  var best = {};
  if (last >= 2) {
    var rows = sh.getRange(2, 1, last - 1, HEADERS.length).getValues();
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var name = String(row[1] == null ? '' : row[1]).trim();
      var score = Number(row[2]) || 0;
      if (!name || score <= 0) continue;
      var key = name.toLowerCase();
      var date = row[0] instanceof Date ? row[0].getTime() : (new Date(row[0]).getTime() || 0);
      var cur = best[key];
      if (!cur || score > cur.score || (score === cur.score && date < cur.date)) {
        best[key] = { key: key, name: name, score: score, wave: Number(row[3]) || 1, date: date, id: String(row[6] || '') };
      }
    }
  }
  var list = Object.keys(best).map(function (k) { return best[k]; });
  list.sort(function (a, b) { return b.score - a.score || a.date - b.date; });
  return { total: list.length, list: list };
}

/** El rànquing es guarda un minut a la memòria cau: el full només es llegeix quan cal. */
function cachedRanking() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get(CACHE_KEY);
  if (hit) {
    try { return JSON.parse(hit); } catch (err) { /* es torna a calcular */ }
  }
  var r = ranking();
  storeRanking(cache, r);
  return r;
}

function storeRanking(cache, r) {
  try {
    cache.put(CACHE_KEY, JSON.stringify({ total: r.total, list: r.list.slice(0, MAX_TOP) }), 60);
  } catch (err) { /* massa gran per a la memòria cau: no passa res */ }
}

/* ------------------------------ Ajudes ------------------------------ */

function publicRow(x, id) {
  return {
    name: x.name,
    score: x.score,
    wave: x.wave,
    date: x.date ? new Date(x.date).toISOString().slice(0, 10) : '',
    mine: Boolean(id) && x.id === id,
  };
}

function cleanName(s) {
  return String(s == null ? '' : s).normalize('NFC').replace(NAME_BAD, '').replace(NAME_LEAD, '')
    .replace(/\s+/g, ' ').trim().slice(0, 12).trim();
}

function cleanId(s) {
  return String(s == null ? '' : s).replace(/[^A-Za-z0-9-]/g, '').slice(0, 64);
}

function clampInt(v, min, max, def) {
  var n = parseInt(v, 10);
  if (isNaN(n)) return def;
  return Math.max(min, Math.min(max, n));
}

function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
