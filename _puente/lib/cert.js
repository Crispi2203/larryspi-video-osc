'use strict';
/**
 * Genera, sin OpenSSL ni dependencias, una autoridad local (CA) y un certificado de servidor
 * (ECDSA P-256 / SHA-256) para servir la app y el WebSocket por HTTPS/WSS en la red local.
 *
 *  - certs/larryspi-ca.crt  → CA local (opcional: instalarla en el móvil elimina los avisos)
 *  - certs/server.crt/.key  → certificado del puente, con las IP actuales en subjectAltName
 *
 * Si cambian las IP del equipo, solo se regenera el certificado del servidor (la CA se conserva).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/* ---------- DER mínimo ---------- */
function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), len(content.length), content]);
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));
const octet = (buf) => tlv(0x04, buf);
const bitString = (buf, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), buf]));
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const explicit = (n, content) => tlv(0xa0 + n, content);

function intBytes(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && b[1] < 0x80) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}
const smallInt = (n) => intBytes(Buffer.from([n]));

function oid(str) {
  const parts = str.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    let v = p >> 7;
    while (v > 0) { stack.unshift((v & 0x7f) | 0x80); v >>= 7; }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

function time(date) {
  const y = date.getUTCFullYear();
  const p = (n) => String(n).padStart(2, '0');
  const body = `${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  if (y >= 1950 && y < 2050) return tlv(0x17, Buffer.from(String(y).slice(2) + body)); // UTCTime
  return tlv(0x18, Buffer.from(String(y) + body)); // GeneralizedTime
}

const OID = {
  ecdsaSha256: '1.2.840.10045.4.3.2',
  cn: '2.5.4.3',
  org: '2.5.4.10',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  subjectKeyId: '2.5.29.14',
  authorityKeyId: '2.5.29.35',
  nameConstraints: '2.5.29.30',
  serverAuth: '1.3.6.1.5.5.7.3.1',
};

/**
 * La CA solo puede firmar certificados para redes locales: si alguien la instala en el móvil
 * y su clave se filtrara, no serviría para suplantar webs reales.
 * (2.0.0.0/8 se incluye porque es el rango habitual de las redes Art-Net de iluminación.)
 */
const PERMITTED_V4 = [
  ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['100.64.0.0', 10], ['2.0.0.0', 8],
];
const PERMITTED_DNS = ['localhost', 'local'];

function v4ToInt(ip) {
  return ip.split('.').reduce((a, b) => a * 256 + Number(b), 0);
}

function inPermitted(ip) {
  if (ip.includes(':')) return false;
  const n = v4ToInt(ip);
  return PERMITTED_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const b = v4ToInt(base);
    return n >= b && n < b + size;
  });
}

function nameConstraintsValue() {
  const subtrees = [];
  for (const [base, bits] of PERMITTED_V4) {
    const mask = Buffer.alloc(4);
    mask.writeUInt32BE(bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0);
    subtrees.push(seq(tlv(0x87, Buffer.concat([Buffer.from(base.split('.').map(Number)), mask]))));
  }
  for (const d of PERMITTED_DNS) subtrees.push(seq(tlv(0x82, Buffer.from(d, 'ascii'))));
  return seq(tlv(0xa0, Buffer.concat(subtrees)));
}

const name = (cn) => seq(
  set(seq(oid(OID.org), utf8("Larry's Pi"))),
  set(seq(oid(OID.cn), utf8(cn)))
);
const ext = (id, critical, value) => critical ? seq(oid(id), bool(true), octet(value)) : seq(oid(id), octet(value));

function keyId(publicKey) {
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  // Para P-256 los 65 últimos bytes del SPKI son el punto público (contenido del BIT STRING)
  return crypto.createHash('sha1').update(spki.subarray(spki.length - 65)).digest();
}

function ipBytes(ip) {
  if (ip.includes(':')) {
    // IPv6 (simplificado): expandir "::"
    const [head, tail] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail !== undefined && tail ? tail.split(':') : [];
    const fill = new Array(8 - h.length - t.length).fill('0');
    const groups = tail !== undefined ? [...h, ...fill, ...t] : h;
    const b = Buffer.alloc(16);
    groups.forEach((g, i) => b.writeUInt16BE(parseInt(g || '0', 16), i * 2));
    return b;
  }
  return Buffer.from(ip.split('.').map(Number));
}

function buildCert({ subjectCN, issuerCN, publicKey, signKey, notBefore, notAfter, isCA, sans, issuerKeyId }) {
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const sigAlg = seq(oid(OID.ecdsaSha256));
  const spki = publicKey.export({ type: 'spki', format: 'der' });

  const exts = [];
  if (isCA) {
    exts.push(ext(OID.basicConstraints, true, seq(bool(true))));
    exts.push(ext(OID.keyUsage, true, bitString(Buffer.from([0x06]), 1))); // keyCertSign + cRLSign
    exts.push(ext(OID.nameConstraints, true, nameConstraintsValue()));
  } else {
    exts.push(ext(OID.basicConstraints, true, seq()));
    exts.push(ext(OID.keyUsage, true, bitString(Buffer.from([0x80]), 7))); // digitalSignature
    exts.push(ext(OID.extKeyUsage, false, seq(oid(OID.serverAuth))));
    const names = [];
    for (const dns of sans.dns || []) names.push(tlv(0x82, Buffer.from(dns, 'ascii')));
    for (const ip of sans.ips || []) names.push(tlv(0x87, ipBytes(ip)));
    exts.push(ext(OID.subjectAltName, false, seq(...names)));
  }
  exts.push(ext(OID.subjectKeyId, false, octet(keyId(publicKey))));
  if (issuerKeyId) exts.push(ext(OID.authorityKeyId, false, seq(tlv(0x80, issuerKeyId))));

  const tbs = seq(
    explicit(0, smallInt(2)), // v3
    intBytes(serial),
    sigAlg,
    name(issuerCN),
    seq(time(notBefore), time(notAfter)),
    name(subjectCN),
    spki,
    explicit(3, seq(...exts))
  );
  const signature = crypto.sign('sha256', tbs, signKey); // DER (r,s) por defecto
  return seq(tbs, sigAlg, bitString(signature));
}

const toPem = (der, label) =>
  `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

function newKeyPair() {
  return crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
}

/**
 * Asegura que existen CA y certificado de servidor válidos para las IP/nombres indicados.
 * Devuelve { key, cert, caCertPem, caPath, regenerated }.
 */
function ensureCertificates(dir, { ips = [], dns = [] } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const caKeyPath = path.join(dir, 'larryspi-ca.key');
  const caCertPath = path.join(dir, 'larryspi-ca.crt');
  const keyPath = path.join(dir, 'server.key');
  const certPath = path.join(dir, 'server.crt');
  const metaPath = path.join(dir, 'server.json');
  const now = Date.now();
  const day = 86400000;

  // 1) CA local (10 años)
  let caKey, caCertPem;
  let newCA = false;
  if (fs.existsSync(caKeyPath) && fs.existsSync(caCertPath)) {
    caKey = crypto.createPrivateKey(fs.readFileSync(caKeyPath));
    caCertPem = fs.readFileSync(caCertPath, 'utf8');
  } else {
    const kp = newKeyPair();
    caKey = kp.privateKey;
    const der = buildCert({
      subjectCN: "Larry's Pi Local CA", issuerCN: "Larry's Pi Local CA",
      publicKey: kp.publicKey, signKey: kp.privateKey,
      notBefore: new Date(now - day), notAfter: new Date(now + 3650 * day), isCA: true,
    });
    caCertPem = toPem(der, 'CERTIFICATE');
    fs.writeFileSync(caKeyPath, kp.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    fs.writeFileSync(caCertPath, caCertPem);
    newCA = true;
  }
  const caPublic = crypto.createPublicKey(caKey);

  // 2) Certificado del servidor (≤ 397 días, requisito de Apple/Chrome), se rehace si cambian las IP.
  //    Solo lleva nombres que la CA puede firmar (red local); el resto daría un certificado inválido.
  const okDns = (d) => /^[A-Za-z0-9.-]+$/.test(d) && (d === 'localhost' || d.endsWith('.local'));
  const wanted = {
    ips: [...new Set(ips)].filter(inPermitted).sort(),
    dns: [...new Set(dns)].filter(okDns).sort(),
  };
  let regenerate = true;
  if (!newCA && fs.existsSync(keyPath) && fs.existsSync(certPath) && fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const covers = wanted.ips.every((ip) => meta.ips.includes(ip)) && wanted.dns.every((d) => meta.dns.includes(d));
      const fresh = meta.notAfter - now > 30 * day;
      regenerate = !(covers && fresh);
    } catch { regenerate = true; }
  }
  if (regenerate) {
    const kp = newKeyPair();
    const notAfter = now + 397 * day;
    const der = buildCert({
      subjectCN: 'LarrysPi OSC Bridge', issuerCN: "Larry's Pi Local CA",
      publicKey: kp.publicKey, signKey: caKey,
      notBefore: new Date(now - day), notAfter: new Date(notAfter), isCA: false,
      sans: wanted, issuerKeyId: keyId(caPublic),
    });
    fs.writeFileSync(keyPath, kp.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    fs.writeFileSync(certPath, toPem(der, 'CERTIFICATE') + caCertPem); // cadena completa
    fs.writeFileSync(metaPath, JSON.stringify({ ...wanted, notAfter }, null, 2));
  }
  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
    caCertPem,
    caPath: caCertPath,
    regenerated: regenerate,
  };
}

module.exports = { ensureCertificates };
