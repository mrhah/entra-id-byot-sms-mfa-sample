'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const MAX_MESSAGES = 100;
const MAX_BODY_BYTES = 64 * 1024;

function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function extractApiKey(req, url) {
    const headerKey = req.headers['x-api-key'];
    if (typeof headerKey === 'string' && headerKey.trim()) return headerKey.trim();
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
        return auth.slice(7).trim();
    }
    const queryKey = url.searchParams.get('apiKey');
    if (typeof queryKey === 'string' && queryKey.trim()) return queryKey.trim();
    return '';
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw.trim()) {
                reject(Object.assign(new Error('Empty body'), { statusCode: 400 }));
                return;
            }
            try {
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    reject(Object.assign(new Error('Body must be a JSON object'), { statusCode: 400 }));
                    return;
                }
                resolve(parsed);
            } catch {
                reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
            }
        });
        req.on('error', reject);
    });
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

const VIEWER_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Entra BYOT Mock SMS 控制台</title>
<style>
  body { font-family: system-ui, -apple-system, Segoe UI, sans-serif; max-width: 900px; margin: 24px auto; padding: 0 16px; background: #0f172a; color: #e2e8f0; }
  h1 { font-size: 1.4rem; margin-bottom: 4px; }
  .sub { color: #94a3b8; font-size: 0.9rem; margin-bottom: 16px; }
  .bar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
  input { flex: 1; min-width: 240px; padding: 8px 12px; border-radius: 6px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; }
  button { padding: 8px 14px; border-radius: 6px; border: none; background: #2563eb; color: #fff; cursor: pointer; font-weight: 600; }
  button.secondary { background: #475569; }
  button.danger { background: #dc2626; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 14px; margin-bottom: 12px; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .otp { font-size: 1.6rem; font-weight: 700; letter-spacing: 3px; color: #38bdf8; font-family: ui-monospace, Consolas, monospace; }
  .badge { font-size: 0.75rem; padding: 2px 8px; border-radius: 999px; background: #0369a1; text-transform: uppercase; }
  .meta { color: #94a3b8; font-size: 0.85rem; margin-top: 6px; }
  .msg { margin-top: 8px; padding: 8px 10px; background: #0f172a; border-radius: 6px; white-space: pre-wrap; }
  #status { color: #fbbf24; font-size: 0.85rem; margin-bottom: 10px; }
</style>
</head>
<body>
  <h1>Entra ID BYOT Mock 短信接收台</h1>
  <div class="sub">仅用于测试租户 MFA 短信/语音联调。输入 API Key 后每 3 秒自动刷新。</div>
  <div class="bar">
    <input id="apiKey" type="password" placeholder="输入 MOCK_API_KEY" />
    <button onclick="saveAndLoad()">连接并刷新</button>
    <button class="secondary" onclick="loadMessages()">手动刷新</button>
    <button class="danger" onclick="clearMessages()">清空记录</button>
  </div>
  <div id="status"></div>
  <div id="list"></div>
<script>
  const keyInput = document.getElementById('apiKey');
  const statusEl = document.getElementById('status');
  const listEl = document.getElementById('list');
  keyInput.value = sessionStorage.getItem('mock_api_key') || '';

  function saveAndLoad() {
    sessionStorage.setItem('mock_api_key', keyInput.value.trim());
    loadMessages();
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }

  function extractOtp(item) {
    if (item.otp) return item.otp;
    const m = String(item.text || '').match(/\\b(\\d{6,8})\\b/);
    return m ? m[1] : '-';
  }

  async function loadMessages() {
    const key = keyInput.value.trim();
    if (!key) { statusEl.textContent = '请先输入 API Key。'; return; }
    try {
      const res = await fetch('/api/messages', { headers: { 'X-API-Key': key } });
      if (!res.ok) { statusEl.textContent = '鉴权失败或请求异常 (HTTP ' + res.status + ')'; return; }
      const data = await res.json();
      statusEl.textContent = '已连接 · 共 ' + data.messages.length + ' 条记录 · 更新时间 ' + new Date().toLocaleTimeString();
      if (!data.messages.length) {
        listEl.innerHTML = '<div class="card">暂未收到任何 MFA 短信/语音请求。请在无痕窗口发起 Entra 登录触发短信验证。</div>';
        return;
      }
      listEl.innerHTML = data.messages.map((item) => {
        const otp = extractOtp(item);
        return '<div class="card">'
          + '<div class="row"><div><span class="badge">' + escapeHtml(item.channel) + '</span> <strong>' + escapeHtml(item.to) + '</strong></div>'
          + '<div><span class="otp">' + escapeHtml(otp) + '</span> '
          + '<button class="secondary" onclick="navigator.clipboard.writeText(\\'' + escapeHtml(otp) + '\\')">复制</button></div></div>'
          + '<div class="msg">' + escapeHtml(item.text) + '</div>'
          + '<div class="meta">ID: ' + escapeHtml(item.id) + ' · 时间: ' + escapeHtml(item.receivedAt) + ' · 状态: ' + escapeHtml(item.status) + '</div>'
          + '</div>';
      }).join('');
    } catch (err) {
      statusEl.textContent = '请求失败: ' + err.message;
    }
  }

  async function clearMessages() {
    const key = keyInput.value.trim();
    if (!key) return;
    await fetch('/api/messages', { method: 'DELETE', headers: { 'X-API-Key': key } });
    loadMessages();
  }

  if (keyInput.value) loadMessages();
  setInterval(() => { if (keyInput.value.trim()) loadMessages(); }, 3000);
</script>
</body>
</html>`;

function createMockSmsServer({ apiKey }) {
    if (!apiKey || typeof apiKey !== 'string') {
        throw new Error('apiKey is required');
    }
    const messages = [];

    return http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const method = (req.method || 'GET').toUpperCase();

        if (method === 'GET' && url.pathname === '/health') {
            return sendJson(res, 200, { status: 'ok', service: 'byot-mock-sms-api' });
        }

        if (method === 'GET' && url.pathname === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end(VIEWER_HTML);
        }

        const providedKey = extractApiKey(req, url);
        if (!constantTimeEqual(providedKey, apiKey)) {
            return sendJson(res, 401, { status: 'UNAUTHORIZED', error: 'Invalid API key' });
        }

        if (method === 'GET' && url.pathname === '/api/messages') {
            return sendJson(res, 200, { count: messages.length, messages });
        }

        if (method === 'DELETE' && url.pathname === '/api/messages') {
            messages.length = 0;
            return sendJson(res, 200, { cleared: true });
        }

        if (method === 'POST' && (url.pathname === '/api/sms' || url.pathname === '/api/voice')) {
            const channel = url.pathname === '/api/voice' ? 'voice' : 'sms';
            let payload;
            try {
                payload = await readJsonBody(req);
            } catch (err) {
                return sendJson(res, err.statusCode || 400, { status: 'REJECTED', error: err.message });
            }

            const to = typeof payload.to === 'string' ? payload.to.trim() : '';
            const text = typeof payload.text === 'string' ? payload.text : '';
            const otp = typeof payload.otp === 'string' ? payload.otp : null;
            const locale = typeof payload.locale === 'string' ? payload.locale : null;
            const correlationId = typeof payload.correlationId === 'string' ? payload.correlationId : null;

            if (!to || !text.trim()) {
                return sendJson(res, 400, { status: 'REJECTED', error: 'to and text are required' });
            }

            const messageId = `mock-${crypto.randomUUID()}`;
            let status = 'ACCEPTED';
            let httpStatus = 200;

            if (to.endsWith('0000')) {
                status = 'BLOCKED';
                httpStatus = 200;
            } else if (to.endsWith('4290')) {
                status = 'THROTTLED';
                httpStatus = 429;
            }

            messages.unshift({
                id: messageId,
                channel,
                to,
                text,
                otp,
                locale,
                correlationId,
                status,
                receivedAt: new Date().toISOString(),
            });
            if (messages.length > MAX_MESSAGES) {
                messages.length = MAX_MESSAGES;
            }

            return sendJson(res, httpStatus, {
                status,
                messageId,
                channel,
            });
        }

        return sendJson(res, 404, { status: 'NOT_FOUND', error: 'Route not found' });
    });
}

if (require.main === module) {
    const port = Number(process.env.PORT || 8080);
    const apiKey = process.env.MOCK_API_KEY || 'dev-mock-api-key';
    if (!process.env.MOCK_API_KEY) {
        console.warn('[warn] MOCK_API_KEY not set; using default development key.');
    }
    const server = createMockSmsServer({ apiKey });
    server.listen(port, () => {
        console.log(`BYOT Mock SMS API listening on port ${port}`);
    });
}

module.exports = { createMockSmsServer };
