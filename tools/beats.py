#!/usr/bin/env python3
"""Beat detection for cs2-reel.

Reads a song (anything ffmpeg can decode: mp3, m4a, wav, ...) and writes the times the reel can
cut kills to, as JSON:

    {
      "version": 1, "duration": 187.4, "tempo": 128.0,
      "beats":     [0.42, 0.89, ...],   every beat, in seconds from the start of the song
      "strength":  [0.61, 0.22, ...],   how hard each beat hits, 0..1
      "downbeats": [0.42, 2.30, ...],   the first beat of every bar (4/4 assumed)
      "accents":   [...],               the hardest-hitting beats
      "drops":     [...],               bars where the bass comes in hard (dropStrength: 0..1)
      "lifts":     [...]                bars where the song steps up, less than a drop
    }

Usage:  python beats.py song.mp3 [--out song.beats.json] [--ffmpeg path/to/ffmpeg]
Needs:  pip install librosa   (pulls in numpy and scipy)
"""
import argparse
import json
import subprocess
import sys

VERSION = 2
SR = 22050
HOP = 512


def decode(path, ffmpeg):
    """Mono float samples at SR through ffmpeg, so every format ffmpeg knows works."""
    import numpy as np

    cmd = [ffmpeg, '-v', 'error', '-i', path, '-f', 'f32le', '-ac', '1', '-ar', str(SR), '-']
    try:
        raw = subprocess.run(cmd, check=True, capture_output=True).stdout
    except FileNotFoundError:
        sys.exit(f'beats.py: ffmpeg not found ({ffmpeg}); pass --ffmpeg')
    except subprocess.CalledProcessError as e:
        sys.exit(f'beats.py: ffmpeg could not read {path}: {e.stderr.decode(errors="replace").strip()}')
    y = np.frombuffer(raw, dtype='<f4').astype('float32')
    if y.size < SR:
        sys.exit(f'beats.py: {path} is shorter than a second')
    return y


def at_beats(env, frames, width=2):
    """The strongest value of an onset envelope within a couple of frames of each beat."""
    import numpy as np

    out = np.zeros(len(frames))
    for i, f in enumerate(frames):
        lo, hi = max(0, f - width), min(len(env), f + width + 1)
        out[i] = env[lo:hi].max() if hi > lo else 0.0
    return out


def normalise(x):
    import numpy as np

    top = np.percentile(x, 95) if len(x) else 0
    return np.clip(x / top, 0, 1) if top > 0 else np.zeros_like(x)


def refine(y, times, before=0.07, after=0.03):
    """Moves each beat onto its attack, on a 3 ms grid (for songs without a steady tempo)."""
    import librosa
    import numpy as np

    hop = 64
    fine = librosa.onset.onset_strength(y=y, sr=SR, hop_length=hop, n_fft=1024)
    out = []
    for t in times:
        lo = max(0, int((t - before) * SR / hop))
        hi = min(len(fine), int((t + after) * SR / hop) + 1)
        if hi - lo < 2:
            out.append(t)
            continue
        peak = lo + int(np.argmax(fine[lo:hi]))
        out.append(librosa.frames_to_time(peak, sr=SR, hop_length=hop))
    return np.array(out)


def fit_grid(env, hop_s, period, duration):
    """The steady beat grid (period, phase) that lines up best with an onset envelope.

    Searches the period within 0.6% of the tracker's and every phase, scoring the envelope's
    mean at the grid points. Dance, hip-hop and phonk tracks are made on a fixed grid, so one
    period and phase fit the whole song to a few milliseconds, where a tracker drifts and can
    settle on the off-beat."""
    import numpy as np

    best = (-1.0, period, 0.0)
    for p in np.linspace(period * 0.994, period * 1.006, 241):
        phases = np.arange(0, p, hop_s)
        k = np.arange(int(duration / p) + 1)
        idx = np.rint((phases[:, None] + k[None, :] * p) / hop_s).astype(int)
        idx = np.where(idx < len(env), idx, len(env) - 1)
        score = env[idx].mean(axis=1)
        i = int(np.argmax(score))
        if score[i] > best[0]:
            best = (float(score[i]), float(p), float(phases[i]))
    return best[1], best[2]


def zs(x):
    import numpy as np

    sd = x.std()
    return (x - x.mean()) / sd if sd > 0 else np.zeros_like(x)


def analyse(y):
    import librosa
    import numpy as np

    duration = len(y) / SR
    # Fine envelopes (6 ms) for placing beats; low end (kicks, bass) on its own, since
    # hi-hats are broadband and would otherwise pull the beat onto the off-beat.
    hop_f = 128
    hop_s = hop_f / SR
    mel = librosa.feature.melspectrogram(y=y, sr=SR, hop_length=hop_f, n_mels=128, fmax=SR / 2)
    freqs = librosa.mel_frequencies(n_mels=128, fmax=SR / 2)
    db = librosa.power_to_db(mel)
    full = librosa.onset.onset_strength(S=db, sr=SR, hop_length=hop_f)
    low = librosa.onset.onset_strength(S=db[freqs < 150], sr=SR, hop_length=hop_f)
    n = min(len(full), len(low))
    full = full[:n] / (np.percentile(full, 99) + 1e-9)
    low = low[:n] / (np.percentile(low, 99) + 1e-9)
    env = low + 0.35 * full

    # 1. The tracker's beats give the tempo...
    _, frames = librosa.beat.beat_track(onset_envelope=env, sr=SR, hop_length=hop_f, tightness=100)
    tracked = librosa.frames_to_time(np.asarray(frames, dtype=int), sr=SR, hop_length=hop_f)
    if len(tracked) < 8:
        sys.exit('beats.py: no steady beat found in this song')
    period = float(np.median(np.diff(tracked)))
    # 2. ...then a steady grid, if the song keeps one (most of the tracked beats on it, or on its
    # off-beats); otherwise the tracked beats themselves.
    p, phase = fit_grid(env, hop_s, period, duration)
    grid = np.arange(phase, duration - 0.05, p)
    off = np.abs(((tracked - phase) / p) % 0.5)
    on_grid = np.mean(np.minimum(off, 0.5 - off) * p < 0.04)
    steady = bool(on_grid >= 0.7)
    times = grid if steady else refine(y, tracked)
    tempo = 60.0 / (p if steady else float(np.median(np.diff(times))))

    beat_idx = np.clip(np.rint(times / hop_s).astype(int), 0, n - 1)
    strength = normalise(at_beats(env, beat_idx, width=3))

    # Per beat: bass energy over the beat, and the chord (chroma)
    span = lambda a, b: slice(int(a / hop_s), max(int(a / hop_s) + 1, int(b / hop_s)))
    bass_band = mel[freqs < 150].sum(axis=0)
    edges = list(times) + [min(duration, times[-1] + (times[-1] - times[-2]))]
    bass = np.array([bass_band[span(edges[i], edges[i + 1])].mean() for i in range(len(times))])
    bass = np.clip(bass / (np.percentile(bass, 90) + 1e-12), 0, 1.5)
    chroma = librosa.feature.chroma_stft(y=y, sr=SR, hop_length=hop_f)
    ch = np.array([chroma[:, span(edges[i], edges[i + 1])].mean(axis=1) for i in range(len(times))])
    ch /= np.linalg.norm(ch, axis=1, keepdims=True) + 1e-9
    chord_change = np.r_[0, 1 - (ch[1:] * ch[:-1]).sum(axis=1)]
    rise = np.array([max(0.0, bass[i] - bass[max(0, i - 4):i].mean()) if i else 0.0 for i in range(len(times))])

    # 3. Bars: sections start, the bass comes in and the chords change on the first beat of a bar.
    phase4 = 0
    if len(times) >= 16:
        score = 2 * zs(rise) + zs(chord_change) + 0.5 * zs(strength)
        phase4 = int(np.argmax([score[q::4].mean() for q in range(4)]))
    down_idx = list(range(phase4, len(times), 4))

    # 4. Accents: the hardest-hitting beats.
    accents = [i for i in range(len(times)) if strength[i] >= max(0.6, np.percentile(strength, 85))]

    # 5. Drops and lifts: bars after which the next two bars carry much more bass than the two
    # before. A drop comes in loud (strength = how big the jump is); a lift is a smaller step up.
    # in units of the song's loudest two-bar stretches, so busy and sparse mixes compare alike
    roll = np.convolve(bass, np.ones(8) / 8, mode='valid') if len(bass) >= 8 else bass
    bass = bass / (np.percentile(roll, 95) + 1e-9)
    cands = []
    for i in down_idx:
        before, after = bass[max(0, i - 8):i], bass[i:i + 8]
        if len(before) < 4 or len(after) < 4:
            continue
        jump = after.mean() - before.mean()
        ratio = after.mean() / (before.mean() + 1e-6)
        if jump >= 0.2 and ratio >= 1.5:
            cands.append((i, float(jump), float(after.mean())))
    picked = []
    for i, jump, level in sorted(cands, key=lambda c: -c[1]):
        if all(abs(times[i] - times[j]) > 4 * 4 * p for j, _, _ in picked):  # 4 bars apart
            picked.append((i, jump, level))
    picked.sort()
    drops = [(i, j) for i, j, level in picked if j >= 0.35 and level >= 0.6]
    lifts = [(i, j) for i, j, level in picked if (i, j) not in drops]

    r = lambda x: round(float(x), 3)
    return {
        'version': VERSION,
        'duration': r(duration),
        'tempo': round(tempo, 2),
        'steady': steady,
        'beats': [r(t) for t in times],
        'strength': [round(float(v), 3) for v in strength],
        'downbeats': [r(times[i]) for i in down_idx],
        'accents': [r(times[i]) for i in accents],
        'drops': [r(times[i]) for i, _ in drops],
        'dropStrength': [round(min(1.0, j), 3) for _, j in drops],
        'lifts': [r(times[i]) for i, _ in lifts],
    }


def main():
    ap = argparse.ArgumentParser(description='Beat detection for cs2-reel')
    ap.add_argument('song')
    ap.add_argument('--out', help='write the JSON here (default: print it)')
    ap.add_argument('--ffmpeg', default='ffmpeg')
    args = ap.parse_args()
    try:
        import librosa  # noqa: F401
    except ImportError:
        sys.exit('beats.py needs librosa: pip install librosa')
    result = analyse(decode(args.song, args.ffmpeg))
    text = json.dumps(result)
    if args.out:
        with open(args.out, 'w', encoding='utf-8') as f:
            f.write(text)
    else:
        print(text)


if __name__ == '__main__':
    main()
