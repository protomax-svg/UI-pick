#!/usr/bin/env node
// UI Pick bridge — receives edits from the browser and hands them to an agent.
//
//   ui-pick [--project DIR] [--port 7777]        HTTP: saves to DIR/.ui-edits/, runs claude / codex
//   ui-pick mcp [--project DIR] [--port 7777]    the same + an MCP server (stdio) for an open Claude Code session
//
// Override the agent commands ({prompt} is replaced with the prompt):
//   UIPICK_CLAUDE_CMD='claude -p {prompt} --permission-mode acceptEdits'
//   UIPICK_CODEX_CMD='codex exec --full-auto {prompt}'
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const VERSION = '0.2.0';
const argv = process.argv.slice(2);
const opt = { _: [] };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    opt[k] = v !== undefined ? v : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
  } else opt._.push(a);
}
if (opt.help || opt.h) {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 11).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(0);
}

const MODE = opt._[0] === 'mcp' ? 'mcp' : 'serve';
const PORT = Number(opt.port || process.env.UIPICK_PORT || 7777);
const PROJECT = path.resolve(opt.project || process.cwd());
const DIR = path.join(PROJECT, '.ui-edits');
const EXT = path.join(__dirname, '..', 'extension');
const DEMO = path.join(__dirname, 'demo.html');
// in MCP mode stdout carries the protocol — log to stderr only
const log = (...a) => (MODE === 'mcp' ? console.error : console.log)('[ui-pick]', ...a);

const AGENTS = {
  claude: process.env.UIPICK_CLAUDE_CMD || 'claude -p {prompt} --permission-mode acceptEdits',
  codex: process.env.UIPICK_CODEX_CMD || 'codex exec --full-auto {prompt}',
};

// ───────────────────────── batch storage ─────────────────────────
function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true });
  const gi = path.join(DIR, '.gitignore');
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, '*\n');
}

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
};

const metaPath = (id) => path.join(DIR, id, 'meta.json');
const readMeta = (id) => { try { return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')); } catch { return null; } };
const writeMeta = (id, m) => fs.writeFileSync(metaPath(id), JSON.stringify(m, null, 2));
const rel = (p) => path.relative(PROJECT, p) || '.';

function saveBatch(body) {
  ensureDir();
  let id = stamp();
  for (let i = 2; fs.existsSync(path.join(DIR, id)); i++) id = `${stamp()}-${i}`;
  const dir = path.join(DIR, id);
  fs.mkdirSync(path.join(dir, 'shots'), { recursive: true });
  let md = String(body.markdown || '');
  const shots = [];
  for (const s of body.shots || []) {
    const m = /^data:image\/(png|jpeg);base64,(.+)$/.exec(s.data || '');
    if (!m) continue;
    const file = path.join(dir, 'shots', `${s.n}.${m[1] === 'jpeg' ? 'jpg' : 'png'}`);
    fs.writeFileSync(file, Buffer.from(m[2], 'base64'));
    shots.push({ n: s.n, file: rel(file) });
    md = md.split(`{{shot:${s.id}}}`).join(`\`${rel(file)}\``);
  }
  md = md.replace(/^- Screenshot: \{\{shot:[^}]+\}\}\n?/gm, '');
  const reqFile = path.join(dir, 'request.md');
  fs.writeFileSync(reqFile, md);
  fs.writeFileSync(path.join(dir, 'annotations.json'), JSON.stringify(body.annotations || [], null, 2));
  fs.writeFileSync(path.join(DIR, 'latest.md'), md);
  const meta = {
    id, agent: body.agent, origin: body.origin, createdAt: new Date().toISOString(),
    count: (body.annotations || []).length, shots, file: rel(reqFile), state: 'pending',
  };
  writeMeta(id, meta);
  return meta;
}

function listBatches(state) {
  if (!fs.existsSync(DIR)) return [];
  return fs.readdirSync(DIR).filter((n) => fs.existsSync(metaPath(n))).sort()
    .map(readMeta).filter((m) => m && (!state || m.state === state));
}

// ───────────────────────── running the agent ─────────────────────────
const queue = [];
let running = null;

function agentPrompt(meta) {
  return `Make the UI edits described in ${meta.file} — read the whole file` +
    (meta.shots.length ? ` (element screenshots are in ${path.dirname(meta.file)}/shots/, look at them)` : '') +
    '. At the end, give a short report for each edit number.';
}

function enqueue(meta) {
  meta.state = 'waiting';
  writeMeta(meta.id, meta);
  queue.push(meta.id);
  pump();
}

function pump() {
  if (running || !queue.length) return;
  const id = queue.shift();
  const meta = readMeta(id);
  if (!meta) return pump();
  const tpl = AGENTS[meta.agent];
  const prompt = agentPrompt(meta);
  const parts = tpl.split(/\s+/).filter(Boolean);
  const args = parts.slice(1).map((p) => (p === '{prompt}' ? prompt : p));
  if (!parts.includes('{prompt}')) args.push(prompt);
  log(`▶ ${meta.agent}: ${meta.count} edit(s) → ${parts[0]} ${parts.slice(1).join(' ')}`);
  meta.state = 'running';
  meta.startedAt = new Date().toISOString();
  writeMeta(id, meta);
  const logFile = fs.createWriteStream(path.join(DIR, id, 'agent.log'));
  let tail = '';
  const child = spawn(parts[0], args, { cwd: PROJECT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  running = { id, child };
  const onData = (stream) => (d) => {
    logFile.write(d);
    tail = (tail + d.toString()).slice(-4000);
    if (MODE === 'serve') stream.write(d); else process.stderr.write(d);
  };
  child.stdout.on('data', onData(process.stdout));
  child.stderr.on('data', onData(process.stderr));
  const finish = (code, err) => {
    if (!running || running.id !== id) return;
    running = null;
    logFile.end();
    const m = readMeta(id) || meta;
    m.finishedAt = new Date().toISOString();
    m.exitCode = code;
    m.state = code === 0 && !err ? 'done' : 'error';
    m.summary = tail.trim().slice(-1500);
    if (err) m.error = err;
    writeMeta(id, m);
    log(m.state === 'done' ? `✓ ${meta.agent} finished (${id})` : `✗ ${meta.agent}: ${err || 'exit code ' + code}`);
    pump();
  };
  child.on('error', (e) => finish(-1, e.code === 'ENOENT' ? `command "${parts[0]}" not found in PATH` : String(e.message)));
  child.on('close', (code) => finish(code));
}

// ───────────────────────── HTTP ─────────────────────────
function allowedOrigin(o) {
  if (!o) return false;
  return /^(chrome|moz|safari-web)-extension:\/\//.test(o) ||
    /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+\.localhost|[a-z0-9.-]+\.test)(:\d+)?$/i.test(o);
}

function overlayBundle(req) {
  const host = `http://${req.headers.host || '127.0.0.1:' + PORT}`;
  const files = ['presets.js', 'main-world.js', 'content.js'].map((f) => fs.readFileSync(path.join(EXT, f), 'utf8'));
  return `/* UI Pick overlay (script-tag mode) */\nglobalThis.__UIPICK_HOST = { bridgeUrl: ${JSON.stringify(host)} };\n` + files.join('\n;\n');
}

function readBody(req, limit = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('request too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const url = new URL(req.url, 'http://x');
  const send = (code, obj, type = 'application/json; charset=utf-8') => {
    const h = { 'content-type': type, 'cache-control': 'no-store' };
    if (allowedOrigin(origin)) { h['access-control-allow-origin'] = origin; h.vary = 'Origin'; }
    res.writeHead(code, h);
    res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
  };
  try {
    if (req.method === 'OPTIONS') {
      if (!allowedOrigin(origin)) return send(403, { error: 'origin not allowed' });
      res.writeHead(204, {
        'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET,POST',
        'access-control-allow-headers': 'content-type', 'access-control-max-age': '600',
        'access-control-allow-private-network': 'true', vary: 'Origin',
      });
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(200, { ok: true, version: VERSION, mode: MODE, project: PROJECT, pending: listBatches('pending').length, running: running && running.id });
    }
    if (req.method === 'GET' && url.pathname === '/overlay.js') {
      return send(200, overlayBundle(req), 'text/javascript; charset=utf-8');
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/demo')) {
      return send(200, fs.readFileSync(DEMO, 'utf8'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      const m = readMeta(String(url.searchParams.get('id') || '').replace(/[^\w-]/g, ''));
      if (!m) return send(404, { error: 'no such batch' });
      return send(200, { id: m.id, state: m.state, exitCode: m.exitCode, summary: m.summary, error: m.error });
    }
    if (req.method === 'POST' && url.pathname === '/edits') {
      // Only the extension or local dev pages: a site from the internet must not be able to start an agent
      // (browsers always send Origin on a POST from a page; it is missing for Firefox's extension background and curl).
      if (origin && !allowedOrigin(origin)) return send(403, { error: 'origin not allowed: ' + origin });
      const body = JSON.parse(await readBody(req));
      const agent = ['claude', 'codex'].includes(body.agent) && MODE === 'serve' ? body.agent : 'queue';
      body.agent = agent;
      const meta = saveBatch(body);
      log(`📥 ${meta.count} edit(s) → ${meta.file}${agent === 'queue' ? ' (waiting for an agent)' : ''}`);
      if (agent === 'queue') return send(200, { ok: true, id: meta.id, file: meta.file, state: 'queued-for-session' });
      enqueue(meta);
      return send(200, { ok: true, id: meta.id, file: meta.file, state: running && running.id === meta.id ? 'running' : 'waiting' });
    }
    send(404, { error: 'not found' });
  } catch (e) {
    send(500, { error: String(e.message || e) });
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    log(`port ${PORT} is busy — HTTP not started (another ui-pick already running?).` + (MODE === 'mcp' ? ' MCP tools still read .ui-edits/.' : ''));
    if (MODE === 'serve') process.exit(1);
  } else log('HTTP error:', e.message);
});

server.listen(PORT, '127.0.0.1', () => {
  log(`v${VERSION} · project: ${PROJECT}`);
  log(`listening on http://127.0.0.1:${PORT}  ·  demo: http://127.0.0.1:${PORT}/demo`);
  if (MODE === 'serve') {
    log('Claude Code / Codex runs started from the extension happen here. Edits are saved to .ui-edits/');
    log(`without the extension: <script src="http://127.0.0.1:${PORT}/overlay.js"></script> on a dev page`);
  }
});

// ───────────────────────── MCP (stdio) ─────────────────────────
if (MODE === 'mcp') {
  const TOOLS = [
    {
      name: 'get_ui_edits',
      description: 'Get new UI edits the user marked in the browser with UI Pick (elements, chosen UX patterns, comments, screenshots). Returns a markdown task and images; returned edits are marked as taken. Call it when the user says "pick up the edits", "UI edits", "what I marked".',
      inputSchema: {
        type: 'object',
        properties: {
          include_screenshots: { type: 'boolean', description: 'Return element screenshots as images (default true)' },
          peek: { type: 'boolean', description: 'Only look, do not mark as taken' },
        },
      },
    },
    {
      name: 'ui_edits_status',
      description: 'How many UI edits are waiting in the UI Pick queue and where they are.',
      inputSchema: { type: 'object', properties: {} },
    },
  ];

  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

  function callTool(name, args) {
    if (name === 'ui_edits_status') {
      const p = listBatches('pending');
      return { content: [{ type: 'text', text: p.length ? `${p.length} batch(es) waiting: ${p.map((m) => `${m.file} (${m.count} edit(s))`).join(', ')}` : 'No new UI edits. The last file is .ui-edits/latest.md (if any).' }] };
    }
    if (name === 'get_ui_edits') {
      const p = listBatches('pending');
      if (!p.length) return { content: [{ type: 'text', text: 'No new UI edits. Ask the user to mark elements (Ctrl+Shift+X in the browser) and choose "Send → To an open session".' }] };
      const content = [];
      for (const m of p) {
        content.push({ type: 'text', text: `<!-- ${m.file} -->\n` + fs.readFileSync(path.join(PROJECT, m.file), 'utf8') });
        if (args.include_screenshots !== false) {
          for (const s of m.shots.slice(0, 12)) {
            try {
              const data = fs.readFileSync(path.join(PROJECT, s.file)).toString('base64');
              content.push({ type: 'text', text: `Screenshot for edit #${s.n} (${s.file}):` });
              content.push({ type: 'image', data, mimeType: s.file.endsWith('.jpg') ? 'image/jpeg' : 'image/png' });
            } catch { /* file was deleted */ }
          }
        }
        if (!args.peek) { m.state = 'taken'; m.takenAt = new Date().toISOString(); writeMeta(m.id, m); }
      }
      return { content };
    }
    throw Object.assign(new Error('unknown tool ' + name), { code: -32602 });
  }

  function handle(msg) {
    const { id, method, params } = msg;
    const reply = (result) => id !== undefined && out({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => id !== undefined && out({ jsonrpc: '2.0', id, error: { code, message } });
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: (params && params.protocolVersion) || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'ui-pick', version: VERSION },
          instructions: 'UI Pick: the user marks UI elements in the browser and picks UX patterns. When they ask to pick up or apply UI edits, call get_ui_edits and do the task it returns.',
        });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call':
        try { return reply(callTool(params.name, params.arguments || {})); } catch (e) { return fail(e.code || -32603, e.message); }
      default:
        if (method && method.startsWith('notifications/')) return undefined;
        return fail(-32601, 'method not found: ' + method);
    }
  }

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try { handle(JSON.parse(line)); } catch (e) { log('bad message:', e.message); }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

process.on('SIGINT', () => { if (running) running.child.kill('SIGINT'); process.exit(0); });
