import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createForumService } from '../forum/service.mjs';

const host = '127.0.0.1';
const maxBody = 10 * 1024 * 1024;
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
const headers = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// Take an immutable snapshot of public assets. Never map user paths to the filesystem.
function assets() {
  const dir = new URL('../public/', import.meta.url);
  const files = new Map();
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const type = types[extname(f.name)];
    if (!type || !f.isFile() || !/^[a-z0-9_-]+\.[a-z]+$/i.test(f.name)) continue;
    files.set('/' + f.name, { type, body: readFileSync(new URL(f.name, dir)) });
  }
  return files;
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function dispatch(req, res, service) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) {
      res.setHeader('Connection', 'close');
      return json(res, 413, { error: '内容过大' });
    }
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof data?.method !== 'string') throw new SyntaxError();
  const result =
    data.method === 'gateway.status'
      ? await (await import('../gateway/status.mjs')).gatewayStatus()
      : service.handle(data.method, data.params);
  json(res, 200, { result });
}

function errorText(error) {
  if (error instanceof SyntaxError || error.name === 'ZodError') return '请求格式或字段不正确';
  if (error.code === 'ERR_SQLITE_ERROR')
    return error.errcode === 1555 ? '标识已存在，请选择另一个名称' : '数据库操作失败，请重试';
  return error.code || !(error instanceof Error) ? '操作失败' : error.message;
}

// The desktop shell and independent MCP processes share SQLite. Only send
// invalidations, never message contents. Reading a page cannot trigger a loop.
function watch(store) {
  const clients = new Set();
  const latest = store.db.prepare('SELECT MAX(seq) AS seq FROM events');
  const version = () => [store.groups.revision(), latest.get().seq];
  let previous = version(),
    lastPing = Date.now(),
    timer;
  function tick() {
    try {
      const current = version();
      const ping = Date.now() - lastPing >= 15000;
      if (ping) lastPing = Date.now();
      for (const client of clients) {
        if (client.writableNeedDrain) {
          client.destroy();
          continue;
        }
        if (ping) client.write(': ping\n\n');
        if (previous[0] !== current[0])
          client.write('data: {"source":"workgroups","type":"groups.changed"}\n\n');
        if (previous[1] !== current[1]) client.write('data: {"source":"board","type":"board.changed"}\n\n');
      }
      previous = current;
    } catch {
      for (const client of clients) client.end();
    }
  }
  return {
    subscribe(res) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write('retry: 2500\n\n');
      if (!clients.size) timer = setInterval(tick, 750);
      clients.add(res);
      res.once('close', () => {
        clients.delete(res);
        if (!clients.size) clearInterval(timer);
      });
    },
    close() {
      clearInterval(timer);
      for (const client of clients) client.end();
    },
  };
}

export async function startServer({ databasePath, port = Number(process.env.AIBBS_PORT ?? 18724) } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('AIBBS_PORT 无效');
  const files = assets();
  const service = createForumService({ databasePath });
  const events = watch(service.store);
  const server = createServer({ requestTimeout: 30000 }, (req, res) => {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    const authority = host + ':' + req.socket.localPort;
    const origin = 'http://' + authority;
    const write = req.method === 'POST';
    if (
      req.headers.host !== authority ||
      ((write || req.headers.origin !== undefined) && req.headers.origin !== origin) ||
      (write &&
        (req.headers['x-workbench-request'] !== '1' ||
          req.headers['content-type']?.split(';')[0].trim() !== 'application/json'))
    ) {
      return json(res, 403, { error: '仅接受本机同源请求' });
    }
    if (write && req.url === '/api/workbench') {
      dispatch(req, res, service).catch((error) => {
        if (!res.headersSent && !res.destroyed) json(res, 400, { error: errorText(error) });
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/api/events') return events.subscribe(res);
    const file = files.get(req.url === '/' ? '/index.html' : req.url);
    if (req.method === 'GET' && file) {
      res.writeHead(200, { 'Content-Type': file.type + '; charset=utf-8' });
      return res.end(file.body);
    }
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    json(res, 404, { error: '未找到资源' });
  });
  try {
    server.listen({ host, port });
    await once(server, 'listening');
  } catch (error) {
    events.close();
    service.close();
    throw error;
  }
  const url = 'http://' + host + ':' + server.address().port;
  let closing;
  return {
    url,
    close() {
      return (closing ??= new Promise((resolve) => {
        events.close();
        server.close(() => {
          service.close();
          resolve();
        });
        server.closeAllConnections();
      }));
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await startServer();
  console.log('AIBBS  ' + app.url);
  process.once('SIGINT', () => app.close());
  process.once('SIGTERM', () => app.close());
}
