'use strict';

// Relay server N'Zey OneBlock Agent.
// Bot di laptop terhubung keluar (outbound WebSocket) ke server ini lewat
// HTTPS reverse proxy. the controller mengirim perintah lewat HTTP dengan token admin.
// Tanpa dependency eksternal: WebSocket server diimplementasikan minimal
// (frame teks, ping/pong, close) di atas modul http bawaan Node.

const http = require('http');
const crypto = require('crypto');

const HOST = process.env.RELAY_HOST || '127.0.0.1';
const PORT = Number(process.env.RELAY_PORT || 18791);
const BOT_TOKEN = process.env.RELAY_BOT_TOKEN || '';
const ADMIN_TOKEN = process.env.RELAY_ADMIN_TOKEN || '';

if (!BOT_TOKEN || !ADMIN_TOKEN) {
  console.error('RELAY_BOT_TOKEN dan RELAY_ADMIN_TOKEN wajib diisi.');
  process.exit(1);
}

function tokenEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ---------- WebSocket minimal (RFC 6455, frame teks) ----------

function acceptKey(key) {
  return crypto.createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
}

function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = data.length;
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, data]);
}

class WsConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.alive = true;
    this.onMessage = null;
    this.onClose = null;
    socket.on('data', (chunk) => this.feed(chunk));
    socket.on('close', () => this.emitClose());
    socket.on('error', () => this.emitClose());
  }

  emitClose() {
    if (!this.alive) return;
    this.alive = false;
    if (this.onClose) this.onClose();
  }

  feed(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this.readFrame();
      if (!frame) return;
      const { fin, opcode, payload } = frame;
      if (opcode === 0x8) { // close
        try { this.socket.end(encodeFrame(0x8, Buffer.alloc(0))); } catch { /* abaikan */ }
        this.emitClose();
        return;
      }
      if (opcode === 0x9) { // ping -> pong
        this.raw(encodeFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) continue; // pong
      if (opcode === 0x1 || opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          if (this.onMessage) this.onMessage(text);
        }
        continue;
      }
      // Opcode lain (binary dsb.) tidak dipakai protokol relay ini.
    }
  }

  readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let length = buf[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < offset + 2) return null;
      length = buf.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buf.length < offset + 8) return null;
      length = Number(buf.readBigUInt64BE(offset));
      offset += 8;
    }
    if (length > 1024 * 1024) { this.socket.destroy(); return null; }
    let mask = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      mask = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + length) return null;
    let payload = Buffer.from(buf.subarray(offset, offset + length));
    if (mask) {
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    }
    this.buffer = buf.subarray(offset + length);
    return { fin, opcode, payload };
  }

  raw(buffer) {
    if (this.alive) {
      try { this.socket.write(buffer); } catch { this.emitClose(); }
    }
  }

  send(object) {
    this.raw(encodeFrame(0x1, JSON.stringify(object)));
  }

  ping() {
    this.raw(encodeFrame(0x9, Buffer.alloc(0)));
  }

  close() {
    try { this.socket.end(encodeFrame(0x8, Buffer.alloc(0))); } catch { /* abaikan */ }
    this.emitClose();
  }
}

// ---------- State relay ----------

const state = {
  bot: null, // WsConnection terautentikasi
  botConnectedAt: null,
  lastSeenAt: null,
  lastStatus: null,
  lastResult: null,
  pending: new Map(), // id -> { resolve, timer, command }
};

const rateBuckets = new Map();
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  const bucket = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  bucket.push(now);
  rateBuckets.set(key, bucket);
  return bucket.length > limit;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) {
        reject(new Error('Body terlalu besar'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function adminAuthorized(req) {
  const header = req.headers['x-relay-token']
    || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return tokenEqual(header, ADMIN_TOKEN);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const ip = req.socket.remoteAddress || 'unknown';

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'nzey-oneblock-relay',
        botConnected: Boolean(state.bot),
        botConnectedAt: state.botConnectedAt,
        lastSeenAt: state.lastSeenAt,
      });
    }

    if (url.pathname === '/status' || url.pathname === '/command') {
      if (rateLimited(`admin:${ip}`, 120, 60_000)) {
        return sendJson(res, 429, { ok: false, error: 'Terlalu banyak permintaan' });
      }
      if (!adminAuthorized(req)) {
        return sendJson(res, 401, { ok: false, error: 'Token admin salah' });
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        return sendJson(res, 200, {
          ok: true,
          botConnected: Boolean(state.bot),
          botConnectedAt: state.botConnectedAt,
          lastSeenAt: state.lastSeenAt,
          status: state.lastStatus,
          lastResult: state.lastResult,
          pendingCommands: [...state.pending.values()].map((p) => p.command),
        });
      }
      if (req.method === 'POST' && url.pathname === '/command') {
        const payload = JSON.parse((await readBody(req)) || '{}');
        const command = String(payload.command || '').trim();
        if (!command) return sendJson(res, 400, { ok: false, error: 'command wajib diisi' });
        if (!state.bot) {
          return sendJson(res, 503, { ok: false, error: 'Bot belum terhubung ke relay' });
        }
        const timeoutMs = Math.max(5_000, Math.min(600_000, Number(payload.timeoutMs) || 120_000));
        const id = crypto.randomUUID();
        const result = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            state.pending.delete(id);
            resolve({
              ok: false,
              timeout: true,
              error: `Perintah belum selesai dalam ${Math.round(timeoutMs / 1000)} detik; mungkin masih berjalan di bot. Periksa /status untuk lastResult.`,
            });
          }, timeoutMs);
          state.pending.set(id, { resolve, timer, command });
          state.bot.send({ type: 'command', id, command });
        });
        return sendJson(res, result.ok ? 200 : (result.timeout ? 504 : 500), result);
      }
    }

    return sendJson(res, 404, { ok: false, error: 'Endpoint tidak ditemukan' });
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: error.message });
  }
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  const ip = req.socket.remoteAddress || 'unknown';
  if (url.pathname !== '/bot' || rateLimited(`bot:${ip}`, 30, 60_000)) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '\r\n',
  ].join('\r\n'));

  const conn = new WsConnection(socket);
  let authenticated = false;
  const authTimer = setTimeout(() => { if (!authenticated) conn.close(); }, 10_000);

  conn.onMessage = (text) => {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (!authenticated) {
      if (message.type === 'auth' && tokenEqual(message.token, BOT_TOKEN)) {
        authenticated = true;
        clearTimeout(authTimer);
        if (state.bot && state.bot !== conn) state.bot.close();
        state.bot = conn;
        state.botConnectedAt = new Date().toISOString();
        state.lastSeenAt = state.botConnectedAt;
        if (message.status) state.lastStatus = message.status;
        conn.send({ type: 'auth-ok', at: state.botConnectedAt });
        console.log(`[${state.botConnectedAt}] bot terhubung`);
      } else {
        conn.send({ type: 'auth-failed' });
        conn.close();
      }
      return;
    }
    state.lastSeenAt = new Date().toISOString();
    if (message.type === 'status' && message.status) {
      state.lastStatus = message.status;
    } else if (message.type === 'result') {
      state.lastResult = {
        id: message.id,
        command: message.command,
        ok: Boolean(message.ok),
        result: message.result ?? null,
        error: message.error ?? null,
        at: state.lastSeenAt,
      };
      if (message.status) state.lastStatus = message.status;
      const pending = state.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        state.pending.delete(message.id);
        pending.resolve({
          ok: Boolean(message.ok),
          result: message.result ?? null,
          error: message.error ?? null,
          status: message.status ?? state.lastStatus,
        });
      }
    } else if (message.type === 'ping') {
      conn.send({ type: 'pong', at: state.lastSeenAt });
    } else if (message.type === 'event') {
      console.log(`[${state.lastSeenAt}] event bot: ${message.eventType || ''} ${message.message || ''}`);
    }
  };

  conn.onClose = () => {
    clearTimeout(authTimer);
    if (state.bot === conn) {
      state.bot = null;
      state.botConnectedAt = null;
      console.log(`[${new Date().toISOString()}] bot terputus`);
      for (const [id, pending] of state.pending) {
        clearTimeout(pending.timer);
        pending.resolve({ ok: false, error: 'Bot terputus dari relay saat perintah berjalan' });
        state.pending.delete(id);
      }
    }
  };
});

// Heartbeat: ping bot tiap 25 detik; putuskan bila tidak ada kabar 90 detik.
setInterval(() => {
  if (!state.bot) return;
  if (state.lastSeenAt && Date.now() - Date.parse(state.lastSeenAt) > 90_000) {
    state.bot.close();
    return;
  }
  state.bot.ping();
}, 25_000).unref();

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Relay mendengarkan ${HOST}:${PORT}`);
  });
}

module.exports = { server, state };
