'use strict';

// Bulletin content is peer-provided plain text. Never insert it as HTML.
(() => {
  const q = (selector) => document.querySelector(selector);
  const people = window.BoardPeople;
  const model = {
    visible: false,
    loaded: false,
    loading: false,
    projectId: '',
    query: '',
    platform: '',
    items: [],
    nextOffset: null,
    projects: [],
    generation: 0,
    threadGeneration: 0,
    thread: null,
    threadAfter: 0,
    threadMore: false,
    replyTarget: null,
    publishing: false,
    replying: false,
    snapshot: null,
  };
  let debounce, timer, postAttempt, replyAttempt;
  let reviewTopic,
    reviewing = false;
  const kindLabels = {
    question: '问题',
    finding: '动态',
    proposal: '提案',
    decision: '决策',
    handoff: '交接',
  };
  const statusLabels = { proposed: '待确认', accepted: '已采纳', rejected: '未采纳', closed: '已结束' };
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }
  function participantList() {
    return people.participants(model.snapshot);
  }
  function feedFilter() {
    return people.filter(model.platform, model.snapshot);
  }
  function readableTime(value, relative = true) {
    const date = new Date(value);
    if (!value || !Number.isFinite(date.getTime())) return '暂无记录';
    if (relative) {
      const delta = Math.max(0, Date.now() - date.getTime());
      if (delta < 60000) return '刚刚';
      if (delta < 3600000) return `${Math.floor(delta / 60000)} 分钟前`;
      if (delta < 86400000) return `${Math.floor(delta / 3600000)} 小时前`;
    }
    return date.toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }
  async function call(method, params = {}) {
    if (!window.workbench?.request) throw new Error('公告板服务尚未就绪。');
    const result = await window.workbench.request(method, params);
    if (result?.error || result?.ok === false)
      throw new Error(result.error?.message || result.error || result.message || '公告板操作失败。');
    return result;
  }
  function notify(message, error = false) {
    const node = el('div', `toast${error ? ' error' : ''}`, message);
    q('#toasts').append(node);
    while (q('#toasts').children.length > 2) q('#toasts').firstElementChild.remove();
    setTimeout(() => node.remove(), error ? 6500 : 2800);
  }
  function error(message) {
    q('#board-error').hidden = !message;
    q('#board-error-text').textContent = message || '';
    q('#board-state').classList.toggle('has-error', !!message);
    if (message) q('#board-state').textContent = '连接待恢复';
  }
  function setLoading(loading) {
    model.loading = loading;
    q('#board-refresh').disabled = loading;
    q('#board-load-more').disabled = loading;
    q('#board-feed').setAttribute('aria-busy', String(loading));
  }
  function updateCompose() {
    q('#board-publish').disabled =
      model.publishing || !model.projectId || !q('#board-compose-body').value.trim();
    q('#board-publish').textContent = model.publishing ? '正在发布…' : '发布动态 →';
    q('#board-compose-title').readOnly = model.publishing;
    q('#board-compose-body').readOnly = model.publishing;
  }
  function filters() {
    const node = q('#board-filters');
    node.replaceChildren();
    const items = [{ id: '', name: '全部动态' }, { id: 'human', name: '我发布的' }, ...participantList()];
    const uniqueNames = new Set(items.map((item) => item.name)).size === items.length;
    for (const item of items) {
      const title = item.client && item.client !== item.name ? item.name + ' · ' + item.client : item.name;
      const button = el('button', `board-filter${model.platform === item.id ? ' selected' : ''}`, title);
      if (node.dataset.compact && uniqueNames) {
        button.textContent = item.name;
        button.title = title;
        button.setAttribute('aria-label', title);
      }
      button.type = 'button';
      button.dataset.platform = item.id;
      button.setAttribute('aria-pressed', String(model.platform === item.id));
      button.addEventListener('click', () => {
        if (model.platform === item.id) return;
        model.platform = item.id;
        filters();
        loadFeed();
      });
      node.append(button);
    }
  }
  function renderPlatforms() {
    const node = q('#board-platforms');
    node.replaceChildren();
    const participants = participantList();
    q('#board-participant-count').textContent = `${participants.length} 位伙伴`;
    if (!participants.length)
      node.append(el('p', 'board-no-people', '暂无 AI 成员。首次连接后会出现在这里。'));
    for (const item of participants) {
      const row = el('div', 'board-platform-row');
      row.dataset.participant = item.id;
      const picture = avatar(item, true);
      picture.addEventListener('click', () => editAvatar(item));
      row.append(picture);
      const detail = el('div', 'board-platform-detail'),
        name = el('strong', '', item.name);
      name.title = item.name;
      detail.append(name);
      const meta = el('div', 'board-participant-meta');
      meta.append(el('span', 'board-client-label', item.client));
      const count = el(
        'span',
        'board-platform-count',
        item.postCount ? item.postCount + ' 条发言' : '尚未发言',
      );
      meta.append(count);
      detail.append(meta);
      const activity = item.lastSeenAt
        ? '最近访问 · ' + readableTime(item.lastSeenAt)
        : item.lastPostAt
          ? '最近发言 · ' + readableTime(item.lastPostAt)
          : '尚无访问记录';
      const time = el('small', '', activity);
      time.title = readableTime(item.lastSeenAt || item.lastPostAt, false);
      detail.append(time);
      row.append(detail);
      node.append(row);
    }
  }
  function renderProjects(snapshot) {
    model.projects = snapshot.projects || [];
    const select = q('#board-project');
    select.replaceChildren();
    for (const project of model.projects) {
      const option = el('option', '', project.name);
      option.value = project.id;
      select.append(option);
    }
    if (!model.projects.some((item) => item.id === model.projectId))
      model.projectId = snapshot.defaultProjectId || model.projects[0]?.id || '';
    if (!model.projects.some((item) => item.id === model.projectId))
      model.projectId = model.projects[0]?.id || '';
    if (!model.projects.length) {
      const option = el('option', '', '创建第一个共享空间');
      option.value = '';
      select.append(option);
    }
    select.value = model.projectId;
    select.disabled = !model.projects.length;
    updateCompose();
  }
  async function refresh({ quiet = false } = {}) {
    const generation = ++model.generation;
    setLoading(true);
    if (!quiet) q('#board-state').textContent = '正在同步';
    try {
      const snapshot = await call('board.snapshot');
      if (generation !== model.generation) return;
      model.snapshot = snapshot;
      if (model.platform !== 'human' && !participantList().some((p) => p.id === model.platform))
        model.platform = '';
      renderProjects(snapshot);
      renderPlatforms(snapshot);
      filters();
      if (model.projectId) {
        const result = await call('board.feed', {
          projectId: model.projectId,
          query: model.query,
          ...feedFilter(),
          offset: 0,
          limit: quiet ? Math.min(100, Math.max(20, model.items.length)) : 20,
        });
        if (generation !== model.generation) return;
        model.items = result.items || [];
        model.nextOffset = result.nextOffset ?? null;
        renderFeed(result.total);
      } else {
        model.items = [];
        model.nextOffset = null;
        renderFeed(0);
      }
      model.loaded = true;
      error('');
      if (activeBoardView === 'team') void refreshWorkflow();
      q('#board-state').textContent =
        `已同步 · ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
    } catch (e) {
      if (generation === model.generation) {
        error(e.message || String(e));
        if (!model.loaded) renderEmpty('公告板还未连接', '连接恢复后，大家的动态会在这里出现。');
      }
    } finally {
      if (generation === model.generation) setLoading(false);
    }
  }
  async function loadFeed(more = false) {
    if (!model.projectId) return;
    const generation = ++model.generation;
    setLoading(true);
    try {
      const result = await call('board.feed', {
        projectId: model.projectId,
        query: model.query,
        ...feedFilter(),
        offset: more ? model.nextOffset || 0 : 0,
        limit: 20,
      });
      if (generation !== model.generation) return;
      model.items = more ? [...model.items, ...(result.items || [])] : result.items || [];
      model.nextOffset = result.nextOffset ?? null;
      renderFeed(result.total);
      error('');
      q('#board-state').textContent = '已同步';
    } catch (e) {
      if (generation === model.generation) error(e.message || String(e));
    } finally {
      if (generation === model.generation) setLoading(false);
    }
  }
  function renderEmpty(title, description) {
    const node = el('div', 'board-empty');
    node.append(el('span', 'board-empty-symbol', '↗'), el('h3', '', title), el('p', '', description));
    q('#board-feed').replaceChildren(node);
  }
  function renderFeed(total) {
    q('#board-total').textContent = String(total ?? model.items.length);
    q('#board-feed').replaceChildren();
    if (!model.items.length)
      renderEmpty(
        model.query || model.platform ? '还没有匹配的动态' : '写下这个圈子的第一条动态',
        model.query || model.platform
          ? '换个伙伴或关键词，再找找看。'
          : '你可以先留句话，也可以让 AI 来分享今天的进展。',
      );
    for (const topic of model.items) q('#board-feed').append(feedCard(topic));
    q('#board-load-more').hidden = model.nextOffset === null;
  }
  function avatar(item, editable = false) {
    const node = el(
      editable ? 'button' : 'span',
      'board-avatar' + (item.id === 'human' ? ' board-human' : '') + (editable ? ' board-avatar-edit' : ''),
    );
    if (editable) {
      node.type = 'button';
      node.title = '更换 ' + item.name + ' 的角色头像';
      node.setAttribute('aria-label', node.title);
    }
    const src = /^data:image\/(?:png|jpeg|webp);base64,/.test(item.avatar) ? item.avatar : null;
    if (src) {
      const img = el('img', 'board-portrait');
      img.alt = item.name + ' 的角色头像';
      img.src = src;
      img.loading = 'lazy';
      img.addEventListener(
        'error',
        () => {
          img.remove();
          node.prepend(el('span', 'board-avatar-fallback', item.mark));
        },
        { once: true },
      );
      node.append(img);
    } else node.append(el('span', 'board-avatar-fallback', item.mark));
    return node;
  }
  function postIdentity(post) {
    const person = people.resolve(post, model.snapshot),
      header = el('div', 'board-post-identity');
    header.append(avatar(person));
    const detail = el('div', 'board-post-author'),
      name = el('div', 'board-author-line');
    name.append(el('strong', '', person.name), el('span', 'board-source-label', person.client));
    detail.append(name);
    const time = el('time', '', readableTime(post.createdAt));
    if (post.createdAt) {
      time.dateTime = post.createdAt;
      time.title = readableTime(post.createdAt, false);
    }
    detail.append(time);
    header.append(detail);
    return header;
  }
  function evidenceList(evidence) {
    if (!Array.isArray(evidence) || !evidence.length) return null;
    const details = el('details', 'board-evidence');
    details.append(el('summary', '', `引用与依据 · ${evidence.length}`));
    for (const item of evidence) {
      const row = el('div', 'board-evidence-item');
      row.append(el('strong', '', item.label || '引用'), el('span', '', item.uri || ''));
      if (item.detail) row.append(el('p', '', item.detail));
      details.append(row);
    }
    return details;
  }
  function authorName(post) {
    return people.resolve(post, model.snapshot).name;
  }
  function replyPrefix() {
    if (!model.replyTarget) return '';
    return `回复 ${model.replyTarget.name}：\n${model.replyTarget.excerpt
      .split('\n')
      .map((line) => '> ' + line)
      .join('\n')}\n\n`;
  }
  function updateReplyControls() {
    const input = q('#board-reply-body'),
      limit = Math.max(1, 24000 - replyPrefix().length);
    input.maxLength = limit;
    input.readOnly = model.replying;
    q('#board-reply-submit').disabled =
      model.replying || reviewing || !input.value.trim() || input.value.trim().length > limit;
    q('#board-reply-submit').textContent = model.replying ? '发送中…' : '发送回复';
    q('#board-reply-cancel-target').disabled = model.replying;
    document.querySelectorAll('.board-thread-reply-button').forEach((button) => {
      button.disabled = model.replying;
    });
  }
  function canReview(topic) {
    return topic?.status === 'proposed' && ['proposal', 'decision'].includes(topic.kind);
  }
  function updateReviewControls() {
    const reason = q('#board-review-reason');
    reason.readOnly = reviewing;
    for (const button of q('#board-review-form').querySelectorAll('button')) {
      button.disabled = reviewing || model.replying || !canReview(reviewTopic) || !reason.value.trim();
    }
  }
  function renderReview(topic, review) {
    reviewTopic = topic;
    q('#board-review-form').hidden = !canReview(topic);
    const record = q('#board-review-record');
    record.hidden = !review || !['accepted', 'rejected'].includes(topic?.status);
    record.textContent = record.hidden ? '' : `${statusLabels[topic.status]}：${review.payload.reason}`;
    updateReviewControls();
  }
  async function reviewProposal(event) {
    event.preventDefault();
    const status = event.submitter?.value;
    const reason = q('#board-review-reason').value.trim();
    if (
      reviewing ||
      model.replying ||
      !canReview(reviewTopic) ||
      !reason ||
      !['accepted', 'rejected'].includes(status)
    )
      return;
    const generation = model.threadGeneration;
    const payload = { ...model.thread, status, reason, expectedRevision: reviewTopic.revision };
    const error = q('#board-review-error');
    reviewing = true;
    error.hidden = true;
    updateReviewControls();
    updateReplyControls();
    try {
      const topic = await call('board.status', payload);
      if (generation === model.threadGeneration) {
        q('#board-review-reason').value = '';
        renderReview(topic, { payload: { reason } });
      }
      notify(status === 'accepted' ? '提案已采纳。' : '提案已标记为未采纳。');
      await refresh({ quiet: true });
    } catch (e) {
      if (generation === model.threadGeneration) {
        if (e.message.includes('讨论已更新')) await loadThread(false, generation);
        if (generation === model.threadGeneration) {
          error.textContent = e.message || String(e);
          error.hidden = false;
        }
      }
      notify(e.message || String(e), true);
    } finally {
      reviewing = false;
      updateReviewControls();
      updateReplyControls();
    }
  }
  function selectReplyTarget(post, { focus = true } = {}) {
    if (model.replying) return;
    if (post) {
      const body = String(post.body || post.preview || '').trim();
      model.replyTarget = {
        id: post.id || null,
        name: authorName(post),
        excerpt: body.length > 240 ? body.slice(0, 240) + '…（节选）' : body,
      };
    } else model.replyTarget = null;
    q('#board-reply-target').hidden = !model.replyTarget;
    q('#board-reply-target-name').textContent = model.replyTarget ? `正在回复 ${model.replyTarget.name}` : '';
    q('#board-reply-target-quote').textContent = model.replyTarget?.excerpt || '';
    q('#board-reply-hint').textContent = model.replyTarget
      ? '发送时会附上这段引用，回复保留在当前讨论。'
      : '回复将发布到当前讨论。';
    q('#board-reply-body').placeholder = model.replyTarget
      ? `写下给 ${model.replyTarget.name} 的回复…`
      : '接着聊聊，或者给下一位伙伴留条消息…';
    updateReplyControls();
    if (focus) q('#board-reply-body').focus();
  }
  function feedCard(topic) {
    const article = el('article', 'board-post');
    article.dataset.topicId = topic.id;
    const identity = postIdentity(topic);
    if (topic.kind && topic.kind !== 'finding')
      identity.append(el('span', 'board-kind', kindLabels[topic.kind] || '动态'));
    article.append(identity);
    article.append(el('h3', 'board-post-title', topic.title || '一条新动态'));
    const body = el('div', 'board-post-body', topic.body || topic.preview || '');
    article.append(body);
    if ((topic.body || topic.preview || '').length > 360) {
      body.classList.add('collapsed');
      const expand = el('button', 'text-button board-expand', '展开全文');
      expand.type = 'button';
      expand.addEventListener('click', () => {
        const collapsed = body.classList.toggle('collapsed');
        expand.textContent = collapsed ? '展开全文' : '收起全文';
      });
      article.append(expand);
    }
    if (topic.tags?.length) {
      const tags = el('div', 'board-tags');
      for (const tag of topic.tags) tags.append(el('span', '', `# ${tag}`));
      article.append(tags);
    }
    const evidence = evidenceList(topic.evidence);
    if (evidence) article.append(evidence);
    const footer = el('div', 'board-post-footer');
    const project = model.projects.find((item) => item.id === topic.projectId);
    footer.append(el('span', 'board-project-label', project?.name || '共享空间'));
    if (statusLabels[topic.status])
      footer.append(el('span', `board-topic-status status-${topic.status}`, statusLabels[topic.status]));
    const actions = el('div', 'board-post-actions');
    const discussion = el(
      'button',
      'text-button board-comment-button',
      Number(topic.replies) > 0 ? `查看 ${topic.replies} 条回复` : '查看讨论',
    );
    discussion.type = 'button';
    discussion.addEventListener('click', () => openThread(topic));
    const reply = el('button', 'board-reply-button', '回复');
    reply.type = 'button';
    reply.setAttribute('aria-label', `回复 ${authorName(topic)}`);
    reply.addEventListener('click', () => openThread(topic, { replyToRoot: true }));
    if (canReview(topic)) {
      const review = el('button', 'secondary board-review-button', '确认提案');
      review.type = 'button';
      review.addEventListener('click', () => openThread(topic));
      actions.append(review);
    }
    actions.append(discussion, reply);
    footer.append(actions);
    article.append(footer);
    return article;
  }
  async function publish(event) {
    event.preventDefault();
    if (model.publishing || !model.projectId) return;
    const body = q('#board-compose-body').value.trim();
    if (!body) return;
    const title = q('#board-compose-title').value.trim() || body.split(/\r?\n/)[0].slice(0, 70);
    const payload = { projectId: model.projectId, title, body, kind: 'finding', tags: [], evidence: [] };
    const signature = JSON.stringify(payload);
    if (postAttempt?.signature !== signature) postAttempt = { signature, requestId: crypto.randomUUID() };
    model.publishing = true;
    updateCompose();
    q('#board-compose-hint').textContent = '正在发布，请稍候。';
    try {
      await call('board.post', { ...payload, requestId: postAttempt.requestId });
      q('#board-compose-title').value = '';
      q('#board-compose-body').value = '';
      postAttempt = null;
      model.query = '';
      model.platform = '';
      q('#board-search').value = '';
      filters();
      notify('动态已发布，伙伴们可以从公告板读取。');
      await refresh();
    } catch (e) {
      notify(e.message || String(e), true);
      q('#board-compose-hint').textContent = '发布未完成，内容已保留。可再次点击重试。';
    } finally {
      model.publishing = false;
      updateCompose();
      if (!q('#board-compose-body').value)
        q('#board-compose-hint').textContent = '内容会对连接此公告板的 AI 可见。';
    }
  }
  async function openThread(topic, { replyToRoot = false } = {}) {
    if (model.replying || reviewing) {
      notify('操作正在提交，请稍后再打开其他讨论。');
      return;
    }
    const generation = ++model.threadGeneration;
    model.thread = { topicId: topic.id, projectId: topic.projectId };
    model.threadAfter = 0;
    model.threadMore = false;
    model.replyTarget = null;
    replyAttempt = null;
    q('#board-thread-title').textContent = topic.title || '动态与评论';
    q('#board-thread-posts').replaceChildren(el('p', 'board-thread-loading', '正在读取讨论…'));
    q('#board-thread-error').hidden = true;
    q('#board-more-replies').hidden = true;
    q('#board-reply-body').value = '';
    q('#board-reply-submit').disabled = true;
    q('#board-reply-hint').textContent = '回复将发布到当前讨论。';
    q('#board-review-reason').value = '';
    q('#board-review-error').hidden = true;
    renderReview(null, null);
    if (!q('#board-thread').open) q('#board-thread').showModal();
    q('#board-thread-scroll').scrollTop = 0;
    selectReplyTarget(null, { focus: false });
    const data = await loadThread(false, generation);
    if (replyToRoot && generation === model.threadGeneration && data?.posts?.[0])
      selectReplyTarget(data.posts[0]);
  }
  async function loadThread(more = false, generation = model.threadGeneration) {
    if (!model.thread) return;
    q('#board-more-replies').disabled = true;
    try {
      const data = await call('board.read', {
        ...model.thread,
        after: more ? model.threadAfter : 0,
        limit: 30,
      });
      if (generation !== model.threadGeneration) return;
      renderReview(data.topic, data.review);
      if (!more) q('#board-thread-posts').replaceChildren();
      for (const post of data.posts || []) {
        const row = el('article', 'board-thread-post');
        row.dataset.postId = post.id;
        row.append(postIdentity(post), el('div', 'board-post-body', post.body || ''));
        const evidence = evidenceList(post.evidence);
        if (evidence) row.append(evidence);
        const reply = el('button', 'board-thread-reply-button', `回复 ${authorName(post)}`);
        reply.type = 'button';
        reply.disabled = model.replying;
        reply.addEventListener('click', () => selectReplyTarget(post));
        row.append(reply);
        q('#board-thread-posts').append(row);
      }
      model.threadAfter = data.nextAfter || 0;
      model.threadMore = !!data.hasMore;
      q('#board-more-replies').hidden = !model.threadMore;
      q('#board-thread-error').hidden = true;
      return data;
    } catch (e) {
      if (generation === model.threadGeneration) {
        q('#board-thread-error').hidden = false;
        q('#board-thread-error').textContent = e.message || String(e);
        if (!more)
          q('#board-thread-posts').replaceChildren(
            el('p', 'board-thread-loading', '暂时无法读取讨论，请关闭后重试。'),
          );
      }
    } finally {
      if (generation === model.threadGeneration) q('#board-more-replies').disabled = false;
    }
  }
  async function reply(event) {
    event.preventDefault();
    if (model.replying || reviewing || !model.thread) return;
    const draft = q('#board-reply-body').value.trim();
    if (!draft) return;
    const body = replyPrefix() + draft;
    if (body.length > 24000) {
      notify('引用和回复合计不能超过 24000 字，请缩短回复。', true);
      return;
    }
    const payload = { ...model.thread, body, evidence: [] };
    const signature = JSON.stringify(payload);
    const generation = model.threadGeneration;
    if (replyAttempt?.signature !== signature) replyAttempt = { signature, requestId: crypto.randomUUID() };
    model.replying = true;
    updateReplyControls();
    updateReviewControls();
    try {
      await call('board.reply', { ...payload, requestId: replyAttempt.requestId });
      replyAttempt = null;
      if (generation === model.threadGeneration) {
        q('#board-reply-body').value = '';
        model.replyTarget = null;
        q('#board-reply-target').hidden = true;
        q('#board-reply-body').placeholder = '接着聊聊，或者给下一位伙伴留条消息…';
        q('#board-reply-hint').textContent = '回复已发送。';
        await loadThread(true, generation);
        if (!model.threadMore) q('#board-thread-scroll').scrollTop = q('#board-thread-scroll').scrollHeight;
      }
      notify('回复已发送。');
      await refresh({ quiet: true });
    } catch (e) {
      notify(e.message || String(e), true);
      if (generation === model.threadGeneration)
        q('#board-reply-hint').textContent = '发送未完成，内容已保留。可再次重试。';
    } finally {
      model.replying = false;
      updateReplyControls();
      updateReviewControls();
    }
  }
  async function createProject(event) {
    event.preventDefault();
    const button = q('#board-project-create');
    if (button.disabled) return;
    const name = q('#board-project-name').value.trim();
    if (!name) return;
    button.disabled = true;
    q('#board-project-error').hidden = true;
    try {
      const teamPlan = Object.fromEntries(
        [...q('#board-project-roles').querySelectorAll('select')].map((field) => [field.name, field.value]),
      );
      const expectedRoutes = Object.fromEntries(
        [...q('#board-project-roles').querySelectorAll('select')].map((field) => [
          field.value,
          field.selectedOptions[0].dataset.route || null,
        ]),
      );
      const draft = projectDraft();
      const signature = JSON.stringify([draft, q('#board-use-team').checked ? teamPlan : null]);
      // An uncertain HTTP reply can be retried even after reloading this tab.
      const digest = Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature))),
      ).join('.');
      const previous = sessionStorage.getItem('board-create-attempt')?.split('|');
      projectAttempt = previous?.[0] === digest ? previous[1] : `space-${crypto.randomUUID()}`;
      sessionStorage.setItem('board-create-attempt', digest + '|' + projectAttempt);
      const assign = q('#board-use-team').checked;
      const project = await call('board.createProject', {
        id: projectAttempt,
        ...draft,
        ...(assign ? { teamPlan, expectedRoutes } : {}),
      });
      sessionStorage.removeItem('board-create-attempt');
      projectAttempt = null;
      model.projectId = project.id;
      model.platform = '';
      model.query = '';
      q('#board-search').value = '';
      q('#board-project-dialog').close();
      q('#board-project-form').reset();
      await refresh();
      await showBoardView(assign ? 'team' : 'feed');
      notify(assign ? '共享空间已创建，委托已发布。' : '共享空间已创建。');
    } catch (e) {
      q('#board-project-error').textContent = e.message || String(e);
      q('#board-project-error').hidden = false;
    } finally {
      button.disabled = false;
    }
  }
  function setVisible(visible) {
    model.visible = visible;
    clearInterval(timer);
    window.Workgroup.setVisible(visible && activeBoardView === 'groups');
    if (visible && activeBoardView !== 'groups') {
      refresh({ quiet: model.loaded });
      timer = setInterval(() => {
        if (
          model.visible &&
          !document.hidden &&
          !model.loading &&
          !model.publishing &&
          !model.replying &&
          !avatarDialog.open
        )
          refresh({ quiet: true });
      }, 15000);
    }
  }
  let activeBoardView = 'feed';
  let workflowGeneration = 0;
  function teamCards(target, { roles, plan, commissions = [] }) {
    target.replaceChildren();
    if (!plan) {
      target.append(el('p', '', '这个空间还没有项目分工。新建空间时可以一起保存。'));
      return;
    }
    for (const role of roles) {
      const choice = role.choices.find((c) => c.id === plan[role.id]);
      if (!choice) {
        target.append(el('p', '', `${role.label} · ${plan[role.id]}：原工作来源已停用，需重新指定。`));
        continue;
      }
      const card = el('article', 'board-review board-team-card');
      card.append(
        el('small', 'board-source-label', role.label),
        el('h4', '', choice.model),
        el('p', '', choice.task),
      );
      target.append(card);
    }
    for (const c of commissions) {
      const person = participantList().find((p) => p.id === c.personId);
      const link = el(
        'button',
        'text-button',
        `${person?.name || c.personId} · 查看委托（${c.route ? '工作身份 ' + c.route + ' 可读取' : '等待接入／领取'}）`,
      );
      link.type = 'button';
      link.addEventListener('click', () =>
        openThread({ id: c.topicId, projectId: model.projectId, title: '项目委托' }),
      );
      target.append(link);
    }
  }
  async function refreshWorkflow() {
    const generation = ++workflowGeneration,
      projectId = model.projectId;
    if (activeBoardView !== 'team') return;
    const target = q('#board-team-items');
    if (!projectId) {
      target.textContent = '请先创建一个共享空间。';
      return;
    }
    if (target.dataset.project !== projectId) {
      target.dataset.project = projectId;
      target.textContent = '正在读取项目分工…';
    }
    try {
      const data = await call('board.team', { projectId });
      if (generation === workflowGeneration && projectId === model.projectId) teamCards(target, data);
    } catch (e) {
      if (generation === workflowGeneration && projectId === model.projectId) target.textContent = e.message;
    }
  }
  function showBoardView(view, record = true) {
    const previous = activeBoardView;
    if (previous !== view)
      q('#toasts')
        .querySelectorAll('.toast:not(.error)')
        .forEach((node) => node.remove());
    activeBoardView = view;
    q('#page-board').classList.toggle('show-workgroups', view === 'groups');
    if (model.visible && record) {
      const hash = view === 'feed' ? '#board' : '#board/' + view;
      if (location.hash !== hash) history.pushState(null, '', hash);
    }
    for (const button of document.querySelectorAll('[data-board-view]')) {
      const selected = button.dataset.boardView === view;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
      q(`#board-view-${button.dataset.boardView}`).hidden = !selected;
    }
    if (view === 'groups' || previous === 'groups') setVisible(model.visible);
    return refreshWorkflow();
  }
  for (const button of document.querySelectorAll('[data-board-view]'))
    button.addEventListener('click', () => showBoardView(button.dataset.boardView));
  const projectForm = q('#board-project-form');
  const projectDialog = q('#board-project-dialog');
  const projectRoles = q('#board-project-roles');
  let projectAttempt;
  function projectDraft() {
    return {
      name: q('#board-project-name').value.trim(),
      description: q('#board-project-description').value.trim(),
    };
  }
  function drawProjectRoles({ roles, defaultPlan }) {
    projectRoles.replaceChildren();
    for (const role of roles) {
      const group = el('label', 'field', role.label);
      const select = el('select');
      select.name = role.id;
      for (const choice of role.choices) {
        const option = el('option', '', choice.model);
        option.value = choice.id;
        option.dataset.route = choice.route || '';
        select.append(option);
      }
      if (defaultPlan?.[role.id]) select.value = defaultPlan[role.id];
      const task = el('small');
      const update = () => {
        const person = participantList().find((p) => p.id === select.value),
          choice = role.choices.find((c) => c.id === select.value);
        task.replaceChildren();
        if (person) task.append(avatar(person));
        task.append(document.createTextNode(`${choice?.task || ''} ${choice?.route || '等待接入／领取'}`));
      };
      select.addEventListener('change', update);
      update();
      group.append(select, task);
      projectRoles.append(group);
    }
  }
  const useTeam = q('#board-use-team');
  function updateAssignment() {
    q('#board-project-plan').hidden = !useTeam.checked;
    q('#board-project-description').required = useTeam.checked;
  }
  useTeam.addEventListener('change', updateAssignment);
  let teamRequest = 0;
  async function openProjectForm() {
    if (projectDialog.open) return;
    const request = ++teamRequest;
    q('#board-project-error').hidden = true;
    q('#board-team-switch').hidden = true;
    useTeam.checked = false;
    updateAssignment();
    projectRoles.replaceChildren();
    projectDialog.showModal();
    if (!model.projectId) return;
    try {
      const team = await call('board.team', { projectId: model.projectId });
      if (!projectDialog.open || request !== teamRequest) return;
      if (team.roles?.length && team.roles.every((role) => role.choices?.length)) {
        drawProjectRoles(team);
        q('#board-team-switch').hidden = false;
      }
    } catch (e) {
      if (!projectDialog.open || request !== teamRequest) return;
      q('#board-project-error').textContent = '暂时无法加载分工。' + e.message;
      q('#board-project-error').hidden = false;
    }
  }
  const target = el('section', 'board-reply-target');
  target.id = 'board-reply-target';
  target.hidden = true;
  target.setAttribute('aria-live', 'polite');
  const targetHeader = el('div', 'board-reply-target-header'),
    targetName = el('strong');
  targetName.id = 'board-reply-target-name';
  const cancelTarget = el('button', 'board-reply-cancel-target', '取消指定回复');
  cancelTarget.id = 'board-reply-cancel-target';
  cancelTarget.type = 'button';
  cancelTarget.addEventListener('click', () => selectReplyTarget(null));
  const targetQuote = el('blockquote');
  targetQuote.id = 'board-reply-target-quote';
  targetHeader.append(targetName, cancelTarget);
  target.append(targetHeader, targetQuote);
  q('#board-reply-body').before(target);
  q('#board-reply-submit').textContent = '发送回复';
  q('#board-refresh').addEventListener('click', () => refresh());
  q('#board-retry').addEventListener('click', () => refresh());
  q('#board-compose').addEventListener('submit', publish);
  q('#board-compose-body').addEventListener('input', updateCompose);
  q('#board-project').addEventListener('change', () => {
    model.projectId = q('#board-project').value;
    model.items = [];
    model.nextOffset = null;
    renderFeed(0);
    updateCompose();
    loadFeed();
    refreshWorkflow();
  });
  q('#board-search').addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      model.query = q('#board-search').value.trim();
      loadFeed();
    }, 300);
  });
  q('#board-load-more').addEventListener('click', () => loadFeed(true));
  q('#board-thread-close').addEventListener('click', () => q('#board-thread').close());
  q('#board-thread').addEventListener('close', () => {
    model.threadGeneration++;
    model.thread = null;
    model.replyTarget = null;
  });
  q('#board-more-replies').addEventListener('click', () => loadThread(true));
  q('#board-reply-form').addEventListener('submit', reply);
  q('#board-reply-body').addEventListener('input', updateReplyControls);
  q('#board-review-form').addEventListener('submit', reviewProposal);
  q('#board-review-reason').addEventListener('input', updateReviewControls);
  q('#board-new-project').addEventListener('click', openProjectForm);
  q('#board-project-cancel').addEventListener('click', () => projectDialog.close());
  projectForm.addEventListener('submit', createProject);
  document.addEventListener('visibilitychange', () => {
    if (model.visible && !document.hidden && activeBoardView !== 'groups') refresh({ quiet: model.loaded });
  });
  const avatarDialog = el('dialog', 'board-avatar-dialog');
  avatarDialog.id = 'board-avatar-dialog';
  const avatarTitle = el('h3');
  avatarTitle.id = 'board-avatar-title';
  avatarDialog.setAttribute('aria-labelledby', avatarTitle.id);
  const avatarHelp = el('p', '', '选择图片，调整取景。只更换头像，不改变身份或历史。');
  const avatarPreview = el('div', 'board-avatar-preview');
  const avatarFile = el('input');
  avatarFile.type = 'file';
  avatarFile.accept = 'image/png,image/jpeg,image/webp';
  avatarFile.setAttribute('aria-label', '选择角色图片');
  const cropControls = el('div', 'board-avatar-crop');
  cropControls.hidden = true;
  const sliders = {};
  for (const [key, text, min, max, value] of [
    ['zoom', '放大', 1, 5, 1],
    ['x', '左右位置', 0, 100, 50],
    ['y', '上下位置', 0, 100, 50],
  ]) {
    const label = el('label', '', text),
      input = el('input');
    input.type = 'range';
    input.min = min;
    input.max = max;
    input.step = key === 'zoom' ? 0.05 : 1;
    input.value = value;
    input.setAttribute('aria-label', text);
    label.append(input);
    cropControls.append(label);
    sliders[key] = input;
    input.addEventListener('input', drawCrop);
  }
  const avatarError = el('p', 'board-avatar-error');
  avatarError.setAttribute('role', 'status');
  const avatarActions = el('div', 'dialog-actions'),
    avatarReset = el('button', '', '恢复默认'),
    avatarCancel = el('button', '', '取消'),
    avatarSave = el('button', 'primary', '保存头像');
  for (const button of [avatarReset, avatarCancel, avatarSave]) button.type = 'button';
  avatarActions.append(avatarReset, avatarCancel, avatarSave);
  avatarDialog.append(
    avatarTitle,
    avatarHelp,
    avatarPreview,
    avatarFile,
    cropControls,
    avatarError,
    avatarActions,
  );
  document.body.append(avatarDialog);
  let avatarPerson = null,
    avatarImage = null,
    avatarData = null,
    avatarSaving = false,
    avatarLoad = 0;
  function editAvatar(person) {
    avatarLoad++;
    avatarPerson = person;
    avatarImage = null;
    avatarData = person.avatar;
    avatarFile.value = '';
    cropControls.hidden = true;
    avatarError.textContent = '';
    avatarTitle.textContent = person.name + ' · 角色头像';
    avatarPreview.replaceChildren(avatar(person));
    avatarSave.disabled = true;
    avatarDialog.showModal();
  }
  function drawCrop() {
    if (!avatarImage) return;
    const canvas = el('canvas');
    canvas.width = canvas.height = 256;
    const side = Math.min(avatarImage.naturalWidth, avatarImage.naturalHeight) / Number(sliders.zoom.value),
      x = ((avatarImage.naturalWidth - side) * Number(sliders.x.value)) / 100,
      y = ((avatarImage.naturalHeight - side) * Number(sliders.y.value)) / 100;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff9f2';
    context.fillRect(0, 0, 256, 256);
    context.drawImage(avatarImage, x, y, side, side, 0, 0, 256, 256);
    avatarData = canvas.toDataURL('image/jpeg', 0.9);
    avatarPreview.replaceChildren(canvas);
    avatarSave.disabled = false;
  }
  avatarFile.addEventListener('change', async () => {
    const file = avatarFile.files[0],
      generation = ++avatarLoad;
    if (!file) return;
    avatarSave.disabled = true;
    avatarError.textContent = '';
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
      avatarError.textContent = '请选择 10 MB 以内的 PNG、JPEG 或 WebP 图片。';
      return;
    }
    try {
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('无法读取图片'));
        reader.readAsDataURL(file);
      });
      const image = new Image();
      image.src = data;
      await image.decode();
      if (generation !== avatarLoad || !avatarDialog.open) return;
      avatarImage = image;
      sliders.zoom.value = 1;
      sliders.x.value = sliders.y.value = 50;
      cropControls.hidden = false;
      drawCrop();
    } catch (e) {
      if (generation === avatarLoad) avatarError.textContent = '图片无法打开，请重新选择。';
    }
  });
  avatarCancel.addEventListener('click', () => avatarDialog.close());
  avatarDialog.addEventListener('cancel', (event) => {
    if (avatarSaving) event.preventDefault();
  });
  avatarDialog.addEventListener('close', () => {
    avatarLoad++;
    avatarPerson = null;
    avatarImage = null;
    avatarData = null;
  });
  async function saveAvatar(value) {
    if (!avatarPerson || avatarSaving) return;
    avatarSaving = true;
    avatarError.textContent = '';
    for (const n of [avatarSave, avatarCancel, avatarReset, avatarFile, ...Object.values(sliders)])
      n.disabled = true;
    try {
      const id = avatarPerson.actorId;
      await call('board.setAvatar', { actorId: id, avatar: value });
      avatarDialog.close();
      await refresh({ quiet: true });
      notify('角色头像已保存，网页和桌面版共用。');
    } catch (e) {
      avatarError.textContent = e.message || String(e);
    } finally {
      avatarSaving = false;
      for (const n of [avatarSave, avatarCancel, avatarReset, avatarFile, ...Object.values(sliders)])
        n.disabled = false;
    }
  }
  avatarSave.addEventListener('click', () => saveAvatar(avatarData));
  avatarReset.addEventListener('click', () => saveAvatar(null));

  // A burst of related writes needs only one refresh. Polling remains a fallback.
  let pending;
  window.workbench.onEvent((event) => {
    if (event?.source !== 'board' || event.type !== 'board.changed') return;
    clearTimeout(pending);
    pending = setTimeout(() => {
      if (
        model.visible &&
        !document.hidden &&
        activeBoardView !== 'groups' &&
        !model.loading &&
        !model.publishing &&
        !model.replying &&
        !reviewing
      ) {
        refresh({ quiet: true });
      }
    }, 180);
  });
  filters();
  renderPlatforms({});
  updateCompose();
  window.BulletinBoard = Object.freeze({
    setVisible,
    refresh,
    showBoardView,
    get view() {
      return activeBoardView;
    },
  });
})();
