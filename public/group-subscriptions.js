'use strict';

// Keep edits in the dialog until the user saves. Re-reading the list of topics
// does not count as delivery of a message or an acknowledgement.
window.openGroupSubscriptions = function (ctx, controls, room) {
  const { el, current, call, states } = ctx;
  const { field, option, control, dialog, name } = controls;
  if (!room || current() !== room || document.getElementById('wg-subscriptions')) return;
  const members = room.members.slice();
  if (!members.length) {
    const info = dialog('提醒订阅');
    info.body.append(el('p', 'gc-tip', '请等第一位 AI 报到。随后可以按窗口选择要关注的成员和话题。'));
    info.open();
    return;
  }
  const d = dialog('提醒订阅', '保存当前窗口');
  d.d.id = 'wg-subscriptions';
  const target = control('select', { id: 'wg-sub-target', required: true });
  for (const s of members)
    target.append(option(s.address, name(room, s.address, '', true) + ' · ' + states[s.effectiveState]));
  const scope = el(
    'p',
    'gs-scope',
    room.group.name + ' · 只影响这个窗口收到的摘要，不改变群消息或已读状态。',
  );
  const initialScope = scope.textContent;
  const panel = el('div', 'gs-panel');
  const note = el('p', 'gs-note', '定向提醒和交接始终保留。空闲窗口不会自动唤醒。');
  const msg = el('p', 'gs-msg');
  msg.setAttribute('role', 'status');
  d.body.append(scope, field('接收提醒的窗口', target), panel, note, msg);
  const drafts = new Map();
  let loadId = 0,
    active;
  const isHere = () => d.d.open && current() === room;
  function selection(p) {
    return JSON.stringify([
      p.mode,
      ...(p.mode === 'selected' ? [[...p.members].sort(), [...p.topics].sort()] : []),
    ]);
  }
  function draw(p) {
    active = p;
    panel.replaceChildren();
    const modes = el('fieldset', 'gs-modes');
    modes.append(el('legend', '', '提醒范围'));
    const details = el('div', 'gs-sources');
    const refresh = () => {
      details.hidden = p.mode !== 'selected';
      const count = p.members.size + p.topics.size;
      const invalid = p.mode === 'selected' && (!count || p.members.size > 20 || p.topics.size > 20);
      msg.textContent =
        p.mode !== 'selected'
          ? ''
          : !count
            ? '请至少选择一个成员或话题。'
            : '已选 ' +
              p.members.size +
              ' 位成员、' +
              p.topics.size +
              ' 个话题' +
              (invalid ? '，每类最多 20 项。' : '，命中任一项即可。');
      const dirty = p.initial !== selection(p);
      target.disabled = dirty || !!d.d.busy;
      scope.textContent = dirty ? '当前窗口的设置尚未保存。请先保存或取消，再切换窗口。' : initialScope;
      d.ok.disabled = invalid || d.d.busy;
    };
    for (const [key, title, sub] of [
      ['all', '本群动态', '进展、成果、测试、阻塞和点名'],
      ['selected', '自选范围', '按成员或话题关注'],
      ['direct', '仅定向', '只接收专门发给我的提醒和交接'],
    ]) {
      const label = el('label'),
        radio = control('input', { type: 'radio', name: 'scope', value: key, checked: p.mode === key });
      const text = el('span');
      text.append(el('b', '', title), el('small', '', sub));
      radio.onchange = () => {
        if (radio.checked) {
          p.mode = key;
          refresh();
        }
      };
      label.append(radio, text);
      modes.append(label);
    }
    function section(title, set, entries) {
      const group = el('fieldset', 'gs-choices');
      group.append(el('legend', '', title));
      const list = el('div');
      if (!entries.length) list.append(el('span', 'gc-tip', '群里暂时没有话题。'));
      for (const [id, label] of entries) {
        const input = control('input', { type: 'checkbox', value: id, checked: set.has(id) });
        const row = el('label');
        row.append(input, el('span', '', label));
        row.title = label;
        input.onchange = () => {
          if (input.checked) set.add(id);
          else set.delete(id);
          refresh();
        };
        list.append(row);
      }
      group.append(list);
      details.append(group);
    }
    const choices = new Map([['human', '你（人类）']]);
    for (const s of members)
      if (s.address !== p.target) choices.set(s.address, name(room, s.address, '', true));
    for (const ref of p.members) if (!choices.has(ref)) choices.set(ref, '已离群窗口 · 取消选择后可保存');
    section('关注成员', p.members, [...choices]);
    const topics = new Map([...p.topicLabels, ...p.topicOptions].map((t) => [t.id, t.title]));
    section('关注话题 · 最近 60 个及已订阅的话题', p.topics, [...topics]);
    panel.append(modes, details);
    refresh();
  }
  async function load() {
    const seq = ++loadId,
      ref = target.value;
    d.ok.disabled = true;
    active = null;
    msg.textContent = '';
    if (drafts.has(ref)) return draw(drafts.get(ref));
    panel.replaceChildren(el('p', 'gc-tip', '正在读取订阅…'));
    try {
      const p = await call('group.subscription', { groupId: room.id, target: ref, action: 'get' });
      if (!isHere() || seq !== loadId) return;
      const draft = { ...p, members: new Set(p.members), topics: new Set(p.topics) };
      draft.initial = selection(draft);
      drafts.set(ref, draft);
      draw(draft);
    } catch (e) {
      if (seq === loadId && isHere()) {
        panel.replaceChildren();
        msg.textContent = e.message;
      }
    }
  }
  target.onchange = load;
  d.open(async () => {
    const p = active;
    if (!p || !isHere() || p.target !== target.value) throw Error('请重新打开订阅设置。');
    const params = {
      action: 'set',
      groupId: room.id,
      expected: p.version,
      target: p.target,
      mode: p.mode,
      members: p.mode === 'selected' ? [...p.members] : [],
      topics: p.mode === 'selected' ? [...p.topics] : [],
    };
    const signature = JSON.stringify(params);
    if (signature !== p.signature) {
      p.signature = signature;
      p.requestId = crypto.randomUUID();
    }
    target.disabled = true;
    panel.inert = true;
    try {
      await call('group.subscription', { ...params, requestId: p.requestId });
    } finally {
      target.disabled = p.initial !== selection(p);
      panel.inert = false;
    }
  });
  load();
};
