// Every setting in config.json. Secrets can be replaced, never read back.
import { act, api, confirmDialog, h, on, plural, select, toast } from '/lib.js';

export async function settingsTab(box, ctx) {
  let data = await api('GET', 'settings');
  let section = sessionStorage.getItem('settings') ?? data.sections[0].id;
  let find = '';
  const edits = new Map(); // path → new value, or undefined for "back to the default"

  const side = h('nav.side', { 'aria-label': 'Sections' });
  const form = h('div.fields');
  const saveButton = h('button.primary', { onclick: act(save) }, 'Save');
  const undo = h('button', { onclick: () => (edits.clear(), draw()) }, 'Undo changes');
  const count = h('span.muted');
  box.append(
    h('div.toolbar', h('input', { type: 'search', placeholder: 'Find a setting', 'aria-label': 'Find a setting', oninput: (e) => ((find = e.target.value.trim().toLowerCase()), draw()) }), h('span.grow'), count, undo, saveButton),
    h('div.settings', side, form));

  async function save() {
    const set = {};
    const reset = [];
    for (const [p, v] of edits) v === undefined ? reset.push(p) : (set[p] = v);
    data = await api('PUT', 'settings', { set, reset });
    edits.clear();
    draw();
    toast('Saved to config.json');
  }

  function bar() {
    count.textContent = edits.size ? `${plural(edits.size, 'change')} not saved` : '';
    saveButton.disabled = undo.disabled = !edits.size;
  }

  function draw() {
    side.replaceChildren(...data.sections.map((s) => h('button', { 'aria-current': !find && s.id === section ? 'true' : null, onclick: () => {
      section = s.id;
      sessionStorage.setItem('settings', s.id);
      find = box.querySelector('input[type=search]').value = '';
      draw();
    } }, s.label)));
    const shown = data.fields.filter((f) => (find ? `${f.label} ${f.group ?? ''} ${f.path} ${f.help ?? ''}`.toLowerCase().includes(find) : f.section === section));
    const out = [];
    let head = null;
    for (const f of shown) {
      const title = [find ? data.sections.find((s) => s.id === f.section).label : null, f.group].filter(Boolean).join(': ');
      if (title !== head && title) out.push(h('h3', title));
      head = title;
      out.push(field(f));
    }
    form.replaceChildren(...(out.length ? out : [h('p.muted', 'Nothing by that name.')]), h('p.muted', `Saved in ${data.file}${data.exists ? '' : ' (made when you save)'}. Jobs already running keep the settings they started with.`));
    bar();
  }

  function field(f) {
    const id = `f-${f.path}`;
    const note = h('small.note');
    const change = (v) => {
      edits.set(f.path, v);
      if (f.type !== 'secret' && JSON.stringify(v) === JSON.stringify(f.value)) edits.delete(f.path);
      row.classList.toggle('changed', edits.has(f.path));
      bar();
    };
    const now = edits.has(f.path) ? edits.get(f.path) ?? f.default : f.value;
    let input;
    if (f.type === 'secret') {
      const pending = edits.has(f.path) && edits.get(f.path) !== undefined;
      input = h('input', { id, type: 'password', autocomplete: 'new-password', value: pending ? edits.get(f.path) : '', placeholder: f.set ? 'Set. Type to replace it' : 'Not set', oninput: () => {
        if (input.value) change(input.value);
        else {
          edits.delete(f.path);
          row.classList.remove('changed');
          bar();
        }
      } });
    } else if (f.type === 'bool') input = h('input', { id, type: 'checkbox', checked: now, onchange: () => change(input.checked) });
    else if (f.type === 'choice') input = select(f.options.map(([v, l]) => [JSON.stringify(v), l]), JSON.stringify(now), (v) => change(JSON.parse(v)), { id });
    else if (f.type === 'list') input = h('textarea', { id, rows: Math.min(8, now.length + 1), value: now.join('\n'), oninput: () => change(input.value.split('\n').map((s) => s.trim()).filter(Boolean)) });
    else if (f.type === 'number') input = h('input', { id, type: 'number', step: f.integer ? 1 : 'any', min: f.min, max: f.max, value: now ?? '', placeholder: f.nullable ? 'Automatic' : '', oninput: () => {
      const bad = !input.validity.valid || (input.value === '' && !f.nullable);
      note.textContent = bad ? `Has to be a ${f.integer ? 'whole ' : ''}number${f.min != null && f.max != null ? ` from ${f.min} to ${f.max}` : f.min != null ? `, at least ${f.min}` : ''}.` : '';
      change(input.value === '' ? (f.nullable ? null : '') : Number(input.value));
    } });
    else input = h('input', { id, type: 'text', value: now === false ? 'off' : now, list: f.suggestions ? `${id}-list` : null, spellcheck: false, oninput: () => change(f.off && input.value === 'off' ? false : input.value) });
    if (f.env) input.disabled = true;

    const back = f.type === 'secret'
      ? f.set && !f.env && h('button.small', { onclick: act(async () => {
        if (await confirmDialog('Remove it?', `${f.label} will be taken out of config.json when you save.`, { yes: 'Remove', danger: true })) (edits.set(f.path, undefined), draw());
      }) }, edits.has(f.path) && edits.get(f.path) === undefined ? 'Will be removed' : 'Remove')
      : (f.changed || edits.has(f.path)) && !f.env && h('button.small', { onclick: () => ((f.changed ? edits.set(f.path, undefined) : edits.delete(f.path)), draw()) }, 'Default');
    const row = h(`div.field${edits.has(f.path) ? '.changed' : ''}`,
      h('label', { htmlFor: id }, f.label), h('div.control', input, back || null), f.suggestions ? h('datalist', { id: `${id}-list` }, f.suggestions.map((s) => h('option', { value: s }))) : null,
      h('small', [f.help, f.env && `Set by ${f.env} in the environment, which wins over config.json.`].filter(Boolean).join(' ')), note);
    return row;
  }

  ctx.onLeave(Object.assign(async () => !edits.size || confirmDialog('Leave without saving?', 'The settings you changed aren\'t saved.', { yes: 'Leave', danger: true }), { dirty: () => edits.size > 0 }));
  draw();
}
