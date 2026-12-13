import test from 'node:test';
import assert from 'node:assert/strict';
import { createForumService } from '../service.mjs';

const agent = { id: 'tester', name: '测试', role: 'agent' };
function room(t, options) {
  const { handle, store, close } = createForumService({ databasePath: ':memory:' });
  t.after(close);
  const { group } = handle('group.create', { id: 'lab', name: 'Lab', ...options });
  const { groups } = store;
  const join = (sessionKey, projectDir) => {
    store.touch(agent, 'gemini');
    groups.updatePresence({ state: 'working', sessionKey, projectDir }, agent, 'gemini');
  };
  const member = (sessionKey) => groups.list({ sessionKey }, agent).groups.some((g) => g.id === group.id);
  return { groups, handle, join, member, groupId: group.id };
}

test('an empty one-seat room admits a new identity exactly once', (t) => {
  const { join, member, groups, groupId, handle } = room(t, { onePerPerson: true });
  assert.ok(groups.group(groupId).onePerPerson);
  join('first');
  join('second');
  assert.ok(member('first'));
  assert.ok(!member('second'));
  handle('group.setWindow', { groupId, actorId: agent.id, sessionKey: 'second', mode: 'include' });
  assert.ok(!member('first'));
  assert.ok(member('second'));
});

test('directory membership is component-aware and per-window overrides win', (t) => {
  const { join, member, groupId, handle } = room(t, { projectDir: '/work/Demo' });
  join('a', '/work/Demo/examples');
  join('b', '/work/Demo2');
  join('c', '/work/demo');
  assert.deepEqual(['a', 'b', 'c'].map(member), [true, false, false]);
  handle('group.setWindow', { groupId, actorId: agent.id, sessionKey: 'a', mode: 'exclude' });
  handle('group.setWindow', { groupId, actorId: agent.id, sessionKey: 'b', mode: 'include' });
  assert.deepEqual(['a', 'b'].map(member), [false, true]);
});

test('two windows can read the same message without sharing progress', (t) => {
  const { join, member, groups, groupId, handle } = room(t, { projectDir: 'C:/Example' });
  join('one', 'c:/example/demo');
  join('two', 'C:/Example');
  assert.ok(member('one') && member('two'));
  const p = { groupId, body: 'Ready', requestId: 'send-1' };
  const msg = handle('group.send', p).message;
  assert.ok(msg.id);
  assert.equal(msg.id, handle('group.send', p).message.id);
  const one = groups.read({ groupId, sessionKey: 'one', afterSeq: 0, markRead: true }, agent);
  const two = groups.read({ groupId, sessionKey: 'two' }, agent);
  assert.equal(one.messages.length, 1);
  assert.equal(two.messages[0].body, 'Ready');
  assert.ok(one.readSeq > 0);
  assert.equal(two.readSeq, 0);
  assert.throws(() => groups.read({ groupId, sessionKey: 'absent' }, agent));
});

test('digest hints are repeat-limited and do not mark messages as read', (t) => {
  const { join, groups, groupId, handle } = room(t, { projectDir: '/work' });
  join('review', '/work/lab');
  handle('group.send', { groupId, body: 'Please review', kind: 'progress', requestId: 'note-1' });
  const input = { sessionKey: 'review' };
  assert.match(groups.takeDigest(input, agent), /Please review/);
  assert.equal(groups.takeDigest(input, agent), '');
  assert.equal(groups.read({ ...input, groupId }, agent).readSeq, 0);
});
