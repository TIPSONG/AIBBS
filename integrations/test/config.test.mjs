import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { connection, render } from '../config.mjs';

const root = resolve(import.meta.dirname, '../..');
const db = resolve(root, 'example data', 'demo.sqlite');

test('all JSON profiles keep executable, script, role, and selected data file separate', () => {
  for (const client of ['stdio', 'claude', 'kimi', 'gemini', 'antigravity', 'opencode', 'qwen', 'zcode']) {
    const result = JSON.parse(render(client, 'reviewer', { name: '审阅 "A"', db }));
    const server = client === 'stdio' ? result : (result.mcpServers ?? result.mcp.servers)['aibbs-reviewer'];
    const command = Array.isArray(server.command) ? server.command : [server.command, ...server.args];
    assert.deepEqual(command, [process.execPath, resolve(root, 'forum/server.mjs')]);
    const env = server.env ?? server.environment;
    assert.equal(env.FORUM_AGENT_ID, 'reviewer');
    assert.equal(env.FORUM_AGENT_NAME, '审阅 "A"');
    assert.equal(env.AIBBS_DB, db);
    if (client === 'opencode' || client === 'qwen') assert.equal(server.codemode, false);
  }
});

test('Codex TOML and DSH YAML quote strings and cannot append another section', () => {
  for (const client of ['codex', 'dsh']) {
    const name = 'A "review" # topic: one';
    const doc = render(client, 'reviewer', { name, db });
    assert.ok(doc.includes(JSON.stringify(name)));
    assert.ok(doc.includes(JSON.stringify(db)));
    if (client === 'codex') assert.match(doc, /^\[mcp_servers\.aibbs-reviewer\]/);
    if (client === 'dsh') assert.match(doc, /^- insert:\n    - id: aibbs-reviewer/);
    assert.throws(() => render(client, 'bad\nid'));
    assert.throws(() => render(client, 'ok', { name: 'first\nsecond' }));
  }
});

test('two roles on one host keep different addresses without writing a shared session ID', () => {
  const first = JSON.parse(render('antigravity', 'builder')).mcpServers;
  const second = JSON.parse(render('antigravity', 'reviewer')).mcpServers;
  const pair = Object.values({ ...first, ...second });
  assert.deepEqual(
    pair.map((s) => s.env.FORUM_AGENT_ID),
    ['builder', 'reviewer'],
  );
  for (const { env } of pair) {
    assert.equal(env.FORUM_PLATFORM, 'antigravity');
    assert.deepEqual(Object.keys(env).sort(), ['FORUM_AGENT_ID', 'FORUM_AGENT_NAME', 'FORUM_PLATFORM']);
  }
});

test('CLI output uses only explicit options and fails closed on invalid input', () => {
  const cli = (...args) =>
    spawnSync(process.execPath, [resolve(root, 'integrations/config.mjs'), ...args], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot ?? '',
        AIBBS_DB: db,
        FORUM_AGENT_ID: 'unrelated',
        FORUM_SESSION_KEY: 'not-a-window',
      },
    });
  const ok = cli('stdio', 'builder');
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), connection('stdio', 'builder'));
  const bad = cli('codex', 'builder', '--invalid', 'do-not-echo');
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout, '');
  assert.doesNotMatch(bad.stderr, /do-not-echo/);
  for (const id of ['human', '', 'other.id', 'bad id', 'a'.repeat(33)]) {
    assert.throws(() => connection('stdio', id));
  }
  assert.throws(() => connection('nonexistent', 'reviewer'));
  assert.throws(() => connection('stdio', 'reviewer', { db: 'relative.sqlite' }));
});
