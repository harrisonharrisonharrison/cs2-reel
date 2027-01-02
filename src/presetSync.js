// Kills on the beats you marked: a beat preset (presets.js) decides where kills land, instead of
// planSync (music.js) picking drops and phrase starts itself.
//
// The video is a row of shots, one for each mark, each with one kill on its mark. Between two
// marks plays the end of one shot and the start of the next; how long they are is chosen so the
// second kill falls exactly on its mark. Nothing is sped up, and nothing between a clip's kills is
// cut, unless two of its kills are each put on a mark of their own.
//
//   planPreset()      marks + clips in, shots + what became of every mark out (plain data)
//   presetTimeline()  the same for buildVideo: its segments, chosen and ordered by the plan
import { DEFAULT_MUSIC, outBetween, outLength, trimRanges } from './music.js';
import { markId } from './presets.js';

const HIT = 0.05; // seconds: a kill this close to a mark is on it
const EPS = 1e-6;

/** The source time `out` seconds of video before (dir -1) or after (dir 1) source time t. */
export function sourceAt(t, out, ranges, speed, dir) {
  let left = out;
  let at = t;
  while (left > 1e-9) {
    const slow = ranges.find((r) => (dir > 0 ? r.start <= at + 1e-9 && at < r.end - 1e-9 : r.start < at - 1e-9 && at <= r.end + 1e-9));
    // the next place the speed changes
    const edges = ranges.flatMap((r) => [r.start, r.end]).filter((e) => (dir > 0 ? e > at + 1e-9 : e < at - 1e-9));
    const edge = dir > 0 ? Math.min(...edges, Infinity) : Math.max(...edges, -Infinity);
    const rate = slow ? speed : 1;
    const step = Math.min(left, Math.abs(edge - at) / rate);
    at += dir * step * rate;
    left -= step;
  }
  return at;
}

/** A clip's kills inside its recording: [{t, id, important, ...}], t in seconds of the recording. */
export function killList(clip, { matchId, startedAtTick, tickRate = 64 }) {
  const start = startedAtTick ?? clip.startTick;
  return (clip.kills ?? [])
    .map((k) => ({ t: (k.tick - start) / tickRate, id: `${matchId}:${k.tick}`, important: k.important === true, weapon: k.weapon, victim: k.victim, headshot: k.headshot }))
    .filter((k) => k.t >= 0)
    .sort((a, b) => a.t - b.t);
}

/**
 * Shares out G seconds over `pieces` ({min, pref, max}): all of them whole if they fit, else each
 * gives up the same part of what it can spare, down to pref first and only then down to min.
 */
export function shareOut(pieces, G) {
  const sum = (k) => pieces.reduce((s, p) => s + p[k], 0);
  const [min, pref, max] = [sum('min'), sum('pref'), sum('max')];
  if (G < min - EPS) return null;
  const between = (lo, hi, k) => pieces.map((p) => p[lo] + (p[hi] - p[lo]) * k);
  if (G >= max) return pieces.map((p) => p.max);
  if (G >= pref) return between('pref', 'max', (G - pref) / (max - pref));
  return between('min', 'pref', pref - min > EPS ? Math.max(0, (G - min) / (pref - min)) : 1);
}

/**
 * @param clips in the order they'd play: [{duration, slow, kills: [{t, id, important}], syncKills,
 *        keyKill, score, protectStart, protectEnd, before, after}] (seconds of recording;
 *        before/after: its cinematics, [{duration, keepStart, keepEnd, maxCut}])
 * @param preset {start, end, marks: [{time, important}]} (song seconds)
 * @param swaps {[mark id]: kill id}: kills put on a mark by hand
 * @param fillGaps play unused clips where the clips around two marks are too short for the gap
 * @returns {offset, length, shots, marks, notes}
 *   shots: [{clip, cinematic: {side, n}|null, trimStart, trimEnd, frames, startFrame, synced, first, ...}]
 *   marks: [{id, time, important, status: 'hit'|'early'|'none', kill, off, why}]
 */
export function planPreset(clips, preset, { music, fps, speed = 0.25, startAt = 0, beats = {}, swaps = {}, fillGaps = false } = {}) {
  const m = { ...DEFAULT_MUSIC, ...music };
  const hardLead = Math.max(0.1, m.presetMinLeadSeconds);
  const hardTail = Math.max(0.1, m.presetMinTailSeconds);
  const closest = hardLead + hardTail; // two marks nearer than this can't each have their own shot
  const notes = [];
  const songEnd = Math.min(preset.end ?? Infinity, (beats.duration ?? Infinity) - 0.1);

  // ---------- 1. the marks that can have a shot ----------
  const marks = preset.marks.map((k) => ({ ...k, id: markId(k.time), status: 'none', kill: null, off: null, why: null }));
  let usable = [];
  for (const k of marks) {
    if (preset.start != null && k.time < preset.start) k.why = 'before the song starts';
    else if (k.time > songEnd) k.why = 'after the song ends';
    else if (k.time - (preset.start ?? 0) < startAt + hardLead - EPS) {
      k.why = startAt ? `too close to the start: the title card plays for the first ${startAt.toFixed(1)}s` : 'too close to the start';
    } else {
      const prev = usable.at(-1);
      if (prev && k.time - prev.time < closest - EPS) {
        // of two marks too close together, the important one wins, else the first
        const loser = k.important && !prev.important ? prev : k;
        loser.why = `${(k.time - prev.time).toFixed(2)}s from the mark ${loser === k ? 'before' : 'after'} it: kills need ${closest.toFixed(1)}s between them`;
        if (loser === prev) usable.pop();
        else continue;
      }
      usable.push(k);
    }
  }

  // ---------- 2. which kill goes on which mark ----------
  const ready = clips.map((c) => ({ ...c, slow: c.slow ?? [], kills: (c.kills ?? []).filter((k) => k.t < c.duration - 0.05) }));
  const unit = (ci, k) => ({ ci, t: k.t, id: k.id, important: Boolean(k.important), score: ready[ci].score ?? 0 });
  const important = [];
  const others = [];
  ready.forEach((c, ci) => {
    if (!c.kills.length) return;
    const own = c.kills.filter((k) => k.important);
    if (own.length) important.push(...own.map((k) => unit(ci, k)));
    else others.push(unit(ci, c.kills.find((k) => Math.abs(k.t - c.keyKill) < 1e-6) ?? c.kills.at(-1)));
  });

  const fixed = new Map(); // mark id → unit, put there by hand
  for (const k of usable) {
    const wanted = swaps[k.id];
    if (!wanted) continue;
    const ci = ready.findIndex((c) => c.kills.some((x) => x.id === wanted));
    if (ci < 0) notes.push(`The kill you chose for ${clock(k.time)} isn't in this video any more, so another one is used.`);
    else if ([...fixed.values()].some((u) => u.id === wanted)) notes.push(`The kill you chose for ${clock(k.time)} is already on an earlier mark.`);
    else fixed.set(k.id, unit(ci, ready[ci].kills.find((x) => x.id === wanted)));
  }
  const taken = new Set([...fixed.values()].map((u) => u.id));
  const takenClips = new Set([...fixed.values()].map((u) => u.ci));
  const best = (a, b) => b.score - a.score || a.ci - b.ci || a.t - b.t;
  const inOrder = (a, b) => a.ci - b.ci || a.t - b.t;
  const freeImportant = important.filter((u) => !taken.has(u.id)).sort(best);
  const freeOthers = others.filter((u) => !taken.has(u.id) && !takenClips.has(u.ci)).sort(best);

  // not enough kills: some plain marks stay empty, where that leaves no hole in the video. That's
  // at the end, at the start, or between two marks a pair of clips can span; the last mark goes only
  // when none of those is left.
  const available = fixed.size + freeImportant.length + freeOthers.length;
  const spans = ready.filter((c) => c.kills.length).map((c) => c.duration).sort((a, b) => a - b);
  const span = spans[Math.floor(spans.length / 2)] ?? 0; // what a typical clip has on both sides of its kill
  while (usable.length > available) {
    const plain = (i) => i >= 0 && i < usable.length && !usable[i].important && !fixed.has(usable[i].id);
    const last = usable.length - 1;
    const gap = (i) => usable[i + 1].time - usable[i - 1].time;
    const inside = usable.map((_, i) => i).filter((i) => i > 0 && i < last && plain(i) && gap(i) <= span).sort((a, b) => gap(a) - gap(b));
    const drop = plain(last) ? last : inside.length ? inside[0] : plain(0) && preset.start == null ? 0 : usable.findLastIndex((k) => !fixed.has(k.id));
    usable[drop].why = 'no kill left for it';
    usable.splice(drop, 1);
  }
  const open = usable.filter((k) => !fixed.has(k.id));
  const chosen = [...freeImportant, ...freeOthers].slice(0, open.length);
  let spare = [...freeImportant, ...freeOthers].slice(open.length);
  const leftOut = freeImportant.filter((u) => !chosen.includes(u));
  if (leftOut.length) notes.push(`${leftOut.length} important kill(s) have no mark left: mark more beats to fit them in.`);

  // important kills on important marks; what's left over on either side is matched up after that
  const slots = new Map(fixed);
  const openImportant = open.filter((k) => k.important);
  const openNormal = open.filter((k) => !k.important);
  const imp = chosen.filter((u) => u.important);
  const rest = chosen.filter((u) => !u.important);
  const onImportant = [...imp.slice(0, openImportant.length), ...rest.slice(0, Math.max(0, openImportant.length - imp.length))];
  const onNormal = chosen.filter((u) => !onImportant.includes(u));
  onImportant.sort(inOrder).forEach((u, i) => slots.set(openImportant[i].id, u));
  onNormal.sort(inOrder).forEach((u, i) => slots.set(openNormal[i].id, u));

  // ---------- 3. how much footage is around each kill ----------
  const cines = (list = []) => list.map((c) => {
    const cut = Math.min(c.maxCut ?? Infinity, Math.max(0, c.duration - (c.keepStart ?? 1) - (c.keepEnd ?? 1)));
    return { min: c.duration - cut, pref: c.duration, max: c.duration };
  });
  const room = (min, pref, max) => {
    const hi = Math.max(0.05, max);
    const lo = Math.min(hi, min);
    return { min: lo, pref: Math.min(hi, Math.max(lo, pref)), max: hi };
  };

  /** Every shot's start and end room, for units in playing order. */
  function shape(units) {
    const perClip = new Map();
    for (const u of units) perClip.set(u.ci, [...(perClip.get(u.ci) ?? []), u]);
    for (const list of perClip.values()) list.sort((a, b) => a.t - b.t);
    return units.map((u, i) => {
      const c = ready[u.ci];
      const out = (a, b) => outBetween(a, b, c.slow, speed);
      const mine = perClip.get(u.ci);
      const n = mine.indexOf(u);
      const before = mine[n - 1];
      const after = mine[n + 1];
      const joinedPrev = Boolean(before) && units[i - 1] === before;
      const joinedNext = Boolean(after) && units[i + 1] === after;
      // kills between two kills with a mark stay with the second one
      const firstKept = Math.min(u.t, ...c.kills.map((k) => k.t).filter((t) => t > (before?.t ?? -1) + EPS && t <= u.t));
      const lastKept = after ? u.t : Math.max(u.t, ...c.kills.map((k) => k.t));
      // one clip shown in two places: the second starts where the first stopped
      const border = (a, b) => {
        const kept = Math.min(b.t, ...c.kills.map((k) => k.t).filter((t) => t > a.t + EPS && t <= b.t));
        return Math.max(a.t, Math.min(kept - hardLead, (a.t + kept) / 2));
      };
      const from = !before ? 0 : joinedPrev ? before.t : border(before, u);
      const to = !after ? c.duration : joinedNext ? after.t : border(u, after);
      const lead = out(firstKept, u.t);
      const tail = out(u.t, lastKept);
      const maxLead = out(from, u.t);
      const maxTail = out(u.t, to);
      return {
        unit: u, c,
        // with a camera move at either end, it only gets cut when nothing else is left to give
        lead: room(lead + hardLead, c.protectStart && !before ? maxLead : lead + m.minLeadSeconds, maxLead),
        tail: room(tail + hardTail, c.protectEnd && !after ? maxTail : tail + m.minTailSeconds, maxTail),
        between: joinedNext ? out(u.t, after.t) : Infinity, // the most that can play up to the next kill
        before: before ? [] : cines(c.before),
        after: after ? [] : cines(c.after),
        firstOfClip: n === 0, joinedPrev, joinedNext,
      };
    });
  }

  const sumOf = (list, k) => list.reduce((s, p) => s + p[k], 0);

  // the song's start, when the preset doesn't say: where the first shot can play whole, on a bar
  function offsetFor(first) {
    const T = usable[0].time;
    const most = first.lead.max + sumOf(first.before, 'max');
    const earliest = T - startAt - most;
    if (preset.start != null) return Math.max(preset.start, earliest);
    const bar = (beats.downbeats ?? []).find((d) => d - startAt >= Math.max(0, earliest) - EPS && d <= T - first.lead.pref);
    return Math.max(0, bar !== undefined ? bar - startAt : earliest);
  }

  function cost(units) {
    const shots = shape(units);
    let total = 0;
    const per = units.map(() => 0);
    const add = (i, v) => {
      total += v;
      per[i] += v;
    };
    for (let i = 0; i + 1 < shots.length; i++) {
      const G = usable[i + 1].time - usable[i].time;
      const [a, b] = [shots[i], shots[i + 1]];
      const min = a.tail.min + b.lead.min;
      const pref = a.tail.pref + b.lead.pref;
      const max = Math.min(a.between, a.tail.max + b.lead.max + sumOf(a.after, 'max') + sumOf(b.before, 'max'));
      if (G < min - EPS) add(i + 1, 50 + 10 * (min - G));
      else if (G > max + EPS) add(i + 1, (fillGaps ? 0.5 : 5) + (G - max));
      else if (G < pref) add(i + 1, 0.3 * (pref - G));
    }
    if (shots.length && preset.start != null) {
      const G = usable[0].time - preset.start - startAt;
      if (G < shots[0].lead.min - EPS) add(0, 50 + 10 * (shots[0].lead.min - G));
      else if (G > shots[0].lead.max + EPS) add(0, 2 + (G - shots[0].lead.max));
    }
    return { total, per };
  }

  // ---------- 4. swap kills about until each fits the time around its mark ----------
  let units = usable.map((k) => slots.get(k.id));
  const isFixed = usable.map((k) => fixed.has(k.id));
  let now = cost(units);
  const maxScore = Math.max(1, ...ready.map((c) => c.score ?? 0));
  for (let round = 0; round < 100 && now.total > 0.5; round++) {
    let bestMove = null;
    const consider = (next, nextSpare, penalty) => {
      const c = cost(next);
      const gain = now.total - c.total - penalty;
      if (gain > 0.05 && (!bestMove || gain > bestMove.gain)) bestMove = { gain, next, nextSpare, cost: c };
    };
    const bad = now.per.map((v, i) => [v, i]).filter(([v]) => v > 0.5).sort((a, b) => b[0] - a[0]).slice(0, 8);
    for (const i of new Set(bad.flatMap(([, j]) => [j, j - 1]).filter((j) => j >= 0 && !isFixed[j]))) {
      const u = units[i];
      for (let j = 0; j < units.length; j++) {
        if (j === i || isFixed[j] || usable[i].important !== usable[j].important) continue;
        const next = [...units];
        [next[i], next[j]] = [next[j], next[i]];
        consider(next, spare, 0.1 + 0.02 * Math.abs(i - j));
      }
      if (!u.important) {
        // another kill of the same clip, or a clip that isn't used
        const c = ready[u.ci];
        for (const k of c.kills) {
          if (k.id === u.id || !(c.syncKills ?? []).some((t) => Math.abs(t - k.t) < EPS)) continue;
          consider(units.map((x, j) => (j === i ? unit(u.ci, k) : x)), spare, 0.2);
        }
        for (const s of spare.slice(0, 60)) {
          if (s.important) continue;
          consider(units.map((x, j) => (j === i ? s : x)), spare.map((x) => (x === s ? u : x)), 0.2 + (3 * Math.max(0, u.score - s.score)) / maxScore);
        }
      }
    }
    if (!bestMove) break;
    units = bestMove.next;
    spare = bestMove.nextSpare;
    now = bestMove.cost;
  }

  if (!units.length) return { offset: preset.start ?? 0, length: startAt, shots: [], marks, notes, cuts: 0, cutsOnBeat: 0 };

  // ---------- 5. the timeline: a row of pieces, each a part of a shot, with their lengths ----------
  // A kill that can't make its mark because the marks are too close is dropped, and its mark with it.
  let plan = shape(units);
  for (let i = 0; i < units.length; ) {
    const tooTight = i === 0
      ? usable[0].time - (preset.start ?? 0) - startAt < plan[0].lead.min - EPS
      : usable[i].time - usable[i - 1].time < plan[i - 1].tail.min + plan[i].lead.min - EPS;
    if (!tooTight) {
      i++;
      continue;
    }
    const drop = i > 0 && usable[i].important && !usable[i - 1].important ? i - 1 : i;
    usable[drop].why = 'too little time for the other kills in the clips around it (kills in a clip are never cut out)';
    usable.splice(drop, 1);
    units.splice(drop, 1);
    if (!units.length) return { offset: preset.start ?? 0, length: startAt, shots: [], marks, notes, cuts: 0, cutsOnBeat: 0 };
    plan = shape(units);
    i = Math.max(0, drop - 1);
  }

  const offset = offsetFor(plan[0]);
  if (preset.start != null && offset > preset.start + 0.05) {
    notes.push(`The song starts at ${clock(offset)} instead of ${clock(preset.start)}: the first clip is too short to reach the first mark.`);
  }

  const usedClips = new Set(units.map((u) => u.ci));
  const fillers = ready.map((c, ci) => ({ c, ci })).filter(({ c, ci }) => c.kills.length && !usedClips.has(ci)).sort((a, b) => (b.c.score ?? 0) - (a.c.score ?? 0))
    .map(({ c, ci }) => ({ ci, shot: shape([unit(ci, c.kills[0])])[0] }));
  const fillRoom = (f) => ({ min: f.shot.lead.min + f.shot.tail.min, pref: f.shot.lead.pref + f.shot.tail.pref, max: f.shot.lead.max + f.shot.tail.max });

  const rows = []; // {what: 'lead'|'tail'|'cine'|'fill', shot index…, min, pref, max, length}
  const kills = []; // movie time of each unit's kill
  let at = startAt;
  let filled = 0;
  for (let i = 0; i <= plan.length; i++) {
    const a = plan[i - 1];
    const b = plan[i];
    const row = (what, n, r, extra = {}) => ({ what, n, ...r, ...extra });
    const afterA = a ? a.after.map((r, k) => row('cine', i - 1, r, { side: 'after', k })) : [];
    const beforeB = b ? b.before.map((r, k) => row('cine', i, r, { side: 'before', k })) : [];
    const head = a ? [row('tail', i - 1, a.tail)] : [];
    const foot = b ? [row('lead', i, b.lead)] : [];
    const target = b ? usable[i].time - offset : preset.end != null ? preset.end - offset : Infinity;
    const G = target - at;
    let gap = [...head, ...afterA, ...beforeB, ...foot];
    if (sumOf(gap, 'min') > G + EPS) gap = [...head, ...foot]; // no time for the cinematics
    if (gap.length < head.length + afterA.length + beforeB.length + foot.length) notes.push(`No time for ${afterA.length + beforeB.length} cinematic(s) ${b ? `before ${clock(usable[i].time)}` : 'at the end'}.`);
    if (b && fillGaps && a && !a.joinedNext) {
      while (sumOf(gap, 'max') < G - EPS) {
        const fits = fillers.filter((f) => sumOf(gap, 'min') + fillRoom(f).min <= G);
        const pick = fits.find((f) => sumOf(gap, 'max') + fillRoom(f).max >= G) ?? fits.sort((x, y) => fillRoom(y).max - fillRoom(x).max)[0];
        if (!pick) break;
        fillers.splice(fillers.indexOf(pick), 1);
        gap.splice(head.length + afterA.length, 0, row('fill', -1, fillRoom(pick), { filler: pick }));
        filled++;
      }
    }
    const limit = a?.joinedNext ? Math.min(G, a.between) : G;
    const lengths = shareOut(gap, limit) ?? gap.map((p) => p.min);
    gap.forEach((p, k) => (p.length = lengths[k]));
    const start = at;
    // cuts move to the nearest beat, if the pieces on both sides can give or take that much
    const cutTimes = !m.cutOn ? [] : ((m.cutOn === 'bar' ? beats.downbeats : beats.beats) ?? []).map((t) => t - offset);
    let cut = start;
    for (let k = 0; k + 1 < gap.length; k++) {
      cut += gap[k].length;
      const [p, q] = [gap[k], gap[k + 1]];
      const down = Math.min(p.length - p.min, q.max - q.length);
      const up = Math.min(p.max - p.length, q.length - q.min);
      const near = cutTimes.filter((t) => t >= cut - down - EPS && t <= cut + up + EPS).sort((x, y) => Math.abs(x - cut) - Math.abs(y - cut))[0];
      if (near !== undefined && Math.abs(near - cut) <= 0.5) {
        p.length += near - cut;
        q.length -= near - cut;
        cut = near;
      }
    }
    rows.push(...gap);
    at = start + sumOf(gap, 'length');
    if (b) kills.push(at);
  }
  if (filled) notes.push(`${filled} extra clip(s) play between marks that are too far apart.`);

  // ---------- 6. whole frames ----------
  const shots = [];
  let t = startAt;
  let frame = Math.round(startAt * fps);
  const push = (length, shot) => {
    t += length;
    const end = Math.max(frame + 1, Math.round(t * fps));
    shots.push({ ...shot, startFrame: frame, frames: end - frame });
    frame = end;
    return shots.at(-1);
  };
  const place = (shot, s, K) => {
    // from the kill outwards, so rounding the cuts to frames never moves the kill
    const { c, unit: u } = s;
    const from = Math.max(0, sourceAt(u.t, K - shot.startFrame / fps, c.slow, speed, -1));
    const to = Math.min(c.duration, sourceAt(u.t, (shot.startFrame + shot.frames) / fps - K, c.slow, speed, 1));
    shot.trimStart = +from.toFixed(4);
    shot.trimEnd = +Math.max(0, c.duration - to).toFixed(4);
  };
  for (let r = 0; r < rows.length; r++) {
    const p = rows[r];
    if (p.what === 'cine') {
      const list = ready[plan[p.n].unit.ci][p.side];
      const shot = push(p.length, { clip: plan[p.n].unit.ci, cinematic: { side: p.side, n: p.k }, trimStart: 0, synced: null, seamlessIn: p.side === 'after' || p.k > 0, seamlessOut: p.side === 'before' || p.k + 1 < list.length });
      shot.trimEnd = +Math.max(0, list[p.k].duration - shot.frames / fps).toFixed(4);
    } else if (p.what === 'fill') {
      const s = p.filler.shot;
      const [lead] = shareOut([s.lead, s.tail], p.length) ?? [s.lead.min];
      const K = t + lead;
      place(push(p.length, { clip: p.filler.ci, cinematic: null, synced: null, filler: true, first: true }), s, K);
    } else if (p.what === 'lead') {
      const s = plan[p.n];
      const mark = usable[p.n];
      const K = kills[p.n];
      const off = mark.time - offset - K;
      const hit = Math.abs(off) <= HIT;
      const prev = rows[r - 1];
      const next = rows[r + 2]; // (r + 1 is this shot's tail)
      const shot = push(p.length + rows[r + 1].length, {
        clip: s.unit.ci, cinematic: null, first: s.firstOfClip,
        seamlessIn: s.joinedPrev || (prev?.what === 'cine' && prev.n === p.n),
        seamlessOut: s.joinedNext || (next?.what === 'cine' && next.n === p.n),
        synced: hit ? { kill: +K.toFixed(3), beat: mark.time, kind: mark.important ? 'important' : 'mark', at: s.unit.t } : null,
      });
      place(shot, s, K);
      r++;
      Object.assign(mark, { status: hit ? 'hit' : 'early', kill: s.unit.id, at: +K.toFixed(3), off: +off.toFixed(3) });
      if (!hit) mark.why = `the kill lands ${off.toFixed(1)}s early: not enough footage since the mark before`;
    }
  }

  // kills that happen to fall on a mark that got none of its own
  for (const shot of shots) {
    if (shot.cinematic) continue;
    const c = ready[shot.clip];
    for (const k of c.kills) {
      if (k.t < shot.trimStart || k.t > c.duration - shot.trimEnd) continue;
      const K = shot.startFrame / fps + outBetween(shot.trimStart, k.t, c.slow, speed);
      const mark = marks.find((x) => x.status === 'none' && Math.abs(x.time - offset - K) <= HIT);
      if (!mark) continue;
      Object.assign(mark, { status: 'hit', kill: k.id, at: +K.toFixed(3), off: +(mark.time - offset - K).toFixed(3), why: null });
      (shot.also ??= []).push({ kill: +K.toFixed(3), kind: mark.important ? 'important' : 'mark' });
    }
  }

  const length = frame / fps;
  if (preset.end != null && preset.end - offset - length > 0.1) notes.push(`The video ends at ${clock(length + offset)} of the song, before the end you set (${clock(preset.end)}): the last clip is over by then.`);
  const cutBeats = (m.cutOn === 'bar' ? beats.downbeats : beats.beats) ?? [];
  const cutsAt = shots.map((s) => (s.startFrame + s.frames) / fps + offset);
  return {
    offset: +offset.toFixed(3), length, shots, marks, notes,
    cuts: cutsAt.length,
    cutsOnBeat: cutsAt.filter((c) => cutBeats.some((b) => Math.abs(b - c) <= 1 / fps)).length,
  };
}

/** 83.4 → "1:23.4" */
export function clock(t) {
  const s = Math.max(0, t);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
}

/**
 * For buildVideo: segments (with cinematics already around their clips) and their measured lengths
 * in, the chosen shots out, as segments with a sync plan like planSync's.
 */
export function presetTimeline(segments, clips, music, { fps, speed, startAt }) {
  const groups = [];
  let waiting = [];
  segments.forEach((seg, i) => {
    if (seg.cinematic?.side === 'before') waiting.push(i);
    else if (seg.cinematic) groups.at(-1)?.after.push(i);
    else {
      groups.push({ i, before: waiting, after: [] });
      waiting = [];
    }
  });
  const cine = (i) => ({ duration: clips[i].duration, ...segments[i].cinematic });
  const plan = planPreset(
    groups.map(({ i, before, after }) => ({ ...clips[i], kills: segments[i].killList ?? [], before: before.map(cine), after: after.map(cine) })),
    music.preset,
    { music: music.settings, beats: music.beats, fps, speed, startAt, swaps: music.swaps, fillGaps: music.fillGaps },
  );
  const at = plan.shots.map((s) => {
    const g = groups[s.clip];
    return s.cinematic ? g[s.cinematic.side][s.cinematic.n] : g.i;
  });
  return {
    segments: plan.shots.map((s, n) => ({
      ...segments[at[n]],
      label: s.cinematic || s.first ? segments[at[n]].label : null, // a clip split over two marks: once
      seamlessIn: Boolean(s.seamlessIn),
      seamlessOut: Boolean(s.seamlessOut),
    })),
    clips: at.map((i) => clips[i]),
    sync: {
      offset: plan.offset,
      segments: plan.shots,
      synced: plan.marks.filter((k) => k.status === 'hit').length,
      drops: plan.marks.filter((k) => k.status === 'hit' && k.important).length,
      cuts: plan.cuts, cutsOnBeat: plan.cutsOnBeat,
    },
    plan,
  };
}

/** The length of a shot in the video, for checks. */
export function shotSeconds(clip, shot, speed) {
  const d = clip.duration - shot.trimStart - shot.trimEnd;
  return outLength(d, trimRanges(clip.slow ?? [], shot.trimStart, d), speed);
}
