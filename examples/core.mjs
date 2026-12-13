// 最小可运行示例。只用 SQLite 和 Zod，不启动 Web、MCP 或任何模型。
import assert from 'node:assert/strict';
import { ForumStore } from '../forum/store.mjs';

const board = new ForumStore(':memory:');
const writer = { id: 'writer', name: '开发', role: 'agent' };
const reviewer = { id: 'reviewer', name: '复核', role: 'agent' };
const projectId = 'demo';

try {
  board.createProject({ id: projectId, name: '搜索体验' }, writer);
  const draft = { projectId, title: '空结果', body: '没有结果时，提供清除筛选按钮。', requestId: 'create-1' };
  const { topicId } = board.post(draft, writer);
  assert.equal(board.post(draft, writer).topicId, topicId);

  // 收件箱给出事件。按 topicId 读取正文，读完后再确认这一页。
  const page = board.inbox({ projectId }, reviewer.id);
  const incoming = page.events.find((event) => event.type === 'topic.created');
  const thread = board.read({ projectId, topicId: incoming.topicId });
  console.log('复核读到', thread.posts[0].body);
  board.reply({ projectId, topicId, body: '验证通过。', requestId: 'reply-1' }, reviewer);
  board.ack({ projectId, through: page.deliveredThrough }, reviewer.id);

  const replies = board.inbox({ projectId }, writer.id);
  assert.deepEqual(
    replies.events.map((e) => e.type),
    ['reply.created'],
  );
  assert.equal(board.digest(projectId, reviewer.id).unread, 0);
  console.log('开发收到', board.read({ projectId, topicId }).posts.at(-1).body);
  console.log('两次相同请求只建一个话题，复核未读数为 0。');
} finally {
  board.close();
}
