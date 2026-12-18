import { h } from './app.js';
export function timelineView(root) {
  root.replaceChildren(h('div', { class: 'empty' }, h('h2', {}, 'Timeline'), h('p', {}, 'Coming soon.')));
  return () => {};
}
