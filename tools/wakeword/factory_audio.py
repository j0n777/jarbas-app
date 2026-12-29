"""Audio augmentation for the factory data set: pitch, synthetic room impulse responses, microphone / band-limit
simulation, gain, and background noise (white, pink, brown, fan, keyboard, hum, music, babble) at a chosen SNR."""
from __future__ import annotations

import numpy as np
from fractions import Fraction

from scipy.signal import butter, fftconvolve, resample_poly, sosfilt

from common import SR
from generate import noise as _noise

NOISE_KINDS = ["white", "pink", "brown", "fan", "keyboard", "hum", "music", "music", "babble", "babble", "babble"]


def pitch(x: np.ndarray, semitones: float) -> np.ndarray:
    """Resampling pitch shift (tempo follows), rational resampler: much faster than FFT resampling."""
    fr = Fraction(2 ** (semitones / 12)).limit_denominator(40)
    return resample_poly(x, fr.denominator, fr.numerator).astype(np.float32)


def music(n: int, r: np.random.Generator) -> np.ndarray:
    """A few seconds of rhythmic, harmonic "music": chords, a pentatonic melody, kick and hats. Unit RMS."""
    t_all = np.arange(n) / SR
    bpm = r.uniform(70, 150)
    beat = int(SR * 60 / bpm)
    root = 55.0 * 2 ** (int(r.integers(0, 12)) / 12)
    minor = r.random() < 0.5
    out = np.zeros(n)
    for s in range(0, n, beat * 4):
        seg = slice(s, min(n, s + beat * 4))
        t = t_all[seg]
        for k in (0, 3 if minor else 4, 7):
            f = root * 2 * 2 ** (k / 12)
            out[seg] += (np.sin(2 * np.pi * f * t) + 0.4 * np.sin(4 * np.pi * f * t) + 0.2 * np.sin(6 * np.pi * f * t)) * 0.25 * (0.6 + 0.4 * np.sin(2 * np.pi * 0.25 * t))
    pent = np.array([0, 3, 5, 7, 10] if minor else [0, 2, 4, 7, 9])
    for s in range(0, n, beat // 2):
        if r.random() < 0.7:
            f = root * 4 * 2 ** ((int(r.choice(pent)) + 12 * int(r.integers(0, 2))) / 12)
            seg = slice(s, min(n, s + beat))
            t = t_all[seg] - t_all[s]
            out[seg] += (np.sin(2 * np.pi * f * t) + 0.3 * np.sin(4 * np.pi * f * t)) * np.exp(-t * r.uniform(3, 8)) * 0.5
    for s in range(0, n, beat):
        seg = slice(s, min(n, s + beat // 2))
        t = t_all[seg] - t_all[s]
        out[seg] += np.sin(2 * np.pi * (50 + 80 * np.exp(-t * 30)) * t) * np.exp(-t * 12) * 1.2
    for s in range(beat // 2, n, beat):
        m = min(n, s + 800) - s
        out[s : s + m] += r.standard_normal(m) * np.exp(-np.arange(m) / 150) * 0.25
    out = out.astype(np.float32)
    return out / (np.sqrt(np.mean(out**2)) + 1e-9)


def babble(n: int, pool: list[np.ndarray], r: np.random.Generator) -> np.ndarray:
    """2-5 overlapping utterances from `pool` (other speakers' speech), unit RMS."""
    seg = np.zeros(n, np.float32)
    if not pool:
        return seg
    for _ in range(int(r.integers(2, 6))):
        a = pool[int(r.integers(len(pool)))]
        a = a / (np.sqrt(np.mean(a**2)) + 1e-9) * 10 ** (r.uniform(-8, 0) / 20)
        at = int(r.integers(-len(a) // 2, max(1, n - len(a) // 2)))
        lo, hi = max(0, at), min(n, at + len(a))
        if hi > lo:
            seg[lo:hi] += a[lo - at : hi - at]
    return seg / (np.sqrt(np.mean(seg**2)) + 1e-9)


def background(kind: str, n: int, pool: list[np.ndarray], r: np.random.Generator) -> np.ndarray:
    if kind == "music":
        return music(n, r)
    if kind == "babble":
        return babble(n, pool, r)
    return _noise(kind, n, r)


def room(x: np.ndarray, r: np.random.Generator) -> np.ndarray:
    """Convolution with a synthetic RIR: direct path, 3-8 early reflections, exponentially decaying noise tail."""
    rt60 = r.uniform(0.15, 0.9)
    length = int(SR * min(1.2 * rt60, 1.1))
    h = r.standard_normal(length) * np.exp(-6.9 * np.arange(length) / (SR * rt60))
    h[: int(SR * 0.008)] = 0
    h *= r.uniform(0.05, 0.6) / (np.sqrt(np.sum(h**2)) + 1e-9)
    for _ in range(int(r.integers(3, 9))):
        h[int(SR * r.uniform(0.003, 0.05))] += r.uniform(0.15, 0.7) * r.choice([-1, 1])
    h[0] = 1.0
    y = fftconvolve(x, h)[: len(x)]
    return (y * (np.sqrt(np.mean(x**2)) + 1e-9) / (np.sqrt(np.mean(y**2)) + 1e-9)).astype(np.float32)


def mic(x: np.ndarray, r: np.random.Generator) -> np.ndarray:
    """Band-limit like a cheap/far microphone: high-pass 60-400 Hz, low-pass 2.8-7.5 kHz, sometimes a 8 kHz phone
    codec-like step and soft clipping."""
    hp = r.uniform(60, 400)
    lp = r.uniform(2800, 7500)
    y = sosfilt(butter(int(r.integers(1, 4)), [hp / (SR / 2), lp / (SR / 2)], btype="band", output="sos"), x)
    if r.random() < 0.08:  # telephone-like: 8 kHz sampling, no content above ~3.4 kHz
        y = np.repeat(y[::2], 2)[: len(y)]
        y = sosfilt(butter(4, 3400 / (SR / 2), output="sos"), y)
    if r.random() < 0.2:
        g = r.uniform(1.5, 5.0)
        y = np.tanh(y / (np.abs(y).max() + 1e-9) * g) / g
    return y.astype(np.float32)


def level(x: np.ndarray, r: np.random.Generator, lo: float = -40, hi: float = -10) -> np.ndarray:
    rms = np.sqrt(np.mean(x**2)) + 1e-9
    return (x / rms * 10 ** (r.uniform(lo, hi) / 20)).astype(np.float32)


def render(speech: np.ndarray, r: np.random.Generator, pool: list[np.ndarray], *, speech_end: int | None = None, snr_range=(0.0, 30.0), noisy: float = 0.85, reverb: float = 0.5, micp: float = 0.6, pitch_range: float = 3.5, word_len: int | None = None, kind: str | None = None) -> tuple[np.ndarray, float, float]:
    """One training/test clip: the (already trimmed) speech pitch-shifted, reverberated, band-limited, set to a random
    level and placed after 0.3-1.2 s of lead-in and before 0.7-1.2 s of tail over background noise at a random SNR.
    Returns (clip, start s, end s of the speech or of its first `speech_end` samples)."""
    ratio = 1.0
    if pitch_range > 0 and r.random() < 0.85:
        semis = float(r.uniform(-pitch_range, pitch_range))
        n0 = len(speech)
        speech = pitch(speech, semis)
        ratio = len(speech) / n0
    if speech_end is not None:
        speech_end = int(speech_end * ratio)
    if r.random() < reverb:
        speech = room(speech, r)
    if r.random() < micp:
        speech = mic(speech, r)
    speech = level(speech, r)
    lead = int(SR * r.uniform(0.3, 1.2))
    tail = int(SR * r.uniform(0.7, 1.2))
    total = lead + len(speech) + tail
    out = np.zeros(total, np.float32)
    out[lead : lead + len(speech)] = speech
    if r.random() < noisy:
        snr = r.uniform(*snr_range)
        rms = np.sqrt(np.mean(speech**2))
        out += background(kind or str(r.choice(NOISE_KINDS)), total, pool, r) * (rms / 10 ** (snr / 20))
    out += r.standard_normal(total).astype(np.float32) * 10 ** (r.uniform(-80, -58) / 20)
    peak = np.abs(out).max()
    if peak > 0.98:
        out *= 0.98 / peak
    end = lead + (len(speech) if speech_end is None else min(len(speech), speech_end))
    start = lead if word_len is None else max(lead, end - int(word_len * ratio))
    return out, start / SR, end / SR
