import { connect, h, mapName, on } from '/lib.js';
import { mountDock } from '/jobs.js';
import { timelineTab } from '/timeline.js';
import { matchTab, matchesTab } from '/matches.js';
import { movieTab } from '/movie.js';
import { settingsTab } from '/settings.js';

const TABS = [
  ['timeline', 'Beat timeline', timelineTab],
  ['matches', 'Matches', matchesTab],
  ['movie', 'Frag movie', movieTab],
  ['settings', 'Settings', settingsTab],
];
const page = document.getElementById('page');
const nav = document.getElementById('tabs');
let open = []; // matches with a tab of their own: {id, label}
let current = null; // {hash, controller, leave}
let going = false;

function drawTabs() {
  const at = location.hash.slice(2);
  const link = (hash, label) => h('a', { href: `#/${hash}`, 'aria-current': at === hash ? 'page' : null }, label);
  nav.replaceChildren(
    ...TABS.slice(0, 2).map(([id, label]) => link(id, label)),
    ...open.map((m) => h('span.matchtab', link(`match/${m.id}`, m.label), h('button.x', { title: `Close ${m.label}`, 'aria-label': `Close ${m.label}`, onclick: () => closeMatch(m.id) }, '×'))),
    ...TABS.slice(2).map(([id, label]) => link(id, label)),
  );
}

function closeMatch(id) {
  open = open.filter((m) => m.id !== id);
  if (location.hash === `#/match/${id}`) location.hash = '#/matches';
  else drawTabs();
}

async function route() {
  if (going || location.hash === current?.hash) return;
  const [name, id] = location.hash.slice(2).split('/');
  const tab = TABS.find(([t]) => t === name);
  if (!tab && name !== 'match') {
    location.replace('#/timeline');
    return;
  }
  if (current?.leave) {
    // unsaved changes: ask before the page goes
    going = true;
    const to = location.hash;
    history.replaceState(null, '', current.hash);
    const ok = await current.leave();
    going = false;
    if (!ok) return drawTabs();
    history.replaceState(null, '', to);
  }
  current?.controller.abort();
  const controller = new AbortController();
  const mine = (current = { hash: location.hash, controller, leave: null });
  const ctx = {
    signal: controller.signal,
    onLeave: (fn) => (mine.leave = fn),
    name: (label) => {
      const m = open.find((x) => x.id === id);
      if (m) m.label = label;
      drawTabs();
    },
    close: () => closeMatch(id),
  };
  if (name === 'match' && !open.some((m) => m.id === id)) open.push({ id, label: mapName(null) });
  drawTabs();
  const box = h('div.tab');
  page.replaceChildren(box);
  try {
    await (name === 'match' ? matchTab(box, ctx, id) : tab[2](box, ctx));
  } catch (err) {
    if (!controller.signal.aborted) box.replaceChildren(h('div.empty', h('h2', 'This page could not be opened'), h('p', err.message)));
  }
}

addEventListener('hashchange', route);
addEventListener('beforeunload', (e) => current?.leave?.dirty?.() && e.preventDefault());
on('online', (ok) => document.body.classList.toggle('offline', !ok));
mountDock(document.getElementById('dock'));
connect();
route();
