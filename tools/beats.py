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
      "drops":     [...]                downbeats where the song gets much louder
    }

Usage:  python beats.py song.mp3 [--out song.beats.json] [--ffmpeg path/to/ffmpeg]
Needs:  pip install librosa   (pulls in numpy and scipy)
"""
import argparse
import json
import subprocess
import sys

VERSION = 1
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
    """Moves each beat onto its attack, on a 3 ms grid: the beat tracker works in 23 ms frames
    and its onset peaks trail the attack a little, which shows when a cut lands on the beat."""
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


def analyse(y):
    import librosa
    import numpy as np

    full = librosa.onset.onset_strength(y=y, sr=SR, hop_length=HOP)
    # Low-end attacks (kicks, bass) on their own: hi-hats are broadband, so in the full-band
    # envelope they can outweigh the kick and pull the beat onto the off-beat.
    mel = librosa.feature.melspectrogram(y=y, sr=SR, hop_length=HOP, n_mels=128, fmax=SR / 2)
    freqs = librosa.mel_frequencies(n_mels=128, fmax=SR / 2)
    low = librosa.onset.onset_strength(S=librosa.power_to_db(mel[freqs < 200]), sr=SR, hop_length=HOP)
    n = min(len(full), len(low))
    full, low = full[:n], low[:n]
    env = full / (np.percentile(full, 99) + 1e-9) + low / (np.percentile(low, 99) + 1e-9)
    tempo, frames = librosa.beat.beat_track(onset_envelope=env, sr=SR, hop_length=HOP, tightness=100)
    tempo = float(np.atleast_1d(tempo)[0])
    frames = np.asarray(frames, dtype=int)
    times = refine(y, librosa.frames_to_time(frames, sr=SR, hop_length=HOP))
    if len(times) > 1:
        tempo = 60.0 / float(np.median(np.diff(times)))
    strength = normalise(at_beats(env, frames))

    # Bars: kicks land on the downbeat far more often than anywhere else, so the phase (of 4)
    # whose beats carry the most low-end attack starts the bars.
    kick = at_beats(low, frames)
    rms = librosa.feature.rms(y=y, hop_length=HOP)[0]
    loud = at_beats(rms, frames, width=4)
    phase = 0
    if len(frames) >= 8:
        phase = int(np.argmax([kick[p::4].mean() + 0.5 * strength[p::4].mean() for p in range(4)]))
    down_idx = list(range(phase, len(frames), 4))

    # Accents: the hardest-hitting beats (top 15%, and clearly above the song's typical beat).
    accents = [i for i in range(len(frames)) if strength[i] >= max(0.6, np.percentile(strength, 85))]

    # Drops: a downbeat after which the next two bars are much louder than the two before.
    drops = []
    for i in down_idx:
        before, after = loud[max(0, i - 8):i], loud[i:i + 8]
        if len(before) >= 4 and len(after) >= 4 and after.mean() > 1.5 * before.mean() + 1e-6:
            if not drops or times[i] - drops[-1] > 8:
                drops.append(float(times[i]))

    r = lambda x: round(float(x), 3)
    return {
        'version': VERSION,
        'duration': r(len(y) / SR),
        'tempo': round(tempo, 2),
        'beats': [r(t) for t in times],
        'strength': [round(float(s), 3) for s in strength],
        'downbeats': [r(times[i]) for i in down_idx],
        'accents': [r(times[i]) for i in accents],
        'drops': [r(t) for t in drops],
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
