// The dock at the bottom: what's running, what's waiting, and the live log.
import { act, api, h, on, plural } from '/lib.js';

const NAMES = { queued: 'waiting', running: 'running', done: 'done', failed: 'failed', cancelled: 'cancelled' };
const took = (ms) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);

export function mountDock(dock) {
  let jobs = [];
  let chosen = null; // the job whose log shows
  let follow = true; // keep to the running job until another is picked
  let open = false;
  let lastSeq = 0;
  const answers = new Map(); // a code being typed survives redrawing

  const bar = h('button.dockbar', { 'aria-expanded': 'false', onclick: () => toggle(!open) });
  const list = h('div.joblist');
  const log = h('pre.log', { tabIndex: 0, 'aria-label': 'Log' });
  const body = h('div.dockbody', { hidden: true }, list, log);
  dock.append(bar, body);

  function toggle(to) {
    open = to;
    body.hidden = !open;
    bar.setAttribute('aria-expanded', String(open));
    if (open) showLog();
  }

  function draw() {
    const running = jobs.find((j) => j.status === 'running');
    const waiting = jobs.filter((j) => j.status === 'queued').length;
    const last = jobs.filter((j) => j.endedAt).sort((a, b) => b.endedAt - a.endedAt)[0];
    const p = running?.progress;
    bar.replaceChildren(
      h(`span.dot.${running ? (running.prompt ? 'failed' : 'running') : last?.status ?? 'none'}`),
      h('span.what', running ? (running.prompt ? `${running.title}: needs a code from you` : running.title) : last ? `${last.title}: ${NAMES[last.status]}` : 'No jobs yet'),
      p ? h('progress', { value: p.n - 1, max: p.of, 'aria-label': 'Progress' }) : '',
      p ? h('span.muted', `${p.n} of ${p.of}${p.left ? `, about ${p.left} left` : ''}`) : '',
      waiting ? h('span.muted', `${waiting} waiting`) : '',
      h('span.grow'), h('span.muted', open ? 'Hide' : 'Jobs and log'),
    );
    const typing = list.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
    list.replaceChildren(
      ...[...jobs].reverse().map(row),
      jobs.some((j) => j.endedAt) ? h('button.small', { onclick: act(() => api('DELETE', 'jobs')) }, 'Clear finished') : '',
    );
    if (typing) list.querySelector('input')?.focus();
  }

  function row(j) {
    const pick = () => {
      chosen = j.id;
      follow = j.status === 'running';
      draw();
      showLog();
    };
    const time = j.endedAt && j.startedAt ? `, ${took(j.endedAt - j.startedAt)}` : '';
    let form = null;
    if (j.prompt) {
      const input = h('input', { value: answers.get(j.id) ?? '', autocomplete: 'off', 'aria-label': 'Code', placeholder: 'Code', oninput: () => answers.set(j.id, input.value) });
      form = h('form.row', { onsubmit: (e) => {
        e.preventDefault();
        act(async () => {
          await api('POST', `jobs/${j.id}/answer`, { text: input.value });
          answers.delete(j.id);
        })();
      } }, input, h('button.primary.small', 'Send'));
    }
    return h(`div.job${j.id === chosen ? '.on' : ''}`,
      h('button.jobname', { onclick: pick }, h(`span.dot.${j.status}`), h('span', j.title, h('small', `${j.cancelling && !j.endedAt ? 'cancelling' : NAMES[j.status]}${time}${j.error ? `: ${j.error}` : ''}`))),
      j.endedAt || j.cancelling ? null : h('button.small', { onclick: act(() => api('POST', `jobs/${j.id}/cancel`)) }, 'Cancel'),
      j.prompt ? h('p', j.prompt) : null, form);
  }

  const lineEl = (l) => h(l.err ? 'span.err' : 'span', `${l.text}\n`);
  async function showLog() {
    if (!open || chosen === null) return;
    const id = chosen;
    lastSeq = Infinity; // live lines wait for the ones before them
    const { lines } = await api('GET', `jobs/${id}/log`).catch(() => ({ lines: [] }));
    if (id !== chosen) return;
    log.replaceChildren(...lines.map(lineEl));
    lastSeq = lines.at(-1)?.seq ?? 0;
    log.scrollTop = log.scrollHeight;
  }

  on('jobs', (all) => {
    jobs = all;
    if (!jobs.some((j) => j.id === chosen)) {
      chosen = jobs.findLast((j) => j.status === 'running')?.id ?? jobs.at(-1)?.id ?? null;
      if (chosen === null) log.replaceChildren();
    }
    draw();
    showLog();
  });
  on('job', (j) => {
    const i = jobs.findIndex((x) => x.id === j.id);
    if (i < 0) jobs.push(j);
    else jobs[i] = j;
    if (chosen === null || (follow && j.status === 'running' && chosen !== j.id)) {
      chosen = j.id;
      showLog();
    }
    if (j.prompt && !open) toggle(true);
    draw();
  });
  on('line', (l) => {
    if (!open || l.job !== chosen) return;
    if (lastSeq === Infinity) return void setTimeout(() => lastSeq !== Infinity && l.seq > lastSeq && showLog(), 300);
    if (l.seq <= lastSeq) return;
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.append(lineEl(l));
    while (log.childNodes.length > 3000) log.firstChild.remove();
    lastSeq = l.seq;
    if (atEnd) log.scrollTop = log.scrollHeight;
  });
  draw();
}
