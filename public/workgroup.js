'use strict';

(() => {
  const $ = (id) => document.getElementById('wg-' + id);
  const states = {
    idle: '空闲',
    working: '工作中',
    blocked: '遇到阻塞',
    waiting_user: '等待确认',
    done: '已完成',
    stale: '状态已过期',
    offline: '离线',
    ended: '已结束',
  };
  const seatHolds = { task: '仍有未完成任务', inbox: '仍有待处理提醒或交接' };
  const inactive = (session) => ['offline', 'stale', 'ended'].includes(session.effectiveState);
  const sources = {
    mcp: 'MCP',
    hook: 'Hook',
    jsonl_tail: '会话日志',
    plugin: '插件',
    client_index: '会话索引',
  };
  const kinds = { progress: '进展', result: '成果', test: '测试', blocker: '阻塞' };
  const drafts = new Map();
  let active = false,
    refreshing = false,
    pending = false,
    debounce,
    timer,
    unsubscribe;
  let current = null,
    preferred = sessionStorage.getItem('wg-selected') || '';
  let createAttempt, identity, collaboration;
  function draftFor(id, thread) {
    const key = JSON.stringify([id, thread || null]);
    if (!drafts.has(key)) drafts.set(key, { body: '', reply: null, sending: false, files: [], targets: [] });
    return drafts.get(key);
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function button(text, onClick) {
    const node = element('button', 'text-button', text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }
  function error(id, message = '') {
    $(id).textContent = message;
    $(id).hidden = !message;
  }
  function getWindowKey() {
    if (identity) return identity;
    const freshKey = () => (window.workbench?.isWeb ? 'web-' : 'desktop-') + crypto.randomUUID();
    // Browsers copy sessionStorage when a tab is duplicated. A live tab owns its key
    // until closed; reloading the same tab normally reacquires its previous key.
    identity = new Promise((resolve) => {
      const previous = sessionStorage.getItem('wg-window');
      const save = (key) => {
        sessionStorage.setItem('wg-window', key);
        resolve(key);
      };
      if (!navigator.locks) {
        save(freshKey());
        return;
      }
      function claim(key) {
        navigator.locks
          .request('wg-window-' + key, { ifAvailable: true }, (lock) => {
            if (!lock) {
              claim(freshKey());
              return;
            }
            save(key);
            return new Promise(() => {});
          })
          .catch(() => save(freshKey()));
      }
      claim(previous || freshKey());
    });
    return identity;
  }
  async function call(method, params = {}) {
    if (method !== 'group.setWindow') params = { ...params, sessionKey: await getWindowKey() };
    const result = await window.workbench.request(method, params);
    if (!result || result.error || result.ok === false)
      throw new Error(result?.error?.message || result?.error || '工作群请求失败');
    return result;
  }
  function visible() {
    return active && !document.hidden;
  }
  function timestamp(value) {
    const date = new Date(value);
    if (!value || !Number.isFinite(date.getTime())) return '时间未知';
    return date.toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }
  function closeToLatest() {
    const stream = $('stream');
    return stream.scrollHeight - stream.clientHeight - stream.scrollTop < 36;
  }
  function shortKey(key) {
    return key.length > 19 ? key.slice(0, 7) + '…' + key.slice(-8) : key;
  }
  function renderDraft() {
    const draft = current?.draft;
    $('body').value = draft?.body || '';
    $('body').disabled = !draft;
    $('body').readOnly = !!draft?.sending;
    $('send').disabled = !draft?.body.trim() || draft.sending;
    $('send').textContent = draft?.sending ? '发送中…' : '发送';
    $('reply-target').hidden = !draft?.reply;
    $('reply-target').querySelector('span').textContent = draft?.reply
      ? '回复 ' + draft.reply.authorName + ' · ' + draft.reply.body.slice(0, 72)
      : '';
    $('reply-target').querySelector('button').disabled = !!draft?.sending;
    collaboration.draftView();
  }
  function selectGroup(id) {
    preferred = id;
    sessionStorage.setItem('wg-selected', id);
    current = id
      ? { id, draft: draftFor(id), messages: new Map(), after: undefined, hasEarlier: false, readSeq: 0 }
      : null;
    $('messages').replaceChildren();
    $('roster')?.remove();
    $('current-sessions').replaceChildren();
    $('recent-sessions').replaceChildren();
    $('recent').open = false;
    $('recent').hidden = true;
    $('title').textContent = '群消息';
    $('directory').textContent = '';
    $('count').textContent = '';
    $('older').hidden = $('newer').hidden = true;
    $('welcome').hidden = true;
    $('empty').hidden = false;
    $('empty').textContent = id ? '正在读取群消息…' : '还没有工作群，可以先建一个。';
    $('manage').disabled = true;
    $('rule-summary').replaceChildren();
    delete $('rule-summary').dataset.dir;
    collaboration.reset(current);
    error('error');
    error('action-error');
    renderDraft();
  }
  function renderOptions(groups) {
    const select = $('select');
    const signature = JSON.stringify(groups.map((g) => [g.id, g.name, g.unread, g.pending]));
    if (select.dataset.signature !== signature) {
      const options = groups.map((g) => {
        const option = element(
          'option',
          '',
          g.name +
            (g.pending ? ' · ' + g.pending + ' 提醒' : '') +
            (g.unread ? ' · ' + g.unread + ' 未读' : ''),
        );
        option.value = g.id;
        return option;
      });
      select.replaceChildren(...options);
      select.dataset.signature = signature;
    }
    select.disabled = !groups.length;
    select.value = preferred;
  }
  function messageNode(message, room, separate = false) {
    const node = element('article', 'wg-message');
    node.dataset.messageId = message.id;
    node.dataset.self = String(message.authorRole === 'human' || message.authorId === 'human');
    node.dataset.seq = String(message.seq);
    const meta = element('header', 'wg-msg-meta'),
      author = collaboration.name(room, message.address, message.authorName);
    const badge = element(
      'span',
      'wg-avatar',
      window.BoardPeople?.resolve(message)?.mark || Array.from(author || '?')[0],
    );
    badge.setAttribute('aria-hidden', 'true');
    meta.append(badge);
    if (node.dataset.self !== 'true') {
      const label = element('strong', '', author);
      label.title = message.sessionKey || author;
      meta.append(label);
    }
    if (kinds[message.kind]) meta.append(element('span', 'wg-msg-kind', kinds[message.kind]));
    const time = element('time', '', timestamp(message.createdAt));
    time.dateTime = message.createdAt;
    meta.append(
      time,
      button('回复', () => {
        if (room !== current || room.draft.sending) return;
        if (room.view === 'inbox') collaboration.discuss(room, message);
        room.draft.reply = message;
        renderDraft();
        $('body').focus();
      }),
    );
    node.append(meta);
    if (message.replyToId) {
      const target = room.messages.get(message.replyToId);
      node.append(
        element(
          'blockquote',
          'wg-quote',
          target ? target.authorName + ' · ' + target.body.slice(0, 120) : '引用了较早的群消息',
        ),
      );
    }
    node.append(element('p', 'wg-body', message.body));
    if (message.evidence?.length) {
      const details = element('details');
      details.append(element('summary', '', '查看依据（' + message.evidence.length + '）'));
      for (const item of message.evidence)
        details.append(element('p', '', [item.label, item.uri, item.detail].filter(Boolean).join(' · ')));
      node.append(details);
    }
    if (!separate) Object.defineProperty(message, 'el', { value: node, configurable: true });
    collaboration.decorations(node, message, room, separate);
    return node;
  }
  function appendMessages(room, data, older = false) {
    const rows = data.messages.filter((message) => !room.messages.has(message.id));
    const wasAtBottom = closeToLatest(),
      stream = $('stream'),
      oldHeight = stream.scrollHeight;
    for (const row of rows) room.messages.set(row.id, row);
    const nodes = rows.map((row) => messageNode(row, room));
    if (older) $('messages').prepend(...nodes);
    else $('messages').append(...nodes);
    const welcome =
      !room.messages.size && !room.group?.projectDir && !room.group?.onePerPerson && !room.memberCount;
    $('welcome').hidden = !welcome;
    $('empty').hidden = welcome || room.messages.size > 0;
    $('empty').textContent = room.group?.onePerPerson
      ? '这里是全员大群。给大家留句话，稍后加入的成员也能看到。'
      : '群里还没有消息。可以发进展、提问题，或引用一条消息回复。';
    if (older || room.after === undefined) room.hasEarlier = data.hasEarlier;
    $('older').hidden = !room.hasEarlier;
    room.readSeq = Math.max(room.readSeq, data.readSeq || 0);
    if (older) {
      stream.scrollTop += stream.scrollHeight - oldHeight;
      return;
    }
    const initial = room.after === undefined;
    room.after = Math.max(room.after || 0, data.nextAfterSeq || 0);
    if (welcome) stream.scrollTop = 0;
    else if (initial || (wasAtBottom && nodes.length)) stream.scrollTop = stream.scrollHeight;
    $('newer').hidden = closeToLatest() || room.readSeq >= room.after;
  }
  function sessionIdentity(session) {
    const node = element('strong', '', session.actorName);
    node.append(element('small', 'wg-key', shortKey(session.sessionKey)));
    node.title =
      session.actorId +
      ' / ' +
      session.sessionKey +
      (session.address ? ' · 窗口标识 ' + session.address.slice(-5).toUpperCase() : '');
    return node;
  }
  function sessionCard(session) {
    const card = element('article', 'wg-session'),
      header = element('header');
    card.dataset.session = session.sessionKey;
    const status = element('span', 'wg-state', states[session.effectiveState] || '状态未知');
    status.dataset.state = session.effectiveState;
    header.append(sessionIdentity(session), status);
    card.append(header);
    if (session.taskTitle) card.append(element('p', '', session.taskTitle));
    const detail = [session.stage, session.toolName, session.toolTarget].filter(Boolean).join(' · ');
    if (detail) card.append(element('p', 'wg-meta', detail));
    if (session.blockerReason) card.append(element('p', '', session.blockerReason));
    if (seatHolds[session.seatHold])
      card.append(element('p', 'gc-hold', seatHolds[session.seatHold] + '，已保留代表席位。'));
    const route = [
      session.workspaceName,
      sources[session.source] || session.source,
      timestamp(session.lastHeartbeatAt),
    ]
      .filter(Boolean)
      .join(' · ');
    card.append(element('p', 'wg-meta', route));
    if (session.address)
      card.append(
        collaboration.button(
          '提醒这个窗口',
          () => collaboration.target(session),
          'gc-link gc-direct',
          'mention',
        ),
      );
    return card;
  }
  function renderRecent() {
    if (!$('recent').open || !current?.recentDirty) return;
    $('recent-sessions').replaceChildren(...current.recentSessions.map(sessionCard));
    current.recentDirty = false;
  }
  function renderRoster(data) {
    if (!data.roster) {
      $('roster')?.remove();
      current.rosterSignature = '';
      return;
    }
    const occupied = new Map(data.sessions.filter((s) => s.member).map((s) => [s.personId, s]));
    const key = JSON.stringify([
      data.roster,
      ...[...occupied].map(([id, s]) => [id, s.effectiveState, s.seatHold]),
    ]);
    if (key === current.rosterSignature) return;
    current.rosterSignature = key;
    const roster = $('roster') || element('section', 'wg-roster');
    roster.id = 'wg-roster';
    roster.setAttribute('aria-label', '全员大群成员');
    const head = element('header', 'wg-roster-head');
    head.append(
      element('strong', '', '你和 ' + data.roster.length + ' 位 AI'),
      element(
        'span',
        '',
        occupied.size + ' 位已报到 · ' + (data.roster.length - occupied.size) + ' 位待报到',
      ),
    );
    const names = element('div', 'wg-roster-grid');
    for (const p of data.roster) {
      const session = occupied.get(p.personId);
      const seat = element('span', 'wg-seat', p.name);
      seat.dataset.present = String(!!session);
      seat.dataset.inactive = String(!!session && inactive(session));
      seat.title = [p.name, session ? states[session.effectiveState] : '待报到', seatHolds[session?.seatHold]]
        .filter(Boolean)
        .join(' · ');
      seat.setAttribute('aria-label', seat.title);
      names.append(seat);
    }
    roster.replaceChildren(head, names);
    if (!roster.isConnected) $('presence').prepend(roster);
  }
  function renderPresence(data) {
    renderRoster(data);
    const fresh = [],
      recent = [];
    const asOf = Date.parse(data.serverTime);
    for (const session of data.sessions) {
      if (!session.member) continue;
      const age = asOf - Date.parse(session.lastHeartbeatAt);
      if (session.state === 'offline' || age > 15 * 60000) recent.push(session);
      else fresh.push(session);
    }
    const signature =
      (data.roster ? 'seats:' : '') +
      (fresh.length ? JSON.stringify(fresh) : recent.length ? 'recent-only' : 'empty');
    if (signature !== current.freshSignature) {
      const cards = fresh.map(sessionCard);
      if (!cards.length) {
        const hint = element('div', 'wg-empty');
        hint.append(
          element(
            'p',
            '',
            recent.length
              ? '最近 15 分钟没有窗口更新。'
              : data.roster
                ? '已给每位 AI 留好位置，等待首次报到。'
                : '还没有 AI 窗口加入。',
          ),
        );
        hint.append(
          button(recent.length ? '查看其他窗口' : '选择要加入的 AI 窗口', () => $('manage').click()),
        );
        cards.push(hint);
      }
      $('current-sessions').replaceChildren(...cards);
      current.freshSignature = signature;
    }
    const recentSignature = JSON.stringify(recent);
    if (recentSignature !== current.recentSignature) {
      current.recentSessions = recent;
      current.recentSignature = recentSignature;
      current.recentDirty = true;
      $('recent').hidden = !recent.length;
      $('recent-count').textContent = String(recent.length);
      renderRecent();
    }
    current.memberCount = fresh.length + recent.length;
    $('count').textContent = String(current.memberCount);
  }
  let editor, previewTimer;
  const rowKey = (s) => JSON.stringify([s.actorId, s.sessionKey]);
  const effective = (s) => editor.changes.get(rowKey(s)) || s.override || 'auto';
  const included = (s) => (effective(s) === 'auto' ? s.autoMember : effective(s) === 'include');
  const freshWindow = (s) =>
    !inactive(s) && Date.parse(editor.data.serverTime) - Date.parse(s.lastHeartbeatAt) <= 15 * 60000;
  const byPerson = () => $('people').checked;
  const projectValue = () => ($('auto').checked ? $('root').value.trim() : '');
  function chooseSeat(s, selected) {
    if (selected) {
      for (const other of editor.data.sessions)
        if (other.personId === s.personId && included(other) && rowKey(other) !== rowKey(s))
          editor.changes.set(rowKey(other), 'auto');
    }
    editor.changes.set(rowKey(s), selected ? 'include' : 'exclude');
    const scroll = $('candidates').scrollTop;
    renderPicker();
    $('candidates').scrollTop = scroll;
  }
  function countWindows() {
    const all = editor.data.sessions,
      picked = all.filter(included),
      fresh = picked.filter(freshWindow).length;
    $('preview-count').textContent = byPerson()
      ? '已指定 ' + picked.length + ' / ' + editor.data.people.length + ' 位 AI 的窗口'
      : '已选 ' + picked.length + ' / ' + all.length + ' 个窗口';
    $('outcome').textContent = picked.length
      ? '你和 ' + picked.length + ' 个窗口 · ' + fresh + ' 个近期活跃'
      : '目前只有你，稍后可加窗口';
    if (byPerson()) $('outcome').textContent = '你和 ' + editor.data.people.length + ' 位 AI · 每人一个窗口';
    $('reset').disabled = !all.some((s) => effective(s) !== 'auto');
  }
  function candidateRow(s) {
    const box = element('div', 'wg-candidate'),
      label = element('label'),
      toggle = element('input');
    toggle.type = 'checkbox';
    toggle.checked = included(s);
    toggle.setAttribute('aria-label', '加入窗口 ' + s.actorName + ' ' + s.sessionKey);
    const main = element('span', 'wg-candidate-info');
    const title = element('span', 'wg-candidate-title');
    const status = element('small', 'wg-state', states[s.effectiveState] || '状态未知');
    status.dataset.state = s.effectiveState;
    title.append(
      element('strong', '', s.actorName),
      status,
      element('small', 'wg-key', shortKey(s.sessionKey)),
    );
    main.append(title);
    if (s.taskTitle) main.append(element('span', 'wg-task', s.taskTitle));
    if (byPerson() && seatHolds[s.seatHold])
      main.append(element('small', 'gc-hold', seatHolds[s.seatHold] + '，换人后仍留在原窗口。'));
    const caption = element(
      'small',
      'wg-meta',
      (s.workspaceName || '未上报目录') + ' · ' + timestamp(s.lastHeartbeatAt),
    );
    caption.title = s.projectDir || '';
    main.append(caption);
    label.append(toggle, main);
    const reason = element('div', 'wg-decision'),
      why = element('small');
    function change(mode) {
      editor.changes.set(rowKey(s), mode);
      paint();
      countWindows();
      if ($('filter').value === 'joined' && !included(s)) renderPicker();
    }
    const revert = button('跟随规则', () => change('auto'));
    function paint() {
      const chosen = included(s);
      box.dataset.selected = String(chosen);
      toggle.checked = chosen;
      const mode = effective(s);
      why.textContent =
        mode === 'auto'
          ? s.autoMember
            ? '项目自动加入'
            : $('manual').checked
              ? '未选择'
              : '其他项目'
          : mode === 'include'
            ? '单独加入'
            : '单独排除';
      if (byPerson()) why.textContent = chosen ? '代表窗口' : mode === 'exclude' ? '已排除' : '未选择';
      revert.hidden = mode === 'auto' || !$('auto').checked;
    }
    reason.append(why, revert);
    paint();
    toggle.addEventListener('change', () =>
      byPerson()
        ? chooseSeat(s, toggle.checked)
        : change(toggle.checked === s.autoMember ? 'auto' : toggle.checked ? 'include' : 'exclude'),
    );
    box.append(label, reason);
    return box;
  }
  function renderPicker() {
    if (!editor?.data) return;
    const q = $('search').value.trim().toLowerCase(),
      filter = $('filter').value;
    const list = editor.data.sessions
      .filter((s) => {
        if (byPerson() && !s.personId) return false;
        if (filter === 'joined' && !included(s)) return false;
        if (filter === 'recent' && !q && !freshWindow(s) && effective(s) === 'auto') return false;
        return (
          !q ||
          [s.actorName, s.actorId, s.sessionKey, s.projectDir, s.taskTitle]
            .join(' ')
            .toLowerCase()
            .includes(q)
        );
      })
      .sort(
        (a, b) =>
          Number(included(b)) - Number(included(a)) || Number(freshWindow(b)) - Number(freshWindow(a)),
      );
    const nodes = list.map(candidateRow);
    if (!nodes.length) {
      const prompt = element('div', 'wg-empty');
      if (!editor.data.sessions.length)
        prompt.textContent = '还没有上报状态的窗口。AI 在项目里开始工作后，会出现在这里。';
      else {
        prompt.append(
          element(
            'span',
            '',
            q
              ? '没有找到匹配的窗口。'
              : filter === 'joined'
                ? '尚未选择窗口。'
                : '最近 15 分钟没有活跃窗口。',
          ),
        );
        prompt.append(
          button('查看全部窗口', () => {
            $('search').value = '';
            $('filter').value = 'all';
            renderPicker();
          }),
        );
      }
      nodes.push(prompt);
    }
    $('candidates').replaceChildren(...nodes);
    $('candidates').scrollTop = 0;
    countWindows();
  }
  function renderFolders() {
    const folders = new Map();
    for (const s of editor.data.sessions) {
      if (!s.projectDir) continue;
      const key = s.projectDir.toLowerCase();
      if (!folders.has(key))
        folders.set(key, { name: s.workspaceName || s.projectDir, path: s.projectDir, count: 0 });
      folders.get(key).count++;
    }
    const list = Array.from(folders.values());
    const nodes = list.slice(0, 4).map((item) => {
      const pick = button(item.name, () => chooseProject(item.path));
      pick.setAttribute('aria-label', '选择项目 ' + item.path);
      pick.className = 'wg-folder';
      pick.setAttribute(
        'aria-pressed',
        String(item.path.toLowerCase() === editor.data.projectDir.toLowerCase()),
      );
      pick.title = item.path + ' · ' + item.count + ' 个窗口';
      return pick;
    });
    if (list.length > 4) {
      const more = element('select');
      more.setAttribute('aria-label', '更多项目目录');
      const placeholder = element('option', '', '更多项目');
      placeholder.value = '';
      more.append(placeholder);
      for (const item of list) {
        const option = element('option', '', item.path);
        option.value = item.path;
        more.append(option);
      }
      more.addEventListener('change', () => {
        if (more.value) chooseProject(more.value);
      });
      nodes.push(more);
    }
    $('folders').replaceChildren(...nodes);
  }
  function chooseProject(dir) {
    const name = $('name');
    if (!name.value.trim() || name.value === editor.autoname) {
      editor.autoname = dir
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .at(-1)
        .slice(0, 100);
      name.value = editor.autoname;
    }
    $('root').value = dir;
    loadCandidates();
  }
  function modeHint() {
    const manual = $('manual').checked;
    $('project-fields').hidden = !$('auto').checked;
    $('root').required = $('auto').checked;
    if (byPerson()) {
      $('pick-note').textContent =
        '勾选同一位 AI 的其他窗口可手动换人，原窗口的任务和提醒不会转移。有待办时建议先处理或交接。';
      return;
    }
    $('pick-note').textContent = manual
      ? '勾选你要拉进群的具体会话。同一个 AI 的两个窗口可以分别选择。'
      : '同项目的窗口已自动勾选。取消勾选可单独排除，也能勾选其他项目的窗口。';
  }
  async function loadCandidates() {
    clearTimeout(previewTimer);
    const state = editor;
    if (!state) return false;
    const turn = ++state.turn,
      dir = projectValue();
    error('create-error');
    modeHint();
    $('path-feedback').textContent = dir ? '正在匹配目录…' : '';
    try {
      const result = await call('group.preview', {
        ...(state.groupId ? { groupId: state.groupId } : {}),
        projectDir: dir,
      });
      if (state !== editor || turn !== state.turn || projectValue() !== dir) return false;
      if (state.expected && state.expected !== result.expected)
        throw Error('群设置已在另一个窗口修改，请重新打开。');
      if (
        !state.data &&
        state.original &&
        (result.name !== state.original.name || result.savedProjectDir !== state.original.projectDir)
      )
        throw Error('群设置已在另一个窗口修改，请重新打开。');
      state.expected = result.expected;
      state.data = result;
      state.dir = dir;
      if (state.manualSnapshot) {
        for (const s of result.sessions)
          state.changes.set(rowKey(s), state.manualSnapshot.has(rowKey(s)) ? 'include' : 'auto');
        state.manualSnapshot = null;
      }
      $('path-feedback').textContent = dir
        ? '目录匹配 ' + result.sessions.filter((s) => s.autoMember).length + ' 个窗口，包括子目录。'
        : '';
      if (byPerson() && state.enteringSeats) {
        const occupied = new Set();
        for (const s of result.sessions) {
          const available = s.personId && !occupied.has(s.personId);
          const keep = available && s.override === 'include';
          if (keep) occupied.add(s.personId);
          if (s.override === 'include' && !keep) state.changes.set(rowKey(s), 'auto');
        }
        for (const s of result.sessions) {
          if (s.personId && !occupied.has(s.personId) && s.override === 'auto' && freshWindow(s)) {
            occupied.add(s.personId);
            state.changes.set(rowKey(s), 'include');
          }
        }
        state.enteringSeats = false;
      }
      renderFolders();
      renderPicker();
      return true;
    } catch (e) {
      if (state === editor && turn === state.turn) {
        state.dir = null;
        $('path-feedback').textContent = '';
        error('create-error', e.message);
      }
      return false;
    }
  }
  function openSettings(group, mode) {
    editor = { groupId: group?.id, original: group, data: null, turn: 0, changes: new Map() };
    $('create-form').reset();
    $('name').value = group?.name || '';
    $('create-title').textContent = group ? '群设置与成员' : '新建工作群';
    $('create-form').querySelector('[type=submit]').textContent = group ? '保存设置' : '创建工作群';
    $('root').value = group?.projectDir || '';
    $('people').checked = !mode && !!group?.onePerPerson;
    $('manual').checked = mode ? mode === 'manual' : !!group && !group.projectDir && !byPerson();
    $('auto').checked = !$('manual').checked && !byPerson();
    $('outcome').textContent = '';
    $('preview-count').textContent = '正在读取…';
    $('folders').replaceChildren();
    $('candidates').replaceChildren();
    error('create-error');
    $('create-form').querySelector('.wg-setup').scrollTop = 0;
    modeHint();
    $('create').showModal();
    $(mode === 'auto' ? 'root' : mode === 'manual' ? 'search' : 'name').focus();
    void loadCandidates();
  }
  async function syncOnce() {
    const beforeList = current;
    const { groups, defaultGroupId } = await call('group.list');
    if (!visible() || beforeList !== current) return;
    if (!groups.some((g) => g.id === current?.id)) {
      const id = groups.find((g) => g.id === preferred)?.id || defaultGroupId || groups[0]?.id || '';
      if (current || id || !$('select').disabled) selectGroup(id);
    }
    renderOptions(groups);
    if (!current) {
      $('sync').textContent = '已同步';
      return;
    }
    const room = current,
      group = groups.find((g) => g.id === room.id);
    $('title').textContent = group.name;
    room.group = group;
    $('manage').disabled = false;
    $('directory').textContent = group.onePerPerson
      ? '每位 AI 一个窗口'
      : group.projectDir
        ? '按项目加入'
        : '只加指定窗口';
    $('directory').title = group.onePerPerson
      ? '按公告板身份留位，多个客户端共用一个席位'
      : group.projectDir || '新窗口需要单独勾选';
    const rule = $('rule-summary');
    const joinRule = group.onePerPerson ? 'people' : group.projectDir;
    if (rule.dataset.dir !== joinRule) {
      rule.dataset.dir = joinRule;
      const heading = element('div', 'gc-rule');
      const guide = collaboration.button(
        '给 AI 的提示词',
        () => collaboration.invite(room),
        'gc-link gc-invite',
      );
      guide.id = 'wg-invite';
      heading.append(
        element(
          'strong',
          '',
          group.onePerPerson ? '全员大群' : group.projectDir ? '自动加入项目窗口' : '按窗口选择成员',
        ),
        guide,
      );
      rule.replaceChildren(
        heading,
        element(
          'p',
          '',
          group.onePerPerson
            ? '灰色待报到，蓝色有近期上报，橙色已过期或离线。原窗口没有待办时，新窗口可接替过期或离线的代表。'
            : group.projectDir
              ? group.projectDir + ' 及子目录的新窗口会自动加入。'
              : '在「群设置与成员」勾选 AI 窗口，或绑定项目让新窗口自动加入。',
        ),
      );
    }
    const managing = !!document.querySelector('dialog[open]');
    const viewSeq = room.viewSeq;
    const revision = group.activityVersion ?? group.latestSeq;
    const observe = room.dirty || room.paintedVersion !== revision || room.after === undefined;
    const silent = room.view !== 'chat' || managing;
    const watch = observe ? collaboration.watch(room) : undefined;
    const [snapshot, first] = await Promise.all([
      call('presence.snapshot', { groupId: room.id }),
      call('group.read', {
        groupId: room.id,
        afterSeq: room.after,
        limit: 60,
        watch,
        peek: silent,
        markRead: !silent && closeToLatest(),
      }),
    ]);
    if (!visible() || current !== room) return;
    if (room.viewSeq !== viewSeq) {
      pending = true;
      return;
    }
    renderPresence(snapshot);
    room.members = snapshot.sessions.filter((s) => s.member);
    room.me = first.me || 'human';
    let page = first;
    while (true) {
      appendMessages(room, page);
      if (!page.hasMore) break;
      page = await call('group.read', {
        groupId: room.id,
        afterSeq: room.after,
        limit: 100,
        peek: silent,
        markRead: !silent && closeToLatest(),
      });
      if (!visible() || current !== room) return;
      if (room.viewSeq !== viewSeq) {
        pending = true;
        return;
      }
    }
    if (room.readSeq >= group.latestSeq && group.unread) {
      group.unread = 0;
      renderOptions(groups);
    }
    collaboration.sync(room, first, snapshot, revision);
    $('sync').textContent = '已同步';
  }
  async function refresh() {
    if (!visible()) return;
    if (refreshing) {
      pending = true;
      return;
    }
    refreshing = true;
    try {
      do {
        pending = false;
        const room = current;
        try {
          await syncOnce();
          if (visible()) error('error');
        } catch (e) {
          if (visible() && (current === room || !room)) {
            $('sync').textContent = '同步中断';
            error('error', e.message);
          }
        }
      } while (pending && visible());
    } finally {
      refreshing = false;
    }
  }
  function queueRefresh() {
    if (!visible() || debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      refresh();
    }, 65);
  }
  function setVisible(value) {
    if (active === value) return;
    active = value;
    if (!active) {
      clearInterval(timer);
      clearTimeout(debounce);
      debounce = null;
      unsubscribe?.();
      unsubscribe = null;
      return;
    }
    unsubscribe = window.workbench?.onEvent((event) => {
      if (
        (event?.type === 'groups.changed' && event.source === 'workgroups') ||
        event?.type === 'events.open'
      )
        queueRefresh();
    });
    refresh();
    // Refresh age labels even when there are no new writes or the event stream is down.
    timer = setInterval(queueRefresh, 15000);
  }
  $('select').addEventListener('change', () => {
    selectGroup($('select').value);
    refresh();
  });
  $('recent').addEventListener('toggle', renderRecent);
  $('refresh').addEventListener('click', () => {
    if (current) current.dirty = true;
    refresh();
  });
  $('newer').addEventListener('click', () => {
    $('stream').scrollTop = $('stream').scrollHeight;
    queueRefresh();
  });
  $('stream').addEventListener('scroll', () => {
    if (current?.view !== 'chat') return;
    if (closeToLatest() && current.readSeq < current.after) queueRefresh();
    else if (current.messages.size > 180) {
      clearTimeout(current.scrollTimer);
      current.scrollTimer = setTimeout(() => {
        if (current) {
          current.dirty = true;
          queueRefresh();
        }
      }, 280);
    }
  });
  $('older').addEventListener('click', async () => {
    const room = current;
    if (!room || !room.messages.size) return;
    const beforeSeq = Number($('messages').firstElementChild.dataset.seq);
    $('older').disabled = true;
    try {
      const page = await call('group.read', { groupId: room.id, beforeSeq, limit: 60, markRead: false });
      if (room === current) appendMessages(room, page, true);
    } catch (e) {
      if (room === current) error('action-error', e.message);
    } finally {
      $('older').disabled = false;
    }
  });
  $('body').addEventListener('input', () => {
    if (!current) return;
    current.draft.body = $('body').value;
    $('send').disabled =
      (!current.draft.body.trim() && !current.draft.files?.length) || current.draft.sending;
  });
  $('reply-target')
    .querySelector('button')
    .addEventListener('click', () => {
      if (current && !current.draft.sending) {
        current.draft.reply = null;
        renderDraft();
      }
    });
  $('compose').addEventListener('submit', async (event) => {
    event.preventDefault();
    const room = current,
      draft = room?.draft;
    if (!draft || draft.sending || (!draft.body.trim() && !draft.files?.length)) return;
    const replyToId = draft.reply?.id || room.thread || undefined;
    const body = draft.body.trim() || '分享了 ' + draft.files.length + ' 个附件';
    draft.sending = true;
    renderDraft();
    error('action-error');
    try {
      const payload = await collaboration.payload(draft);
      const signature = JSON.stringify([
        body,
        replyToId,
        payload.targets,
        draft.files?.map((f) => [f.name, f.size, f.lastModified]),
      ]);
      if (draft.attempt?.signature !== signature)
        draft.attempt = { signature, requestId: crypto.randomUUID() };
      await call('group.send', {
        groupId: room.id,
        body,
        kind: 'chat',
        replyToId,
        ...payload,
        requestId: draft.attempt.requestId,
      });
      draft.body = '';
      draft.reply = null;
      draft.attempt = null;
      draft.targets = [];
      draft.files = [];
      room.dirty = true;
      if (current?.draft === draft) {
        const box = room.thread ? $('pane').querySelector('.gc-list') : $('stream');
        box.scrollTop = box.scrollHeight;
      }
      queueRefresh();
    } catch (e) {
      if (current?.draft === draft) error('action-error', e.message);
    } finally {
      draft.sending = false;
      if (current?.draft === draft) renderDraft();
    }
  });
  $('manage').addEventListener('click', () => {
    if (current?.group) openSettings(current.group);
  });
  for (const mode of ['auto', 'manual'])
    $('welcome-' + mode).addEventListener('click', () => {
      if (current?.group) openSettings(current.group, mode);
    });
  $('create-open').addEventListener('click', () => openSettings(null));
  for (const id of ['members-close', 'create-cancel'])
    $(id).addEventListener('click', () => {
      if (!editor?.saving) $('create').close();
    });
  $('create').addEventListener('cancel', (e) => {
    if (editor?.saving) e.preventDefault();
  });
  $('create').addEventListener('close', () => {
    clearTimeout(previewTimer);
    editor = null;
    queueRefresh();
  });
  $('root').addEventListener('input', () => {
    clearTimeout(previewTimer);
    if (!editor) return;
    editor.turn++;
    editor.dir = null;
    $('path-feedback').textContent = '正在匹配目录…';
    previewTimer = setTimeout(loadCandidates, 180);
  });
  for (const id of ['manual', 'auto', 'people'])
    $(id).addEventListener('change', () => {
      editor.enteringSeats = byPerson();
      if ($('manual').checked && editor.data)
        editor.manualSnapshot = new Set(editor.data.sessions.filter(included).map(rowKey));
      else {
        editor.manualSnapshot = null;
        editor.changes.clear();
      }
      void loadCandidates();
    });
  $('filter').addEventListener('change', renderPicker);
  $('search').addEventListener('input', renderPicker);
  $('reset').addEventListener('click', () => {
    if (!editor?.data) return;
    for (const s of editor.data.sessions) editor.changes.set(rowKey(s), 'auto');
    renderPicker();
  });
  $('create-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = $('create-form').querySelector('[type=submit]'),
      state = editor;
    if (!state || state.saving) return;
    const name = $('name').value.trim(),
      projectDir = projectValue();
    if (!name) {
      error('create-error', '请填写群名称。');
      return;
    }
    if (!projectDir && $('auto').checked) {
      error('create-error', '请选择项目目录，或改为只加勾选的窗口。');
      return;
    }
    submit.disabled = true;
    state.saving = true;
    error('create-error');
    try {
      if ((state.dir !== projectDir || state.manualSnapshot || !state.data) && !(await loadCandidates()))
        return;
      if (state !== editor || projectDir !== projectValue() || name !== $('name').value.trim()) return;
      const windows = state.data.sessions
        .filter((s) => effective(s) !== s.override)
        .map((s) => ({ actorId: s.actorId, sessionKey: s.sessionKey, mode: effective(s) }));
      const changes = { name, projectDir: projectDir || undefined, windows, onePerPerson: byPerson() };
      const signature = JSON.stringify(changes);
      if (createAttempt?.signature !== signature)
        createAttempt = { signature, id: 'group-' + crypto.randomUUID() };
      const { group } = state.groupId
        ? await call('group.configure', { ...changes, groupId: state.groupId, expected: state.expected })
        : await call('group.create', { ...changes, id: createAttempt.id });
      $('create').close();
      createAttempt = null;
      if (current?.id !== group.id) selectGroup(group.id);
      else current.group = group;
      refresh();
    } catch (e) {
      error('create-error', e.message);
    } finally {
      submit.disabled = false;
      state.saving = false;
    }
  });
  collaboration = window.createGroupRoom({
    $,
    el: element,
    call,
    current: () => current,
    renderDraft,
    draftFor,
    error,
    refresh: queueRefresh,
    visible,
    timestamp,
    shortKey,
    states,
    seatHolds,
    inactive,
    messageNode,
  });
  document.addEventListener('visibilitychange', () => {
    if (visible()) {
      if (current) current.dirty = true;
      queueRefresh();
    }
  });
  function openGroup(id) {
    if (current?.id === id) return;
    selectGroup(id);
    queueRefresh();
  }
  window.Workgroup = Object.freeze({ setVisible, refresh, openGroup });
})();
