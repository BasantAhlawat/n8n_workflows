// HTTP bridge: lets n8n (in Docker) call the GitHub Copilot CLI that is installed and logged in on the host.
// Text-only by design: shell/write tools and built-in MCP servers are disabled, and the CLI runs in an empty working directory.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* .env is optional if vars are already set */ }

const HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const PORT = Number(process.env.BRIDGE_PORT || 8787);
const TOKEN = process.env.BRIDGE_TOKEN;
const MAX_CONCURRENCY = Number(process.env.BRIDGE_MAX_CONCURRENCY || 2);
const DEFAULT_TIMEOUT_SEC = Number(process.env.BRIDGE_TIMEOUT_SEC || 120);
const MAX_PROMPT_CHARS = 20000;
const MAX_BODY_BYTES = 100 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_RE = /^[A-Za-z0-9._-]{1,64}$/;

if (!TOKEN || TOKEN.length < 16) {
  console.error('BRIDGE_TOKEN (>=16 chars) must be set in the environment or ../.env');
  process.exit(1);
}

const WORKDIR = path.join(__dirname, 'workdir');
fs.mkdirSync(WORKDIR, { recursive: true });

function resolveCopilotCommand() {
  if (process.env.COPILOT_BIN) return { cmd: process.env.COPILOT_BIN, pre: [] };
  if (process.platform === 'win32' && process.env.APPDATA) {
    const loader = path.join(process.env.APPDATA, 'npm', 'node_modules', '@github', 'copilot', 'npm-loader.js');
    if (fs.existsSync(loader)) return { cmd: process.execPath, pre: [loader] };
  }
  return { cmd: 'copilot', pre: [] };
}
const COPILOT = resolveCopilotCommand();

let running = 0;

function killTree(child) {
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  else child.kill('SIGKILL');
}

function runCopilot({ prompt, model, sessionId, timeoutSec }) {
  return new Promise((resolve, reject) => {
    const args = [
      ...COPILOT.pre,
      '-p', prompt,
      '-s', '--no-ask-user',
      '--output-format', 'json',
      '--disable-builtin-mcps',
      '--deny-tool=shell', '--deny-tool=write',
    ];
    if (model) args.push('--model', model);
    if (sessionId) args.push(`--resume=${sessionId}`);

    const env = { ...process.env };
    delete env.BRIDGE_TOKEN;

    const child = spawn(COPILOT.cmd, args, { cwd: WORKDIR, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutSec * 1000);

    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(Object.assign(new Error(`Copilot CLI timed out after ${timeoutSec}s`), { status: 504 }));

      let answer = '';
      let result = null;
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.startsWith('{')) continue;
        let evt;
        try { evt = JSON.parse(line); } catch { continue; }
        if (evt.type === 'assistant.message' && evt.data?.content) answer = evt.data.content;
        else if (evt.type === 'result') result = evt;
      }
      if (code !== 0 || !answer) {
        return reject(Object.assign(new Error(`Copilot CLI failed (exit ${code}): ${stderr.trim().slice(0, 500) || 'no answer returned'}`), { status: 502 }));
      }
      resolve({
        result: answer,
        sessionId: result?.sessionId ?? null,
        premiumRequests: result?.usage?.premiumRequests ?? null,
        durationMs: result?.usage?.sessionDurationMs ?? null,
      });
    });
  });
}

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

function authorized(req) {
  const given = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${TOKEN}`);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') return send(res, 200, { status: 'ok', running });
    if (!authorized(req)) return send(res, 401, { error: 'Unauthorized' });
    if (req.method !== 'POST' || req.url !== '/ask') return send(res, 404, { error: 'Use POST /ask' });

    const { prompt, model, sessionId, timeoutSec } = await readJson(req);
    if (typeof prompt !== 'string' || !prompt.trim()) return send(res, 400, { error: '"prompt" (string) is required' });
    if (prompt.length > MAX_PROMPT_CHARS) return send(res, 400, { error: `"prompt" exceeds ${MAX_PROMPT_CHARS} characters` });
    if (model != null && (typeof model !== 'string' || !MODEL_RE.test(model))) return send(res, 400, { error: 'Invalid "model"' });
    if (sessionId != null && (typeof sessionId !== 'string' || !UUID_RE.test(sessionId))) return send(res, 400, { error: 'Invalid "sessionId"' });
    const timeout = Math.min(Math.max(Number(timeoutSec) || DEFAULT_TIMEOUT_SEC, 5), 600);

    if (running >= MAX_CONCURRENCY) return send(res, 429, { error: 'Too many concurrent requests, retry shortly' });
    running++;
    try {
      const out = await runCopilot({ prompt, model: model || undefined, sessionId: sessionId || undefined, timeoutSec: timeout });
      send(res, 200, out);
    } finally {
      running--;
    }
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`copilot-bridge listening on http://${HOST}:${PORT} (copilot: ${COPILOT.cmd} ${COPILOT.pre.join(' ')})`);
});
