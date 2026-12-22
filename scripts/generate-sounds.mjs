/**
 * Renders the 7 built-in Time Feel Web Audio chimes into 44.1 kHz 16-bit mono PCM WAV files
 * in `android/app/src/main/res/raw/` so native Android Notification Channels play the exact
 * same synthesized sounds even when the app is closed or the phone screen is locked.
 */
import fs from 'node:fs';
import path from 'node:path';

const SAMPLE_RATE = 44_100;
const OUT_DIR = path.resolve(process.cwd(), 'android/app/src/main/res/raw');

function createBuffer(durationSec) {
  return new Float64Array(Math.ceil(durationSec * SAMPLE_RATE));
}

function addTone(buf, type, freq, startSec, attackSec, decaySec, peakGain, endFreq) {
  const startIdx = Math.max(0, Math.floor(startSec * SAMPLE_RATE));
  const totalSec = attackSec + decaySec + 0.05;
  const endIdx = Math.min(buf.length, Math.ceil((startSec + totalSec) * SAMPLE_RATE));
  const minEndFreq = endFreq !== undefined ? Math.max(20, endFreq) : freq;
  const expGainStart = 0.0001;
  const expDecayRatio = expGainStart / Math.max(expGainStart, peakGain);
  const expFreqRatio = minEndFreq / Math.max(20, freq);

  let phase = 0;
  const invSr = 1 / SAMPLE_RATE;

  for (let i = startIdx; i < endIdx; i += 1) {
    const dt = (i - startIdx) * invSr;
    let env = 0;
    if (dt < attackSec) {
      env = attackSec > 0 ? expGainStart + (peakGain - expGainStart) * (dt / attackSec) : peakGain;
    } else if (dt < attackSec + decaySec) {
      const frac = (dt - attackSec) / Math.max(0.0001, decaySec);
      env = peakGain * Math.pow(expDecayRatio, frac);
    } else {
      env = 0;
    }

    let instFreq = freq;
    if (endFreq !== undefined) {
      const fFrac = Math.min(1, dt / Math.max(0.0001, decaySec));
      instFreq = freq * Math.pow(expFreqRatio, fFrac);
    }

    phase += 2 * Math.PI * instFreq * invSr;
    const norm = (phase / (2 * Math.PI)) % 1;
    let sample = 0;
    if (type === 'sine') {
      sample = Math.sin(phase);
    } else if (type === 'triangle') {
      sample = 1 - 4 * Math.abs(Math.round(norm - 0.25) - (norm - 0.25));
    }

    buf[i] += sample * env;
  }
}

// RBJ biquad bandpass filter
function applyBandpass(buf, freq, q) {
  const w0 = (2 * Math.PI * freq) / SAMPLE_RATE;
  const alpha = Math.sin(w0) / (2 * q);
  const cosw0 = Math.cos(w0);
  const a0 = 1 + alpha;
  const b0 = alpha / a0;
  const b1 = 0;
  const b2 = -alpha / a0;
  const a1 = (-2 * cosw0) / a0;
  const a2 = (1 - alpha) / a0;

  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const x0 = buf[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x0;
    y2 = y1; y1 = y0;
    buf[i] = y0;
  }
}

// Time-varying RBJ lowpass filter matching Web Audio exponentialRampToValueAtTime
function applySweptLowpass(buf, startFreq, endFreq, sweepDurationSec) {
  const q = Math.SQRT1_2;
  const ratio = endFreq / startFreq;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const t = i / SAMPLE_RATE;
    const frac = Math.min(1, t / Math.max(0.0001, sweepDurationSec));
    const freq = startFreq * Math.pow(ratio, frac);
    const w0 = (2 * Math.PI * freq) / SAMPLE_RATE;
    const cosw0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    const b0 = ((1 - cosw0) / 2) / a0;
    const b1 = (1 - cosw0) / a0;
    const b2 = ((1 - cosw0) / 2) / a0;
    const a1 = (-2 * cosw0) / a0;
    const a2 = (1 - alpha) / a0;

    const x0 = buf[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x0;
    y2 = y1; y1 = y0;
    buf[i] = y0;
  }
}

// Soft peak normalize with gentle fade-out tail so notification audio never clicks
function finalizeBuffer(buf, targetPeak = 0.88) {
  let maxAbs = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const a = Math.abs(buf[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0.0001 ? targetPeak / maxAbs : 1;
  const fadeSamples = Math.min(Math.floor(0.015 * SAMPLE_RATE), buf.length);
  for (let i = 0; i < buf.length; i += 1) {
    let s = buf[i] * scale;
    // Soft saturation safety clamp
    if (s > 0.98) s = 0.98;
    if (s < -0.98) s = -0.98;
    if (i >= buf.length - fadeSamples) {
      s *= (buf.length - i) / fadeSamples;
    }
    buf[i] = s;
  }
}

function writeWav(filePath, samples) {
  const numSamples = samples.length;
  const dataBytes = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numSamples; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buffer.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }

  fs.writeFileSync(filePath, buffer);
}

const SOUNDS = {
  time_feel_bowl() {
    const buf = createBuffer(3.25);
    const base = 330;
    addTone(buf, 'sine', base, 0, 0.018, 3.15, 0.52);
    addTone(buf, 'sine', base + 2.1, 0, 0.028, 3.0, 0.30);
    addTone(buf, 'sine', base * 2.0, 0, 0.01, 2.1, 0.24);
    addTone(buf, 'sine', base * 2.756, 0, 0.008, 1.6, 0.16);
    addTone(buf, 'sine', base * 5.404, 0, 0.005, 0.75, 0.055);
    return buf;
  },
  time_feel_chime() {
    const buf = createBuffer(1.95);
    const e5 = 659.25;
    const b5 = 987.77;
    addTone(buf, 'sine', e5, 0, 0.006, 1.85, 0.52);
    addTone(buf, 'sine', e5 * 2, 0, 0.004, 0.9, 0.14);
    addTone(buf, 'sine', b5, 0.075, 0.006, 1.7, 0.36);
    addTone(buf, 'triangle', b5 * 2, 0.075, 0.004, 0.65, 0.06);
    return buf;
  },
  time_feel_bell() {
    const buf = createBuffer(2.55);
    const f = 523.25;
    addTone(buf, 'sine', f, 0, 0.004, 2.45, 0.58);
    addTone(buf, 'sine', f * 2.0, 0, 0.003, 1.5, 0.26);
    addTone(buf, 'sine', f * 2.41, 0, 0.003, 1.1, 0.16);
    addTone(buf, 'sine', f * 3.85, 0, 0.002, 0.55, 0.075);
    return buf;
  },
  time_feel_woodblock() {
    const buf = createBuffer(0.28);
    const filtered = createBuffer(0.28);
    addTone(filtered, 'triangle', 760, 0, 0.003, 0.16, 0.9, 440);
    applyBandpass(filtered, 900, 3.6);
    addTone(buf, 'sine', 980, 0, 0.002, 0.10, 0.36, 600);
    for (let i = 0; i < buf.length; i += 1) {
      buf[i] += filtered[i];
    }
    return buf;
  },
  time_feel_double() {
    const buf = createBuffer(0.9);
    addTone(buf, 'sine', 587.33, 0, 0.005, 0.45, 0.48);
    addTone(buf, 'sine', 880.0, 0.13, 0.005, 0.68, 0.52);
    addTone(buf, 'triangle', 1760.0, 0.13, 0.003, 0.28, 0.08);
    return buf;
  },
  time_feel_horizon() {
    const buf = createBuffer(2.55);
    const freqs = [349.23, 440.0, 523.25, 659.25];
    freqs.forEach((f, idx) => {
      addTone(buf, 'triangle', f, idx * 0.02, 0.16, 2.25, 0.24);
    });
    applySweptLowpass(buf, 1400, 620, 2.2);
    return buf;
  },
  time_feel_tick() {
    const buf = createBuffer(0.22);
    addTone(buf, 'sine', 440, 0, 0.003, 0.12, 0.42, 260);
    return buf;
  },
};

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const [name, synth] of Object.entries(SOUNDS)) {
  const buf = synth();
  finalizeBuffer(buf);
  const outPath = path.join(OUT_DIR, `${name}.wav`);
  writeWav(outPath, buf);
  const sizeKb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(`Generated ${name}.wav (${sizeKb} KB)`);
}
