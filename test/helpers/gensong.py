# A 120 BPM test song for test/music.test.js: beats at 0.3 + 0.5k s, bars start on the second beat
# (0.8 s, 2.8 s, …), and from 16 s it gets louder (a drop). Usage: python gensong.py out.wav
import numpy as np, sys, wave
sr = 44100; dur = 32.0
t = np.arange(int(sr * dur)) / sr
y = np.zeros_like(t)
def hit(at, freq, amp, decay):
    i = int(at * sr); n = int(0.25 * sr)
    tt = np.arange(n) / sr
    seg = amp * np.sin(2 * np.pi * freq * tt * (1 + 2 * np.exp(-tt * 40))) * np.exp(-tt * decay)
    y[i:i + n] += seg[: len(y) - i]
rng = np.random.default_rng(1)
k = 0
while 0.3 + 0.5 * k < dur - 0.3:
    at = 0.3 + 0.5 * k
    drop = 1.8 if at >= 16 else 1.0
    down = (k % 4) == 1
    hit(at, 55, (0.9 if down else 0.35) * drop / 1.8, 9)
    if k % 2 == 0:  # snare on beats 2 and 4: a noise burst with some body
        i = int(at * sr); n = int(0.15 * sr); m = min(n, len(y) - i)
        y[i:i + m] += 0.25 * drop / 1.8 * rng.standard_normal(m) * np.exp(-np.arange(m) / sr * 30)
        hit(at, 190, 0.15 * drop / 1.8, 30)
    # hi-hat on the off-beat
    i = int((at + 0.25) * sr); n = int(0.04 * sr)
    y[i:i + n] += 0.03 * drop * rng.standard_normal(min(n, len(y) - i)) * np.exp(-np.arange(min(n, len(y) - i)) / sr * 80)
    k += 1
y += 0.02 * np.sin(2 * np.pi * 220 * t)  # a pad
y /= np.abs(y).max() * 1.1
with wave.open(sys.argv[1], 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
    w.writeframes((y * 32767).astype('<i2').tobytes())
