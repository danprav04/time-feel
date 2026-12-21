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

  public async unlock(): Promise<boolean> {
    try {
      const ctx = this.ensureContext();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      return ctx.state === 'running';
    } catch {
      return false;
    }
  }

  public isRunning(): boolean {
    return this.ctx !== null && this.ctx.state === 'running';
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

  public async play(options: PlayOptions): Promise<boolean> {
    this.clearPendingRepeats();

    const vol = Math.max(0, Math.min(1, options.volume));
    if (vol <= 0.001) return true;

    let ctx: AudioContext;
    try {
      ctx = this.ensureContext();
      if (ctx.state === 'suspended') {
        await Promise.race([
          ctx.resume(),
          new Promise<void>((_, reject) => window.setTimeout(() => reject(new Error('timeout')), 350)),
        ]);
      }
      if (ctx.state !== 'running') {
        return false;
      }
    } catch {
      return false;
    }

    const spacingMs = options.soundId === 'woodblock' || options.soundId === 'tick' ? 320 : 680;
    const total = options.repeatCount;

    for (let i = 0; i < total; i += 1) {
      const gainScale = Math.pow(0.78, i);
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
    return true;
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
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.setValueAtTime(-10, now);
    compressor.knee.setValueAtTime(12, now);
    compressor.ratio.setValueAtTime(6, now);
    compressor.attack.setValueAtTime(0.003, now);
    compressor.release.setValueAtTime(0.18, now);
    compressor.connect(ctx.destination);

    const master = ctx.createGain();
    master.gain.setValueAtTime(Math.min(1.4, volume * 1.25), now);
    master.connect(compressor);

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

  // Warm Tibetan singing bowl with clear speaker presence & shimmering beat frequency
  private synthBowl(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    const base = 330 * p;
    this.tone(ctx, dest, 'sine', base, t, 0.018, 3.2, 0.52);
    this.tone(ctx, dest, 'sine', base + 2.1, t, 0.028, 3.0, 0.30);
    this.tone(ctx, dest, 'sine', base * 2.0, t, 0.01, 2.1, 0.24);
    this.tone(ctx, dest, 'sine', base * 2.756, t, 0.008, 1.6, 0.16);
    this.tone(ctx, dest, 'sine', base * 5.404, t, 0.005, 0.75, 0.055);
  }

  // Crystalline glass fifth (E5 + B5)
  private synthChime(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    const e5 = 659.25 * p;
    const b5 = 987.77 * p;
    this.tone(ctx, dest, 'sine', e5, t, 0.006, 1.9, 0.52);
    this.tone(ctx, dest, 'sine', e5 * 2, t, 0.004, 0.9, 0.14);
    this.tone(ctx, dest, 'sine', b5, t + 0.075, 0.006, 1.7, 0.36);
    this.tone(ctx, dest, 'triangle', b5 * 2, t + 0.075, 0.004, 0.65, 0.06);
  }

  // Gentle temple bell
  private synthBell(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    const f = 523.25 * p;
    this.tone(ctx, dest, 'sine', f, t, 0.004, 2.5, 0.58);
    this.tone(ctx, dest, 'sine', f * 2.0, t, 0.003, 1.5, 0.26);
    this.tone(ctx, dest, 'sine', f * 2.41, t, 0.003, 1.1, 0.16);
    this.tone(ctx, dest, 'sine', f * 3.85, t, 0.002, 0.55, 0.075);
  }

  // Crisp hollow woodblock / mokugyo
  private synthWoodblock(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(900 * p, t);
    filter.Q.setValueAtTime(3.6, t);
    filter.connect(dest);

    this.tone(ctx, filter, 'triangle', 760 * p, t, 0.003, 0.16, 0.9, 440 * p);
    this.tone(ctx, dest, 'sine', 980 * p, t, 0.002, 0.10, 0.36, 600 * p);
  }

  // Modern clean two-note alert
  private synthDouble(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    this.tone(ctx, dest, 'sine', 587.33 * p, t, 0.005, 0.45, 0.48);
    this.tone(ctx, dest, 'sine', 880.0 * p, t + 0.13, 0.005, 0.68, 0.52);
    this.tone(ctx, dest, 'triangle', 1760.0 * p, t + 0.13, 0.003, 0.28, 0.08);
  }

  // Lush soft triad chord swell (F major 9 feel)
  private synthHorizon(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1400 * p, t);
    filter.frequency.exponentialRampToValueAtTime(620 * p, t + 2.2);
    filter.connect(dest);

    const freqs = [349.23, 440.0, 523.25, 659.25];
    freqs.forEach((f, idx) => {
      this.tone(ctx, filter, 'triangle', f * p, t + idx * 0.02, 0.16, 2.25, 0.24);
    });
  }

  // Subtle stealth minimal pulse
  private synthTick(ctx: AudioContext, dest: AudioNode, t: number, p: number): void {
    this.tone(ctx, dest, 'sine', 440 * p, t, 0.003, 0.12, 0.42, 260 * p);
  }
}

export const audioEngine = new AudioEngine();
