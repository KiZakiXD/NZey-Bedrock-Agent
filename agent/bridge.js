'use strict';

const http = require('http');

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

function dashboardHtml() {
  return `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>N'Zey OneBlock Agent</title>
<style>
body{font-family:system-ui,sans-serif;background:#111827;color:#e5e7eb;margin:0;padding:24px}
main{max-width:900px;margin:auto} .card{background:#1f2937;border-radius:16px;padding:18px;margin:14px 0}
button,input{font:inherit;border-radius:10px;border:1px solid #4b5563;padding:10px 12px}
button{background:#2563eb;color:white;cursor:pointer} input{background:#111827;color:white;width:min(560px,80%)}
pre{white-space:pre-wrap;word-break:break-word;background:#030712;padding:14px;border-radius:12px;max-height:55vh;overflow:auto}
</style></head><body><main>
<h1>N'Zey OneBlock Agent</h1>
<div class="card"><strong>Perintah</strong><p>Contoh: status, follow NamaKamu, mine 64, deposit, build platform, stop</p>
<input id="command" placeholder="mine 64"> <button onclick="sendCommand()">Kirim</button>
<p id="result"></p></div>
<div class="card"><strong>Status</strong><pre id="status">Memuat...</pre></div>
</main><script>
async function refresh(){const r=await fetch('/api/status');document.getElementById('status').textContent=JSON.stringify(await r.json(),null,2)}
async function sendCommand(){const command=document.getElementById('command').value;const r=await fetch('/api/command',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command})});document.getElementById('result').textContent=JSON.stringify(await r.json());refresh()}
refresh();setInterval(refresh,3000);
</script></body></html>`;
}

function startBridge({ config, getStatus, onCommand, store }) {
  const token = config.bridge.token || '';
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (token && req.headers['x-nzey-token'] !== token && url.searchParams.get('token') !== token) {
        return sendJson(res, 401, { ok: false, error: 'Token bridge salah' });
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(dashboardHtml());
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        return sendJson(res, 200, { ok: true, status: getStatus() });
      }
      if (req.method === 'POST' && url.pathname === '/api/command') {
        const payload = JSON.parse(await readBody(req) || '{}');
        if (!payload.command) return sendJson(res, 400, { ok: false, error: 'command wajib diisi' });
        const result = await onCommand(String(payload.command), 'bridge');
        return sendJson(res, 200, { ok: true, result });
      }
      return sendJson(res, 404, { ok: false, error: 'Endpoint tidak ditemukan' });
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: error.message });
    }
  });

  server.listen(config.bridge.port, config.bridge.host, () => {
    store.event('bridge', `Dashboard lokal: http://${config.bridge.host}:${config.bridge.port}`);
  });
  server.on('error', (error) => store.event('error', `Bridge gagal: ${error.message}`));
  return server;
}

module.exports = { startBridge };
