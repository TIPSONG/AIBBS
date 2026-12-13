import http from 'node:http';
import https from 'node:https';
import { hash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { compileConfig } from './config.mjs';
import { host, port, validPort } from './status.mjs';

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}
function error(res, status, code) {
  json(res, status, { error: { code, message: code, type: 'gateway_error' } });
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) {
      req.resume();
      return undefined;
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function send(route, body, signal) {
  const data = Buffer.from(JSON.stringify({ ...body, model: route.model }));
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': data.length,
    Accept: body.stream ? 'text/event-stream' : 'application/json',
    'Accept-Encoding': 'identity',
  };
  if (route.key) headers.Authorization = 'Bearer ' + route.key;
  const client = route.url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(
      route.url,
      {
        method: 'POST',
        headers,
        signal,
        agent: false,
      },
      resolve,
    );
    req.on('error', reject);
    req.end(data);
  });
}

const elapsed = (start) => Math.round(performance.now() - start);
const retry = (code) => code === 408 || code === 429 || code >= 500;

async function forward(res, body, targets, timeoutMs, history) {
  const start = performance.now();
  const canceled = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) canceled.abort();
  });
  const route = {
    id: randomUUID(),
    at: new Date().toISOString(),
    model: body.model,
    status: 502,
    ms: 0,
    attempts: [],
  };
  try {
    for (const target of targets) {
      if (canceled.signal.aborted) break;
      const attempt = { provider: target.provider, status: 502, ms: 0 };
      const began = performance.now();
      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([deadline, canceled.signal]);
      route.attempts.push(attempt);
      try {
        const upstream = await send(target, body, signal);
        const code = upstream.statusCode;
        if (code < 200 || code >= 300) {
          // Upstream error text and redirects can expose credentials or private addresses.
          upstream.destroy();
          attempt.status = route.status = code;
          if (retry(code)) continue;
          if (code < 400) route.status = 502;
          break;
        }
        const type = body.stream ? 'text/event-stream' : 'application/json';
        if (upstream.headers['content-type']?.split(';')[0].trim().toLowerCase() !== type) {
          upstream.destroy();
          attempt.status = route.status = 502;
          break;
        }
        attempt.status = route.status = code;
        res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' });
        // Once any successful response is committed, retries would duplicate output.
        await pipeline(upstream, res, { signal });
        return;
      } catch {
        attempt.status = route.status = deadline.aborted ? 504 : canceled.signal.aborted ? 499 : 502;
        if (res.headersSent || res.destroyed) {
          res.destroy();
          return;
        }
      } finally {
        attempt.ms = elapsed(began);
      }
    }
    if (!res.destroyed) error(res, route.status, 'upstream_failed');
  } finally {
    route.ms = elapsed(start);
    history.unshift(route);
    if (history.length > 32) history.pop();
  }
}

export function createGateway(config, env = process.env) {
  const { token, models, timeoutMs } = compileConfig(config, env);
  const history = [];
  const digest = (s) => hash('sha256', s, 'buffer');
  const auth = digest('Bearer ' + token);
  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const validHost = [host, 'localhost'].some(
      (name) => req.headers.host === name + ':' + req.socket.localPort,
    );
    if (!validHost || req.headers.origin !== undefined || req.headers['sec-fetch-site'] === 'cross-site') {
      return error(res, 403, 'local_clients_only');
    }
    if (req.method === 'GET' && req.url === '/_aibbs/status') {
      return json(res, 200, {
        name: 'aibbs-gateway',
        version: 1,
        models: [...models.keys()],
        routes: history,
      });
    }
    if (!timingSafeEqual(auth, digest(req.headers.authorization ?? ''))) {
      return error(res, 401, 'invalid_token');
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      const data = [...models.keys()].map((id) => ({ id, object: 'model', created: 0, owned_by: 'aibbs' }));
      return json(res, 200, { object: 'list', data });
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return error(res, 404, 'not_found');
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      return error(res, 415, 'expected_json');
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      return error(res, 400, 'invalid_json');
    }
    if (body === undefined) return error(res, 413, 'body_too_large');
    if (
      !Array.isArray(body?.messages) ||
      body.messages.length === 0 ||
      (body.stream !== undefined && typeof body.stream !== 'boolean')
    )
      return error(res, 400, 'invalid_request');
    const targets = models.get(body.model);
    if (!targets) return error(res, 404, 'unknown_model');
    if (!res.destroyed) await forward(res, body, targets, timeoutMs, history);
  }
  return http.createServer({ requestTimeout: 30000, headersTimeout: 15000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) error(res, 500, 'internal_error');
      else res.destroy();
    });
  });
}

if (import.meta.main) {
  try {
    if (!validPort(port)) throw new Error('Invalid AIBBS_GATEWAY_PORT');
    if (!process.env.AIBBS_GATEWAY_CONFIG) throw new Error('Set AIBBS_GATEWAY_CONFIG to a local JSON file');
    let config;
    try {
      config = JSON.parse(readFileSync(process.env.AIBBS_GATEWAY_CONFIG, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('Cannot read AIBBS_GATEWAY_CONFIG as JSON');
    }
    const server = createGateway(config);
    server.once('error', () => {
      console.error('Cannot bind the gateway to the requested loopback port.');
      process.exitCode = 1;
    });
    server.listen(port, host, () => console.log('AIBBS gateway http://' + host + ':' + port + '/v1'));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
