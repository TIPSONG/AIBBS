import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createGateway } from '../server.mjs';
import { gatewayStatus, host } from '../status.mjs';
import { readMagpieRoutes } from '../magpie.mjs';

const secret = () => randomBytes(32).toString('hex');
const env = { AIBBS_GATEWAY_TOKEN: secret(), TEST_UPSTREAM_KEY: secret() };
const headers = { authorization: 'Bearer ' + env.AIBBS_GATEWAY_TOKEN, 'content-type': 'application/json' };
const body = { model: 'assistant', messages: [{ role: 'user', content: 'test text' }] };
const send = (url, data = body, extraHeaders = {}) =>
  fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers: { ...headers, ...extraHeaders },
    body: JSON.stringify(data),
  });

async function listen(t, server) {
  server.listen(0, host);
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const port = server.address().port;
  return { port, url: 'http://' + host + ':' + port };
}

function config(url) {
  return {
    providers: {
      first: { baseUrl: url + '/a/v1/', apiKeyEnv: 'TEST_UPSTREAM_KEY' },
      second: { baseUrl: url + '/b/v1' },
    },
    models: {
      assistant: [
        { provider: 'first', model: 'model-a' },
        { provider: 'second', model: 'model-b' },
      ],
    },
  };
}

async function setup(t, handler, settings = {}) {
  const calls = [];
  const upstream = await listen(
    t,
    http.createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      calls.push({ path: req.url, headers: req.headers, body: JSON.parse(text) });
      handler(res, calls.length);
    }),
  );
  return { calls, ...(await listen(t, createGateway({ ...config(upstream.url), ...settings }, env))) };
}

test('configuration fails closed for absent keys, unsafe URLs and ambiguous routing', () => {
  const data = config('http://127.0.0.1:1234');
  assert.throws(() => createGateway(data, {}), /TOKEN/);
  assert.throws(() => createGateway(data, { ...env, TEST_UPSTREAM_KEY: env.AIBBS_GATEWAY_TOKEN }), /reuses/);
  for (const url of [
    'http://example.invalid',
    'https://user@example.invalid',
    'file:///dummy',
    'https://example.invalid/?q=1',
  ]) {
    assert.throws(() => createGateway(config(url), env), /HTTPS/);
  }
  data.providers.first.apiKey = 'invalid';
  assert.throws(() => createGateway(data, env), /field/);
  delete data.providers.first.apiKey;
  data.models.assistant[0].provider = 'missing';
  assert.throws(() => createGateway(data, env), /provider/);
});

test('the model API checks local credentials and input before contacting a provider', async (t) => {
  const { url, calls } = await setup(t, (res) => res.end());
  assert.equal((await fetch(url + '/v1/models')).status, 401);
  assert.equal((await send(url, body, { origin: 'https://example.invalid' })).status, 403);
  assert.equal((await send(url, body, { authorization: 'Bearer ' + secret() })).status, 401);
  assert.equal((await send(url, { ...body, model: 'missing' })).status, 404);
  assert.equal((await send(url, null)).status, 400);
  assert.equal((await send(url, { ...body, stream: 'true' })).status, 400);
  assert.equal((await send(url, { ...body, content: 'x'.repeat(2 * 1024 * 1024) })).status, 413);
  assert.equal((await send(url, body, { 'content-type': 'text/plain' })).status, 415);
  const models = await (await fetch(url + '/v1/models', { headers })).json();
  assert.deepEqual(
    models.data.map((m) => m.id),
    ['assistant'],
  );
  assert.equal(calls.length, 0);
});

test('JSON forwarding maps the alias and drops inbound headers and private response headers', async (t) => {
  const { url, calls, port } = await setup(t, (res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'private=value' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  const response = await send(
    url,
    { ...body, temperature: 0.1 },
    { cookie: 'local=value', 'x-extra': 'hidden' },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal((await response.json()).choices[0].message.content, 'ok');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/a/v1/chat/completions');
  assert.deepEqual(calls[0].body, { ...body, model: 'model-a', temperature: 0.1 });
  assert.equal(calls[0].headers.authorization, 'Bearer ' + env.TEST_UPSTREAM_KEY);
  assert.equal(calls[0].headers.cookie, undefined);
  assert.equal(calls[0].headers['x-extra'], undefined);
  const status = await gatewayStatus(port);
  assert.equal(status.online, true);
  assert.deepEqual(status.models, ['assistant']);
  assert.equal(status.routes[0].model, 'assistant');
  assert.equal(status.routes[0].attempts[0].provider, 'first');
  const raw = await (await fetch(url + '/_aibbs/status')).text();
  for (const value of [...Object.values(env), body.messages[0].content, '127.0.0.1', 'model-a']) {
    assert(!raw.includes(value));
  }
});

test('SSE reaches the client before completion, after a 503 fallback', { timeout: 5000 }, async (t) => {
  let stream;
  const { url, calls, port } = await setup(t, (res, n) => {
    if (n === 1) return res.writeHead(503).end('do not relay');
    stream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('data: {"part":1}\n\n');
  });
  const response = await send(url, { ...body, stream: true });
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.equal((await reader.read()).value, 'data: {"part":1}\n\n');
  stream.end('data: [DONE]\n\n');
  assert.equal((await reader.read()).value, 'data: [DONE]\n\n');
  assert.equal((await reader.read()).done, true);
  assert.equal(calls[1].path, '/b/v1/chat/completions');
  assert.equal(calls[1].body.model, 'model-b');
  assert.equal(calls[1].headers.authorization, undefined);
  const status = await gatewayStatus(port);
  assert.deepEqual(
    status.routes[0].attempts.map((t) => t.status),
    [503, 200],
  );
});

test('failed credentials and redirects never forward private details or trigger fallback', async (t) => {
  const { url, calls } = await setup(t, (res, n) => {
    res.writeHead(n === 1 ? 401 : 302, { Location: '/hidden' }).end('private details');
  });
  for (const status of [401, 502]) {
    const response = await send(url);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('location'), null);
    assert(!(await response.text()).includes('private details'));
  }
  assert.equal(calls.length, 2);
});

test('a timeout before headers allows the next route', { timeout: 5000 }, async (t) => {
  const { url, port } = await setup(
    t,
    (res, n) => {
      if (n === 2) res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    },
    { timeoutMs: 300 },
  );
  const response = await send(url);
  assert.equal(response.status, 200);
  await response.json();
  const status = await gatewayStatus(port);
  assert.deepEqual(
    status.routes[0].attempts.map((t) => t.status),
    [504, 200],
  );
});

test('a broken stream never replays a partially delivered request', { timeout: 5000 }, async (t) => {
  let stream;
  const { url, calls } = await setup(t, (res) => {
    stream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('data: hello\n\n');
  });
  const response = await send(url, { ...body, stream: true });
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  stream.destroy();
  await assert.rejects(reader.read());
  assert.equal(calls.length, 1);
});

test('canceling a request closes its pending upstream without fallback', { timeout: 5000 }, async (t) => {
  const pending = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const { url, calls, port } = await setup(t, (res) => {
    res.once('close', closed.resolve);
    pending.resolve();
  });
  const client = new AbortController();
  const response = fetch(url + '/v1/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: client.signal,
  });
  await pending.promise;
  client.abort();
  await assert.rejects(response, { name: 'AbortError' });
  await closed.promise;
  assert.equal(calls.length, 1);
  assert.equal((await gatewayStatus(port)).routes[0].status, 499);
});

test('only the most recent 32 routes are retained', async (t) => {
  const { url, port } = await setup(t, (res, n) => {
    if (n === 1) return res.writeHead(429).end();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
  await (await send(url)).json();
  const first = (await gatewayStatus(port)).routes[0];
  assert.deepEqual(
    first.attempts.map((t) => t.status),
    [429, 200],
  );
  for (let i = 0; i < 32; i++) await (await send(url)).json();
  const status = await gatewayStatus(port);
  assert.equal(status.routes.length, 32);
  assert(!status.routes.some((route) => route.id === first.id));
});

test('status reader rejects foreign listeners and strips non-schema fields', async (t) => {
  const { port } = await listen(
    t,
    http.createServer((req, res) => res.end('{}')),
  );
  assert.deepEqual(await gatewayStatus(port), { online: false, port, routes: [], models: [] });
  const fake = await listen(
    t,
    http.createServer((req, res) =>
      res.end(
        JSON.stringify({
          name: 'aibbs-gateway',
          version: 1,
          models: ['demo', '<invalid>'],
          routes: [
            {
              id: 'a',
              model: 'demo',
              at: new Date().toISOString(),
              extra: 'sensitive',
              attempts: [{ provider: 'upstream', status: 200, ms: 4, extra: 'sensitive' }],
            },
          ],
        }),
      ),
    ),
  );
  const status = await gatewayStatus(fake.port);
  assert.deepEqual(status.models, ['demo']);
  assert.equal(status.routes.length, 1);
  assert(!JSON.stringify(status).includes('sensitive'));
});

test('Magpie adapter requires a scoped ledger entry and a matching completed route', async (t) => {
  const agent = 'sample';
  const token = secret();
  let queries = 0;
  const { port } = await listen(
    t,
    http.createServer((req, res) => {
      const send = (data) => res.end(JSON.stringify(data));
      if (req.url === '/api/hello') return send({ name: 'magpie' });
      if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
      if (req.url.startsWith('/v1/magpie/usage/requests?'))
        return send({
          rows: [
            { agent, route_id: 10, session: 'session-one' },
            { agent, route_id: 11, session: 'session-mismatch' },
            { agent, route_id: 12, session: 'hidden', client: 'other' },
            { agent: 'other', route_id: 13, session: 'hidden' },
          ],
        });
      queries++;
      send({
        route: {
          id: 10,
          asked: 'demo',
          time: new Date().toISOString(),
          done: true,
          status: 200,
          tries: [{ model: 'model-a', status: 200, ms: 10, fail: 'sensitive' }],
        },
      });
    }),
  );
  const result = await readMagpieRoutes({ port, agent, token });
  assert.equal(queries, 2);
  assert.equal(result.length, 1);
  assert.equal(result[0].id, '10');
  assert.equal(result[0].attempts[0].provider, 'model-a');
  assert.doesNotMatch(JSON.stringify(result), /session|sensitive/);
});
