import { type RepeatMode, type Settings, type Track, api } from './api';
import { AudioGraph, type AudioMetrics } from './eq';

type EventName = 'track' | 'time' | 'state' | 'queue' | 'error' | 'audio' | 'played';
type Listener = (...args: never[]) => void;

/**
 * Dual-deck playback engine over Web Audio DSP (10-band EQ, equal-power
 * crossfade, soft pause/resume ramps, and live FFT spectrum metrics).
 */
export class Player {
  private decks: [HTMLAudioElement, HTMLAudioElement] = [new Audio(), new Audio()];
  private activeDeck: 0 | 1 = 0;
  private graph = new AudioGraph();

  private queue: Track[] = [];
  private order: number[] = [];
  private pos = -1;
  private listeners = new Map<EventName, Set<Listener>>();
  private frame = 0;
  private fadeFrame = 0;
  private fadeRollback: (() => void) | null = null;
  private pauseTimer = 0;
  private fading = false;
  private vol = 0.85;
  private playedForId: string | null = null;

  playing = false;
  shuffle = false;
  repeat: RepeatMode = 'off';
  crossfadeSecs = 2;

  constructor() {
    this.decks.forEach((deck, index) => {
      const idx = index as 0 | 1;
      deck.preload = 'metadata';
      deck.crossOrigin = 'anonymous';
      deck.addEventListener('play', () => {
        if (idx !== this.activeDeck) return;
        this.playing = true;
        this.syncMediaPlayback('playing');
        this.emit('state');
        this.startClock();
      });
      deck.addEventListener('pause', () => {
        if (idx !== this.activeDeck) return;
        this.playing = false;
        this.syncMediaPlayback('paused');
        this.emit('state');
        this.stopClock();
      });
      deck.addEventListener('ended', () => {
        if (idx !== this.activeDeck) return;
        this.next(true);
      });
      deck.addEventListener('loadedmetadata', () => {
        if (idx !== this.activeDeck) return;
        this.syncMediaPosition();
        this.emit('time');
        this.emit('state');
      });
      deck.addEventListener('error', () => {
        if (idx !== this.activeDeck) return;
        this.emit('error');
      });
    });
    this.bindMediaSession();
  }

  get audio(): HTMLAudioElement {
    return this.decks[this.activeDeck];
  }

  get graphActive(): boolean {
    return this.graph.active;
  }

  /** Nudge Web Audio after sleep, device changes or returning to the window. */
  resumeAudio(): void {
    this.graph.resume();
  }

  on(event: 'audio', listener: (metrics: AudioMetrics) => void): () => void;
  on(event: 'played', listener: (track: Track) => void): () => void;
  on(event: Exclude<EventName, 'audio' | 'played'>, listener: () => void): () => void;
  on(event: EventName, listener: Listener): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => set!.delete(listener);
  }

  private emit(event: EventName, ...args: unknown[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of set) (listener as (...a: unknown[]) => void)(...args);
  }

  get current(): Track | null {
    if (this.pos < 0 || this.pos >= this.order.length) return null;
    return this.queue[this.order[this.pos]] ?? null;
  }

  get currentIndex(): number {
    return this.pos;
  }

  get duration(): number {
    return Number.isFinite(this.audio.duration) ? this.audio.duration * 1000 : (this.current?.durationMs ?? 0);
  }

  get position(): number {
    return (this.audio.currentTime || 0) * 1000;
  }

  get upcoming(): Track[] {
    return this.order.slice(this.pos + 1).map((index) => this.queue[index]);
  }

  get length(): number {
    return this.order.length;
  }

  get orderedQueue(): Track[] {
    return this.order.map((index) => this.queue[index]);
  }

  /** Replace the queue and start at `startIndex` (index inside `tracks`). */
  setQueue(tracks: Track[], startIndex = 0, autoplay = true): void {
    this.queue = [...tracks];
    this.buildOrder(startIndex);
    this.emit('queue');
    this.load(autoplay);
  }

  /** Jump to a track that is already in the queue, keeping the queue intact. */
  jumpTo(trackId: string): void {
    const queueIndex = this.queue.findIndex((track) => track.id === trackId);
    if (queueIndex === -1) return;
    const orderIndex = this.order.indexOf(queueIndex);
    this.pos = orderIndex === -1 ? 0 : orderIndex;
    this.load(true);
  }

  playRow(tracks: Track[], trackId: string): void {
    const index = tracks.findIndex((track) => track.id === trackId);
    this.setQueue(tracks, index < 0 ? 0 : index, true);
  }

  /** Reorder a track inside the live playback order without interrupting audio. */
  moveInQueue(fromOrderIndex: number, toOrderIndex: number): void {
    if (
      fromOrderIndex < 0 ||
      toOrderIndex < 0 ||
      fromOrderIndex >= this.order.length ||
      toOrderIndex >= this.order.length ||
      fromOrderIndex === toOrderIndex
    ) {
      return;
    }
    const currentQueueIdx = this.order[this.pos];
    const [moved] = this.order.splice(fromOrderIndex, 1);
    this.order.splice(toOrderIndex, 0, moved);
    this.pos = this.order.indexOf(currentQueueIdx);
    this.emit('queue');
  }

  /** Drop a non-playing entry from the queue order. */
  removeFromQueue(orderIndex: number): void {
    if (orderIndex < 0 || orderIndex >= this.order.length || orderIndex === this.pos) return;
    this.order.splice(orderIndex, 1);
    if (orderIndex < this.pos) this.pos -= 1;
    this.emit('queue');
  }

  toggle(): void {
    if (!this.current) return;
    if (this.audio.paused || !this.playing) this.play();
    else this.pause();
  }

  play(): void {
    if (!this.current) return;
    window.clearTimeout(this.pauseTimer);
    this.pauseTimer = 0;
    this.ensureGraph();
    if (this.graph.active) {
      const otherIdx: 0 | 1 = this.activeDeck === 0 ? 1 : 0;
      this.graph.setDeckGain(otherIdx, 0, 0);
      this.graph.setDeckGain(this.activeDeck, 0, 0);
      this.graph.setDeckGain(this.activeDeck, 1, 0.09);
    }
    void this.audio.play().catch(() => {
      this.playing = false;
      this.syncMediaPlayback('paused');
      this.emit('state');
    });
  }

  pause(): void {
    window.clearTimeout(this.pauseTimer);
    this.pauseTimer = 0;
    if (this.graph.active && !this.audio.paused) {
      this.playing = false;
      this.syncMediaPlayback('paused');
      this.emit('state');
      this.stopClock();
      this.graph.setDeckGain(this.activeDeck, 0, 0.11);
      const deck = this.audio;
      const deckIdx = this.activeDeck;
      this.pauseTimer = window.setTimeout(() => {
        this.pauseTimer = 0;
        deck.pause();
        this.graph.setDeckGain(deckIdx, 1, 0);
      }, 115);
      return;
    }
    this.audio.pause();
  }

  next(automatic = false): void {
    if (!this.current) return;

    if (automatic && this.repeat === 'one') {
      this.cancelFade();
      this.audio.currentTime = 0;
      this.playedForId = null;
      this.play();
      return;
    }

    if (this.pos + 1 < this.order.length) {
      this.pos += 1;
      this.load(true);
      return;
    }

    if (this.repeat === 'all') {
      this.pos = 0;
      this.load(true);
      return;
    }

    if (!automatic) {
      this.pos = 0;
      this.load(true);
      return;
    }

    this.cancelFade();
    this.audio.pause();
    this.audio.currentTime = 0;
    this.emit('time');
  }

  previous(): void {
    if (!this.current) return;
    if (this.audio.currentTime > 3) {
      this.audio.currentTime = 0;
      this.emit('time');
      return;
    }
    if (this.pos > 0) {
      this.pos -= 1;
      this.load(true);
      return;
    }
    this.audio.currentTime = 0;
    this.emit('time');
  }

  seek(ms: number): void {
    const seconds = Math.max(0, ms / 1000);
    if (Number.isFinite(this.audio.duration)) {
      this.audio.currentTime = Math.min(seconds, this.audio.duration);
    }
    this.syncMediaPosition();
    this.emit('time');
  }

  setVolume(value: number): void {
    this.vol = Math.min(1, Math.max(0, value));
    if (this.graph.active) {
      this.graph.setVolume(this.vol);
      this.decks[0].volume = 1;
      this.decks[1].volume = 1;
    } else {
      this.decks[0].volume = this.vol;
      this.decks[1].volume = this.vol;
    }
  }

  get volume(): number {
    return this.vol;
  }

  setCrossfade(secs: number): void {
    this.crossfadeSecs = Math.min(12, Math.max(0, Math.round(secs)));
  }

  setEq(enabled: boolean, gains: number[]): void {
    this.graph.setEq(enabled, gains);
  }

  setNormalize(enabled: boolean): void {
    this.graph.setNormalize(enabled);
  }

  setShuffle(enabled: boolean): void {
    const currentId = this.current?.id;
    this.shuffle = enabled;
    const currentQueueIndex = currentId ? this.queue.findIndex((t) => t.id === currentId) : 0;
    this.buildOrder(Math.max(0, currentQueueIndex));
    this.emit('queue');
    this.emit('state');
  }

  setRepeat(mode: RepeatMode): void {
    this.repeat = mode;
    this.applyLoop();
    this.emit('state');
  }

  /** Native element looping is the only reliable way to repeat one track on WebKit. */
  private applyLoop(): void {
    const looping = this.repeat === 'one';
    for (const deck of this.decks) deck.loop = looping;
  }

  cycleRepeat(): RepeatMode {
    const order: RepeatMode[] = ['off', 'all', 'one'];
    const next = order[(order.indexOf(this.repeat) + 1) % order.length];
    this.setRepeat(next);
    return next;
  }

  applySettings(settings: Settings): void {
    this.setVolume(settings.volume);
    this.shuffle = settings.shuffle;
    this.repeat = settings.repeat;
    this.applyLoop();
    this.setCrossfade(settings.crossfadeSecs);
    this.setEq(settings.eqEnabled, settings.eqGains);
    this.setNormalize(settings.normalize);
  }

  /** Replace metadata for edited tracks in the live queue without interrupting audio. */
  updateTrackMeta(updated: Track[]): void {
    if (this.queue.length === 0 || updated.length === 0) return;
    const byId = new Map(updated.map((t) => [t.id, t]));
    let currentTouched = false;
    const curId = this.current?.id;
    this.queue = this.queue.map((item) => {
      const next = byId.get(item.id);
      if (next) {
        if (next.id === curId) currentTouched = true;
        return next;
      }
      return item;
    });
    this.emit('queue');
    if (currentTouched && this.current) {
      this.syncMediaMetadata(this.current);
      this.emit('track');
    }
  }

  /** Refresh the queue after a rescan without interrupting playback. */
  reconcile(tracks: Track[]): void {
    if (this.queue.length === 0) return;

    const byId = new Map(tracks.map((track) => [track.id, track]));
    const currentId = this.current?.id;

    this.queue = this.queue
      .filter((track) => byId.has(track.id))
      .map((track) => byId.get(track.id) ?? track);

    if (!currentId) return;

    const index = this.queue.findIndex((track) => track.id === currentId);
    if (index === -1) {
      this.cancelFade();
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.order = [];
      this.pos = -1;
      this.emit('track');
      this.emit('queue');
      return;
    }

    this.buildOrder(index);
    this.emit('queue');
  }

  private ensureGraph(): void {
    if (this.graph.ensure(this.decks)) {
      this.graph.setVolume(this.vol);
      this.decks[0].volume = 1;
      this.decks[1].volume = 1;
    } else {
      // Web Audio may have become unavailable after a device change: keep at
      // least native playback audible instead of leaving element volumes at 1.
      this.decks[0].volume = this.vol;
      this.decks[1].volume = this.vol;
    }
  }

  private buildOrder(startIndex: number): void {
    const indices = this.queue.map((_, index) => index);
    if (!this.shuffle) {
      this.order = indices;
      this.pos = Math.min(Math.max(0, startIndex), Math.max(0, indices.length - 1));
      return;
    }
    const rest = indices.filter((index) => index !== startIndex);
    for (let i = rest.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    this.order = [startIndex, ...rest];
    this.pos = 0;
  }

  private clearFadeRollback(): void {
    if (!this.fadeRollback) return;
    this.decks.forEach((deck) => deck.removeEventListener('error', this.fadeRollback!));
    this.fadeRollback = null;
  }

  private cancelFade(): void {
    this.clearFadeRollback();
    if (this.fadeFrame) {
      cancelAnimationFrame(this.fadeFrame);
      this.fadeFrame = 0;
    }
    this.fading = false;
    const otherIdx: 0 | 1 = this.activeDeck === 0 ? 1 : 0;
    const other = this.decks[otherIdx];
    other.pause();
    other.removeAttribute('src');
    other.load();
    if (this.graph.active) {
      this.graph.setDeckGain(otherIdx, 0, 0);
      this.graph.setDeckGain(this.activeDeck, 1, 0);
    }
  }

  private load(autoplay: boolean): void {
    window.clearTimeout(this.pauseTimer);
    this.pauseTimer = 0;
    this.cancelFade();
    this.playedForId = null;

    const track = this.current;
    if (!track) {
      this.audio.removeAttribute('src');
      this.audio.load();
      this.syncMediaMetadata(null);
      this.syncMediaPlayback('none');
      this.emit('track');
      return;
    }

    this.audio.src = api.fileUrl(track.path);
    this.audio.load();
    this.syncMediaMetadata(track);
    this.emit('track');
    this.emit('time');

    if (autoplay) {
      this.ensureGraph();
      if (this.graph.active) this.graph.setDeckGain(this.activeDeck, 1, 0);
      void this.audio.play().catch(() => {
        this.playing = false;
        this.syncMediaPlayback('paused');
        this.emit('state');
      });
    }
  }

  private startCrossfade(): void {
    if (this.fading || !this.graph.active || this.crossfadeSecs <= 0 || this.repeat === 'one') return;

    const nextPos =
      this.pos + 1 < this.order.length ? this.pos + 1 : this.repeat === 'all' ? 0 : -1;
    if (nextPos === -1) return;

    const outIdx = this.activeDeck;
    const outPos = this.pos;
    const inIdx: 0 | 1 = outIdx === 0 ? 1 : 0;
    const outDeck = this.decks[outIdx];
    const inDeck = this.decks[inIdx];

    const rollback = () => {
      if (!this.fading) return;
      this.fading = false;
      if (this.fadeFrame) {
        cancelAnimationFrame(this.fadeFrame);
        this.fadeFrame = 0;
      }
      this.clearFadeRollback();
      // activeDeck was switched before play() resolved: put it back on the
      // deck that is still actually producing sound.
      this.pos = outPos;
      this.activeDeck = outIdx;
      this.graph.setDeckGain(inIdx, 0, 0);
      this.graph.setDeckGain(outIdx, 1, 0);
      inDeck.pause();
      inDeck.removeAttribute('src');
      inDeck.load();
      this.syncMediaMetadata(this.current);
      this.emit('track');
      this.emit('time');
    };
    inDeck.addEventListener('error', rollback);
    this.fadeRollback = rollback;

    this.fading = true;
    this.pos = nextPos;
    this.activeDeck = inIdx;
    this.playedForId = null;

    const nextTrack = this.current;
    if (!nextTrack) {
      this.fading = false;
      this.clearFadeRollback();
      return;
    }

    inDeck.src = api.fileUrl(nextTrack.path);
    inDeck.load();
    this.graph.setDeckGain(inIdx, 0, 0);
    this.syncMediaMetadata(nextTrack);
    this.emit('track');
    this.emit('time');

    const fadeMs = this.crossfadeSecs * 1000;
    void inDeck
      .play()
      .then(() => {
        const start = performance.now();
        const step = () => {
          if (!this.fading) return;
          const p = Math.min(1, (performance.now() - start) / fadeMs);
          this.graph.setDeckGain(inIdx, Math.sin((p * Math.PI) / 2), 0);
          this.graph.setDeckGain(outIdx, Math.cos((p * Math.PI) / 2), 0);
          if (p < 1) {
            this.fadeFrame = requestAnimationFrame(step);
          } else {
            this.fadeFrame = 0;
            this.fading = false;
            this.clearFadeRollback();
            outDeck.pause();
            outDeck.removeAttribute('src');
            outDeck.load();
            this.graph.setDeckGain(outIdx, 0, 0);
            this.graph.setDeckGain(inIdx, 1, 0);
          }
        };
        this.fadeFrame = requestAnimationFrame(step);
      })
      .catch(rollback);
  }

  private startClock(): void {
    if (this.frame) return;
    let lastTimeEmit = 0;
    let lastAudioEmit = 0;
    const tick = (now: number) => {
      if (now - lastTimeEmit >= 100) {
        lastTimeEmit = now;
        this.emit('time');
      }
      if (now - lastAudioEmit >= 32) {
        lastAudioEmit = now;
        this.emit('audio', this.graph.sample(this.playing));
      }

      const track = this.current;
      const dur = this.audio.duration;
      const cur = this.audio.currentTime;
      if (track && Number.isFinite(dur) && dur > 0) {
        if (this.playedForId !== track.id && cur >= Math.min(12, dur * 0.35)) {
          this.playedForId = track.id;
          this.emit('played', track);
        }
        if (
          this.playing &&
          !this.fading &&
          this.graph.active &&
          this.crossfadeSecs > 0 &&
          this.repeat !== 'one' &&
          dur > this.crossfadeSecs * 2 + 2 &&
          dur - cur <= this.crossfadeSecs
        ) {
          this.startCrossfade();
        }
      }

      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  private stopClock(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.emit('time');
    this.emit('audio', this.graph.sample(false));
  }

  private bindMediaSession(): void {
    const session = navigator.mediaSession;
    if (!session) return;
    const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => this.play()],
      ['pause', () => this.pause()],
      ['previoustrack', () => this.previous()],
      ['nexttrack', () => this.next(false)],
      ['seekbackward', (details) => this.seek(this.position - (details.seekOffset ?? 5) * 1000)],
      ['seekforward', (details) => this.seek(this.position + (details.seekOffset ?? 5) * 1000)],
      ['seekto', (details) => details.seekTime != null && this.seek(details.seekTime * 1000)],
    ];
    for (const [action, handler] of handlers) {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // Ignore actions unsupported by the current webview.
      }
    }
  }

  private syncMediaMetadata(track: Track | null): void {
    const session = navigator.mediaSession;
    if (!session || typeof MediaMetadata === 'undefined') return;
    if (!track) {
      session.metadata = null;
      return;
    }
    session.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album,
      artwork: track.cover ? [{ src: api.fileUrl(track.cover), sizes: '512x512', type: 'image/jpeg' }] : [],
    });
  }

  private syncMediaPlayback(state: MediaSessionPlaybackState): void {
    if (navigator.mediaSession) {
      navigator.mediaSession.playbackState = state;
    }
  }

  private syncMediaPosition(): void {
    const session = navigator.mediaSession;
    if (!session?.setPositionState) return;
    const duration = this.audio.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    try {
      session.setPositionState({
        duration,
        playbackRate: 1,
        position: Math.min(duration, Math.max(0, this.audio.currentTime || 0)),
      });
    } catch {
      // Ignore transient range mismatches while loading.
    }
  }
}
