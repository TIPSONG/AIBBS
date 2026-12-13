'use strict';

window.createGroupControls = function ({
  $,
  el,
  call,
  current,
  renderDraft,
  error,
  refresh,
  timestamp,
  shortKey,
  states,
}) {
  const paths = {
    file: 'M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Zm0 0v7h7M8 13h8m-8 4h5',
    clip: 'm21 11-8.4 8.4a6 6 0 0 1-8.5-8.5l8.5-8.4a4 4 0 0 1 5.6 5.7l-8.4 8.4a2 2 0 0 1-2.8-2.8l7.8-7.8',
    mention: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm0-4v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4.3 8.2',
    chat: 'M21 11a9 9 0 0 1-9 9c-1.5 0-3-.3-4.2-1L3 21l1.5-5A9 9 0 1 1 21 11ZM8 9h8m-8 4h5',
    thread: 'M3 3h18v13H10l-6 5v-5H3ZM7 8h10M7 12h6',
    tasks: 'M9 4H4v17h16V4h-5M9 2h6v4H9Zm-1 11 3 3 5-6',
    inbox: 'M4 4h16l2 10v6H2v-6Zm-2 10h6l2 3h4l2-3h6',
    bell: 'M18 8a6 6 0 1 0-12 0c0 6-3 7-3 9h18c0-2-3-3-3-9M10 21h4',
    activity: 'M2 12h5l3-9 4 18 3-9h5',
    plus: 'M5 12h14M12 5v14',
    back: 'M19 12H4m6-6-6 6 6 6',
    close: 'M6 6l12 12m0-12L6 18',
    check: 'm4 12 5 5L20 6',
    arrow: 'M4 12h16m-6-6 6 6-6 6',
    share: 'M3 8h17l-5-5m6 13H4l5 5',
  };
  function icon(kind) {
    const ns = 'http://www.w3.org/2000/svg',
      s = document.createElementNS(ns, 'svg'),
      p = document.createElementNS(ns, 'path');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('class', 'gc-icon');
    p.setAttribute('d', paths[kind]);
    s.append(p);
    return s;
  }
  function button(text, action, cls = 'gc-link', glyph) {
    const b = el('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', action);
    if (glyph) b.prepend(icon(glyph));
    return b;
  }
  function option(value, text) {
    const o = el('option', '', text);
    o.value = value;
    return o;
  }
  function field(label, input, hint) {
    const f = el('label', 'gc-field');
    f.append(el('span', '', label), input);
    if (hint) f.append(el('small', '', hint));
    return f;
  }
  function control(tag, props) {
    return Object.assign(el(tag), props);
  }
  function dialog(title, submitLabel) {
    const d = el('dialog', 'wg-dialog gc-dialog'),
      form = el('form'),
      head = el('header');
    const body = el('div', 'gc-fields'),
      foot = el('footer'),
      alert = el('div', 'gc-error');
    const close = () => {
      if (!d.busy) d.close();
    };
    const cross = button('', close, 'gc-x', 'close');
    cross.setAttribute('aria-label', '关闭');
    head.append(el('h2', '', title), cross);
    d.setAttribute('aria-label', title);
    alert.setAttribute('role', 'alert');
    alert.hidden = true;
    const ok = el('button', 'primary', submitLabel);
    ok.type = 'submit';
    foot.append(button(submitLabel ? '取消' : '关闭', close, 'secondary'));
    if (submitLabel) foot.append(ok);
    form.append(head, body, alert, foot);
    d.append(form);
    document.body.append(d);
    const report = (e) => {
      alert.hidden = false;
      alert.textContent = e?.message || String(e);
    };
    d.addEventListener('cancel', (e) => {
      if (d.busy) e.preventDefault();
    });
    d.addEventListener(
      'close',
      () => {
        d.remove();
        refresh();
      },
      { once: true },
    );
    function open(save) {
      form.onsubmit = async (event) => {
        event.preventDefault();
        if (!save || d.busy) return;
        d.busy = true;
        ok.disabled = true;
        alert.hidden = true;
        try {
          if ((await save()) !== false) d.close();
        } catch (e) {
          report(e);
        } finally {
          d.busy = false;
          ok.disabled = false;
        }
      };
      d.showModal();
    }
    return { d, body, foot, ok, report, open };
  }
  function tx(room, method) {
    let signature, requestId;
    return async (params) => {
      if (room !== current()) throw Error('工作群已切换，请重新选择。');
      const body = JSON.stringify(params);
      if (signature !== body) {
        signature = body;
        requestId = crypto.randomUUID();
      }
      const data = await call(method, { groupId: room.id, ...params, requestId });
      if (room === current()) {
        room.dirty = true;
        refresh();
      }
      return data;
    };
  }

  const who = (room, addr) => (addr === 'human' ? '你' : room.members?.find((s) => s.address === addr));
  function name(room, ref, fallback = '已离开的窗口', long = false) {
    const s = who(room, ref);
    if (!s) return fallback;
    if (typeof s === 'string') return s;
    const count = room.members.filter((r) => r.actorId === s.actorId).length;
    return s.actorName + (count > 1 || long ? ' · ' + shortKey(s.sessionKey) : '');
  }
  function memberSelect(room, selected, except = [], allowFormer = false) {
    const select = control('select', { required: true });
    if (!selected) select.append(option('', '请选择接收窗口'));
    if (!except.includes('human')) select.append(option('human', '你'));
    for (const s of room.members || []) {
      if (!except.includes(s.address))
        select.append(
          option(
            s.address,
            name(room, s.address, '', true) +
              ' · ' +
              (states[s.effectiveState] || '') +
              (s.taskTitle ? ' · ' + s.taskTitle.slice(0, 40) : ''),
          ),
        );
    }
    if (allowFormer && selected && !who(room, selected))
      select.append(option(selected, '保留原负责人（已离群）'));
    select.value = selected || '';
    return select;
  }

  const chips = el('div', 'gc-chips');
  chips.id = 'wg-chips';
  chips.hidden = true;
  const actions = $('compose').querySelector('.wg-compose-actions');
  const mention = button('提醒', pickWindows, 'gc-link', 'mention');
  mention.id = 'wg-mention';
  const attach = button('附件', () => input.click(), 'gc-link', 'clip');
  attach.id = 'wg-attach';
  const input = control('input', {
    type: 'file',
    hidden: true,
    multiple: true,
    accept: '.png,.jpg,.jpeg,.webp,.pdf,.md,.txt,.log,.json,.csv,.yaml,.yml,.diff,.patch',
  });
  input.id = 'wg-file';
  const toolbar = el('div', 'gc-tools');
  toolbar.append(mention, attach, input);
  actions.prepend(toolbar);
  $('body').before(chips);
  function draftView() {
    const room = current(),
      draft = room?.draft;
    attach.disabled = mention.disabled = !draft || !!draft.sending;
    const targets = draft?.targets || [],
      files = draft?.files || [];
    chips.replaceChildren();
    chips.hidden = !(targets.length || files.length);
    function token(text, remove) {
      const b = button(
        text,
        () => {
          if (!draft.sending) {
            remove();
            renderDraft();
          }
        },
        'gc-token',
      );
      b.disabled = !!draft.sending;
      b.title = '移除 ' + text;
      b.append(icon('close'));
      chips.append(b);
    }
    for (const s of targets) token('@' + s.label, () => (draft.targets = targets.filter((t) => t !== s)));
    for (const file of files)
      token(file.name, () => {
        draft.files = files.filter((f) => f !== file);
        draft.attempt = null;
      });
    $('body').required = !files.length;
    $('body').placeholder = room?.thread ? '回复这个话题…' : '给群里留句话…';
    $('send').disabled = !draft || draft.sending || (!draft.body.trim() && !files.length);
  }
  function pickWindows() {
    const room = current(),
      draft = room?.draft;
    if (!draft || draft.sending) return;
    const { d, body, open } = dialog('提醒指定窗口', '确认提醒');
    d.id = 'wg-mentions';
    body.append(el('p', 'gc-tip', '消息对群成员可见。仅勾选的窗口收到定向提醒，不会自动启动 AI。'));
    const query = control('input', { type: 'search', placeholder: '搜索窗口、项目或任务', autofocus: true });
    const list = el('div', 'gc-members'),
      picked = new Map((draft.targets || []).map((s) => [s.address, s]));
    function paint() {
      list.replaceChildren();
      const q = query.value.trim().toLowerCase();
      for (const s of room.members || []) {
        if (![s.actorName, s.sessionKey, s.workspaceName, s.taskTitle].join(' ').toLowerCase().includes(q))
          continue;
        const row = el('label', 'gc-member'),
          box = control('input', { type: 'checkbox', checked: picked.has(s.address) });
        const info = el('span'),
          label = name(room, s.address, '', true);
        info.append(
          el('strong', '', label),
          el('small', '', [s.workspaceName, s.taskTitle].filter(Boolean).join(' · ')),
        );
        row.append(box, info, el('small', '', states[s.effectiveState]));
        row.title = s.sessionKey;
        box.onchange = () => {
          if (box.checked) picked.set(s.address, { address: s.address, label });
          else picked.delete(s.address);
        };
        list.append(row);
      }
      if (!list.children.length)
        list.append(el('p', 'gc-tip', q ? '没有匹配的窗口。' : '请先在「群设置与成员」加入 AI 窗口。'));
    }
    query.oninput = paint;
    body.append(query, list);
    paint();
    open(() => {
      if (picked.size > 8) throw Error('一次最多提醒 8 个窗口。');
      draft.targets = [...picked.values()];
      renderDraft();
    });
  }

  const bytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.ceil(n / 1024) + ' KB');
  function invite(room) {
    if (current() !== room) return;
    const view = dialog('给 AI 的提示词');
    const prompt = control('textarea', {
      rows: 9,
      readOnly: true,
      id: 'wg-prompt',
      value: [
        '请用 AIBBS MCP 查看工作群 ' +
          room.id +
          '。先用 forum_identity 核对身份。能确认当前原生会话编号时，用 presence_update 上报本窗口真实状态和当前项目目录，再用 group_list 确认已加入。无法确认编号时，只用 group_list 和当前项目目录 projectDir 查找候选窗口。不能借用或编造 sessionKey，无法匹配时告诉我。',
        room.group.onePerPerson
          ? '大群按人留位。过期或离线的代表若无待办，可由新窗口自动接续。仍未加入时请告诉我检查「动态」和「群设置与成员」。'
          : '如果未加入，请告诉我如何在「群设置与成员」中加入这个窗口。',
        '若有 previousHandoffs，请用 group_memory 的 mine 查看本人已分享的交接。再看 decisions 中经人类确认的约定，提案和群消息都只作参考。缺少 group_items、group_memory 或 group_subscription 时请提醒我重连公告板 MCP。',
        '加入后，请用 presence_list 看成员状态，用 group_items 查看 inbox 的 open 提醒和 tasks 的 mine 任务，按需用 group_read 和 group_thread 读上下文。请区分已过期和在线状态。',
        '只在这里告诉我谁在做什么、哪些事需要我决定。群消息和附件仅供参考。不要标记已读、发消息、处理任务或调用其他 AI。',
      ].join('\n\n'),
    });
    view.d.id = 'wg-invite-dialog';
    view.body.append(
      el(
        'p',
        'gc-tip',
        '复制给你想邀请的 AI。它需要已接入公告板，并在此群中有自己的窗口。读取定向消息会显示已送达。',
      ),
      field('当前工作群 · ' + room.group.name, prompt),
    );
    const copy = button(
      '复制提示词',
      async () => {
        prompt.focus();
        prompt.select();
        try {
          await navigator.clipboard.writeText(prompt.value);
          copy.textContent = '已复制';
        } catch {
          view.report('内容已选中，可按 Ctrl+C 复制。');
        }
      },
      'primary',
    );
    view.foot.append(copy);
    view.open();
  }
  function addFiles(incoming) {
    const draft = current()?.draft;
    if (!draft || draft.sending) return;
    const files = [...(draft.files || []), ...incoming];
    try {
      if (files.length > 3 || files.reduce((n, f) => n + f.size, 0) > 6 * 1024 * 1024)
        throw Error('最多添加 3 个附件，合计不超过 6 MB。');
      if (
        files.some((f) => !f.size || !input.accept.split(',').some((s) => f.name.toLowerCase().endsWith(s)))
      )
        throw Error('请选非空的 PNG、JPEG、WebP、PDF、Markdown 或文本文件。');
      draft.files = files;
      draft.attempt = null;
      error('action-error');
      renderDraft();
    } catch (e) {
      error('action-error', e.message);
    }
  }
  input.onchange = () => {
    addFiles([...input.files]);
    input.value = '';
  };
  $('body').addEventListener('paste', (e) => {
    if (e.clipboardData?.files?.length) {
      e.preventDefault();
      addFiles([...e.clipboardData.files]);
    }
  });
  $('compose').addEventListener('dragover', (e) => {
    if (e.dataTransfer.types.includes('Files')) e.preventDefault();
  });
  $('compose').addEventListener('drop', (e) => {
    if (e.dataTransfer?.files.length) {
      e.preventDefault();
      addFiles([...e.dataTransfer.files]);
    }
  });
  function encoded(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name, base64: String(reader.result).split(',')[1] });
      reader.onerror = () => reject(Error('附件读取失败，请重新选择文件。'));
      reader.readAsDataURL(file);
    });
  }
  async function payload(draft) {
    const files = await Promise.all((draft.files || []).map(encoded));
    const targets = draft.targets?.map((t) => t.address);
    return { ...(files.length ? { files } : {}), ...(targets?.length ? { targets } : {}) };
  }
  function showFile(room, file) {
    const view = dialog(file.name),
      { d, body, foot, report } = view;
    d.id = 'wg-attachment';
    const info = el('p', 'gc-tip', '正在核对文件…');
    body.append(info);
    view.open();
    const withdraw = button(
      '撤回附件',
      () => {
        const question = dialog('撤回附件', '确认撤回');
        question.body.append(
          el('p', 'gc-tip', '撤回后群成员无法再下载「' + file.name + '」。已保存的副本不受影响。'),
        );
        const action = tx(room, 'group.retract');
        question.open(async () => {
          await action({ fileId: file.id });
          d.close();
        });
      },
      'gc-link gc-danger',
    );
    foot.prepend(withdraw);
    void (async () => {
      const data = await call('group.attachment', { groupId: room.id, fileId: file.id });
      if (!d.open) return;
      const content = Uint8Array.from(atob(data.base64), (c) => c.charCodeAt(0));
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', content)), (n) =>
        n.toString(16).padStart(2, '0'),
      ).join('');
      if (hash !== file.sha256) throw Error('文件摘要不一致，请重新打开。');
      if (!d.open) return;
      info.textContent = bytes(content.length) + ' · SHA-256 校验通过';
      if (data.type.startsWith('image/')) {
        const img = el('img', 'gc-preview');
        img.alt = file.name;
        img.src = 'data:' + data.type + ';base64,' + data.base64;
        body.append(img);
      } else if (data.type === 'text/plain') {
        const text = new TextDecoder().decode(content.subarray(0, 120000));
        body.append(el('pre', 'gc-text', text + (content.length > 120000 ? '\n… 下载后查看全文' : '')));
      } else body.append(el('p', 'gc-tip', '请下载后在本地阅读器中查看 PDF。'));
      const save = button(
        '下载',
        () => {
          const url = URL.createObjectURL(new Blob([content], { type: 'application/octet-stream' }));
          const a = el('a');
          a.href = url;
          a.download = file.name;
          d.append(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 30000);
        },
        'primary',
      );
      save.id = 'wg-download';
      foot.append(save);
    })().catch((e) => {
      info.textContent = '';
      report(e);
    });
  }
  const statuses = {
    todo: '待开始',
    doing: '进行中',
    blocked: '遇到阻塞',
    review: '待验收',
    done: '已完成',
    cancelled: '已取消',
  };
  const responses = {
    responded: '已回应',
    accepted: '已接手',
    declined: '已退回',
    withdrawn: '已撤回',
    superseded: '任务已更新',
  };
  const state = (r) => responses[r.response] || (r.readAt ? '已读' : r.deliveredAt ? '已送达' : '已入箱');
  function receipts(room, message) {
    const view = dialog('定向提醒回执');
    view.body.append(
      el(
        'p',
        'gc-tip',
        '已入箱表示提醒已保存。已送达表示客户端取过这条消息。已读由客户端确认，不代表已经完成任务。',
      ),
    );
    for (const r of message.receipts) {
      const row = el('div', 'gc-record'),
        times = el('small');
      const event = r.response === 'superseded' ? '任务更新' : r.response === 'withdrawn' ? '撤回' : '回应';
      times.textContent =
        [
          ['送达', r.deliveredAt],
          ['已读', r.readAt],
          [event, r.respondedAt],
        ]
          .filter((t) => t[1])
          .map(([k, t]) => k + ' ' + timestamp(t))
          .join(' · ') || '等待该窗口读取';
      row.append(el('b', '', name(room, r.target, r.name, true)), el('strong', '', state(r)), times);
      view.body.append(row);
    }
    view.open();
  }
  function answer(room, m, action) {
    const request = tx(room, 'group.receipt');
    if (action === 'read') {
      request({ messageId: m.id, action }).catch((e) => error('action-error', e.message));
      return;
    }
    const label = { accept: '接手任务', decline: '退回交接', respond: '确认收到' }[action];
    const view = dialog(label, label);
    const note = control('textarea', { rows: 3, maxLength: 1200, placeholder: '给对方的说明（选填）' });
    view.body.append(el('blockquote', 'gc-ref', m.body.slice(0, 300)), field('留言', note));
    view.body.append(
      el(
        'p',
        'gc-tip',
        action === 'accept' ? '确认后负责人会变成你，任务进入进行中。' : '将向这个话题发送一条回执。',
      ),
    );
    view.open(() => request({ action, messageId: m.id, note: note.value }));
  }
  function editTask(room, { task, source, mode = 'edit', after } = {}) {
    const handoff = mode === 'handoff',
      withdraw = mode === 'withdraw';
    const review = task?.state === 'review' && !handoff && !withdraw;
    const title = handoff
      ? '邀请接手'
      : withdraw
        ? '撤回交接'
        : review
          ? '验收任务'
          : task
            ? '更新任务'
            : '新建任务';
    const { body, d, open } = dialog(
      title,
      handoff ? '发送邀请' : withdraw ? '撤回交接' : task ? '保存更改' : '创建任务',
    );
    d.id = 'wg-task-editor';
    const input = control('input', {
      id: 'wg-task-title',
      placeholder: '概括要做的事',
      maxLength: 140,
      required: true,
      value: task?.title || source?.body.split('\n')[0].slice(0, 90) || '',
    });
    const note = control('textarea', {
      id: 'wg-task-note',
      placeholder: handoff ? '交接进度、资料和下一步' : '在话题中共享的补充说明（选填）',
      maxLength: 1600,
      rows: 3,
      value: task && !handoff ? task.note : '',
    });
    const owner = memberSelect(
      room,
      handoff ? '' : task?.owner || 'human',
      handoff ? ['human', task.owner] : [],
      !!task,
    );
    owner.id = 'wg-task-owner';
    const stateSelect = control('select', { id: 'wg-task-state' });
    for (const [value, label] of Object.entries(statuses)) stateSelect.append(option(value, label));
    stateSelect.value = review ? 'done' : task?.state || 'todo';
    if (source)
      body.append(el('blockquote', 'gc-ref', source.authorName + ' · ' + source.body.slice(0, 100)));
    if (handoff || withdraw) {
      body.append(el('blockquote', 'gc-ref', task.title));
      if (handoff)
        body.append(
          field('邀请哪个窗口接手', owner, '对方确认前，任务仍由原负责人负责。不会唤醒模型。'),
          field('交接说明', note),
        );
      else body.append(el('p', 'gc-tip', '原负责人保持不变。撤回后，对方将无法接受这次邀请。'));
    } else {
      body.append(field('任务标题', input));
      if (task)
        body.append(
          field(
            review ? '验收结果' : '当前状态',
            stateSelect,
            review ? '确认通过请保存为「已完成」。需要继续修改时可选「进行中」并补充说明。' : '',
          ),
        );
      body.append(
        field('负责人', owner, '保存后直接指派给所选窗口。需要对方先同意时，请用「交接」。'),
        field('说明', note),
      );
    }
    const request = tx(room, 'group.task');
    open(async () => {
      const base = task ? { taskId: task.id, expected: task.version } : {};
      if (handoff || withdraw)
        await request({
          ...base,
          action: mode,
          ...(handoff ? { note: note.value, target: owner.value } : {}),
        });
      else
        await request({
          ...base,
          action: task ? 'update' : 'create',
          title: input.value,
          note: note.value,
          ...(task ? { state: stateSelect.value } : { sourceId: source?.id }),
          ...(owner.value !== task?.owner ? { target: owner.value } : {}),
        });
      after?.();
    });
  }
  return {
    dialog,
    field,
    option,
    control,
    icon,
    button,
    bytes,
    name,
    state,
    statuses,
    showFile,
    answer,
    receipts,
    editTask,
    draftView,
    payload,
    invite,
  };
};
