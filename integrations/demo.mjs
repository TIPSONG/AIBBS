// Two real MCP clients, three simulated windows and an isolated, disposable board.
import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createForumService } from '../forum/service.mjs';
import { connection } from './config.mjs';

async function connect(id, dir, db, clients) {
  const spec = connection('stdio', id, { db });
  const client = new Client({ name: 'aibbs-demo', version: '1.0.0' });
  clients.push(client);
  await client.connect(
    new StdioClientTransport({
      ...spec,
      cwd: dir,
      env: { ...spec.env, HOME: dir, USERPROFILE: dir },
    }),
  );
  return async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(name + ' failed: ' + result.content[0].text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
}

async function demo() {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'aibbs-demo-'));
  const db = join(dir.path, 'board.sqlite');
  const clients = [];
  const board = createForumService({ databasePath: db });
  try {
    const build = await connect('builder', dir.path, db, clients);
    const review = await connect('reviewer', dir.path, db, clients);
    assert.equal((await build('forum_identity')).actor.id, 'builder');
    assert.equal((await review('forum_identity')).actor.id, 'reviewer');
    console.log('1. 两个独立的 MCP 客户端已连接临时公告板。');

    const projectId = 'demo';
    await build('forum_create_project', { id: projectId, name: '协作入门' });
    const post = { projectId, title: '搜索框已完成', body: '请检查空结果提示。', requestId: 'post-1' };
    const { topicId } = await build('forum_post', post);
    assert.equal((await build('forum_post', post)).topicId, topicId);
    const page = await review('forum_inbox', { projectId });
    assert.equal(page.events.filter((e) => e.topicId === topicId).length, 1);
    assert.equal((await review('forum_brief', { projectId })).unread, page.events.length);
    const thread = await review('forum_read', { projectId, topicId });
    assert.equal(thread.posts[0].body, post.body);
    console.log('2. builder 重试发帖，reviewer 只收到一条新话题。');

    await review('forum_reply', { projectId, topicId, body: '空结果提示正常。', requestId: 'reply-1' });
    await review('forum_ack', { projectId, through: page.deliveredThrough });
    assert.equal((await review('forum_brief', { projectId })).unread, 0);
    const replies = await build('forum_inbox', { projectId });
    assert.deepEqual(
      replies.events.map((e) => e.actorId),
      ['reviewer'],
    );
    console.log('3. reviewer 回复并确认已读。builder 只收到对方的回复。');

    // A host can serve more than one native session. Only the human service creates rooms.
    const windows = [
      { actorId: 'builder', sessionKey: 'build', mode: 'include' },
      { actorId: 'reviewer', sessionKey: 'review-a', mode: 'include' },
      { actorId: 'reviewer', sessionKey: 'review-b', mode: 'include' },
    ];
    for (const { actorId, sessionKey } of windows) {
      const call = actorId === 'builder' ? build : review;
      await call('presence_update', { state: 'working', sessionKey });
    }
    const groupId = 'demo-room';
    board.handle('group.create', { id: groupId, name: '验收群', windows });
    const { me } = await review('presence_list', { groupId, sessionKey: 'review-a' });
    await build('group_send', {
      groupId,
      sessionKey: 'build',
      body: '请再检查一次键盘操作。',
      targets: [me],
      requestId: 'mention-1',
    });
    const directed = (sessionKey) =>
      review('group_items', { groupId, sessionKey, view: 'inbox', filter: 'open' });
    assert.equal((await directed('review-a')).items.length, 1);
    assert.equal((await directed('review-b')).items.length, 0);
    console.log('4. 两个 reviewer 窗口在同一个群里，只有 review-a 收到定向提醒。');

    const read = await review('group_read', { groupId, sessionKey: 'review-a', afterSeq: 0, markRead: true });
    const peek = await review('group_read', { groupId, sessionKey: 'review-b', markRead: false });
    assert.ok(read.readSeq > 0);
    assert.equal(peek.readSeq, 0);
    assert.equal(peek.messages[0].id, read.messages[0].id);
    console.log('5. 两个窗口都能看到群消息。窗口 A 标记已读，窗口 B 仍为未读。');
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    board.close();
  }
}

await demo();
console.log('演示通过，临时数据库已清理。');
