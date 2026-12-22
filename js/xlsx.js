// Fulls de càlcul .xlsx (Excel, LibreOffice, Google Sheets, Numbers) amb imatges dins de les cel·les, sense biblioteques.
// Un .xlsx és un ZIP amb XML a dins; aquí les entrades van sense comprimir (les imatges ja són JPEG).

const enc = new TextEncoder();
const EMU = 9525; // unitats de dibuix per píxel
const PAD = 6; // marge de la imatge dins de la cel·la, en píxels

/* ------------------------------ ZIP ------------------------------ */
let CRC_TABLE = null;
export function crc32(bytes) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** files: [{ name, data: Uint8Array | string }] → Blob (ZIP sense compressió) */
export function zipStore(files, type = 'application/zip', when = new Date()) {
  const { time, date } = dosDateTime(when);
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
    const name = enc.encode(f.name);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // noms en UTF-8
    local.setUint16(8, 0, true); // sense compressió
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    parts.push(new Uint8Array(local.buffer), name, data);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, 0, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, data.length, true);
    cd.setUint32(24, data.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type });
}

/* ------------------------------ XLSX ------------------------------ */
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'application/vnd.openxmlformats-officedocument';
export const XLSX_MIME = `${CT}.spreadsheetml.sheet`;

/** Text dins d'XML: escapat i sense caràcters que l'XML no admet */
function x(s) {
  return String(s ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function colName(i) {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function sheetName(name) {
  const clean = String(name || 'Full1').replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31);
  return clean || 'Full1';
}

/** Mida de la imatge dins de la caixa, sense deformar-la */
function fit(w, h, box) {
  const s = Math.min(box.w / (w || box.w), box.h / (h || box.h));
  return { w: Math.max(1, Math.round((w || box.w) * s)), h: Math.max(1, Math.round((h || box.h) * s)) };
}

// Estils: 0 normal · 1 capçalera · 2 text · 3 enter · 4 segons (0.000)
const STYLES = `${HEAD}<styleSheet xmlns="${NS}">
<numFmts count="1"><numFmt numFmtId="164" formatCode="0.000"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><color rgb="FF000000"/><name val="Calibri"/><family val="2"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFC400"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="5">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
<xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

/**
 * Llibre d'un sol full amb capçalera fixa i filtre.
 * columns: [{ title, width (caràcters), kind: 'text' | 'int' | 'sec' | 'image' }]
 * rows: [[valor per columna]]; images: Map(índex de fila → { bytes: Uint8Array (JPEG), w, h })
 * box: mida màxima de la imatge a la cel·la, en píxels
 */
export function buildXlsx({ sheet = 'Full1', title = '', columns, rows, images = new Map(), box = { w: 160, h: 96 }, when = new Date() }) {
  const name = sheetName(sheet);
  const quoted = `'${name.replace(/'/g, "''")}'`;
  const imageCol = columns.findIndex((c) => c.kind === 'image');
  const withImages = imageCol >= 0 && images.size > 0;
  const lastCol = colName(columns.length - 1);
  const lastRow = rows.length + 1;
  const rowHt = Math.round(((box.h + PAD * 2) * 0.75) * 4) / 4; // punts
  const styleOf = { text: 2, int: 3, sec: 4, image: 2 };

  const cell = (ref, v, kind) => {
    const s = styleOf[kind] ?? 2;
    if (v === null || v === undefined || v === '') return `<c r="${ref}" s="${s}"/>`;
    if ((kind === 'int' || kind === 'sec') && Number.isFinite(Number(v)) && String(v).trim() !== '') {
      return `<c r="${ref}" s="${s}"><v>${Number(v)}</v></c>`;
    }
    const text = String(v).slice(0, 32000);
    const sp = /^\s|\s$|\n/.test(text) ? ' xml:space="preserve"' : '';
    return `<c r="${ref}" s="${s}" t="inlineStr"><is><t${sp}>${x(text)}</t></is></c>`;
  };

  const head = columns.map((c, i) => `<c r="${colName(i)}1" s="1" t="inlineStr"><is><t>${x(c.title)}</t></is></c>`).join('');
  const body = rows.map((r, ri) => {
    const n = ri + 2;
    const ht = withImages && images.has(ri) ? ` ht="${rowHt}" customHeight="1"` : '';
    return `<row r="${n}"${ht}>${columns.map((c, ci) => cell(`${colName(ci)}${n}`, c.kind === 'image' ? '' : r[ci], c.kind)).join('')}</row>`;
  }).join('');
  const cols = columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || 12}" customWidth="1"/>`).join('');

  const sheetXml = `${HEAD}<worksheet xmlns="${NS}" xmlns:r="${NS_R}">`
    + '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'
    + `<dimension ref="A1:${lastCol}${lastRow}"/>`
    + '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>'
    + '<sheetFormatPr defaultRowHeight="15"/>'
    + `<cols>${cols}</cols>`
    + `<sheetData><row r="1" ht="30" customHeight="1">${head}</row>${body}</sheetData>`
    + `<autoFilter ref="A1:${lastCol}${lastRow}"/>`
    + '<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>'
    + '<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>'
    + (withImages ? '<drawing r:id="rId1"/>' : '')
    + '</worksheet>';

  const files = [];
  const media = [];
  let drawingXml = '';
  if (withImages) {
    const anchors = [];
    let k = 0;
    for (const [ri, im] of [...images.entries()].sort((a, b) => a[0] - b[0])) {
      if (ri < 0 || ri >= rows.length || !im || !im.bytes) continue;
      k++;
      const d = fit(im.w, im.h, box);
      const row = ri + 1; // la fila 0 és la capçalera
      media.push({ name: `xl/media/image${k}.jpeg`, data: im.bytes });
      // Ancorada dins de la cel·la («moure i canviar la mida amb les cel·les»): va amb la seva fila
      // quan s'ordena o es filtra, i ampliar la columna o la fila no la deforma
      anchors.push('<xdr:twoCellAnchor editAs="twoCell">'
        + `<xdr:from><xdr:col>${imageCol}</xdr:col><xdr:colOff>${PAD * EMU}</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>${PAD * EMU}</xdr:rowOff></xdr:from>`
        + `<xdr:to><xdr:col>${imageCol}</xdr:col><xdr:colOff>${(PAD + d.w) * EMU}</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>${(PAD + d.h) * EMU}</xdr:rowOff></xdr:to>`
        + `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${k + 1}" name="${x(`Imatge ${k}`)}" descr="${x(im.descr || '')}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>`
        + `<xdr:blipFill><a:blip r:embed="rId${k}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>`
        + `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${d.w * EMU}" cy="${d.h * EMU}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>`
        + '<xdr:clientData/></xdr:twoCellAnchor>');
    }
    drawingXml = `${HEAD}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${NS_R}">${anchors.join('')}</xdr:wsDr>`;
  }
  const hasDrawing = withImages && media.length > 0;

  const iso = when.toISOString().replace(/\.\d{3}Z$/, 'Z');
  files.push({
    name: '[Content_Types].xml',
    data: `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Default Extension="jpeg" ContentType="image/jpeg"/>'
      + `<Override PartName="/xl/workbook.xml" ContentType="${CT}.spreadsheetml.sheet.main+xml"/>`
      + `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${CT}.spreadsheetml.worksheet+xml"/>`
      + `<Override PartName="/xl/styles.xml" ContentType="${CT}.spreadsheetml.styles+xml"/>`
      + (hasDrawing ? `<Override PartName="/xl/drawings/drawing1.xml" ContentType="${CT}.drawing+xml"/>` : '')
      + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
      + `<Override PartName="/docProps/app.xml" ContentType="${CT}.extended-properties+xml"/>`
      + '</Types>',
  });
  files.push({
    name: '_rels/.rels',
    data: `${HEAD}<Relationships xmlns="${NS_PKG}">`
      + `<Relationship Id="rId1" Type="${NS_R}/officeDocument" Target="xl/workbook.xml"/>`
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
      + `<Relationship Id="rId3" Type="${NS_R}/extended-properties" Target="docProps/app.xml"/>`
      + '</Relationships>',
  });
  files.push({
    name: 'docProps/core.xml',
    data: `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`
      + `<dc:title>${x(title)}</dc:title><dc:creator>LarrysPiVideoOSC</dc:creator>`
      + `<dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${iso}</dcterms:modified>`
      + '</cp:coreProperties>',
  });
  files.push({
    name: 'docProps/app.xml',
    data: `${HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>LarrysPiVideoOSC</Application></Properties>`,
  });
  files.push({
    name: 'xl/workbook.xml',
    data: `${HEAD}<workbook xmlns="${NS}" xmlns:r="${NS_R}">`
      + '<bookViews><workbookView/></bookViews>'
      + `<sheets><sheet name="${x(name)}" sheetId="1" r:id="rId1"/></sheets>`
      + '<definedNames>'
      + `<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">${x(quoted)}!$A$1:$${lastCol}$${lastRow}</definedName>`
      + `<definedName name="_xlnm.Print_Titles" localSheetId="0">${x(quoted)}!$1:$1</definedName>`
      + '</definedNames>'
      + '</workbook>',
  });
  files.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: `${HEAD}<Relationships xmlns="${NS_PKG}">`
      + `<Relationship Id="rId1" Type="${NS_R}/worksheet" Target="worksheets/sheet1.xml"/>`
      + `<Relationship Id="rId2" Type="${NS_R}/styles" Target="styles.xml"/>`
      + '</Relationships>',
  });
  files.push({ name: 'xl/styles.xml', data: STYLES });
  files.push({ name: 'xl/worksheets/sheet1.xml', data: hasDrawing ? sheetXml : sheetXml.replace('<drawing r:id="rId1"/>', '') });
  if (hasDrawing) {
    files.push({
      name: 'xl/worksheets/_rels/sheet1.xml.rels',
      data: `${HEAD}<Relationships xmlns="${NS_PKG}"><Relationship Id="rId1" Type="${NS_R}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
    });
    files.push({ name: 'xl/drawings/drawing1.xml', data: drawingXml });
    files.push({
      name: 'xl/drawings/_rels/drawing1.xml.rels',
      data: `${HEAD}<Relationships xmlns="${NS_PKG}">${media.map((m, i) => `<Relationship Id="rId${i + 1}" Type="${NS_R}/image" Target="../media/image${i + 1}.jpeg"/>`).join('')}</Relationships>`,
    });
    files.push(...media);
  }
  return zipStore(files, XLSX_MIME, when);
}
