// The frag movie: which clips, which preset, which kill goes on which mark, and the finished videos.
import { act, api, askName, bytes, check, clipPlayer, clock, confirmDialog, day, dialog, enc, h, mapName, on, plural, queue, select, toast } from '/lib.js';
import { weaponName } from '/matches.js';

let lastName = null;
const CHIP = { hit: ['good', 'On the mark'], early: ['mid', 'Early'], none: ['bad', 'No kill'] };

export async function movieTab(box, ctx) {
  const [{ presets }, { songs }, { matches }] = await Promise.all([api('GET', 'presets'), api('GET', 'songs'), api('GET', 'matches')]);
  let { movies, videos, defaults } = await api('GET', 'movies');
  const blank = () => ({ name: null, preset: presets.some((p) => p.name === defaults.preset) ? defaults.preset : presets[0]?.name ?? '', music: '', title: defaults.title, matchIds: [], order: defaults.order, top: defaults.top, minScore: defaults.minScore, since: defaults.since, fillGaps: defaults.fillGaps, swaps: {} });
  let movie = structuredClone(movies.find((m) => m.name === lastName) ?? blank());
  let dirty = false;
  let plan = null;
  let planError = null;
  let asked = 0;

  const top = h('div.toolbar');
  const form = h('div.form');
  const planBox = h('div');
  const video = h('video', { controls: true });
  const videoName = h('p.muted.caption', 'Pick a video below to play it.');
  const videoList = h('div.videos');
  box.append(top, h('div.split.movie', h('div', form, planBox), h('aside.side-player', h('div.player', video, videoName), videoList)));
  const unload = () => {
    video.pause();
    video.removeAttribute('src');
    video.load();
  };
  ctx.signal.addEventListener('abort', unload);

  const change = (patch, replan = true) => {
    Object.assign(movie, patch);
    dirty = true;
    drawTop();
    if (replan) later();
  };
  let timer = null;
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(makePlan, 350);
  };

  async function makePlan() {
    const n = ++asked;
    planError = null;
    if (!movie.preset) {
      plan = null;
      return drawPlan();
    }
    planBox.classList.add('busy');
    try {
      const got = await api('POST', 'movies/plan', { movie });
      if (n === asked) plan = got;
    } catch (err) {
      if (n === asked) (plan = null), (planError = err.message);
    }
    if (n !== asked || ctx.signal.aborted) return;
    planBox.classList.remove('busy');
    drawPlan();
  }

  async function save(as = false) {
    let { name } = movie;
    if (as || !name) name = await askName('Name this frag movie', name ? `${name} 2` : movie.preset || 'Frag movie');
    if (!name) return false;
    const body = { ...movie, name };
    try {
      movie = (await api('POST', 'movies', { movie: body, replace: name === movie.name })).movie;
    } catch (err) {
      if (err.status !== 409) throw err;
      if (!(await confirmDialog('Replace it?', `${err.message} Replace it with this one?`, { yes: 'Replace', danger: true }))) return false;
      movie = (await api('POST', 'movies', { movie: body, replace: true })).movie;
    }
    lastName = movie.name;
    dirty = false;
    await reload();
    return true;
  }
  async function build(draft) {
    if ((dirty || !movie.name) && !(await save())) return;
    await queue({ kind: 'movie', movie: movie.name, draft });
  }
  async function reload() {
    ({ movies, videos, defaults } = await api('GET', 'movies'));
    if (ctx.signal.aborted) return;
    drawTop();
    drawVideos();
  }

  function drawTop() {
    const pick = select([['', 'New frag movie'], ...movies.map((m) => [`=${m.name}`, m.name])], movie.name ? `=${movie.name}` : '', act(async (v) => {
      if (!(await mayLeave())) return drawTop();
      movie = structuredClone(movies.find((m) => `=${m.name}` === v) ?? blank());
      lastName = movie.name;
      dirty = false;
      drawTop();
      drawForm();
      makePlan();
    }), { 'aria-label': 'Frag movie' });
    top.replaceChildren(h('label', 'Frag movie ', pick), h('button', { onclick: act(() => save()), disabled: !dirty && Boolean(movie.name) }, dirty ? 'Save *' : 'Save'), h('button', { onclick: act(() => save(true)) }, 'Save as…'),
      h('button', { disabled: !movie.name, onclick: act(async () => {
        if (!(await confirmDialog('Delete these choices?', `"${movie.name}" is removed from the list. Videos already built stay.`, { yes: 'Delete', danger: true }))) return;
        await api('DELETE', `movies/${enc(movie.name)}`);
        movie = blank();
        lastName = null;
        dirty = false;
        await reload();
        drawForm();
        makePlan();
      }) }, 'Delete'),
      h('span.grow'), h('button', { onclick: act(() => build(true)) }, 'Quick preview'), h('button.primary', { onclick: act(() => build(false)) }, 'Build movie'));
  }

  function drawForm() {
    const number = (k, props) => h('input', { type: 'number', value: movie[k] ?? '', placeholder: 'Any', ...props, oninput: (e) => change({ [k]: e.target.value === '' ? null : Number(e.target.value) }) });
    const ready = matches.filter((m) => m.recorded);
    form.replaceChildren(...[
      h('label', 'Beat preset', select([['', 'None: place kills automatically'], ...presets.map((p) => [p.name, `${p.name} (${plural(p.marks.length, 'mark')}, ${p.song})`])], movie.preset, (v) => (change({ preset: v, swaps: {} }), drawForm()))),
      movie.preset ? null : h('label', 'Song', select([['', 'From Settings'], ['none', 'No music'], ...songs.map((s) => [s.file, s.file])], movie.music, (v) => change({ music: v }))),
      h('label', 'Title', h('input', { value: movie.title, placeholder: 'Your name', maxLength: 200, oninput: (e) => change({ title: e.target.value }, false) })),
      h('label', 'Order', select([['build', 'Best last'], ['date', 'As played'], ['score', 'Best first']], movie.order, (v) => change({ order: v }))),
      h('label', 'Most clips', number('top', { min: 1, step: 1 })),
      h('label', 'Minimum score', number('minScore', { placeholder: 'Highlights' })),
      h('label', 'From the last', h('input', { value: movie.since, placeholder: 'All time, or 30d, 2w, 12h', oninput: (e) => /^$|^\d+(\.\d+)?\s*[hdw]$/i.test(e.target.value.trim()) && change({ since: e.target.value.trim() }) })),
      h('div.field-like', h('span', 'Matches'), h('button', { onclick: act(pickMatches) }, movie.matchIds.length ? plural(movie.matchIds.length, 'match', 'matches') : `All recorded (${ready.length})`)),
      movie.preset ? check('Fill long gaps with extra clips', movie.fillGaps, (v) => change({ fillGaps: v }), { title: 'Where two marks are further apart than the clips around them, a clip without a mark plays in between' }) : null,
    ].filter(Boolean));
  }

  async function pickMatches() {
    const ready = matches.filter((m) => m.recorded);
    const now = new Set(movie.matchIds);
    const got = await dialog('Use clips from', (close) => [
      ready.length ? h('div.scrollbox', ready.map((m) => h('div', check(`${mapName(m.map)}, ${day(m.date)} (${plural(m.highlights, 'highlight')}${m.important ? `, ${m.important} important` : ''})`, now.has(m.id), (v) => (v ? now.add(m.id) : now.delete(m.id)))))) : h('p', 'No match has recorded clips yet.'),
      h('div.row.end', h('button', { onclick: () => close([]) }, 'All matches'), h('button', { onclick: () => close() }, 'Cancel'), h('button.primary', { onclick: () => close([...now]) }, 'Use these')),
    ]);
    if (!got) return;
    change({ matchIds: got });
    drawForm();
  }

  function drawPlan() {
    if (!movie.preset) return planBox.replaceChildren(h('p.muted', presets.length ? 'Without a preset, kills are put on drops and phrases automatically. Pick a beat preset to decide yourself.' : 'Without a preset, kills are put on drops and phrases automatically. To decide yourself, mark beats on the Beat timeline and save them as a preset.'));
    if (planError) return planBox.replaceChildren(h('p.notice.bad', planError));
    if (!plan) return planBox.replaceChildren(h('p.muted', 'Working out which kill goes where…'));
    const byId = new Map(plan.kills.map((k) => [k.id, k]));
    const hits = plan.marks.filter((m) => m.status === 'hit').length;
    const early = plan.marks.filter((m) => m.status === 'early').length;
    planBox.replaceChildren(
      h('h3', `${hits} of ${plural(plan.marks.length, 'mark')} get their kill, ${clock(plan.length, 0)} long`),
      h('p.muted', `The song plays from ${clock(plan.offset)}. ${plan.cutsOnBeat} of ${plan.cuts} cuts are on a beat.`),
      ...plan.notes.map((n) => h('p.notice', n)),
      early && !movie.fillGaps ? h('p.notice', `${plural(early, 'kill')} ${early === 1 ? 'lands' : 'land'} early: the marks are further apart than the clips can cover. `, h('button.small', { onclick: () => (change({ fillGaps: true }), drawForm()) }, 'Fill with extra clips')) : '',
      ...plan.notRecorded.map((n) => h('p.notice', `${plural(n.clips.length, 'highlight')} of ${mapName(matches.find((m) => m.id === n.matchId)?.map)} ${n.clips.length === 1 ? 'isn\'t' : 'aren\'t'} recorded as video. `,
        h('button.small', { onclick: act(() => queue({ kind: 'record', matchIds: [n.matchId], clips: n.clips })) }, 'Record them'))),
      h('div.scrollbox.tall', h('table.plan', h('thead', h('tr', h('th', 'Song'), h('th', 'Mark'), h('th', 'Kill'), h('th', 'Result'), h('th', ''))), h('tbody', plan.marks.map((m) => {
        const k = byId.get(m.kill);
        const [cls, text] = CHIP[m.status];
        return h('tr',
          h('td', clock(m.time, 2)), h('td', h(`span.chip.${m.important ? 'important' : 'kill'}`, m.important ? '★ Important' : '● Kill')),
          h('td', k ? [`${k.important ? '★ ' : ''}${weaponName(k.weapon)} on ${k.victim ?? 'a player'}`, h('small', `${mapName(k.map)}, round ${k.round}, ${k.score} points`)] : ''),
          h('td', h(`span.status.${cls}`, text), m.why ? h('small', m.why) : null),
          h('td.actions', h('button.small', { onclick: act(() => swap(m)) }, 'Choose kill'), movie.swaps[m.id] ? h('button.small', { title: 'Let it be chosen automatically again', onclick: () => {
            const { [m.id]: _, ...swaps } = movie.swaps;
            change({ swaps });
          } }, 'Undo') : null));
      })))));
  }

  async function swap(m) {
    const player = clipPlayer();
    const picked = await dialog(`Kill for ${clock(m.time, 2)}`, (close) => {
      let pick = null;
      const use = h('button.primary', { disabled: true, onclick: () => close(pick) }, 'Use this kill');
      const rows = [...plan.kills].sort((a, b) => b.important - a.important || b.score - a.score);
      return [
        h('div.split.even',
          h('div.scrollbox.tall', rows.map((k) => h('label.option', h('input', { type: 'radio', name: 'kill', checked: k.id === m.kill, onchange: () => {
            pick = k.id;
            use.disabled = false;
            player.play(k.matchId, { index: k.clip, audio: true }, { from: k.at - 1.5, text: `${mapName(k.map)}, round ${k.round}` });
          } }), h('span', h('strong', `${k.important ? '★ ' : ''}${weaponName(k.weapon)} on ${k.victim ?? 'a player'}`), h('small', `${mapName(k.map)}, round ${k.round}, ${k.score} points ${k.tags.join(' ')}${k.used ? ' (already on a mark)' : ''}`))))),
          player.el),
        h('div.row.end', h('button', { onclick: () => close() }, 'Cancel'), use),
      ];
    }, { wide: true });
    player.stop();
    if (!picked) return;
    // a kill can only be on one mark: take it off the one it was put on by hand
    const swaps = Object.fromEntries(Object.entries(movie.swaps).filter(([, k]) => k !== picked));
    change({ swaps: { ...swaps, [m.id]: picked } });
  }

  function drawVideos() {
    videoList.replaceChildren(h('h3', 'Videos'), ...(videos.length ? videos.map((v) => h('div.video',
      h('button.link', { onclick: () => {
        video.src = `/media/fragmovie/${enc(v.file)}?v=${v.modified}`;
        videoName.textContent = v.movie ?? v.file;
        video.play().catch(() => {});
      } }, v.movie ?? v.file), h('small', `${v.preview ? 'Quick preview, ' : ''}${new Date(v.modified).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}, ${bytes(v.bytes)}`),
      h('button.small', { onclick: act(async () => {
        if (!(await confirmDialog('Delete this video?', `${v.file} (${bytes(v.bytes)}) will be deleted.`, { yes: 'Delete', danger: true }))) return;
        unload();
        await api('DELETE', `videos/${enc(v.file)}`, { confirm: v.file });
        toast('Deleted');
        await reload();
      }) }, 'Delete'))) : [h('p.muted', 'None built yet.')]));
  }

  const mayLeave = async () => !dirty || confirmDialog('Leave without saving?', 'The choices you changed for this frag movie aren\'t saved.', { yes: 'Leave', danger: true });
  ctx.onLeave(Object.assign(mayLeave, { dirty: () => dirty }));
  on('changed', act(async (c) => {
    await reload();
    if (c.kind !== 'movie') makePlan();
  }), ctx.signal);
  drawTop();
  drawForm();
  drawVideos();
  drawPlan();
  await makePlan();
}
