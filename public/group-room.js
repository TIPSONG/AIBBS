'use strict';

window.createGroupRoom = function (ctx) {
  const {
    $,
    el,
    call,
    refresh,
    current,
    timestamp,
    renderDraft,
    draftFor,
    messageNode,
    error,
    visible,
    states,
    seatHolds,
    inactive,
  } = ctx;
  const controls = window.createGroupControls(ctx);
  const { button, icon, editTask, name, showFile, state, statuses, answer, receipts, bytes } = controls;
  const nav = el('nav', 'gc-tabs'),
    heading = $('title').closest('.wg-heading'),
    tabs = {};
  nav.setAttribute('aria-label', '工作群内容');
  const pane = el('div', 'gc-pane');
  pane.id = 'wg-pane';
  pane.hidden = true;
  const top = el('div', 'gc-pane-top'),
    list = el('div', 'gc-list'),
    pages = el('div', 'gc-pages');
  pane.append(top, list, pages);
  $('stream').before(pane);
  for (const [id, title, glyph] of [
    ['chat', '消息', 'chat'],
    ['topics', '话题', 'thread'],
    ['tasks', '任务', 'tasks'],
    ['inbox', '提醒', 'inbox'],
    ['activity', '动态', 'activity'],
  ]) {
    const tab = button(title, () => change(id), 'gc-tab', glyph);
    tabs[id] = tab;
    tab.id = 'wg-tab-' + id;
    tab.dataset.tab = id;
    tab.title = title;
    const count = el('span');
    count.hidden = true;
    tab.append(count);
    nav.append(tab);
  }
  heading.append(nav);
  heading.classList.add('gc-heading');
  function badge(tab, count) {
    const node = tab.querySelector('span');
    node.hidden = !count;
    node.textContent = count > 99 ? '99+' : String(count || '');
  }
  function chrome(room) {
    const view = room?.view || 'chat';
    const thread = view === 'thread';
    const plain = view === 'chat';
    for (const [id, b] of Object.entries(tabs)) {
      b.setAttribute('aria-pressed', String(view === id || (thread && id === 'topics')));
      b.disabled = !room;
    }
    pane.hidden = plain;
    pane.classList.toggle('gc-thread', thread);
    $('stream').hidden = !plain;
    $('compose').hidden = !plain && !thread;
    if (!plain || !room || room.readSeq >= room.after) $('newer').hidden = true;
    badge(tabs.tasks, room?.stats?.active);
    badge(tabs.inbox, room?.stats?.pending);
    badge(tabs.chat, !plain && room?.group?.unread);
  }
  function reset(room) {
    if (room) {
      room.view = 'chat';
      room.page = 0;
      room.dirty = true;
      room.members = [];
    }
    list.replaceChildren();
    top.replaceChildren();
    pages.replaceChildren();
    chrome(room);
  }
  function change(view, { id, offset = 0, filter, back, taskId } = {}) {
    const room = current();
    if (!room) return;
    room.viewSeq = (room.viewSeq || 0) + 1;
    if (view === 'thread') {
      room.parent = back || { view: room.view, offset: room.page, filter: room.filter, taskId: room.taskId };
      room.thread = id;
      room.replies = new Map();
      room.older = null;
    } else {
      room.thread = null;
      room.parent = null;
      room.replies = null;
    }
    room.view = view;
    room.taskId = taskId;
    room.page = offset;
    room.filter = filter || (view === 'tasks' && !taskId ? 'open' : 'all');
    room.activityTasks = null;
    room.draft = draftFor(room.id, room.thread);
    room.dirty = true;
    room.paintedVersion = null;
    room.paintKey = null;
    room.request = (room.request || 0) + 1;
    error('action-error');
    list.replaceChildren();
    pages.replaceChildren();
    top.replaceChildren();
    chrome(room);
    renderDraft();
    if (view === 'chat') {
      $('stream').scrollTop = $('stream').scrollHeight;
      refresh();
    } else {
      list.append(el('div', 'gc-empty', '正在读取…'));
      void load(room);
    }
  }
  function discuss(room, message) {
    if (current() === room) change('thread', { id: message.rootId || message.id });
  }
  function target(session) {
    const room = current();
    if (!room || !room.members.some((s) => s.address === session.address)) return;
    if (!['thread', 'chat'].includes(room.view)) change('chat');
    const draft = room.draft;
    if (draft.sending) return;
    if (!draft.targets.some((t) => t.address === session.address)) {
      if (draft.targets.length >= 8) return error('action-error', '一次最多提醒 8 个窗口。');
      draft.targets.push({ address: session.address, label: name(room, session.address, '', true) });
    }
    renderDraft();
    $('body').focus();
  }
  function goBack(room) {
    if (room === current()) change(room.parent?.view || 'topics', room.parent || {});
  }
  function applyStats(room, stats) {
    if (stats) room.stats = stats;
    chrome(room);
  }
  function urgent(room, m) {
    return m.receipts?.find((r) => r.target === room.me && !r.response);
  }
  function decorations(node, m, room, thread = false) {
    const signature = JSON.stringify([
      m.rootId,
      m.replyCount,
      m.receipts,
      m.files,
      m.quotedName,
      m.quotedText,
      m.taskId,
      m.taskState,
    ]);
    if (node.gcSignature === signature) return;
    node.gcSignature = signature;
    node.querySelector(':scope > .gc-tail')?.remove();
    const tail = el('div', 'gc-tail');
    const route = el('div', 'gc-receipts');
    if (m.receipts?.length) {
      for (const r of m.receipts) {
        const title = name(room, r.target, r.name);
        const b = button('@' + title + ' · ' + state(r), () => receipts(room, m), 'gc-receipt');
        b.dataset.done = String(!!(r.readAt || r.response));
        b.title = '查看定向提醒回执';
        route.append(b);
      }
      tail.append(route);
    }
    if (m.files?.length) {
      const files = el('div', 'gc-files');
      for (const f of m.files) {
        const file = button(
          f.removedAt ? '附件已撤回' : f.name + ' · ' + bytes(f.size),
          () => showFile(room, f),
          'gc-file',
          'file',
        );
        file.disabled = !!f.removedAt;
        files.append(file);
      }
      tail.append(files);
    }
    const bar = el('div', 'gc-inline');
    if (!thread) {
      const b = button(
        m.replyToId ? '回到话题' : m.replyCount ? m.replyCount + ' 条回复' : '展开话题',
        () => discuss(room, m),
        'gc-link gc-thread-link',
        'thread',
      );
      if (m.replyCount) b.classList.add('gc-count');
      bar.append(b);
    }
    if (m.taskId)
      bar.append(
        button(
          '查看任务 · ' + statuses[m.taskState],
          () => change('tasks', { taskId: m.taskId }),
          'gc-link gc-task-link',
          'tasks',
        ),
      );
    else
      bar.append(
        button(
          '转任务',
          () => editTask(room, { source: m, after: () => change('tasks') }),
          'gc-link gc-to-task',
          'tasks',
        ),
      );
    const own = urgent(room, m);
    if (own) {
      if (own.offerTaskId) {
        bar.append(
          button('接手', () => answer(room, m, 'accept'), 'gc-link gc-accept', 'check'),
          button('退回', () => answer(room, m, 'decline'), 'gc-link gc-decline'),
        );
      } else {
        if (!own.readAt) bar.append(button('标为已读', () => answer(room, m, 'read'), 'gc-link gc-mark'));
        bar.append(button('确认收到', () => answer(room, m, 'respond'), 'gc-link gc-respond', 'check'));
      }
    }
    tail.append(bar);
    node.append(tail);
    if (m.replyToId && m.quotedName) {
      const quote = node.querySelector('.wg-quote');
      if (quote) quote.textContent = m.quotedName + ' · ' + m.quotedText;
    }
  }
  function updateVisible(room, watch) {
    if (!watch) return;
    const stream = $('stream'),
      stick = room.view === 'chat' && stream.scrollHeight - stream.scrollTop - stream.clientHeight < 36;
    const threadNodes =
      room.view === 'thread'
        ? new Map([...list.querySelectorAll('[data-message-id]')].map((n) => [n.dataset.messageId, n]))
        : null;
    for (const [id, meta] of Object.entries(watch)) {
      const msg = room.messages.get(id);
      if (msg?.el) {
        Object.assign(msg, meta);
        decorations(msg.el, msg, room);
      }
      const reply = room.replies?.get(id);
      if (reply && threadNodes?.has(id)) {
        Object.assign(reply, meta);
        decorations(threadNodes.get(id), reply, room, true);
      }
    }
    if (stick) stream.scrollTop = stream.scrollHeight;
  }
  function filterBar(room, values) {
    const group = el('div', 'gc-filter');
    for (const [k, v] of Object.entries(values)) {
      const b = button(v, () => change(room.view, { filter: k }), 'gc-link');
      b.dataset.filter = k;
      b.setAttribute('aria-pressed', String(room.filter === k));
      group.append(b);
    }
    return group;
  }
  function taskNode(room, t) {
    const item = el('article', 'gc-task'),
      head = el('div', 'gc-task-top');
    item.dataset.task = t.id;
    const flag = el('span', 'gc-state', statuses[t.state]);
    flag.dataset.state = t.state;
    head.append(flag, el('strong', '', t.title));
    const meta = el('div', 'gc-inline');
    const owner = name(room, t.owner, t.ownerName);
    meta.append(el('span', 'gc-owner', owner), el('time', '', timestamp(t.updatedAt)));
    item.append(head);
    if (t.note) item.append(el('p', 'gc-task-note', t.note));
    if (t.offerId) {
      const mark = el('p', 'gc-offer', '等待 ' + name(room, t.offeredTo, t.offeredName) + ' 确认接手');
      mark.prepend(icon('share'));
      item.append(mark);
    }
    const bar = el('div', 'gc-actions');
    bar.append(button('讨论', () => discuss(room, { id: t.sourceId }), 'gc-link', 'thread'));
    if (!t.offerId) {
      if (!['done', 'cancelled'].includes(t.state) && room.members.some((s) => s.address !== t.owner))
        bar.append(
          button('交接', () => editTask(room, { task: t, mode: 'handoff' }), 'gc-link gc-handoff', 'share'),
        );
      bar.append(
        button(
          t.state === 'review' ? '验收' : '更新',
          () => editTask(room, { task: t }),
          'gc-link gc-update',
        ),
      );
    } else {
      if (t.offeredTo === room.me) {
        bar.append(
          button('接手', () => answer(room, { id: t.offerId, body: t.title }, 'accept'), 'gc-link gc-accept'),
          button(
            '退回',
            () => answer(room, { id: t.offerId, body: t.title }, 'decline'),
            'gc-link gc-decline',
          ),
        );
      }
      bar.append(
        button('撤回邀请', () => editTask(room, { task: t, mode: 'withdraw' }), 'gc-link gc-withdraw'),
      );
    }
    meta.append(bar);
    item.append(meta);
    return item;
  }
  function topicNode(room, m) {
    const item = button('', () => discuss(room, m), 'gc-topic');
    const meta = el('div', 'gc-inline');
    meta.append(
      el('strong', '', name(room, m.address, m.authorName)),
      el('time', '', timestamp(m.createdAt)),
      el('span', 'gc-topic-count', m.replyCount ? m.replyCount + ' 条回复' : '展开话题'),
      icon('arrow'),
    );
    item.append(meta, el('p', '', m.body));
    if (m.files.length) item.append(el('small', '', m.files.length + ' 个附件'));
    return item;
  }
  function message(room, m) {
    const node = messageNode(m, room, true);
    if (room.view === 'inbox') {
      const go = button('查看话题', () => discuss(room, m), 'gc-link', 'thread');
      node.querySelector('.gc-inline')?.prepend(go);
    }
    return node;
  }
  function activityTask(room, t) {
    const open = button('', () => change('tasks', { taskId: t.id }), 'gc-flow-task');
    open.dataset.flowTask = t.id;
    const state = el('span', 'gc-state', statuses[t.state]);
    state.dataset.state = t.state;
    const text = el('span', 'gc-flow-title');
    text.append(el('strong', '', t.title));
    if (t.offerId) {
      const to = name(room, t.offeredTo, t.offeredName + '（已离群）');
      text.append(el('span', 'gc-hold', '等待 ' + to + ' 确认接手'));
    } else if (t.state === 'review') text.append(el('span', 'gc-hold', '等待你验收'));
    else if (t.state === 'blocked' && t.note) text.append(el('span', 'gc-hold', t.note));
    open.append(state, text, icon('arrow'));
    return open;
  }
  function activityOwner(room, { session: s, owner, assigned, fallback }) {
    const item = el('article', 'gc-flow-row'),
      main = el('div', 'gc-flow-main'),
      line = el('div', 'gc-inline');
    const label = name(room, owner, fallback);
    item.dataset.owner = owner;
    const person = window.BoardPeople?.resolve({
      authorId: s?.personId || s?.actorId || owner,
      authorName: label,
    });
    const avatar = el('span', 'gc-flow-avatar', person?.mark || Array.from(label)[0]);
    avatar.setAttribute('aria-hidden', 'true');
    if (person?.portrait) {
      const img = el('img');
      img.src = 'assets/avatars/' + person.portrait + '.webp';
      img.alt = '';
      img.loading = 'lazy';
      img.onerror = () => img.remove();
      avatar.append(img);
    }
    line.append(el('strong', '', label));
    main.append(line);
    if (s) {
      const status = el(
        'span',
        'gc-flow-state',
        s.effectiveState === 'waiting_user' ? '等你确认' : states[s.effectiveState] || '状态未知',
      );
      status.dataset.state = s.effectiveState;
      const time = el('time', '', timestamp(s.lastHeartbeatAt) + ' 上报');
      time.dateTime = s.lastHeartbeatAt;
      const remind = button('提醒', () => target(s), 'gc-link gc-flow-direct', 'mention');
      remind.setAttribute('aria-label', '提醒 ' + name(room, owner, '', true));
      line.append(status, time, remind);
      const progress = [s.taskTitle, s.stage, s.effectiveState === 'done' && s.lastResult]
        .filter(Boolean)
        .join(' · ');
      if (progress) main.append(el('p', 'gc-flow-progress', (inactive(s) ? '上次上报 · ' : '') + progress));
      if (s.blockerReason && !inactive(s)) main.append(el('p', 'gc-hold', s.blockerReason));
      if (seatHolds[s.seatHold]) main.append(el('p', 'gc-hold', seatHolds[s.seatHold] + '，暂不自动换人。'));
    } else if (owner !== 'human') line.append(el('small', '', '原窗口已离群'));
    main.append(...assigned.map((t) => activityTask(room, t)));
    item.append(avatar, main);
    return item;
  }
  // Only the activity view needs a task overview. Presence can change without
  // changing a group's task revision, so repaint using the last task response.
  function showActivity(room, data) {
    room.activityTasks = data;
    // The snapshot is ordered by heartbeat time. Keep the visual order stable
    // between heartbeats; only changes the reader can see invalidate the list.
    const { roster } = room;
    const members = [...room.members].sort(
      (a, b) => a.actorName.localeCompare(b.actorName, 'zh') || a.address.localeCompare(b.address),
    );
    const windows = members.map((s) => [
      s.address,
      s.actorName,
      s.personId,
      s.lastHeartbeatAt.slice(0, 16),
      s.effectiveState,
      s.taskTitle,
      s.stage,
      s.blockerReason,
      s.lastResult,
      s.seatHold,
    ]);
    const sig = JSON.stringify([windows, roster, data.items, data.nextOffset, data.stats.active]);
    if (sig === room.paintKey) return;
    const scroll = room.paintKey ? list.scrollTop : 0;
    const focused = document.activeElement;
    const restore = room.paintKey && pane.contains(focused) && focused.matches('button') ? focused : null;
    const seats = new Set(members.map((s) => s.personId));
    const waiting = roster?.filter((p) => !seats.has(p.personId)) || [];
    const old = members.filter(inactive).length;
    const counts = [
      '近期上报 ' + (members.length - old),
      old && '过期或离线 ' + old,
      waiting.length && '待报到 ' + waiting.length,
    ];
    const links = el('div', 'gc-flow-links');
    const subscriptions = button(
      '提醒订阅',
      () => window.openGroupSubscriptions(ctx, controls, room),
      'gc-link gc-sub-open',
      'bell',
    );
    links.append(
      button(data.stats.active + ' 项未完成任务', () => change('tasks'), 'gc-link', 'tasks'),
      button('项目记忆', () => window.openGroupMemory(ctx, controls, room), 'gc-link gc-memory-open', 'file'),
      subscriptions,
    );
    top.replaceChildren(el('strong', '', counts.filter(Boolean).join(' · ')), links);
    const rows = new Map(members.map((s) => [s.address, { session: s, owner: s.address, assigned: [] }]));
    for (const task of data.items) {
      if (!rows.has(task.owner))
        rows.set(task.owner, { owner: task.owner, fallback: task.ownerName, assigned: [] });
      rows.get(task.owner).assigned.push(task);
    }
    const flow = el('div', 'gc-flow');
    function priority({ session: s, assigned }) {
      if (
        s?.seatHold ||
        ['blocked', 'waiting_user'].includes(s?.effectiveState) ||
        assigned.some((t) => t.offerId || ['review', 'blocked'].includes(t.state))
      )
        return 0;
      return s && inactive(s) ? 2 : 1;
    }
    for (const row of [...rows.values()].sort((a, b) => priority(a) - priority(b))) {
      flow.append(activityOwner(room, row));
    }
    if (data.nextOffset != null)
      flow.append(
        button(
          '仅显示最近更新的 ' + data.items.length + ' 项，查看全部未完成任务',
          () => change('tasks'),
          'gc-link gc-flow-more',
        ),
      );
    if (waiting.length || !members.length) {
      const notice = el('section', 'gc-flow-wait');
      if (waiting.length) {
        notice.append(
          el('strong', '', '待报到 · ' + waiting.map((p) => p.name).join('、')),
          el('p', '', '把提示词发给对应会话，首次上报后可自动加入。手动排除的窗口需要在群设置中重新勾选。'),
        );
      } else {
        notice.append(
          el('strong', '', '还没有 AI 窗口加入'),
          el(
            'p',
            '',
            room.group?.projectDir
              ? '在当前项目或子目录上报的窗口会自动加入，也可以手动选择。'
              : '在群设置中绑定项目目录，或手动勾选想一起工作的窗口。',
          ),
        );
      }
      notice.append(
        button('给 AI 的提示词', () => controls.invite(room), 'gc-link gc-flow-invite'),
        button('群设置与成员', () => $('manage').click(), 'gc-link gc-flow-manage'),
      );
      flow.append(notice);
    }
    list.replaceChildren(flow);
    list.scrollTop = scroll;
    if (restore) {
      const same = [...pane.querySelectorAll('button')].find(
        (b) =>
          b.className === restore.className &&
          b.dataset.flowTask === restore.dataset.flowTask &&
          b.closest('[data-owner]')?.dataset.owner === restore.closest('[data-owner]')?.dataset.owner,
      );
      same?.focus({ preventScroll: true });
    }
    room.paintKey = sig;
  }
  function showList(room, data) {
    const view = room.view;
    top.replaceChildren();
    pages.replaceChildren();
    if (view === 'tasks') {
      const attention = data.stats.review + data.stats.blocked;
      if (room.taskId)
        top.append(
          button('查看全部任务', () => change('tasks', { filter: 'all' }), 'gc-link gc-all-tasks', 'back'),
        );
      else
        top.append(
          filterBar(room, {
            open: '未完成',
            mine: '与我相关',
            ...(attention || room.filter === 'attention' ? { attention: '验收与阻塞 ' + attention } : {}),
            closed: '已结束',
            all: '全部',
          }),
        );
      const add = button('新任务', () => editTask(room, { after: () => change('tasks') }), 'primary', 'plus');
      add.id = 'wg-add-task';
      top.append(add);
    } else if (view === 'inbox') {
      top.append(filterBar(room, { all: '全部提醒', open: '待处理', closed: '已查看' }));
    } else top.append(el('strong', '', '按最近回复排序'), el('small', '', '每个话题只显示一次'));
    const render = view === 'tasks' ? taskNode : view === 'topics' ? topicNode : message;
    list.replaceChildren(...data.items.map((m) => render(room, m)));
    if (!data.items.length) {
      const blank = el('div', 'gc-empty');
      blank.append(icon(view === 'tasks' ? 'tasks' : view === 'inbox' ? 'inbox' : 'thread'));
      blank.append(
        el(
          'strong',
          '',
          view === 'tasks' ? '这里还没有任务' : view === 'topics' ? '还没有话题' : '没有匹配的提醒',
        ),
      );
      blank.append(
        el(
          'p',
          '',
          view === 'tasks'
            ? '点击「新任务」，或从群消息直接转为任务。'
            : view === 'topics'
              ? '回到群消息发言。引用回复会自动归入同一个话题。'
              : '发给你的定向消息和接手邀请会出现在这里。',
        ),
      );
      list.append(blank);
    }
    if (room.page || data.nextOffset !== null) {
      const move = (offset) => change(view, { offset, filter: room.filter, taskId: room.taskId });
      if (room.page) pages.append(button('上一页', () => move(Math.max(0, room.page - 20))));
      pages.append(el('span', '', '第 ' + (room.page / 20 + 1) + ' 页'));
      if (data.nextOffset !== null) pages.append(button('下一页', () => move(data.nextOffset)));
    }
  }
  function showThread(room, data, older) {
    top.replaceChildren(
      button('返回', () => goBack(room), 'gc-link gc-back', 'back'),
      el('strong', '', '话题讨论'),
      el('small', '', data.root.replyCount + ' 条回复'),
    );
    pages.replaceChildren();
    const root = message(room, data.root);
    root.classList.add('gc-root');
    const before = list.scrollHeight,
      initial = !room.paintKey;
    const end = list.scrollHeight - list.clientHeight - list.scrollTop < 40;
    // A burst larger than one page must not leave an unreachable gap between
    // the previously loaded replies and the newest page.
    for (const r of data.replies) room.replies.set(r.id, r);
    const replies = [...room.replies.values()].sort((a, b) => a.seq - b.seq);
    room.older =
      replies.findLast((m, i) => m.previousReplySeq && m.previousReplySeq !== replies[i - 1]?.seq)?.seq ??
      null;
    const nodes = [root];
    if (room.older) {
      const cursor = room.older;
      const loadMore = button(
        replies[0].seq === cursor ? '查看更早回复' : '补看中间的回复',
        () => load(room, true),
        'gc-link gc-earlier',
      );
      nodes.push(...replies.filter((m) => m.seq < cursor).map((m) => message(room, m)), loadMore);
    }
    if (!replies.length) nodes.push(el('p', 'gc-tip', '在下面回复，消息会留在这个话题里。'));
    list.replaceChildren(
      ...nodes,
      ...replies.filter((m) => !room.older || m.seq >= room.older).map((m) => message(room, m)),
    );
    if (older) list.scrollTop += list.scrollHeight - before;
    else if (end && !initial) list.scrollTop = list.scrollHeight;
  }
  async function load(room, older = false) {
    if (room !== current() || room.view === 'chat' || !visible()) return;
    const token = ++room.request;
    const view = room.view;
    const groupId = room.id;
    room.dirty = false;
    const thread = view === 'thread';
    try {
      const data =
        view === 'activity'
          ? await call('group.items', { groupId, view: 'tasks', filter: 'open', limit: 60 })
          : thread
            ? await call('group.thread', {
                groupId,
                messageId: room.thread,
                beforeSeq: older ? room.older : undefined,
                limit: 40,
              })
            : await call('group.items', {
                groupId,
                view,
                filter: room.filter,
                taskId: room.taskId,
                limit: 20,
                offset: room.page,
              });
      if (room !== current() || token !== room.request) return;
      if (!visible()) {
        room.dirty = true;
        return;
      }
      if (data.stats) applyStats(room, data.stats);
      if (view === 'activity') return showActivity(room, data);
      const sig = JSON.stringify(data);
      if (sig === room.paintKey && !older) return;
      const scroll = list.scrollTop;
      if (thread) showThread(room, data, older);
      else {
        showList(room, data);
        list.scrollTop = room.paintKey ? scroll : 0;
      }
      room.paintKey = sig;
    } catch (e) {
      if (room === current() && token === room.request) {
        error('action-error', e.message);
        if (!room.paintKey) list.replaceChildren(button('重新加载', () => load(room), 'gc-link'));
        room.dirty = true;
      }
    }
  }
  function sync(room, page, snapshot, revision) {
    room.me = page.me || 'human';
    room.members = snapshot.sessions.filter((s) => s.member);
    room.roster = snapshot.roster;
    updateVisible(room, page.watch);
    applyStats(room, page.stats);
    if (room.view !== 'chat' && (room.dirty || revision !== room.paintedVersion)) void load(room);
    else if (room.view === 'activity' && room.activityTasks) showActivity(room, room.activityTasks);
    if (room.view === 'chat') room.dirty = false;
    room.paintedVersion = revision;
  }
  function watch(room) {
    const els = Array.from($('messages').children);
    if (room.view === 'thread' && room.replies?.size > 40) {
      const rect = list.getBoundingClientRect();
      const visible = [...list.querySelectorAll('[data-message-id]')].filter((n) => {
        const box = n.getBoundingClientRect();
        return box.bottom >= rect.top && box.top <= rect.bottom;
      });
      return [...new Set([...visible, ...els.slice(-60)].map((n) => n.dataset.messageId))].slice(0, 180);
    }
    if (room.view !== 'chat') return els.slice(-60).map((e) => e.dataset.messageId);
    if (els.length <= 180) return els.map((e) => e.dataset.messageId);
    const stream = $('stream');
    const positions = stream.getBoundingClientRect();
    return [
      ...new Set([
        ...els.filter((n) => {
          const box = n.getBoundingClientRect();
          return box.top <= positions.bottom && box.bottom >= positions.top;
        }),
        ...els.slice(-140),
      ]),
    ]
      .slice(0, 180)
      .map((e) => e.dataset.messageId);
  }
  list.addEventListener('scroll', () => {
    const room = current();
    if (room?.view !== 'thread' || room.replies.size <= 40) return;
    clearTimeout(room.scrollTimer);
    room.scrollTimer = setTimeout(() => {
      if (current() === room && room.view === 'thread') {
        room.dirty = true;
        refresh();
      }
    }, 280);
  });
  return { sync, reset, watch, decorations, change, discuss, target, ...controls };
};
