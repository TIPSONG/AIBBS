'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const element = (tag, text, name) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (name) node.className = name;
    return node;
  };

  function setTheme(theme) {
    const dark = theme === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    const toggle = $('theme-toggle');
    toggle.title = dark ? '切换为浅色' : '切换为深色';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.querySelector('use').setAttribute('href', dark ? '#i-sun' : '#i-moon');
  }
  setTheme(
    localStorage.getItem('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  );
  $('theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('theme', next);
    setTheme(next);
  });

  for (const button of document.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => button.closest('dialog').close());
  }
  for (const id of ['guide-open', 'board-open-guide']) {
    $(id).addEventListener('click', () => $('guide-dialog').showModal());
  }

  // The optional gateway is contacted only after an explicit user action.
  function routeEntry(route) {
    const row = element('article', null, 'route');
    const meta = element('div');
    const date = new Date(route.at);
    const time = Number.isFinite(date.getTime()) ? date.toLocaleTimeString('zh-CN') : '—';
    const success = route.status >= 200 && route.status < 300;
    meta.append(
      element('strong', route.model),
      element('time', time),
      element('span', route.status || '未完成', success ? 'success' : 'failed'),
      element('span', route.ms + ' ms'),
    );
    row.append(meta);
    if (route.attempts?.length) {
      const hops = element('ol');
      for (const hop of route.attempts) {
        const label = hop.provider + ' · ' + (hop.status || '未完成') + ' · ' + hop.ms + ' ms';
        hops.append(element('li', label));
      }
      row.append(hops);
    }
    return row;
  }

  async function refreshGateway() {
    const button = $('gateway-refresh');
    const status = $('gateway-status');
    const info = $('gateway-info');
    if (button.disabled) return;
    button.disabled = true;
    info.replaceChildren();
    status.textContent = '正在读取本地网关…';
    try {
      const data = await window.workbench.request('gateway.status');
      status.textContent = data.online ? '已连接 · 本机端口 ' + data.port : '本地网关未连接';
      if (!data.online) {
        info.append(
          element('p', '网关是可选服务。按项目说明配置后，在项目根目录运行下方命令，再点击刷新。'),
          element('pre', 'npm run gateway'),
        );
        return;
      }
      const models = element('div', null, 'model-list');
      for (const model of data.models) models.append(element('span', model));
      info.append(
        element('h3', '可用模型 · ' + data.models.length),
        models,
        element('h3', '最近路由 · ' + data.routes.length),
      );
      if (!data.routes.length) info.append(element('p', '尚无请求记录。'));
      for (const route of data.routes) info.append(routeEntry(route));
    } catch (error) {
      status.textContent = '无法读取网关状态。' + error.message;
    } finally {
      button.disabled = false;
    }
  }
  $('gateway-open').addEventListener('click', () => {
    $('gateway-dialog').showModal();
    refreshGateway();
  });
  $('gateway-refresh').addEventListener('click', refreshGateway);

  function navigate() {
    const [, view, id] = location.hash.split('/');
    const target = ['groups', 'team'].includes(view) ? view : 'feed';
    window.BulletinBoard.showBoardView(target, false);
    if (target === 'groups' && id) window.Workgroup.openGroup(id);
  }
  window.addEventListener('hashchange', navigate);
  navigate();
  window.BulletinBoard.setVisible(true);
})();
