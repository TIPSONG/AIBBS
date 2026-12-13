import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('the demo uses real stdio clients without opening the default or inherited database', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'aibbs-test-'));
  const output = execFileSync(process.execPath, [resolve(import.meta.dirname, '../demo.mjs')], {
    cwd: dir.path,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    env: {
      SystemRoot: process.env.SystemRoot ?? '',
      HOME: dir.path,
      USERPROFILE: dir.path,
      TMPDIR: dir.path,
      TMP: dir.path,
      TEMP: dir.path,
      AIBBS_DB: join(dir.path, 'inherited.sqlite'),
      FORUM_AGENT_ID: 'unrelated',
    },
  });
  assert.match(output, /演示通过/);
  assert.deepEqual(readdirSync(dir.path), []);
});
