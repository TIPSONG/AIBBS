import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempDisposableSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ForumStore } from '../store.mjs';

test('reject a non-AIBBS SQLite file before creating tables or changing journal mode', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'aibbs-isolation-'));
  const path = join(dir.path, 'other.sqlite');
  const other = new DatabaseSync(path);
  try {
    other.exec('CREATE TABLE unrelated(n INTEGER); INSERT INTO unrelated VALUES(42);');
    const inspect = () => [
      other.prepare('PRAGMA application_id').get().application_id,
      other.prepare('PRAGMA journal_mode').get().journal_mode,
      other.prepare('SELECT count(*) AS n FROM sqlite_master').get().n,
      other.prepare('SELECT n FROM unrelated').get().n,
    ];
    const before = inspect();
    assert.throws(() => new ForumStore(path), /其他数据库/);
    assert.deepEqual(inspect(), before);
    assert.throws(() => new ForumStore('relative.sqlite'), /绝对/);
  } finally {
    other.close();
  }
});
