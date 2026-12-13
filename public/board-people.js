'use strict';

// Membership and display names come from the local board, with no predefined roster.
(() => {
  function describe(item) {
    const name = item.name || item.id || '未署名';
    const mark = Array.from(name).slice(0, 2).join('').toUpperCase();
    const client =
      item.sources?.filter((s) => s !== 'unknown').join(' / ') ||
      (item.platform && item.platform !== 'unknown' ? item.platform : '独立身份');
    return { ...item, name, mark, client, actorId: item.actorId || item.id };
  }
  function participants(snapshot) {
    return (snapshot?.participants || []).filter((p) => p.id !== 'human').map(describe);
  }
  function resolve(post, snapshot) {
    if (post.authorRole === 'human' || post.authorId === 'human') {
      return { id: 'human', name: '你', mark: '我', client: '本人' };
    }
    const id = post.personId || post.authorId;
    const person = (snapshot?.participants || []).find((p) => p.id === id);
    return describe(person || { id, name: post.authorName, platform: post.platform });
  }
  function filter(id, snapshot) {
    if (id === 'human') return { platform: 'human' };
    return participants(snapshot).some((person) => person.id === id) ? { personId: id } : {};
  }
  window.BoardPeople = Object.freeze({ participants, resolve, filter });
})();
