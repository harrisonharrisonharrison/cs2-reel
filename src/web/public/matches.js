// The match list (fetch, record, render, delete) and one match's clips and kills.
import { act, api, bytes, check, clipPlayer, confirmDialog, day, dialog, enc, h, mapName, on, plural, queue, select, toast } from '/lib.js';

const STATUS = { 'reel ready': 'good', recorded: 'good', 'partly recorded': 'mid', 'recorded (AGR2)': 'mid', failed: 'bad' };
const options = { best: false, song: '' }; // kept while the page is open

/** "No music", the songs and the presets, for a menu. Values: '' | 'song:…' | 'preset:…' */
async function musicChoices() {
  const [{ songs }, { presets }] = await Promise.all([api('GET', 'songs'), api('GET', 'presets')]);
  return [['', 'Song from Settings'], ['song:none', 'No music'], ...presets.map((p) => [`preset:${p.name}`, `Preset: ${p.name}`]), ...songs.map((s) => [`song:${s.file}`, `Song: ${s.file}`])];
}
const musicOf = (v) => (v.startsWith('preset:') ? { preset: v.slice(7) } : v.startsWith('song:') ? { music: v.slice(5) } : {});

async function askDelete(m, done) {
  const sizes = Object.fromEntries(await Promise.all(['demo', 'recording', 'all'].map(async (w) => [w, await api('GET', `matches/${enc(m.id)}/delete/${w}`)])));
  const name = `${mapName(m.map)}, ${day(m.date)}`;
  const what = await dialog(`Delete from ${name}`, (close) => {
    const kinds = [
      ['demo', 'The demo', 'Recording again needs it. Valve only keeps demos for a few weeks.'],
      ['recording', 'The recorded clips', 'Frag movies can\'t use them any more. The demo and the reel stay.'],
      ['all', 'The whole match', 'Demo, clips, reel, your marks and cinematics.'],
    ].filter(([w]) => sizes[w].bytes || w === 'all');
    let pick = null;
    const go = h('button.danger', { disabled: true, onclick: () => close(pick) }, 'Delete');
    return [
      ...kinds.map(([w, label, text]) => h('label.option', h('input', { type: 'radio', name: 'what', onchange: () => {
        pick = w;
        go.disabled = false;
        go.textContent = `Delete ${label.toLowerCase()}`;
      } }), h('span', h('strong', `${label} (${bytes(sizes[w].bytes)})`), h('small', text)))),
      h('p', 'This can\'t be undone.'),
      h('div.row.end', h('button', { onclick: () => close() }, 'Cancel'), go),
    ];
  });
  if (!what) return;
  const { freed } = await api('DELETE', `matches/${enc(m.id)}/${what}`, { confirm: m.id });
  toast(`Deleted, ${bytes(freed)} freed`);
  await done(what);
}

// ---------- the list ----------
export async function matchesTab(box, ctx) {
  const picked = new Set();
  let matches = [];
  let output = 'video';
  const songs = await musicChoices();
  if (!songs.some(([v]) => v === options.song)) options.song = '';

  const code = h('input', { placeholder: 'CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx', 'aria-label': 'Share code', size: 36 });
  const note = h('div');
  const bulk = h('div.toolbar');
  const table = h('div.scrollbox.tall');
  box.append(
    h('div.toolbar', h('button.primary', { onclick: act(() => queue({ kind: 'poll' })) }, 'Fetch new matches'),
      h('form.row', { onsubmit: (e) => (e.preventDefault(), act(async () => {
        await queue({ kind: 'fetch', shareCode: code.value });
        code.value = '';
      })()) }, code, h('button', 'Fetch this one'))),
    note, bulk, table);

  const run = (kind) => act(async () => {
    await queue({ kind, matchIds: matches.map((m) => m.id).filter((id) => picked.has(id)), best: options.best, ...(kind === 'record' ? {} : musicOf(options.song)) });
    picked.clear();
    draw();
  });

  function draw() {
    note.replaceChildren(output === 'agr2' ? h('p.notice', 'Recording is set to AGR2, which makes no video: no previews, reels or frag movies. ', h('a', { href: '#/settings' }, 'Change "Record as" in Settings'), ' to Video or Both.') : '');
    const none = { disabled: !picked.size };
    bulk.replaceChildren(
      h('span', picked.size ? `${plural(picked.size, 'match', 'matches')} picked` : 'Pick matches to'),
      h('button', { onclick: run('record'), ...none }, 'Record'),
      h('button', { onclick: run('render'), disabled: !picked.size || output === 'agr2' }, 'Record and build reel'),
      h('button', { onclick: run('reel'), ...none }, 'Build reel'),
      check('Highlights only', options.best, (v) => (options.best = v)),
      h('label', 'Music ', select(songs, options.song, (v) => (options.song = v))));
    if (!matches.length) return table.replaceChildren(h('div.empty', h('h2', 'No matches yet'), h('p', 'Fetch your new matches, or paste a share code. Your Steam details go in Settings first.')));
    const all = h('input', { type: 'checkbox', 'aria-label': 'Pick every match', checked: picked.size === matches.length, onchange: () => {
      matches.forEach((m) => (all.checked ? picked.add(m.id) : picked.delete(m.id)));
      draw();
    } });
    table.replaceChildren(h('table.matches',
      h('thead', h('tr', h('th', all), h('th', 'Match'), h('th', 'Status'), h('th.num', 'Recorded'), h('th.num', 'Highlights'), h('th.num', 'Important'), h('th.num', 'Best score'), h('th', 'Demo'), h('th.num', 'Size'), h('th', ''))),
      h('tbody', matches.map((m) => {
        const name = `${mapName(m.map)}, ${day(m.date)}`;
        return h('tr',
          h('td', h('input', { type: 'checkbox', 'aria-label': `Pick ${name}`, checked: picked.has(m.id), onchange: (e) => ((e.target.checked ? picked.add(m.id) : picked.delete(m.id)), draw()) })),
          h('td', h('a', { href: `#/match/${enc(m.id)}` }, h('strong', mapName(m.map))), h('small', day(m.date) || m.id)),
          h('td', h(`span.status.${STATUS[m.status] ?? 'plain'}`, m.status), m.problem ? h('small.err', m.problem) : null),
          h('td.num', m.clips ? `${m.recorded}/${m.clips - m.skipped}` : ''), h('td.num', m.clips ? m.highlights : ''), h('td.num', m.important || ''), h('td.num', m.bestScore ?? ''),
          h('td', m.hasDemo ? 'Yes' : 'Deleted'), h('td.num', bytes(m.bytes)),
          h('td.actions',
            !m.hasDemo && m.shareCode ? h('button.small', { title: 'Download the demo again', onclick: act(() => queue({ kind: 'fetch', shareCode: m.shareCode })) }, 'Fetch again') : null,
            h('button.small', { onclick: act(() => askDelete(m, load)) }, 'Delete…')));
      }))));
  }

  async function load() {
    const got = await api('GET', 'matches');
    if (ctx.signal.aborted) return;
    ({ matches, output } = got);
    for (const id of picked) if (!matches.some((m) => m.id === id)) picked.delete(id);
    draw();
  }
  on('changed', act(load), ctx.signal);
  await load();
}

// ---------- one match ----------
const MOVES = [['flyIn', 'Fly in'], ['chase', 'Chase'], ['orbit', 'Orbit'], ['reverseChase', 'Reverse chase'], ['bulletCam', 'Bullet cam'], ['pullOut', 'Pull out']];
const moveName = (m) => MOVES.find(([id]) => id === m)?.[1] ?? m;
const WEAPONS = { m4a1_silencer: 'M4A1-S', m4a1: 'M4A4', usp_silencer: 'USP-S', ak47: 'AK-47', awp: 'AWP', deagle: 'Deagle', hegrenade: 'HE grenade', taser: 'Zeus', ssg08: 'Scout', hkp2000: 'P2000' };
export const weaponName = (w) => WEAPONS[w] ?? (w ? w.replace(/^./, (c) => c.toUpperCase()).replaceAll('_', ' ') : 'Unknown');

export async function matchTab(box, ctx, id) {
  let m = await api('GET', `matches/${enc(id)}`);
  let cameras = null;
  let show = 'all';
  let playing = null;
  const songs = await musicChoices();
  const player = clipPlayer();
  const head = h('div');
  const list = h('div.clips');
  const reelBox = h('div');
  const side = h('aside.side-player', player.el, reelBox);
  box.append(head, h('div.split', list, side));
  ctx.signal.addEventListener('abort', () => player.stop());

  const edit = (index, body) => act(async () => {
    m = await api('PATCH', `matches/${enc(id)}/clips/${index}`, body);
    draw();
    if ('camera' in body) loadCameras();
  });
  const watch = (clip, kill) => {
    playing = clip.index;
    player.play(id, clip, { from: kill ? kill.at - 1.5 : 0, text: `Clip ${clip.index}, round ${clip.round}${kill ? `, ${weaponName(kill.weapon)} on ${kill.victim ?? 'a player'}` : ''}` });
    for (const el of list.children) el.classList.toggle('playing', el.dataset.clip === String(playing));
  };

  function draw() {
    ctx.name(`${mapName(m.map)} ${day(m.date)}`);
    const jobs = (kind, more = {}) => act(() => queue({ kind, matchIds: [id], best: options.best, ...(kind === 'record' ? {} : musicOf(options.song)), ...more }));
    head.replaceChildren(
      h('div.title', h('h1', mapName(m.map)), h('span.muted', [day(m.date), m.player, `${m.kills} kills`, plural(m.highlights, 'highlight'), m.important ? `${m.important} important` : null].filter(Boolean).join(', ')), h(`span.status.${STATUS[m.status] ?? 'plain'}`, m.status)),
      m.problem ? h('p.notice.bad', m.problem) : '',
      h('div.toolbar',
        h('button', { onclick: jobs('record'), disabled: !m.hasDemo, title: m.hasDemo ? '' : 'The demo is deleted' }, 'Record'),
        h('button', { onclick: jobs('reel'), disabled: !m.recorded }, 'Build reel'), h('button', { onclick: jobs('reel', { draft: true }), disabled: !m.recorded }, 'Quick preview'),
        check('Highlights only', options.best, (v) => (options.best = v)),
        h('label', 'Music ', select(songs, options.song, (v) => (options.song = v))), h('span.grow'),
        h('label', 'Show ', select([['all', 'All clips'], ['highlights', 'Highlights'], ['important', 'Important kills']], show, (v) => ((show = v), draw()))),
        !m.hasDemo && m.shareCode ? h('button', { onclick: act(() => queue({ kind: 'fetch', shareCode: m.shareCode })) }, 'Fetch the demo again') : null,
        h('button', { onclick: act(() => askDelete(m, async (what) => {
          player.stop();
          if (what === 'all') ctx.close();
          else await load();
        })) }, 'Delete…')),
      m.agr2Only ? h('p.notice', 'This match was recorded as AGR2 only, so its clips can\'t be previewed. Set "Record as" to Video or Both in Settings and record it again.') : !m.recorded ? h('p.notice', 'No clips recorded yet, so there is nothing to preview. You can already mark kills.') : '');
    const clips = m.list.filter((c) => (show === 'highlights' ? c.highlight : show === 'important' ? c.kills.some((k) => k.important) : true));
    list.replaceChildren(cameras?.note ? h('p.muted', cameras.note) : '', ...(clips.length ? clips.map(card) : [h('p.muted', 'No clips like that in this match.')]));
    reelBox.replaceChildren(...m.videos.map((v) => h('details', { ontoggle: (e) => {
      // (only loaded when opened: an open video can't be deleted or replaced on Windows)
      const el = e.target.querySelector('video');
      if (e.target.open) el.src = `/media/match/${enc(id)}/${v.kind}?v=${v.modified}`;
      else (el.pause(), el.removeAttribute('src'), el.load());
    } }, h('summary', `${{ reel: 'Reel', best: 'Highlights reel', preview: 'Reel preview', 'best-preview': 'Highlights preview' }[v.kind]} (${bytes(v.bytes)})`), h('video', { controls: true }))));
  }

  function card(c) {
    const cam = cameras?.clips?.[c.index];
    const custom = Array.isArray(c.camera) ? c.camera : c.camera !== 'auto' && c.camera !== 'none' ? [c.camera] : null;
    const mode = custom ? 'custom' : c.camera;
    const camText = cam ? (cam.moves.length ? `Will use: ${cam.moves.map(moveName).join(', ')}${cam.missing.length ? `. Doesn't fit: ${cam.missing.map(moveName).join(', ')}` : ''}` : 'First person all the way') : '';
    return h(`article.clip${c.skip ? '.skipped' : ''}${playing === c.index ? '.playing' : ''}`, { 'data-clip': c.index },
      h('header',
        h('button', { disabled: !c.video, title: c.video ? '' : 'Not recorded as video', onclick: () => watch(c) }, 'Play'),
        h('strong', `Clip ${c.index}`), h('span.muted', `Round ${c.round}, ${c.seconds.toFixed(1)}s`),
        ...c.tags.map((t) => h('span.tag', t)), h('span.grow'),
        h('span.score', { title: c.reasons.map((r) => `${r.points > 0 ? '+' : ''}${r.points} ${r.why}`).join('\n') }, `${c.score} points`),
        c.highlight ? h('span.tag.hl', { title: c.highlightReason ?? 'Its score is high enough' }, 'Highlight') : null),
      h('ul', c.kills.map((k) => h(`li${k.important ? '.important' : ''}`,
        h('button.star', { 'aria-pressed': String(k.important), title: k.important ? 'Important: goes on an important mark. Click to undo.' : 'Mark as important', 'aria-label': `Important kill: ${k.victim ?? ''}`, onclick: edit(c.index, { kill: { position: k.position, tick: k.tick, important: !k.important } }) }, k.important ? '★' : '☆'),
        h('button.link', { disabled: !c.video, onclick: () => watch(c, k) }, `${weaponName(k.weapon)} on ${k.victim ?? 'a player'}`), ...k.tags.map((t) => h('span.tag', t)), h('small.muted', `${Math.max(0, k.at).toFixed(1)}s in`)))),
      h('footer',
        check('Leave out', c.skip, (v) => edit(c.index, { skip: v })()),
        h('label', 'Camera ', select([['auto', 'Automatic'], ['none', 'First person'], ['custom', 'Choose…']], mode, (v) => (v === 'custom' ? chooseMoves(c, cam) : edit(c.index, { camera: v })()))),
        custom ? h('button.small', { onclick: () => chooseMoves(c, cam) }, custom.map(moveName).join(', ')) : null,
        h('small.muted', { title: (cam?.notes ?? []).join('\n') }, c.video && mode !== 'auto' ? `${camText}${camText ? '. ' : ''}Record the clip again to use it.` : camText), h('span.grow'),
        h('button.small', { disabled: !m.hasDemo || c.skip, title: !m.hasDemo ? 'The demo is deleted: fetch it again first' : 'Only this clip; the others stay as they are', onclick: act(() => queue({ kind: 'record', matchIds: [id], clips: [c.index] })) }, c.video || c.agr2 ? 'Record again' : 'Record this clip')));
  }

  async function chooseMoves(c, cam) {
    const now = new Set(Array.isArray(c.camera) ? c.camera : c.camera === 'auto' ? cam?.moves ?? [] : c.camera === 'none' ? [] : [c.camera]);
    const moves = await dialog(`Camera for clip ${c.index}`, (close) => [
      h('p', 'The first opening move that fits is used.'),
      ...MOVES.map(([mv, label], i) => h('div', check(`${label}${i < 4 ? ' (opening)' : i === 4 ? ' (on a kill)' : ' (ending)'}`, now.has(mv), (v) => (v ? now.add(mv) : now.delete(mv))))),
      h('div.row.end', h('button', { onclick: () => close() }, 'Cancel'), h('button.primary', { onclick: () => close(MOVES.map(([x]) => x).filter((x) => now.has(x))) }, 'Use these')),
    ]);
    if (!moves) return draw();
    await edit(c.index, { camera: moves.length ? moves : 'none' })();
  }

  async function loadCameras() {
    if (!m.list.length) return;
    const got = await api('GET', `matches/${enc(id)}/cameras`).catch((err) => ({ note: err.message, clips: {} }));
    if (ctx.signal.aborted) return;
    cameras = got;
    draw();
  }
  async function load() {
    m = await api('GET', `matches/${enc(id)}`);
    if (!ctx.signal.aborted) draw();
  }
  on('changed', act(async (c) => {
    if (c.matchId && c.matchId !== id) return;
    await load();
    loadCameras();
  }), ctx.signal);
  draw();
  loadCameras();
}
