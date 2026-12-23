import { type RepeatMode, type Settings, type Track, api } from './api';
import { AudioGraph, type AudioMetrics } from './eq';

type EventName = 'track' | 'time' | 'state' | 'queue' | 'error' | 'audio' | 'played' | 'loop';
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
  private clockToken = 0;
  private fadeRollback: (() => void) | null = null;
  private fadeTimer = 0;
  private fadeFailTimer = 0;
  private pauseTimer = 0;
  private fading = false;
  private vol = 0.85;
  private playedForId: string | null = null;
  private clockTrackId: string | null = null;
  private clockPos = 0;
  private seekAt = 0;
  private pendingSeekMs: number | null = null;
  private rebuilding = false;
  private graphHadSignal = false;
  private lastCtxTime = -1;
  private lastMediaTime = -1;
  private lastResumeAttemptAt = 0;
  private stallStartAt = 0;
  private silenceStartAt = 0;
  private silenceNudged = false;
  private resumedAfterPause = false;
  private forceNative = false;
  private wantsPlay = false;
  private eqEnabled = false;
  private eqGains = Array<number>(10).fill(0);
  private normalize = false;

  playing = false;
  shuffle = false;
  repeat: RepeatMode = 'off';
  crossfadeSecs = 2;

  constructor() {
    this.graph.setAutoResumeGuard(() => this.wantsPlay || this.playing);
    this.bindDecks();
    this.bindMediaSession();
    // Re-arm a suspended/interrupted AudioContext from a real user gesture as
    // early as possible, before a media key or delayed play request arrives.
    window.addEventListener('pointerdown', () => this.resumeAudio(), { passive: true });
    window.addEventListener('keydown', () => this.resumeAudio(), { passive: true });
    window.addEventListener('focus', () => {
      if (this.wantsPlay || this.playing) this.resumeAudio();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && (this.wantsPlay || this.playing)) this.resumeAudio();
    });
  }

  private bindDecks(): void {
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
        if (this.pendingSeekMs != null) {
          const seek = this.pendingSeekMs;
          this.pendingSeekMs = null;
          try {
            deck.currentTime = Math.min(seek / 1000, deck.duration || seek / 1000);
          } catch {
            // The media element may still reject a seek while loading.
          }
        }
        this.syncMediaPosition();
        this.emit('time');
        this.emit('state');
      });
      deck.addEventListener('timeupdate', () => {
        if (idx !== this.activeDeck) return;
        // `timeupdate` comes from the media element's own clock, so progress
        // keeps being checked even when the window is hidden and the rAF
        // clock is paused.
        if (this.playing) this.checkProgress();
      });
      deck.addEventListener('error', () => {
        if (idx !== this.activeDeck) return;
        this.emit('error');
      });
    });
  }

  get audio(): HTMLAudioElement {
    return this.decks[this.activeDeck];
  }

  get graphActive(): boolean {
    return this.graph.active;
  }

  /** Nudge Web Audio after sleep, device changes or returning to the window. */
  resumeAudio(): void {
    if (this.forceNative) this.setNativeVolumes();
    else this.graph.resume();
    // macOS can pause the media element while another app owns the audio
    // session. If the user asked us to play, try to re-arm it without making
    // them press play again. Explicit pauses clear `wantsPlay`.
    if (this.wantsPlay && this.audio.paused && !this.audio.ended) {
      this.startDeck(this.audio);
    }
  }

  on(event: 'audio', listener: (metrics: AudioMetrics) => void): () => void;
  on(event: 'played', listener: (track: Track) => void): () => void;
  on(event: 'loop', listener: () => void): () => void;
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

  /** Queue a track immediately after the current one without interrupting playback. */
  playNext(track: Track): 'started' | 'queued' | 'current' {
    if (!this.current || this.queue.length === 0) {
      this.setQueue([track], 0, true);
      return 'started';
    }
    const existingIdx = this.queue.findIndex((item) => item.id === track.id);
    if (existingIdx !== -1) {
      const existingOrderPos = this.order.indexOf(existingIdx);
      if (existingOrderPos === this.pos) {
        return 'current';
      }
      if (existingOrderPos !== -1) {
        const insertAt = existingOrderPos < this.pos ? this.pos : this.pos + 1;
        this.moveInQueue(existingOrderPos, insertAt);
        return 'queued';
      }
    }
    const queueIdx = this.queue.push(track) - 1;
    this.order.splice(this.pos + 1, 0, queueIdx);
    this.emit('queue');
    return 'queued';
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
    this.wantsPlay = true;
    this.resumedAfterPause = true;
    this.resetHealthWatch();
    window.clearTimeout(this.pauseTimer);
    this.pauseTimer = 0;
    this.ensureGraph();
    if (this.graph.active) {
      const otherIdx: 0 | 1 = this.activeDeck === 0 ? 1 : 0;
      this.graph.setDeckGain(otherIdx, 0, 0);
      if (this.graph.running) {
        // Avoid forcing gain down to 0 before ramping when resuming from a pause.
        this.graph.setDeckGain(this.activeDeck, 1, 0.09);
      } else {
        // When the AudioContext is still resuming/interrupted, scheduling a ramp
        // from 0 can strand deckGain at 0 in WebKit — jump straight to 1.
        this.graph.setDeckGain(this.activeDeck, 1, 0);
      }
    }
    this.startDeck(this.audio);
  }

  /**
   * Start an element with one retry. After another app owns the audio session
   * WebKit can reject the first play() or leave it waiting until the graph is
   * resumed; retrying after re-arming the graph recovers most of those cases.
   */
  private startDeck(deck: HTMLAudioElement, retry = true): void {
    void deck.play().catch((error) => {
      if (retry && this.audio === deck && this.current) {
        this.graph.resume();
        window.setTimeout(() => {
          if (this.audio !== deck || !deck.paused || !this.current) return;
          this.ensureGraph();
          if (this.audio !== deck) {
            this.startDeck(this.audio, false);
            return;
          }
          if (this.graph.active) this.graph.setDeckGain(this.activeDeck, 1, 0);
          this.startDeck(deck, false);
        }, 320);
        return;
      }
      if (this.audio === deck) {
        this.playing = false;
        this.wantsPlay = false;
        this.syncMediaPlayback('paused');
        this.emit('state');
        console.warn('Playback failed:', error);
      }
    });
  }

  pause(): void {
    this.wantsPlay = false;
    this.resetHealthWatch();
    window.clearTimeout(this.pauseTimer);
    this.pauseTimer = 0;
    if (this.graph.active && this.graph.running && !this.audio.paused) {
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
    if (this.graph.active) this.graph.setDeckGain(this.activeDeck, 1, 0);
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
    this.wantsPlay = false;
    this.audio.pause();
    this.audio.currentTime = 0;
    this.playing = false;
    this.syncMediaPlayback('paused');
    this.stopClock();
    this.emit('time');
    this.emit('state');
  }

  previous(): void {
    if (!this.current) return;
    if (this.audio.currentTime > 3) {
      this.audio.currentTime = 0;
      this.seekAt = performance.now();
      this.emit('time');
      return;
    }
    if (this.pos > 0) {
      this.pos -= 1;
      this.load(true);
      return;
    }
    this.audio.currentTime = 0;
    this.seekAt = performance.now();
    this.emit('time');
  }

  seek(ms: number): void {
    const seconds = Math.max(0, ms / 1000);
    if (Number.isFinite(this.audio.duration)) {
      this.audio.currentTime = Math.min(seconds, this.audio.duration);
    }
    this.seekAt = performance.now();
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
    this.eqEnabled = enabled;
    this.eqGains = gains.slice(0, 10);
    if (this.forceNative && (enabled || this.normalize)) this.tryEnableGraph();
    else this.graph.setEq(enabled, this.eqGains);
  }

  setNormalize(enabled: boolean): void {
    this.normalize = enabled;
    if (this.forceNative && (enabled || this.eqEnabled)) this.tryEnableGraph();
    else this.graph.setNormalize(enabled);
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

  private resetHealthWatch(): void {
    this.lastCtxTime = -1;
    this.lastMediaTime = -1;
    this.stallStartAt = 0;
    this.silenceStartAt = 0;
    this.silenceNudged = false;
  }

  private setNativeVolumes(): void {
    this.decks[0].volume = this.vol;
    this.decks[1].volume = this.vol;
  }

  private ensureGraph(): void {
    if (this.forceNative) {
      this.setNativeVolumes();
      return;
    }
    if (this.graph.ensure(this.decks)) {
      this.graphHadSignal = true;
      this.graph.setVolume(this.vol);
      this.graph.setEq(this.eqEnabled, this.eqGains);
      this.graph.setNormalize(this.normalize);
      this.decks[0].volume = 1;
      this.decks[1].volume = 1;
      return;
    }
    if (this.graphHadSignal && !this.rebuilding) {
      // The context was closed by WebKit. The old elements are still routed
      // into that dead context, so native volume cannot rescue them: replace
      // the whole output path.
      this.rebuildAudioOutput(true);
      return;
    }
    // Web Audio may have become unavailable after a device change: keep at
    // least native playback audible instead of leaving element volumes at 1.
    this.setNativeVolumes();
  }

  /**
   * Rebuild the media elements after an AudioContext died. This is the last
   * resort: MediaElementSource cannot be detached or recreated for the same
   * element, so a fresh pair of elements is required. Start in native mode;
   * enabling EQ/normalize later can re-arm Web Audio on the fresh elements.
   */
  private rebuildAudioOutput(nativeOnly: boolean): void {
    if (this.rebuilding) return;
    this.rebuilding = true;
    const track = this.current;
    const wasPlaying = this.wantsPlay || this.playing || (!!track && !this.audio.paused);
    const position = this.position;

    window.clearTimeout(this.pauseTimer);
    this.pauseTimer = 0;
    this.clockToken += 1;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.cancelFade();
    const oldDecks = this.decks;
    oldDecks.forEach((deck) => {
      deck.pause();
      deck.removeAttribute('src');
      deck.load();
    });

    this.graph.dispose();
    this.graph = new AudioGraph();
    this.graph.setAutoResumeGuard(() => this.wantsPlay || this.playing);
    this.graphHadSignal = false;
    this.resumedAfterPause = false;
    this.resetHealthWatch();
    this.forceNative = nativeOnly;
    this.wantsPlay = wasPlaying;
    this.decks = [new Audio(), new Audio()];
    this.bindDecks();
    this.applyLoop();
    this.setNativeVolumes();
    this.pendingSeekMs = track && position > 0 ? position : null;

    if (track) {
      this.audio.src = api.fileUrl(track.path);
      this.audio.load();
      this.syncMediaMetadata(track);
      this.emit('track');
      this.emit('time');
      if (wasPlaying) {
        this.ensureGraph();
        if (this.graph.active) this.graph.setDeckGain(this.activeDeck, 1, 0);
        this.startDeck(this.audio, false);
      }
    } else {
      this.playing = false;
      this.syncMediaPlayback('none');
      this.emit('state');
    }
    this.rebuilding = false;
  }

  /** Try to get the Web Audio path back after a native fallback. */
  private tryEnableGraph(): void {
    if (this.rebuilding || !this.current) return;
    this.rebuilding = true;
    this.forceNative = false;
    this.graph.dispose();
    this.graph = new AudioGraph();
    this.graph.setAutoResumeGuard(() => this.wantsPlay || this.playing);
    this.graphHadSignal = false;
    this.resetHealthWatch();
    this.ensureGraph();
    if (this.graphHadSignal) {
      this.graph.setDeckGain(this.activeDeck, 1, 0);
    } else {
      this.forceNative = true;
      this.setNativeVolumes();
    }
    this.rebuilding = false;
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
    window.clearTimeout(this.fadeTimer);
    window.clearTimeout(this.fadeFailTimer);
    this.fadeTimer = 0;
    this.fadeFailTimer = 0;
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
    this.wantsPlay = autoplay;
    window.clearTimeout(this.pauseTimer);
    this.pauseTimer = 0;
    this.cancelFade();
    this.playedForId = null;
    this.pendingSeekMs = null;

    const track = this.current;
    if (!track) {
      this.audio.removeAttribute('src');
      this.audio.load();
      this.syncMediaMetadata(null);
      this.syncMediaPlayback('none');
      this.emit('track');
      return;
    }

    const deckBefore = this.audio;
    this.ensureGraph();
    // ensureGraph may have replaced the elements because WebKit killed the
    // AudioContext; that path already loaded the track.
    if (this.audio !== deckBefore) {
      if (autoplay) this.play();
      return;
    }

    this.audio.src = api.fileUrl(track.path);
    this.audio.load();
    this.syncMediaMetadata(track);
    this.emit('track');
    this.emit('time');

    if (autoplay) {
      if (this.graph.active) this.graph.setDeckGain(this.activeDeck, 1, 0);
      this.startDeck(this.audio);
    }
  }

  private startCrossfade(): void {
    if (
      this.fading ||
      !this.graph.active ||
      !this.graph.running ||
      this.crossfadeSecs <= 0 ||
      this.repeat === 'one'
    ) {
      return;
    }

    const nextPos =
      this.pos + 1 < this.order.length ? this.pos + 1 : this.repeat === 'all' ? 0 : -1;
    if (nextPos === -1) return;

    const outIdx = this.activeDeck;
    const outPos = this.pos;
    const inIdx: 0 | 1 = outIdx === 0 ? 1 : 0;
    const outDeck = this.decks[outIdx];
    const inDeck = this.decks[inIdx];
    const fadeMs = this.crossfadeSecs * 1000;

    const rollback = () => {
      if (!this.fading) return;
      this.fading = false;
      window.clearTimeout(this.fadeTimer);
      window.clearTimeout(this.fadeFailTimer);
      this.fadeTimer = 0;
      this.fadeFailTimer = 0;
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
      // The outgoing track may have reached its end while the incoming deck
      // was failing. In that case its `ended` event was ignored (it was no
      // longer the active deck), so advance explicitly instead of going
      // silent.
      if (outDeck.ended) this.next(true);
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

    this.fadeFailTimer = window.setTimeout(() => {
      this.fadeFailTimer = 0;
      if (!this.fading) return;
      if (!this.graph.running) this.graph.resume();
      if (inDeck.paused || inDeck.error || inDeck.currentTime < 0.05) rollback();
    }, 1600);

    void inDeck
      .play()
      .then(() => {
        if (!this.fading) return;
        // Schedule the gain change on the audio timeline instead of driving it
        // with requestAnimationFrame. rAF is throttled/paused while the app is
        // in the background, which used to leave the old deck silent at 0 and
        // the new deck inaudible at 1 — i.e. playback appeared to stop at the
        // end of a track.
        this.graph.setDeckGain(inIdx, 1, this.crossfadeSecs);
        this.graph.setDeckGain(outIdx, 0, this.crossfadeSecs);
        this.fadeTimer = window.setTimeout(() => {
          this.fadeTimer = 0;
          window.clearTimeout(this.fadeFailTimer);
          this.fadeFailTimer = 0;
          if (!this.fading) return;
          this.fading = false;
          this.clearFadeRollback();
          outDeck.pause();
          outDeck.removeAttribute('src');
          outDeck.load();
          this.graph.setDeckGain(outIdx, 0, 0);
          this.graph.setDeckGain(inIdx, 1, 0);
        }, fadeMs + 80);
      })
      .catch(rollback);
  }

  private startClock(): void {
    if (this.frame) return;
    const token = ++this.clockToken;
    let lastTimeEmit = 0;
    let lastAudioEmit = 0;
    const tick = (now: number) => {
      if (token !== this.clockToken) return;
      if (now - lastTimeEmit >= 100) {
        lastTimeEmit = now;
        this.emit('time');
      }
      if (now - lastAudioEmit >= 32) {
        lastAudioEmit = now;
        this.emit('audio', this.graph.sample(this.playing));
      }

      if (this.checkAudioHealth()) {
        this.frame = 0;
        return;
      }

      this.checkProgress();

      if (token !== this.clockToken) return;
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  /**
   * Detects WKWebView AudioContext zombies after another app (e.g. YouTube)
   * takes the macOS audio session: closed/suspended/interrupted contexts,
   * frozen `ctx.currentTime`, or silently detached MediaElementSource nodes
   * outputting exact digital zeros. Returns true when output was rebuilt.
   */
  private checkAudioHealth(): boolean {
    if (
      !this.playing ||
      this.audio.paused ||
      this.audio.ended ||
      this.fading ||
      !this.graphHadSignal ||
      this.forceNative ||
      this.rebuilding ||
      this.vol <= 0
    ) {
      this.resetHealthWatch();
      return false;
    }

    if (!this.graph.active) {
      this.rebuildAudioOutput(true);
      return true;
    }

    const now = performance.now();
    const ctxTime = this.graph.currentTime;
    const mediaTime = this.audio.currentTime || 0;

    if (!this.graph.running) {
      if (now - this.lastResumeAttemptAt >= 250) {
        this.lastResumeAttemptAt = now;
        this.graph.resume();
      }
      if (!this.stallStartAt) this.stallStartAt = now;
      if (now - this.stallStartAt >= 900) {
        this.rebuildAudioOutput(true);
        return true;
      }
      return false;
    }

    if (this.lastCtxTime < 0) {
      this.lastCtxTime = ctxTime;
      this.lastMediaTime = mediaTime;
      return false;
    }

    const ctxAdvanced = ctxTime > this.lastCtxTime + 0.001;
    const mediaAdvanced = mediaTime > this.lastMediaTime + 0.05;

    if (!ctxAdvanced) {
      if (mediaAdvanced) {
        if (!this.stallStartAt) this.stallStartAt = now;
        if (now - this.stallStartAt >= 900) {
          this.rebuildAudioOutput(true);
          return true;
        }
      }
      return false;
    }

    this.stallStartAt = 0;
    this.lastCtxTime = ctxTime;

    if (!mediaAdvanced) return false;
    this.lastMediaTime = mediaTime;

    if (this.graph.isDigitalSilence()) {
      if (!this.silenceStartAt) this.silenceStartAt = now;
      const silentFor = now - this.silenceStartAt;
      if (!this.silenceNudged && silentFor >= 300) {
        this.silenceNudged = true;
        this.graph.setDeckGain(this.activeDeck, 1, 0);
        this.graph.setVolume(this.vol);
      }
      const limitMs = this.resumedAfterPause ? 1800 : 3200;
      if (silentFor >= limitMs) {
        this.rebuildAudioOutput(true);
        return true;
      }
    } else {
      this.silenceStartAt = 0;
      this.silenceNudged = false;
      this.resumedAfterPause = false;
    }

    return false;
  }

  private stopClock(): void {
    this.clockToken += 1;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.emit('time');
    this.emit('audio', this.graph.sample(false));
  }

  /**
   * Play counting and repeat-one detection, shared by the rAF clock and the
   * media element's own events.
   *
   * macOS pauses requestAnimationFrame as soon as the window is not visible
   * (minimised, fully covered, another Space). The listening-time timer keeps
   * running, so without this method the stats would accrue minutes while the
   * play counter silently missed every loop pass. Media `timeupdate` and the
   * 1 s UI timer fire from the element's own clock and call this too.
   */
  private checkProgress(): void {
    const track = this.current;
    const dur = this.audio.duration;
    const cur = this.audio.currentTime;
    if (track && track.id !== this.clockTrackId) {
      // A different track occupies the deck: rebase the loop detector.
      this.clockTrackId = track.id;
      this.clockPos = cur;
    } else if (
      track &&
      this.repeat === 'one' &&
      Number.isFinite(dur) &&
      dur > 2 &&
      cur < dur * 0.25 &&
      this.clockPos > dur * 0.75 &&
      this.clockPos - cur > Math.min(1, dur * 0.1) &&
      performance.now() - this.seekAt > 750
    ) {
      // Native element looping rewinds currentTime without firing `ended`,
      // so the play counter and listening session have to be rotated here.
      this.clockPos = cur;
      this.playedForId = null;
      this.emit('loop');
    } else {
      this.clockPos = cur;
    }
    if (track && Number.isFinite(dur) && dur > 0) {
      if (this.playedForId !== track.id && cur >= Math.min(12, dur * 0.35)) {
        this.playedForId = track.id;
        this.emit('played', track);
      }
      if (
        this.playing &&
        !this.fading &&
        this.graph.active &&
        this.graph.running &&
        this.crossfadeSecs > 0 &&
        this.repeat !== 'one' &&
        dur > this.crossfadeSecs * 2 + 2 &&
        dur - cur <= this.crossfadeSecs
      ) {
        this.startCrossfade();
      }
    }
  }

  /** Progress check for callers outside the rAF clock (timers keep running while the window is hidden). */
  tick(): void {
    if (this.playing) {
      if (this.checkAudioHealth()) return;
      this.checkProgress();
    }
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
