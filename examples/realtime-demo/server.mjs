// Zero-dependency local demo server: multi-page app + SSE order book / task stream.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 4410;
const PAGES = new Map([['/', 'index'], ['/admin', 'admin'], ['/login', 'login'], ['/settings', 'settings'], ['/orphan-debug', 'orphan-debug']]);
const STATIC_DIRS = ['client', 'pages'];
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const ROLES = new Set(['anon', 'user', 'admin']);
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

function roleOf(req) {
  const m = /(?:^|;\s*)demo_role=(\w+)/.exec(req.headers.cookie || '');
  return m && ROLES.has(m[1]) ? m[1] : 'anon';
}

function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, ...extra });
  res.end(body);
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 4096) throw new Error('too large');
  }
  return JSON.parse(raw || '{}');
}

// ---- Simulated market + task feed shared by all SSE clients ----
const clients = new Set();
let mid = 100;
let taskSeq = 1;
const TASK_NAMES = ['resize-image', 'send-digest', 'sync-inventory', 'rebuild-index', 'export-report'];

function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(frame);
}

function bookSnapshot() {
  mid = Math.max(1, mid + (Math.random() - 0.5) * 0.6);
  const level = (side, i) => [Math.round((mid + side * (0.05 + i * 0.07)) * 100) / 100, Math.round(Math.random() * 5000) / 1000 + 0.1];
  return {
    last: Math.round(mid * 100) / 100,
    bids: Array.from({ length: 8 }, (_, i) => level(-1, i)),
    asks: Array.from({ length: 8 }, (_, i) => level(1, i)),
  };
}

const timers = [
  setInterval(() => clients.size && broadcast('book', bookSnapshot()), 250),
  setInterval(() => {
    if (!clients.size) return;
    const task = { id: `t${taskSeq++}`, name: TASK_NAMES[taskSeq % TASK_NAMES.length], status: 'running', ms: null };
    broadcast('task', task);
    const ms = 300 + Math.round(Math.random() * 1500);
    setTimeout(() => broadcast('task', { ...task, status: Math.random() < 0.12 ? 'failed' : 'done', ms }), ms);
  }, 700),
];

export function createDemoServer() {
  const indexHtml = fs.readFile(path.join(here, 'index.html'), 'utf8');
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${HOST}`);
      const page = PAGES.get(url.pathname);
      if (req.method === 'GET' && page) {
        return send(res, 200, (await indexHtml).replace('%PAGE%', page), 'text/html; charset=utf-8');
      }
      if (url.pathname === '/api/session' && req.method === 'GET') {
        const current = roleOf(req);
        return send(res, 200, JSON.stringify({ signedIn: current !== 'anon', role: current }), 'application/json');
      }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        const { role } = await readJson(req);
        const next = ROLES.has(role) ? role : 'anon';
        return send(res, 200, JSON.stringify({ role: next }), 'application/json', {
          'Set-Cookie': `demo_role=${next}; Path=/; HttpOnly; SameSite=Lax`,
        });
      }
      if (url.pathname === '/events' && req.method === 'GET') {
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        res.write(`event: book\ndata: ${JSON.stringify(bookSnapshot())}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return undefined;
      }
      const [, dir, ...rest] = url.pathname.split('/');
      if (req.method === 'GET' && STATIC_DIRS.includes(dir) && rest.length) {
        const file = path.resolve(here, dir, ...rest);
        const type = TYPES[path.extname(file)];
        if (type && file.startsWith(path.join(here, dir) + path.sep)) {
          return send(res, 200, await fs.readFile(file), type);
        }
      }
      return send(res, 404, 'Not found');
    } catch (err) {
      if (err?.code === 'ENOENT') return send(res, 404, 'Not found');
      return send(res, 400, 'Bad request');
    }
  });
  server.on('close', () => {
    for (const t of timers) clearInterval(t);
    for (const res of clients) res.end();
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createDemoServer().listen(PORT, HOST, () => {
    console.log(`Realtime demo: http://${HOST}:${PORT}/`);
  });
}
