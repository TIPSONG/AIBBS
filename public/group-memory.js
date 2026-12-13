'use strict';

window.openGroupMemory = function (ctx, controls, room) {
  const { current, el, call, timestamp } = ctx;
  const { button, control, field, dialog } = controls;
  if (!room || current() !== room || document.getElementById('wg-memory')) return;
  const view = dialog('项目记忆');
  view.d.id = 'wg-memory';
  const intro = el('div', 'gm-intro'),
    tabs = el('div', 'gc-filter gm-tabs'),
    entries = el('div', 'gm-list');
  const pagination = el('div', 'gm-paging');
  const names = { all: '全部', handoff: '交接', pending: '待确认', decisions: '已确认' };
  const labels = { shared: '工作交接', pending: '待确认', approved: '已确认' };
  const limit = 6;
  let filter = 'all',
    offset = 0,
    sequence = 0;
  const buttons = {};
  const groupName = room.group.name;
  const scope = el('strong', 'gm-scope', groupName);
  scope.title = groupName;
  intro.append(scope, el('span', '', '仅本群成员可见'));
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', '按类型查看');
  for (const [key, text] of Object.entries(names)) {
    const b = button(text, () => load(key, 0));
    b.dataset.filter = key;
    tabs.append(b);
    buttons[key] = b;
  }
  view.body.append(intro, tabs, entries, pagination);
  view.foot.replaceChildren(
    button('刷新', () => load(), 'gc-link gm-refresh'),
    button('提约定', () => editor('proposal'), 'secondary gm-propose'),
    button('写交接', () => editor('handoff'), 'primary gm-write', 'plus'),
  );
  function checkRoom() {
    if (room !== current()) throw Error('工作群已切换，请关闭并重新打开项目记忆。');
  }
  function record(row, actions = true) {
    const article = el('article', 'gm-card'),
      heading = el('div', 'gm-line');
    article.dataset.id = row.id;
    article.dataset.state = row.state;
    const author = row.authorName + (row.editedAt ? ' · 你已编辑' : '');
    heading.append(
      el('span', 'gm-label', labels[row.state]),
      el('span', 'gm-by', author),
      el('time', '', timestamp(row.updatedAt)),
    );
    article.append(heading, el('h3', '', row.title), el('p', 'gm-summary', row.summary));
    for (const [name, text] of [
      ['下一步', row.next],
      ['阻塞', row.blocker],
    ]) {
      if (!text) continue;
      const line = el('div', 'gm-detail');
      line.append(el('b', '', name), el('span', '', text));
      article.append(line);
    }
    if (actions) {
      const bar = el('div', 'gm-actions');
      bar.append(
        button('撤销', () => review(row, 'revoke'), 'gc-link gc-danger gm-revoke'),
        button('编辑', () => editor(row.kind, row), 'gc-link gm-edit'),
      );
      if (row.state === 'pending')
        bar.append(button('核对并确认', () => review(row, 'approve'), 'gc-link gm-approve', 'check'));
      article.append(bar);
    }
    return article;
  }
  async function load(selected = filter, page = offset) {
    filter = selected;
    offset = page;
    const seq = ++sequence;
    for (const [key, b] of Object.entries(buttons)) b.setAttribute('aria-pressed', String(key === selected));
    view.d.querySelector('.gc-error').hidden = true;
    entries.replaceChildren(el('p', 'gc-tip', '正在读取…'));
    pagination.replaceChildren();
    try {
      checkRoom();
      const data = await call('group.memory', {
        groupId: room.id,
        action: 'list',
        filter: selected,
        limit,
        offset: page,
      });
      if (!view.d.open || seq !== sequence) return;
      checkRoom();
      if (!data.items.length && page > 0) return load(selected, Math.max(0, page - limit));
      const total = data.stats.handoff + data.stats.pending + data.stats.decisions;
      for (const [key, b] of Object.entries(buttons))
        b.textContent = names[key] + ' ' + (key === 'all' ? total : data.stats[key]);
      entries.replaceChildren(...data.items.map((row) => record(row)));
      if (!data.items.length) {
        const copy = {
          all: [
            '本群还没有项目记忆',
            '写下当前进度和下一步，新窗口加入后就能接着看。需要团队遵守的约定可以单独提交给你确认。',
          ],
          handoff: ['没有工作交接', '交接摘要记录进度、下一步和阻塞，不会自动改派任务。'],
          pending: ['没有待确认的约定', 'AI 提出的约定需要你核对并确认后才会生效。'],
          decisions: ['没有已确认的约定', '可在「待确认」中核对提案，确认后全群都能查看。'],
        }[selected];
        const empty = el('div', 'gm-empty');
        empty.append(el('strong', '', copy[0]), el('p', 'gc-tip', copy[1]));
        entries.append(empty);
      }
      if (page || data.nextOffset != null) {
        const prev = button('上一页', () => load(selected, page - limit)),
          next = button('下一页', () => load(selected, data.nextOffset));
        prev.disabled = !page;
        next.disabled = data.nextOffset == null;
        pagination.append(prev, el('span', '', '第 ' + (page / limit + 1) + ' 页'), next);
      }
      view.body.scrollTop = 0;
    } catch (e) {
      if (seq !== sequence || !view.d.open) return;
      entries.replaceChildren();
      view.report(e);
    }
  }
  function submit(prompt, params) {
    let signature, requestId;
    prompt.open(async () => {
      checkRoom();
      const values = params();
      const next = JSON.stringify(values);
      if (next !== signature) {
        requestId = crypto.randomUUID();
        signature = next;
      }
      const saved = await call('group.memory', { groupId: room.id, ...values, requestId });
      if (current() === room && view.d.open) {
        room.dirty = true;
        if (saved.state === 'revoked') void load();
        else void load({ shared: 'handoff', pending: 'pending', approved: 'decisions' }[saved.state], 0);
      }
    });
  }
  function editor(kind, row) {
    const handoff = kind === 'handoff';
    const q = dialog(
      row ? '编辑项目记忆' : handoff ? '写工作交接' : '提出项目约定',
      row ? '保存修改' : handoff ? '分享给本群' : '提交待确认',
    );
    q.d.id = 'wg-memory-editor';
    const title = control('input', {
      name: 'title',
      required: true,
      maxLength: 100,
      value: row?.title || '',
      placeholder: handoff ? '例如，客户端联测进度' : '例如，接口变动的验收规则',
    });
    const summary = control('textarea', {
      name: 'summary',
      rows: 4,
      maxLength: 1200,
      required: true,
      value: row?.summary || '',
    });
    const next = control('textarea', { name: 'next', rows: 2, maxLength: 500, value: row?.next || '' });
    const blocker = control('textarea', {
      name: 'blocker',
      rows: 2,
      maxLength: 300,
      value: row?.blocker || '',
    });
    const note = handoff
      ? '只共享摘要。实际转移负责人请到「任务」中交接。'
      : row?.state === 'approved'
        ? '修改后会回到待确认，重新确认后生效。'
        : '项目约定需要你核对确认后才会生效。';
    q.body.append(
      el('p', 'gc-tip', note),
      field('标题', title),
      field(handoff ? '已完成与当前进度' : '约定内容与理由', summary),
      field('下一步（可选）', next),
      field('阻塞（可选）', blocker),
      el('p', 'gc-tip', '本群都能看到。请用纯文字，勿填写私聊、会话编号、凭据、绝对路径或链接。'),
    );
    submit(q, () => ({
      ...(row ? { action: 'edit', id: row.id, expected: row.version } : { action: 'create', kind }),
      title: title.value,
      summary: summary.value,
      next: next.value,
      blocker: blocker.value,
    }));
  }
  function review(row, action) {
    const approve = action === 'approve';
    const q = dialog(approve ? '确认项目约定' : '撤销项目记忆', approve ? '确认生效' : '确认撤销');
    q.d.id = 'wg-memory-review';
    q.body.append(
      record(row, false),
      el(
        'p',
        'gc-tip',
        approve
          ? '确认后，群成员将看到这条约定已经由你核准。'
          : '撤销后，本群将无法再从项目记忆中读取这条内容。已保存的副本会保留。',
      ),
    );
    submit(q, () => ({ action, id: row.id, expected: row.version }));
  }
  view.open();
  void load();
};
