/**
 * Web Audio DSP pipeline: dual-deck summing, 10-band graphic equaliser, gentle
 * anti-clipping limiter, and real-time spectrum/bass metrics.
 */

export const EQ_BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
export const EQ_LABELS = ['32', '64', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'] as const;

export interface EqPreset {
  id: string;
  label: string;
  gains: number[];
}

export const EQ_PRESETS: EqPreset[] = [
  { id: 'flat', label: 'Ровный', gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { id: 'bass', label: 'Бас', gains: [5.5, 4.5, 3.5, 1.5, 0, 0, 0.5, 1, 1.5, 1.5] },
  { id: 'club', label: 'Клуб', gains: [4, 3.5, 2, 0.5, -1, 0, 2, 3, 3.5, 2.5] },
  { id: 'electronic', label: 'Электроника', gains: [4.5, 3.5, 1, -1.5, -2, 0.5, 2, 3.5, 4, 3] },
  { id: 'vocal', label: 'Вокал', gains: [-2, -1.5, 0, 1.5, 3.5, 4, 3, 1.5, 0, -1] },
  { id: 'acoustic', label: 'Акустика', gains: [2.5, 2, 1, 0.5, 1.5, 1.5, 2.5, 3, 2.5, 1.5] },
  { id: 'night', label: 'Ночной', gains: [2, 2.5, 1.5, 0, -1, 0, 1.5, 2, 1, 0] },
];

export interface AudioMetrics {
  bass: number;
  energy: number;
  kick: number;
  bars: number[];
  eq4: [number, number, number, number];
  wave: number[];
}

const BAR_COUNT = 24;
const WAVE_COUNT = 64;
const ZERO_METRICS: AudioMetrics = {
  bass: 0,
  energy: 0,
  kick: 0,
  bars: Array<number>(BAR_COUNT).fill(0),
  eq4: [0, 0, 0, 0],
  wave: Array<number>(WAVE_COUNT).fill(0),
};

export class AudioGraph {
  private ctx: AudioContext | null = null;
  private decks: [HTMLAudioElement, HTMLAudioElement] | null = null;
  private deckGains: [GainNode, GainNode] | null = null;
  private sumGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private filters: BiquadFilterNode[] = [];
  private analyser: AnalyserNode | null = null;
  private masterGain: GainNode | null = null;
  private bins: Uint8Array<ArrayBuffer> | null = null;
  private timeBuf: Uint8Array<ArrayBuffer> | null = null;
  private shouldAutoResume: () => boolean = () => true;
  private failed = false;

  private eqEnabled = false;
  private normalize = false;
  private gains: number[] = Array<number>(10).fill(0);
  private volume = 0.85;
  private smoothBass = 0;
  private smoothEnergy = 0;
  private bassAvg = 0;
  private kick = 0;
  private readonly eq4Buf: [number, number, number, number] = [0, 0, 0, 0];
  private readonly emptyBars = Array<number>(BAR_COUNT).fill(0);
  private readonly emptyWave = Array<number>(WAVE_COUNT).fill(0);
  private readonly metricsOut: AudioMetrics = {
    bass: 0,
    energy: 0,
    kick: 0,
    bars: this.emptyBars,
    eq4: [0, 0, 0, 0],
    wave: this.emptyWave,
  };

  get active(): boolean {
    return this.ctx !== null && !this.failed && this.ctx.state !== 'closed';
  }

  /** True only while Web Audio is actually processing samples. */
  get running(): boolean {
    return this.ctx?.state === 'running';
  }

  get currentTime(): number {
    return this.ctx?.currentTime ?? -1;
  }

  setAutoResumeGuard(fn: () => boolean): void {
    this.shouldAutoResume = fn;
  }

  /** True when the pre-master analyser outputs exact digital silence (all 128). */
  isDigitalSilence(): boolean {
    if (!this.analyser || !this.timeBuf) return false;
    this.analyser.getByteTimeDomainData(this.timeBuf);
    const buf = this.timeBuf;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] !== 128) return false;
    }
    return true;
  }

  /** Called when the window regains focus or media playback restarts. */
  resume(): void {
    if (this.ctx) this.resumeContext(this.ctx);
  }

  /** Release a dead context before the player replaces its media elements. */
  dispose(): void {
    const ctx = this.ctx;
    this.ctx = null;
    this.deckGains = null;
    this.sumGain = null;
    this.limiter = null;
    this.filters = [];
    this.analyser = null;
    this.masterGain = null;
    this.bins = null;
    this.timeBuf = null;
    this.decks = null;
    if (ctx) {
      try {
        void ctx.close().catch(() => {});
      } catch {
        // The context may already be closed by WebKit.
      }
    }
  }

  /** macOS/WKWebView reports `interrupted` after a device change or sleep. */
  private resumeContext(ctx: AudioContext): void {
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      void ctx.resume().catch(() => {});
    }
  }

  /** Fall back to plain element volume if the graph can no longer work. */
  private disable(): void {
    this.failed = true;
    this.ctx = null;
    this.deckGains = null;
    this.sumGain = null;
    this.limiter = null;
    this.filters = [];
    this.analyser = null;
    this.masterGain = null;
    this.bins = null;
    this.timeBuf = null;
    this.decks?.forEach((deck) => {
      deck.volume = this.volume;
    });
  }

  /** Lazily wires both <audio> decks through Web Audio on user playback. */
  ensure(decks: [HTMLAudioElement, HTMLAudioElement]): boolean {
    if (this.failed) return false;
    if (this.ctx) {
      if (this.ctx.state === 'closed') {
        this.disable();
        return false;
      }
      this.resumeContext(this.ctx);
      return true;
    }

    const Ctor =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) {
      this.failed = true;
      return false;
    }

    try {
      const ctx = new Ctor();
      const gainA = ctx.createGain();
      const gainB = ctx.createGain();
      const sum = ctx.createGain();
      const limiter = ctx.createDynamicsCompressor();
      const analyser = ctx.createAnalyser();
      const master = ctx.createGain();

      limiter.threshold.value = -3;
      limiter.knee.value = 12;
      limiter.ratio.value = 4;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.15;

      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.42;
      master.gain.value = this.volume;

      const srcA = ctx.createMediaElementSource(decks[0]);
      const srcB = ctx.createMediaElementSource(decks[1]);
      srcA.connect(gainA);
      srcB.connect(gainB);
      gainA.connect(sum);
      gainB.connect(sum);

      const filters: BiquadFilterNode[] = EQ_BANDS.map((freq, index) => {
        const filter = ctx.createBiquadFilter();
        filter.frequency.value = freq;
        if (index === 0) filter.type = 'lowshelf';
        else if (index === EQ_BANDS.length - 1) filter.type = 'highshelf';
        else {
          filter.type = 'peaking';
          filter.Q.value = 1.4;
        }
        filter.gain.value = this.eqEnabled ? (this.gains[index] ?? 0) : 0;
        return filter;
      });

      let cursor: AudioNode = sum;
      for (const filter of filters) {
        cursor.connect(filter);
        cursor = filter;
      }
      cursor.connect(limiter);
      limiter.connect(analyser);
      analyser.connect(master);
      master.connect(ctx.destination);

      ctx.onstatechange = () => {
        if (ctx.state === 'closed') {
          this.disable();
          return;
        }
        // Do not poke resume() while paused: fighting another app (e.g. YouTube)
        // for the macOS audio session can leave WKWebView permanently silent.
        if (this.shouldAutoResume()) this.resumeContext(ctx);
      };

      this.ctx = ctx;
      this.decks = decks;
      this.deckGains = [gainA, gainB];
      this.sumGain = sum;
      this.limiter = limiter;
      this.filters = filters;
      this.analyser = analyser;
      this.masterGain = master;
      this.bins = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      this.timeBuf = new Uint8Array(new ArrayBuffer(analyser.fftSize));
      this.applyNormalize(0);

      this.resumeContext(ctx);
      return true;
    } catch (error) {
      console.warn('Web Audio graph unavailable, falling back to native audio:', error);
      this.disable();
      return false;
    }
  }

  setDeckGain(index: 0 | 1, value: number, rampSecs = 0): void {
    const node = this.deckGains?.[index];
    const ctx = this.ctx;
    if (!node || !ctx) return;
    const clamped = Math.min(1, Math.max(0, value));
    const now = ctx.currentTime;
    node.gain.cancelScheduledValues(now);
    node.gain.setValueAtTime(node.gain.value, now);
    if (rampSecs > 0) {
      node.gain.linearRampToValueAtTime(clamped, now + rampSecs);
    } else {
      node.gain.setValueAtTime(clamped, now);
    }
  }

  setVolume(value: number): void {
    this.volume = Math.min(1, Math.max(0, value));
    const node = this.masterGain;
    const ctx = this.ctx;
    if (!node || !ctx) return;
    const now = ctx.currentTime;
    node.gain.setTargetAtTime(this.volume, now, 0.015);
  }

  setEq(enabled: boolean, gains: number[]): void {
    this.eqEnabled = enabled;
    this.gains = gains.slice(0, 10);
    const ctx = this.ctx;
    if (!ctx || this.filters.length === 0) return;
    const now = ctx.currentTime;
    this.filters.forEach((filter, index) => {
      const target = enabled ? (this.gains[index] ?? 0) : 0;
      filter.gain.setTargetAtTime(target, now, 0.02);
    });
  }

  setNormalize(enabled: boolean): void {
    this.normalize = enabled;
    this.applyNormalize(0.04);
  }

  private applyNormalize(tau: number): void {
    const ctx = this.ctx;
    const sum = this.sumGain;
    const lim = this.limiter;
    if (!ctx || !sum || !lim) return;
    const now = ctx.currentTime;
    if (this.normalize) {
      sum.gain.setTargetAtTime(1.42, now, tau || 0.01);
      lim.threshold.setTargetAtTime(-18, now, tau || 0.01);
      lim.knee.setTargetAtTime(18, now, tau || 0.01);
      lim.ratio.setTargetAtTime(5, now, tau || 0.01);
      lim.attack.setTargetAtTime(0.008, now, tau || 0.01);
      lim.release.setTargetAtTime(0.25, now, tau || 0.01);
    } else {
      sum.gain.setTargetAtTime(1.0, now, tau || 0.01);
      lim.threshold.setTargetAtTime(-3, now, tau || 0.01);
      lim.knee.setTargetAtTime(12, now, tau || 0.01);
      lim.ratio.setTargetAtTime(4, now, tau || 0.01);
      lim.attack.setTargetAtTime(0.003, now, tau || 0.01);
      lim.release.setTargetAtTime(0.15, now, tau || 0.01);
    }
  }

  sample(isPlaying: boolean): AudioMetrics {
    if (!isPlaying || !this.analyser || !this.bins) {
      this.smoothBass *= 0.84;
      this.smoothEnergy *= 0.84;
      this.bassAvg *= 0.9;
      this.kick *= 0.78;
      if (this.smoothBass < 0.01 && this.kick < 0.01) return ZERO_METRICS;
      this.metricsOut.bass = this.smoothBass;
      this.metricsOut.energy = this.smoothEnergy;
      this.metricsOut.kick = this.kick;
      this.eq4Buf.fill(0);
      this.metricsOut.eq4 = this.eq4Buf;
      return this.metricsOut;
    }

    this.analyser.getByteFrequencyData(this.bins);
    const bins = this.bins;
    const count = bins.length;

    // Bass (~0..500 Hz) with punchy scaling.
    const bassRaw = Math.min(1, (bins[0] * 1.25 + bins[1] * 1.1 + bins[2] * 0.75) / (255 * 2.1));
    // Musical band energy (~0..9.6 kHz, skipping silent ultrasonic upper bins).
    const musicBins = Math.min(count, 56);
    let total = 0;
    for (let i = 0; i < musicBins; i += 1) total += bins[i];
    const energyRaw = Math.min(1, (total / (musicBins * 255)) * 1.65);

    this.smoothBass =
      bassRaw > this.smoothBass
        ? this.smoothBass * 0.25 + bassRaw * 0.75
        : this.smoothBass * 0.82 + bassRaw * 0.18;
    this.smoothEnergy =
      energyRaw > this.smoothEnergy
        ? this.smoothEnergy * 0.35 + energyRaw * 0.65
        : this.smoothEnergy * 0.88 + energyRaw * 0.12;

    // Onset / kick transient relative to moving bass baseline.
    this.bassAvg = this.bassAvg * 0.93 + bassRaw * 0.07;
    const onset = Math.max(0, bassRaw - this.bassAvg - 0.045) * 3.4;
    this.kick = onset > this.kick ? Math.min(1, onset) : this.kick * 0.8;

    // 4 compact EQ bands across bins 1..88 for mini list level indicators.
    const maxBin = Math.min(count - 1, 88);
    const bounds = [1, Math.floor(maxBin * 0.14), Math.floor(maxBin * 0.36), Math.floor(maxBin * 0.64), maxBin];
    for (let b = 0; b < 4; b += 1) {
      let acc = 0;
      const from = bounds[b];
      const to = Math.max(from + 1, bounds[b + 1]);
      for (let i = from; i < to; i += 1) acc += bins[i] ?? 0;
      this.eq4Buf[b] = acc / ((to - from) * 255);
    }

    this.metricsOut.bass = this.smoothBass;
    this.metricsOut.energy = this.smoothEnergy;
    this.metricsOut.kick = this.kick;
    this.metricsOut.eq4 = this.eq4Buf;
    return this.metricsOut;
  }
}
