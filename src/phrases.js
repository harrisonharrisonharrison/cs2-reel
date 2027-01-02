// Shared with the web page (served as /shared/phrases.js), so the phrase lines on the timeline are
// the phrases the renderer uses. Keep it free of Node imports.

/**
 * Phrase starts (song times): every `bars` bars, counted from `phase` (a song time; the downbeat
 * nearest it starts a phrase).
 */
export function phraseStarts(beats, phase, bars = 4) {
  const d = beats.downbeats ?? [];
  if (!d.length || !(bars >= 1)) return [];
  let i0 = 0;
  for (let i = 1; i < d.length; i++) if (Math.abs(d[i] - phase) < Math.abs(d[i0] - phase)) i0 = i;
  const step = Math.round(bars);
  return d.filter((_, i) => (((i - i0) % step) + step) % step === 0);
}

/** The phrases of a whole song: counted from its first drop, or else its first bar. */
export function songPhrases(beats, bars = 4) {
  return phraseStarts(beats, beats.drops?.[0] ?? beats.downbeats?.[0] ?? 0, bars);
}
