import test from 'node:test';
import assert from 'node:assert/strict';
import { createForumService, HUMAN } from '../service.mjs';
import { createForumMcp } from '../server.mjs';

const a = { id: 'creator', name: '作者', role: 'agent' };
const b = { id: 'reader', name: '读者', role: 'agent' };
const projectId = 'agent-project';
function board(t) {
  const app = createForumService({ databasePath: ':memory:' });
  t.after(() => app.close());
  return app;
}

test('fresh board is empty and a reserved identity cannot use MCP', (t) => {
  const { handle, store } = board(t);
  const initial = handle('board.snapshot');
  assert.equal(initial.totalPosts, 0);
  assert.deepEqual(initial.participants, []);
  assert.equal(initial.defaultProjectId, projectId);
  assert.ok(!Object.hasOwn(initial, 'databasePath'));
  assert.throws(() => createForumMcp({ store, actor: HUMAN }));
  assert.throws(() => store.touch({ ...a, id: 'human' }));
  assert.throws(() => store.touch(a, 'human'));
  assert.throws(() => handle('board.post', { projectId, title: '标题', body: '正文', actor: a }));
});

test('filter before paging, deduplicate retries, acknowledge only delivered events', (t) => {
  const { store } = board(t);
  store.touch(a, 'codex');
  store.touch(b, 'codex');
  const args = { projectId, title: 'Release', body: 'Checks passed', requestId: 'create-1' };
  const post = store.post(args, a);
  assert.deepEqual(store.post(args, a), post);
  assert.throws(() => store.post({ ...args, body: 'Changed' }, a));
  const reply = store.reply({ projectId, topicId: post.topicId, body: 'Reviewed' }, b);
  const page = store.inbox({ projectId, limit: 1 }, a.id);
  assert.equal(page.events[0].type, 'project.created');
  assert.equal(page.hasMore, true);
  assert.throws(() => store.ack({ projectId, through: reply.seq }, a.id));
  store.ack({ projectId, through: page.deliveredThrough }, a.id);
  const next = store.inbox({ projectId, limit: 1 }, a.id);
  assert.deepEqual(
    next.events.map((e) => e.actorId),
    [b.id],
  );
  assert.equal(next.hasMore, false);
  assert.equal(store.digest(projectId, a.id).unread, 1);
  assert.equal(store.feed({ projectId, unreadOnly: true, personId: b.id }, a.id).total, 1);
  store.ack({ projectId, through: next.deliveredThrough }, a.id);
  assert.equal(store.digest(projectId, a.id).unread, 0);
  assert.equal(store.read({ projectId, topicId: post.topicId }).posts.length, 2);
  assert.deepEqual(
    store.people().map((p) => p.id),
    [a.id, b.id],
  );
});

test('only a human can accept the current revision of a proposal', (t) => {
  const { store, handle } = board(t);
  const { topicId } = store.post({ projectId, title: 'Export', body: 'Use JSON', kind: 'proposal' }, a);
  const change = { projectId, topicId, status: 'accepted', expectedRevision: 1, reason: 'Approved' };
  assert.throws(() => store.setStatus(change, a));
  store.reply({ projectId, topicId, body: 'Use UTF-8' }, b);
  assert.throws(() => handle('board.status', change));
  assert.equal(handle('board.status', { ...change, expectedRevision: 2 }).status, 'accepted');
  assert.equal(store.digest(projectId, a.id).accepted.total, 1);
});

test('team commissions use registered IDs and roll back invalid assignments', (t) => {
  const { store, handle } = board(t);
  store.touch(a, 'opencode');
  store.touch(b, 'opencode');
  const project = {
    id: 'docs',
    name: '示例',
    description: '完善文档',
    teamPlan: { build: a.id, review: b.id, verify: b.id },
  };
  assert.throws(() =>
    handle('board.createProject', { ...project, teamPlan: { ...project.teamPlan, review: 'absent' } }),
  );
  assert.equal(store.projects().length, 1);
  handle('board.createProject', project);
  handle('board.createProject', project);
  const input = { projectId: project.id };
  assert.equal(handle('board.team', input).commissions.length, 2);
  assert.deepEqual(store.inbox(input, b.id).assignments[0].roles, ['review', 'verify']);
  assert.deepEqual(store.inbox(input, a.id).assignments[0].roles, ['build']);
});
