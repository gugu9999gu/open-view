// Live order book + task stream over Server-Sent Events (/events).
import { rt } from './nav.js';

export function createStream(root) {
  root.innerHTML = `
    <div class="grid">
      <section class="panel"><h2>Order book <span class="muted" data-last></span></h2>
        <table><tbody data-asks></tbody></table><hr><table><tbody data-bids></tbody></table></section>
      <section class="panel"><h2>Task stream</h2><ul class="tasks" data-tasks></ul></section>
    </div>`;
  const els = {
    asks: root.querySelector('[data-asks]'),
    bids: root.querySelector('[data-bids]'),
    last: root.querySelector('[data-last]'),
    tasks: root.querySelector('[data-tasks]'),
  };
  const state = { book: { bids: [], asks: [], last: null, spread: null }, tasks: [], startEvents: new Map() };
  const api = rt();
  if (api) {
    api.watch('orderbook', () => state.book);
    api.watch('lastPrice', () => state.book.last);
    api.watch('tasks', () => state.tasks.slice(0, 20));
  }

  const rows = (levels, cls) => levels.map(([price, size]) => {
    const tr = document.createElement('tr');
    for (const [text, c] of [[price.toFixed(2), cls], [size.toFixed(3), '']]) {
      const td = document.createElement('td');
      td.textContent = text;
      if (c) td.className = c;
      tr.append(td);
    }
    return tr;
  });

  function renderTasks() {
    els.tasks.replaceChildren(...state.tasks.slice(0, 30).map((t) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = `${t.id} ${t.name}`;
      const st = document.createElement('span');
      st.className = `st-${t.status}`;
      st.textContent = t.ms ? `${t.status} ${t.ms}ms` : t.status;
      li.append(name, st);
      return li;
    }));
  }

  let source = null;
  return {
    start() {
      if (source) return;
      source = new EventSource('/events');
      source.addEventListener('book', (e) => {
        const msg = JSON.parse(e.data);
        state.book = { bids: msg.bids, asks: msg.asks, last: msg.last, spread: Math.round((msg.asks[0][0] - msg.bids[0][0]) * 100) / 100 };
        els.asks.replaceChildren(...rows([...msg.asks].reverse(), 'ask'));
        els.bids.replaceChildren(...rows(msg.bids, 'bid'));
        els.last.textContent = `last ${msg.last.toFixed(2)}`;
      });
      source.addEventListener('task', (e) => {
        const t = JSON.parse(e.data);
        const idx = state.tasks.findIndex((x) => x.id === t.id);
        if (idx >= 0) state.tasks[idx] = t;
        else state.tasks.unshift(t);
        state.tasks.length = Math.min(state.tasks.length, 50);
        if (api && t.status === 'running') state.startEvents.set(t.id, api.event('task_start', { id: t.id, name: t.name }));
        if (api && t.status !== 'running') {
          api.event(t.status === 'done' ? 'task_done' : 'task_failed', { id: t.id, ms: t.ms }, { cause: state.startEvents.get(t.id) });
          state.startEvents.delete(t.id);
        }
        renderTasks();
      });
    },
    stop() {
      if (source) source.close();
      source = null;
    },
  };
}
