import type { SoundId } from './types';
import { loadCustomAudio } from './storage';

export interface PlayOptions {
  soundId: SoundId;
  volume: number;
  pitch: number;
  repeatCount: 1 | 2 | 3;
}

class AudioEngine {
  private ctx: AudioContext | null = null;
  private customBuffer: AudioBuffer | null = null;
  private customBufferLoaded = false;
  private keepAliveNode: { osc: OscillatorNode; gain: GainNode } | null = null;
  private repeatTimers: number[] = [];

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
    }
    return this.ctx;
  }

  public async unlock(): Promise<void> {
    try {
      const ctx = this.ensureContext();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
    } catch {
      // Browser blocked autoplay until user gesture
    }
  }

  public invalidateCustomBuffer(): void {
    this.customBuffer = null;
    this.customBufferLoaded = false;
  }

  private async ensureCustomBuffer(ctx: AudioContext): Promise<AudioBuffer | null> {
    if (this.customBufferLoaded) return this.customBuffer;
    const stored = await loadCustomAudio();
    this.customBufferLoaded = true;
    if (!stored) {
      this.customBuffer = null;
      return null;
    }
    try {
      const clone = stored.data.slice(0);
      this.customBuffer = await ctx.decodeAudioData(clone);
      return this.customBuffer;
    } catch {
      this.customBuffer = null;
      return null;
    }
  }

  public setKeepAlive(enabled: boolean): void {
    if (!enabled) {
      if (this.keepAliveNode) {
        try {
          this.keepAliveNode.osc.stop();
          this.keepAliveNode.osc.disconnect();
          this.keepAliveNode.gain.disconnect();
        } catch {
          // Already stopped
        }
        this.keepAliveNode = null;
      }
      return;
    }

    if (this.keepAliveNode) return;
    try {
      const ctx = this.ensureContext();
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => undefined);
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 30;
      gain.gain.value = 0.00001; // Effectively silent keep-alive signal
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      this.keepAliveNode = { osc, gain };
    } catch {
      // Ignore if AudioContext unavailable
    }
  }

  public async play(options: PlayOptions): Promise<void> {
    this.clearPendingRepeats();

    const vol = Math.max(0, Math.min(1, options.volume));
    if (vol <= 0.001) return;

    let ctx: AudioContext;
    try {
      ctx = this.ensureContext();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
    } catch {
      return;
    }

    const spacingMs = options.soundId === 'woodblock' || options.soundId === 'tick' ? 320 : 680;
    const total = options.repeatCount;

    for (let i = 0; i < total; i += 1) {
      const gainScale = Math.pow(0.76, i);
      const run = () => {
        void this.playOnce(ctx, options.soundId, vol * gainScale, options.pitch);
      };
      if (i === 0) {
        run();
      } else {
        const id = window.setTimeout(run, i * spacingMs);
        this.repeatTimers.push(id);
      }
    }
  }

  private clearPendingRepeats(): void {
    for (const id of this.repeatTimers) {
      window.clearTimeout(id);
    }
    this.repeatTimers = [];
  }

  private async playOnce(
    ctx: AudioContext,
    soundId: SoundId,
    volume: number,
    pitch: number
  ): Promise<void> {
    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(volume, now);
    master.connect(ctx.destination);

    if (soundId === 'custom') {
      const buffer = await this.ensureCustomBuffer(ctx);
      if (buffer) {
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.playbackRate.setValueAtTime(pitch, now);
        src.connect(master);
        src.start(now);
        return;
      }
      // Fallback to singing bowl if custom file missing
      this.synthBowl(ctx, master, now, pitch);
      return;
    }

    switch (soundId) {
      case 'bowl':
        this.synthBowl(ctx, master, now, pitch);
        break;
      case 'chime':
        this.synthChime(ctx, master, now, pitch);
        break;
      case 'bell':
        this.synthBell(ctx, master, now, pitch);
        break;
      case 'woodblock':
        this.synthWoodblock(ctx, master, now, pitch);
        break;
      case 'double':
        this.synthDouble(ctx, master, now, pitch);
        break;
      case 'horizon':
        this.synthHorizon(ctx, master, now, pitch);
        break;
      case 'tick':
        this.synthTick(ctx, master, now, pitch);
        break;
    }
  }

  private tone(
    ctx: AudioContext,
    dest: AudioNode,
    type: OscillatorType,
    freq: number,
    startTime: number,
    attack: number,
    decay: number,
    peakGain: number,
    endFreq?: number
  ): void {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);
    if (endFreq !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), startTime + decay);
    }

    g.gain.setValueAtTime(0.0001, startTime);
    g.gain.linearRampToValueAtTime(peakGain, startTime + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, startTime + attack + decay);

    osc.connect(g);
    g.connect(dest);
    osc.start(startTime);
    osc.stop(startTime + attack + decay + 0.05);
  }

  // Warm Tibetan singing bowl with subtle shimmering beat frequency
  private synthBowl(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    const base = 256 * p;
    this.tone(ctx, dest, 'sine', base, t, 0.035, 3.6, 0.42);
    this.tone(ctx, dest, 'sine', base + 1.8, t, 0.05, 3.4, 0.24);
    this.tone(ctx, dest, 'sine', base * 2.756, t, 0.015, 1.9, 0.14);
    this.tone(ctx, dest, 'sine', base * 5.404, t, 0.008, 0.9, 0.045);
  }

  // Crystalline glass fifth (E5 + B5)
  private synthChime(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    const e5 = 659.25 * p;
    const b5 = 987.77 * p;
    this.tone(ctx, dest, 'sine', e5, t, 0.008, 1.85, 0.36);
    this.tone(ctx, dest, 'sine', e5 * 2, t, 0.005, 0.85, 0.09);
    this.tone(ctx, dest, 'sine', b5, t + 0.075, 0.008, 1.65, 0.24);
    this.tone(ctx, dest, 'triangle', b5 * 2, t + 0.075, 0.005, 0.65, 0.035);
  }

  // Gentle temple bell
  private synthBell(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    const f = 440 * p;
    this.tone(ctx, dest, 'sine', f, t, 0.004, 2.5, 0.42);
    this.tone(ctx, dest, 'sine', f * 2.0, t, 0.003, 1.5, 0.18);
    this.tone(ctx, dest, 'sine', f * 2.41, t, 0.003, 1.1, 0.11);
    this.tone(ctx, dest, 'sine', f * 3.85, t, 0.002, 0.55, 0.055);
  }

  // Crisp hollow woodblock / mokugyo
  private synthWoodblock(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(860 * p, t);
    filter.Q.setValueAtTime(4.2, t);
    filter.connect(dest);

    this.tone(ctx, filter, 'triangle', 720 * p, t, 0.003, 0.14, 0.72, 420 * p);
    this.tone(ctx, dest, 'sine', 960 * p, t, 0.002, 0.09, 0.24, 600 * p);
  }

  // Modern clean two-note alert
  private synthDouble(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    this.tone(ctx, dest, 'sine', 523.25 * p, t, 0.006, 0.45, 0.34);
    this.tone(ctx, dest, 'sine', 783.99 * p, t + 0.13, 0.006, 0.65, 0.36);
    this.tone(ctx, dest, 'triangle', 1567.98 * p, t + 0.13, 0.004, 0.28, 0.05);
  }

  // Lush soft triad chord swell (F major 9 feel)
  private synthHorizon(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1100 * p, t);
    filter.frequency.exponentialRampToValueAtTime(520 * p, t + 2.2);
    filter.connect(dest);

    const freqs = [349.23, 440.0, 523.25, 659.25];
    freqs.forEach((f, idx) => {
      this.tone(ctx, filter, 'triangle', f * p, t + idx * 0.02, 0.28, 2.25, 0.14);
    });
  }

  // Subtle stealth minimal pulse
  private synthTick(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    this.tone(ctx, dest, 'sine', 380 * p, t, 0.004, 0.11, 0.28, 220 * p);
  }
}

export const audioEngine = new AudioEngine();
