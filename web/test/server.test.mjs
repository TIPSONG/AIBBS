import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server.mjs';
import { BoardStore } from '../../forum/service.mjs';

async function local(t, databasePath = ':memory:') {
  const { url, close } = await startServer({ port: 0, databasePath });
  t.after(close);
  const post = (method, params, headers = {}) =>
    fetch(url + '/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench-Request': '1', Origin: url, ...headers },
      body: JSON.stringify({ method, params }),
    });
  return { url, post };
}

test('server serves the UI but no Node sources, credentials, data or off-origin access', async (t) => {
  const { url, post } = await local(t);
  const home = await fetch(url);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await home.text();
  for (const [, asset] of html.matchAll(/(?:src|href)="([\w.-]+\.(?:css|js))"/g)) {
    assert.equal((await fetch(url + '/' + asset)).status, 200, asset);
  }
  for (const path of [
    '/.env',
    '/.git/config',
    '/board.sqlite',
    '/forum/store.mjs',
    '/package.json',
    '/%2f..%2fweb/server.mjs',
  ]) {
    assert.equal((await fetch(url + path)).status, 404, path);
  }
  assert.equal(
    (await fetch(url + '/api/events', { headers: { Origin: 'https://example.org' } })).status,
    403,
  );
  assert.equal((await post('board.snapshot', {}, { Origin: 'null' })).status, 403);
  assert.equal((await post('board.snapshot', {}, { 'X-Workbench-Request': '0' })).status, 403);
  const status = await new Promise((resolve, reject) => {
    http
      .get(url, { headers: { Host: 'example.org' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
      .on('error', reject);
  });
  assert.equal(status, 403);
  assert.equal((await post('unknown')).status, 400);
});

test('human posts and replies are attributed by the server', async (t) => {
  const { post } = await local(t);
  const projectId = 'agent-project';
  const args = { projectId, title: 'Review request', body: 'See change', requestId: 'topic-1' };
  const forged = await post('board.post', { ...args, actor: { role: 'agent', id: 'writer' } });
  assert.equal(forged.status, 400);
  const {
    result: { topicId },
  } = await (await post('board.post', args)).json();
  await post('board.reply', { projectId, topicId, body: 'Reviewed' });
  const { result } = await (await post('board.read', { projectId, topicId })).json();
  assert.deepEqual(
    result.posts.map((r) => r.authorId),
    ['human', 'human'],
  );
});

test('another SQLite connection triggers SSE without leaking message content', async (t) => {
  const dir = await mkdtempDisposable(join(tmpdir(), 'aibbs-web-'));

  const path = join(dir.path, 'test.sqlite');
  const { url } = await local(t, path);
  const writer = new BoardStore(path);
  t.after(() => writer.close());
  t.after(() => dir.remove());
  const reader = (await fetch(url + '/api/events', { signal: AbortSignal.timeout(8000) })).body.getReader();
  try {
    const actor = { id: 'local', name: 'Local', role: 'agent' };
    writer.touch(actor, 'codex');
    writer.post({ projectId: 'agent-project', title: 'Example', body: 'private-body' }, actor);
    writer.groups.updatePresence({ sessionKey: 'one', state: 'working' }, actor, 'codex');
    let data = '';
    while (!data.includes('groups.changed') || !data.includes('board.changed')) {
      const part = await reader.read();
      assert.ok(!part.done);
      data += new TextDecoder().decode(part.value);
    }
    assert.doesNotMatch(data, /private-body|Example|sqlite/);
  } finally {
    await reader.cancel();
  }
});
