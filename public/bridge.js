'use strict';

// Web and desktop use the same loopback API. Only hold an event connection while needed.
(() => {
  const listeners = new Set();
  let stream;

  async function request(method, params = {}) {
    const response = await fetch('/api/workbench', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench-Request': '1' },
      body: JSON.stringify({ method, params }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
    const data = await response.json();
    if (!response.ok || data.error) throw new Error(data.error || '请求失败，请稍后重试。');
    return data.result;
  }

  function emit(event) {
    for (const listener of listeners) listener(event);
  }

  function onEvent(listener) {
    listeners.add(listener);
    if (!stream) {
      stream = new EventSource('/api/events');
      stream.onopen = () => emit({ type: 'events.open' });
      stream.onmessage = (e) => {
        let event;
        try {
          event = JSON.parse(e.data);
        } catch {
          return;
        }
        emit(event);
      };
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        stream?.close();
        stream = null;
      }
    };
  }

  window.workbench = Object.freeze({ isWeb: true, request, onEvent });
})();
