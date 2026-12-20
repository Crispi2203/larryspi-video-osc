'use strict';
/**
 * Servidor WebSocket mínimo (RFC 6455) sin dependencias.
 * Solo lo necesario para mensajes de texto JSON pequeños: handshake, frames, ping/pong, close.
 */
const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 1 << 20; // 1 MB
const MAX_BUFFERED = 8 << 20; // si el cliente no lee, se descartan mensajes OSC

class WSConnection extends EventEmitter {
  constructor(socket, head, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.remote = `${socket.remoteAddress}:${socket.remotePort}`.replace(/^::ffff:/, '');
    this.open = true;
    this.buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this.fragments = [];
    this.fragOpcode = 0;
    this.lastSeen = Date.now();
    socket.setNoDelay(true);
    socket.on('data', (d) => { this.lastSeen = Date.now(); this._onData(d); });
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
    if (this.buffer.length) setImmediate(() => this._onData(Buffer.alloc(0)));
  }

  _closed() {
    if (!this.open) return;
    this.open = false;
    this.emit('close');
  }

  _onData(chunk) {
    if (chunk.length) this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this.close(1009, 'Mensaje demasiado grande');
        len = Number(big); off = 10;
      }
      if (len > MAX_MESSAGE) return this.close(1009, 'Mensaje demasiado grande');
      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < off + maskLen + len) return;
      let payload = this.buffer.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const mask = this.buffer.subarray(off, off + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      this.buffer = this.buffer.subarray(off + maskLen + len);
      this._onFrame(fin, opcode, payload);
      if (!this.open) return;
    }
  }

  _onFrame(fin, opcode, payload) {
    switch (opcode) {
      case 0x0: // continuación
        this.fragments.push(payload);
        if (fin) {
          const all = Buffer.concat(this.fragments);
          this.fragments = [];
          if (this.fragOpcode === 0x1) this.emit('message', all.toString('utf8'));
        }
        break;
      case 0x1: // texto
      case 0x2: // binario (se ignora salvo como texto)
        if (fin) { if (opcode === 0x1) this.emit('message', payload.toString('utf8')); }
        else { this.fragOpcode = opcode; this.fragments = [payload]; }
        break;
      case 0x8: // close
        this.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
        break;
      case 0x9: // ping
        this._sendFrame(0xa, payload);
        break;
      case 0xa: // pong
        this.emit('pong');
        break;
      default:
        this.close(1002, 'Opcode desconocido');
    }
  }

  _sendFrame(opcode, payload) {
    if (!this.open) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
      return true;
    } catch {
      this._closed();
      return false;
    }
  }

  /** Envía texto. Si el cliente va muy retrasado y `droppable`, se descarta. */
  send(text, droppable = false) {
    if (!this.open) return false;
    if (droppable && this.socket.writableLength > MAX_BUFFERED) return false;
    return this._sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  sendJSON(obj, droppable = false) {
    return this.send(JSON.stringify(obj), droppable);
  }

  ping() {
    this._sendFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    const r = Buffer.from(reason, 'utf8').subarray(0, 120);
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0); r.copy(p, 2);
    this._sendFrame(0x8, p);
    this.open = false;
    try { this.socket.end(); } catch { /* nada */ }
    setTimeout(() => { try { this.socket.destroy(); } catch { /* nada */ } }, 1000).unref();
    this.emit('close');
  }
}

/**
 * Engancha un servidor WebSocket a un servidor http/https existente.
 * onConnection(conn) se llama por cada cliente aceptado en `path`.
 */
function attachWebSocket(server, path, onConnection) {
  const paths = Array.isArray(path) ? path : [path];
  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://x').pathname; } catch { /* nada */ }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!paths.includes(pathname) || upgrade !== 'websocket' || !key) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    onConnection(new WSConnection(socket, head, req));
  });
}

module.exports = { attachWebSocket, WSConnection };
