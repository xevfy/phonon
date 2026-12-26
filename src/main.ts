// Must stay first: it rewrites legacy `resonance.*` keys before other modules
// evaluate their localStorage-backed constants.
import './storage';
import phononLogo from './assets/phonon-logo.png';

import '@fontsource-variable/roboto';
import 'material-symbols/rounded.css';
import './styles.css';

import '@material/web/button/filled-button.js';
import '@material/web/button/filled-tonal-button.js';
import '@material/web/button/outlined-button.js';
import '@material/web/button/text-button.js';
import '@material/web/chips/assist-chip.js';
import '@material/web/chips/filter-chip.js';
import '@material/web/icon/icon.js';
import '@material/web/dialog/dialog.js';
import '@material/web/textfield/outlined-text-field.js';
import '@material/web/slider/slider.js';

import { getCurrentWebview } from '@tauri-apps/api/webview';

import { currentAmbientAccent, currentAmbientColor, onAmbientChange, setAmbient } from './ambient';
import {
  type CompanionCommand,
  type CompanionStatus,
  type DepProgress,
  type DownloaderStatus,
  type DuplicateMode,
  type ImportProgress,
  type ImportTrackMeta,
  type ListenSession,
  type ListeningStats,
  type LyricsPayload,
  type Playlist,
  type RemoteSearchItem,
  type Settings,
  type Track,
  type VizMode,
  api,
} from './api';
import {
  isAirdropCompatEnabled,
  isClipboardWatchEnabled,
  matchMusicUrl,
  openCompanionModal,
  refreshCompanionModalIfOpen,
} from './companion';
import { EQ_PRESETS } from './eq';
import {
  type ParsedLyrics,
  activeLyricIndex,
  cleanTrackQuery,
  fetchOnlineLyrics,
  loadSavedLyricQuery,
  parseLyrics,
  saveLyricQuery,
  searchLrclibCandidates,
} from './lyrics';
import { closePalette, openPalette, paletteOpen } from './palette';
import { Player } from './player';
import { applyTheme, isDarkNow, onSystemSchemeChange } from './theme';
import { closeMenu, dialog, esc, icon, menuOpen, openMenuAt, pluralize, snackbar, textField } from './ui';
import { VibeRenderer } from './vibe';
import {
  checkForUpdate,
  getUpdaterState,
  initUpdaterVersion,
  onUpdaterChange,
  openUpdateDialog,
  setAutoUpdateCheck,
} from './updater';
import {
  type Album,
  type AlbumSort,
  type Ctx,
  type NavLayout,
  type StatsRange,
  type TrackSort,
  albumIdOf,
  albumTracks,
  albumsBodyHtml,
  albumsView,
  albumView,
  artistAlbums,
  artistTracks,
  artistView,
  eqPanelHtml,
  favoritesView,
  filterDisplayAlbums,
  formatOsArch,
  formatTech,
  groupAlbums,
  homeView,
  playlistTracks,
  playlistView,
  playlistsView,
  settingsView,
  sortAlbums,
  statsView,
  sortTracks,
  tracksBodyHtml,
  tracksView,
} from './views';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

type View =
  | { kind: 'home' }
  | { kind: 'tracks' }
  | { kind: 'albums' }
  | { kind: 'album'; id: string }
  | { kind: 'artist'; name: string }
  | { kind: 'favorites' }
  | { kind: 'stats' }
  | { kind: 'playlists' }
  | { kind: 'playlist'; id: string }
  | { kind: 'settings' };

interface AppState {
  tracks: Track[];
  albums: Album[];
  playlists: Playlist[];
  settings: Settings;
  navLayout: NavLayout;
  view: View;
  history: View[];
  search: string;
  favoritesOnly: boolean;
  genreFilter: string;
  trackSort: TrackSort;
  albumSort: AlbumSort;
  albumsShowSingles: boolean;
  scanning: boolean;
  scanDone: number;
  scanTotal: number;
  loading: boolean;
  stats: ListeningStats | null;
  statsRange: StatsRange;
  statsLoading: boolean;
  downloader: DownloaderStatus | null;
  companion: CompanionStatus | null;
  appVersion: string;
  npOpen: boolean;
  npTab: 'queue' | 'lyrics';
  eqOpen: boolean;
  draggingSeek: boolean;
}

const SAVED_TRACK_SORT = localStorage.getItem('phonon.trackSort') as TrackSort | null;
const SAVED_ALBUM_SORT = localStorage.getItem('phonon.albumSort') as AlbumSort | null;
const SAVED_STATS_RANGE = localStorage.getItem('phonon.statsRange') as StatsRange | null;
const SAVED_NAV_LAYOUT = localStorage.getItem('phonon.navLayout') as NavLayout | null;

const NAV_LAYOUT_ORDER: NavLayout[] = ['rail', 'top', 'bottom'];
const NAV_LAYOUT_LABEL: Record<NavLayout, string> = {
  rail: 'Сбоку',
  top: 'Сверху',
  bottom: 'Снизу',
};
const NAV_LAYOUT_ICON: Record<NavLayout, string> = {
  rail: 'splitscreen_left',
  top: 'splitscreen_top',
  bottom: 'splitscreen_bottom',
};
const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

const state: AppState = {
  tracks: [],
  albums: [],
  playlists: [],
  settings: {
    folders: [],
    mode: 'system',
    seed: '#6D5EF8',
    chameleon: true,
    volume: 0.85,
    shuffle: false,
    repeat: 'off',
    crossfadeSecs: 2,
    eqEnabled: false,
    eqPreset: 'flat',
    eqGains: Array<number>(10).fill(0),
    normalize: false,
    vizMode: 'ring',
    telemetryEnabled: true,
  },
  navLayout:
    SAVED_NAV_LAYOUT && NAV_LAYOUT_ORDER.includes(SAVED_NAV_LAYOUT) ? SAVED_NAV_LAYOUT : 'rail',
  view: { kind: 'home' },
  history: [],
  search: '',
  favoritesOnly: false,
  genreFilter: '',
  trackSort:
    SAVED_TRACK_SORT && ['default', 'added', 'title', 'artist', 'plays', 'duration'].includes(SAVED_TRACK_SORT)
      ? SAVED_TRACK_SORT
      : 'default',
  albumSort:
    SAVED_ALBUM_SORT && ['recent', 'title', 'artist', 'year', 'tracks'].includes(SAVED_ALBUM_SORT)
      ? SAVED_ALBUM_SORT
      : 'recent',
  albumsShowSingles: false,
  scanning: false,
  scanDone: 0,
  scanTotal: 0,
  loading: true,
  stats: null,
  statsRange:
    SAVED_STATS_RANGE && ['7d', '30d', 'all'].includes(SAVED_STATS_RANGE) ? SAVED_STATS_RANGE : '30d',
  statsLoading: false,
  downloader: null,
  companion: null,
  appVersion: '0.1.0',
  npOpen: false,
  npTab: 'queue',
  eqOpen: false,
  draggingSeek: false,
};

const player = new Player();
const vibe = new VibeRenderer();

// ---------------------------------------------------------------------------
// Listening statistics
// ---------------------------------------------------------------------------

interface ListenSessionState {
  id: string;
  trackId: string;
  startedAt: number;
  listenedMs: number;
  sentMs: number;
  played: boolean;
  sentPlayed: boolean;
  lastTick: number;
}

let listenSession: ListenSessionState | null = null;
let listenFlushAt = 0;
let statsRequestSeq = 0;
let statsRefreshTimer = 0;

function newListenSessionId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `ls_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  }
}

function beginListenSession(track: Track): void {
  listenSession = {
    id: newListenSessionId(),
    trackId: track.id,
    startedAt: Date.now(),
    listenedMs: 0,
    sentMs: 0,
    played: false,
    sentPlayed: false,
    lastTick: Date.now(),
  };
  listenFlushAt = Date.now();
}

async function flushListenSession(): Promise<void> {
  const session = listenSession;
  if (!session) return;
  const listened = Math.round(session.listenedMs);
  if (listened <= 0 && !session.played) return;
  if (listened <= session.sentMs && (!session.played || session.sentPlayed)) return;
  const payload: ListenSession = {
    id: session.id,
    trackId: session.trackId,
    startedAt: session.startedAt,
    listenedMs: listened,
    played: session.played,
  };
  try {
    await api.recordListen(payload);
    if (listenSession?.id === session.id) {
      listenSession.sentMs = Math.max(listenSession.sentMs, listened);
      listenSession.sentPlayed ||= session.played;
    }
    scheduleStatsRefresh();
  } catch {
    // Keep the unsent total; the next flush retries with the same session id.
  }
}

function scheduleStatsRefresh(): void {
  if (state.view.kind !== 'stats') return;
  window.clearTimeout(statsRefreshTimer);
  statsRefreshTimer = window.setTimeout(() => {
    void loadListeningStats();
  }, 1200);
}

async function loadListeningStats(): Promise<void> {
  const seq = ++statsRequestSeq;
  state.statsLoading = true;
  if (state.view.kind === 'stats') renderView(false);
  try {
    const stats = await api.listeningStats();
    if (seq === statsRequestSeq) state.stats = stats;
  } catch (error) {
    console.error(error);
  } finally {
    if (seq === statsRequestSeq) {
      state.statsLoading = false;
      if (state.view.kind === 'stats') renderView(false);
    }
  }
}

function tickListenSession(): void {
  // The rAF clock is paused while the window is hidden; timers are not. Keep
  // play counting and repeat-one detection fed from here too.
  player.tick();
  const now = Date.now();
  const track = player.current;
  if (!track) {
    if (listenSession) {
      void flushListenSession();
      listenSession = null;
    }
    return;
  }
  if (!player.playing) {
    if (listenSession) listenSession.lastTick = now;
    return;
  }
  if (!listenSession || listenSession.trackId !== track.id) {
    if (listenSession) void flushListenSession();
    beginListenSession(track);
  }
  const session = listenSession;
  if (!session) return;
  // A sleeping laptop can starve the interval; never credit a huge gap.
  const delta = Math.min(5_000, Math.max(0, now - session.lastTick));
  session.lastTick = now;
  session.listenedMs += delta;
  if (now - listenFlushAt >= 15_000) {
    listenFlushAt = now;
    void flushListenSession();
  }
}

window.setInterval(tickListenSession, 1_000);

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

const NAV_ITEMS: { view: View; icon: string; label: string }[] = [
  { view: { kind: 'home' }, icon: 'home', label: 'Главная' },
  { view: { kind: 'tracks' }, icon: 'library_music', label: 'Треки' },
  { view: { kind: 'albums' }, icon: 'album', label: 'Альбомы' },
  { view: { kind: 'playlists' }, icon: 'queue_music', label: 'Плейлисты' },
  { view: { kind: 'favorites' }, icon: 'favorite', label: 'Избранное' },
  { view: { kind: 'stats' }, icon: 'insights', label: 'Статистика' },
];

function shell(): void {
  const app = document.getElementById('app')!;
  app.innerHTML = `
    <div class="app">
      <div class="ambient" id="ambient" aria-hidden="true"></div>
      <aside class="rail" id="rail" data-tauri-drag-region>
        <div class="rail-brand" title="Phonon"><img src="${phononLogo}" alt="" /></div>
        <div id="rail-nav"></div>
        <div class="rail-spacer"></div>
        <button class="rail-item" data-act="nav" data-view="settings" id="rail-settings" title="Настройки">
          <span class="pill">${icon('settings')}</span>
          <span class="rail-label">Настройки</span>
        </button>
      </aside>
      <main class="main">
        <header class="topbar" id="topbar" data-tauri-drag-region>
          <button class="icon-button" id="top-back" data-act="back" title="Назад">${icon('arrow_back')}</button>
          <div class="topbar-title-wrap" id="top-title-wrap">
            <div class="topbar-title" id="top-title">Главная</div>
            <div class="topbar-subtitle" id="top-sub"></div>
          </div>
          <div class="searchbar" id="searchbar">
            ${icon('search')}
            <input id="search-input" type="search" placeholder="Поиск по библиотеке" spellcheck="false" autocomplete="off" />
            <button class="clear" id="search-clear" title="Очистить">${icon('close')}</button>
          </div>
          <div class="topbar-actions">
            <button class="cmd-pill" data-act="open-palette" title="Палитра команд (⌘K)">
              ${icon('search')}<span>Команды</span><kbd>⌘K</kbd>
            </button>
            <button class="icon-button" id="top-import" data-act="open-import" title="Скачать с YouTube / Spotify / Яндекс">${icon('cloud_download')}</button>
            <button class="icon-button" id="top-connect" data-act="open-companion" title="iPhone Companion / QR / Share Sheet">${icon('devices')}</button>
            <button class="icon-button" id="top-theme" data-act="toggle-theme" title="Сменить тему"></button>
            <button class="icon-button" id="top-rescan" data-act="rescan" title="Обновить библиотеку">${icon('refresh')}</button>
          </div>
        </header>
        <div class="scroll" id="scroll">
          <section class="view" id="view"></section>
        </div>
        <footer class="player empty" id="player"></footer>
      </main>
    </div>
    <div class="np" id="np" data-tauri-drag-region></div>
    <div class="eq-popover" id="eq-popover" hidden></div>
    <div class="drop-overlay" id="drop-overlay" aria-hidden="true">
      <div class="drop-card">
        ${icon('library_add')}
        <div class="ts-title-medium">Брось папки или треки</div>
        <div class="ts-body-small muted">Папки добавятся в библиотеку, файлы запустятся сразу</div>
      </div>
    </div>
    <div class="snackbar-host" id="snackbars"></div>
  `;

  document.getElementById('rail-nav')!.innerHTML = NAV_ITEMS.map(
    (item) => `
      <button class="rail-item" data-act="nav" data-view="${viewKey(item.view)}" title="${item.label}">
        <span class="pill">${icon(item.icon)}</span>
        <span class="rail-label">${item.label}</span>
      </button>`,
  ).join('');

  if (IS_MAC) document.documentElement.dataset.os = 'mac';
  applyNavLayout(state.navLayout);

  const search = document.getElementById('search-input') as HTMLInputElement;
  search.addEventListener('input', () => {
    state.search = search.value;
    if (state.view.kind === 'tracks') refreshTracksContent();
    else if (state.view.kind === 'albums') refreshAlbumsContent();
    else renderView();
  });
  document.getElementById('search-clear')!.addEventListener('click', () => {
    state.search = '';
    search.value = '';
    if (state.view.kind === 'tracks') refreshTracksContent();
    else if (state.view.kind === 'albums') refreshAlbumsContent();
    else renderView();
    search.focus();
  });

  const scroll = document.getElementById('scroll')!;
  scroll.addEventListener('scroll', () => {
    syncScrollMask();
    updateTopbarTitle();
  });
  window.addEventListener('resize', syncScrollMask, { passive: true });
}

function syncScrollMask(): void {
  const scroll = document.getElementById('scroll');
  if (!scroll) return;
  const top = scroll.scrollTop > 4;
  const bottom = scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 4;
  scroll.classList.toggle('fade-top', top);
  scroll.classList.toggle('fade-bottom', bottom);
  document.getElementById('topbar')?.classList.toggle('scrolled', top);
}

function viewKey(view: View): string {
  return view.kind;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function applyNavLayout(layout: NavLayout): void {
  document.documentElement.dataset.nav = layout;
  const rail = document.getElementById('rail');
  if (rail) {
    if (layout === 'bottom') rail.removeAttribute('data-tauri-drag-region');
    else rail.setAttribute('data-tauri-drag-region', '');
  }
  requestAnimationFrame(syncScrollMask);
}

function setNavLayout(layout: NavLayout): void {
  if (state.navLayout === layout) return;
  state.navLayout = layout;
  localStorage.setItem('phonon.navLayout', layout);
  applyNavLayout(layout);
  if (state.view.kind === 'settings') renderView(false);
  snackbar(`Навигация: ${NAV_LAYOUT_LABEL[layout].toLowerCase()}`);
}

function ctx(): Ctx {
  return {
    tracks: state.tracks,
    albums: state.albums,
    playlists: state.playlists,
    settings: state.settings,
    navLayout: state.navLayout,
    search: state.search,
    favoritesOnly: state.favoritesOnly,
    genreFilter: state.genreFilter,
    trackSort: state.trackSort,
    albumSort: state.albumSort,
    albumsShowSingles: state.albumsShowSingles,
    scanning: state.scanning,
    scanDone: state.scanDone,
    scanTotal: state.scanTotal,
    loading: state.loading,
    downloader: state.downloader,
    companion: state.companion,
    appVersion: state.appVersion,
    stats: state.stats,
    statsRange: state.statsRange,
    statsLoading: state.statsLoading,
    updater: getUpdaterState(),
    currentId: player.current?.id ?? null,
    playing: player.playing,
  };
}

function currentAlbum(): Album | undefined {
  if (state.view.kind !== 'album') return undefined;
  const id = state.view.id;
  return state.albums.find((album) => album.id === id);
}

function activeViewId(): string {
  if (state.view.kind === 'album' || state.view.kind === 'playlist') return state.view.id;
  if (state.view.kind === 'artist') return state.view.name;
  return state.view.kind;
}

function renderRail(): void {
  const active = activeViewId();
  document.querySelectorAll<HTMLElement>('#rail-nav .rail-item, #rail-settings').forEach((item) => {
    const key = item.dataset.view ?? '';
    const isActive = key === active;
    item.classList.toggle('active', isActive);
    item.setAttribute('aria-current', isActive ? 'page' : 'false');
  });
}

const TOPBAR_TITLES: Record<string, { title: string; sub: string; search: boolean }> = {
  home: { title: 'Главная', sub: 'Твоя музыка, локально', search: false },
  tracks: { title: 'Треки', sub: '', search: true },
  albums: { title: 'Альбомы', sub: '', search: true },
  favorites: { title: 'Избранное', sub: '', search: true },
  playlists: { title: 'Плейлисты', sub: '', search: true },
  stats: { title: 'Статистика', sub: 'Как и что ты слушаешь', search: false },
  settings: { title: 'Настройки', sub: '', search: false },
};

function renderTopbar(): void {
  const kind = state.view.kind;
  const meta = TOPBAR_TITLES[kind];
  const detail = currentAlbum();
  const playlistId = kind === 'playlist' ? state.view.id : null;
  const playlist = playlistId ? state.playlists.find((item) => item.id === playlistId) : undefined;
  const artistName = kind === 'artist' ? state.view.name : null;

  const title = meta?.title ?? detail?.title ?? playlist?.name ?? artistName ?? '';
  const sub = detail?.artist ?? (playlist ? 'Плейлист' : artistName ? 'Исполнитель' : (meta?.sub ?? ''));

  (document.getElementById('top-title') as HTMLElement).textContent = title;
  (document.getElementById('top-sub') as HTMLElement).textContent = sub;

  const back = document.getElementById('top-back') as HTMLElement;
  const isDetail = kind === 'album' || kind === 'playlist' || kind === 'artist';
  back.hidden = state.history.length === 0 && !isDetail;

  const searchbar = document.getElementById('searchbar') as HTMLElement;
  const showSearch = meta?.search ?? false;
  searchbar.hidden = !showSearch;

  const themeBtn = document.getElementById('top-theme') as HTMLElement;
  themeBtn.innerHTML = icon(isDarkNow(state.settings.mode) ? 'light_mode' : 'dark_mode');

  const rescan = document.getElementById('top-rescan') as HTMLElement;
  rescan.hidden = state.settings.folders.length === 0;

  syncScrollMask();
  updateTopbarTitle();
}

function updateTopbarTitle(): void {
  const wrap = document.getElementById('top-title-wrap');
  if (!wrap) return;
  const scroll = document.getElementById('scroll');
  const scrolled = (scroll?.scrollTop ?? 0) > 32;
  wrap.classList.toggle('title-hidden', state.view.kind !== 'home' && !scrolled);
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => { finished: Promise<void> };
};

function ambientCover(): string | null {
  if (state.npOpen && player.current?.cover) return player.current.cover;
  const view = state.view;
  switch (view.kind) {
    case 'album': {
      const album = state.albums.find((item) => item.id === view.id);
      if (album?.cover) return album.cover;
      break;
    }
    case 'playlist': {
      const playlist = state.playlists.find((item) => item.id === view.id);
      const cover = playlist
        ? playlistTracks(playlist, state.tracks).find((track) => track.cover)?.cover
        : null;
      if (cover) return cover;
      break;
    }
    case 'artist': {
      const cover = artistAlbums(state.albums, view.name).find((a) => a.cover)?.cover
        ?? artistTracks(state.tracks, view.name).find((t) => t.cover)?.cover;
      if (cover) return cover;
      break;
    }
    default:
      break;
  }
  const playing = player.current;
  if (playing?.cover) return playing.cover;
  return state.albums[0]?.cover ?? null;
}

function activeSeed(): string {
  return (state.settings.chameleon && currentAmbientColor()) || state.settings.seed;
}

function syncTheme(): void {
  applyTheme(activeSeed(), state.settings.mode);
  syncVibe();
  pushCompanionState(true);
}

// ---------------------------------------------------------------------------
// iPhone Companion / AirDrop / Universal Clipboard
// ---------------------------------------------------------------------------

let lastCompPushMs = 0;
let lastCompPulseMs = 0;
let sleepEndAt: number | null = null;
let sleepOrigVol: number | null = null;
let sleepTimerId = 0;
let lastClipOffered = '';
let lastClipCheckMs = 0;
let clipCheckBusy = false;

function stopSleepTimer(restoreVol = false): void {
  if (sleepTimerId) {
    window.clearInterval(sleepTimerId);
    sleepTimerId = 0;
  }
  sleepEndAt = null;
  if (restoreVol && sleepOrigVol !== null) {
    player.setVolume(sleepOrigVol);
    state.settings.volume = sleepOrigVol;
    persistSettings();
    renderPlayerBar();
    if (state.npOpen) renderNowPlaying();
  }
  sleepOrigVol = null;
  pushCompanionState(true);
}

function setSleepTimer(minutes: number): void {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    stopSleepTimer(true);
    snackbar('Таймер сна выключен');
    return;
  }
  if (sleepOrigVol === null) sleepOrigVol = player.volume;
  sleepEndAt = Date.now() + Math.round(minutes) * 60_000;
  if (sleepTimerId) window.clearInterval(sleepTimerId);
  sleepTimerId = window.setInterval(() => {
    if (!sleepEndAt) {
      stopSleepTimer(false);
      return;
    }
    const leftMs = sleepEndAt - Date.now();
    if (leftMs <= 0) {
      const restore = sleepOrigVol;
      player.pause();
      sleepTimerId && window.clearInterval(sleepTimerId);
      sleepTimerId = 0;
      sleepEndAt = null;
      sleepOrigVol = null;
      if (restore !== null) {
        // Restore volume after pausing so the next listen isn't silent.
        window.setTimeout(() => {
          player.setVolume(restore);
          state.settings.volume = restore;
          persistSettings();
          renderPlayerBar();
          pushCompanionState(true);
        }, 350);
      }
      snackbar('Таймер сна: музыка на паузе');
      pushCompanionState(true);
      return;
    }
    const fadeWindow = 12_000;
    if (leftMs <= fadeWindow && sleepOrigVol !== null) {
      const ratio = Math.max(0, leftMs / fadeWindow);
      player.setVolume(sleepOrigVol * ratio);
    }
  }, 400);
  snackbar(`Таймер сна: ${Math.round(minutes)} мин`);
  pushCompanionState(true);
}

function syncConnectBtn(): void {
  const btn = document.getElementById('top-connect');
  if (!btn) return;
  const on = Boolean(state.companion?.running);
  const clients = state.companion?.clients ?? 0;
  btn.classList.toggle('is-on', on);
  btn.classList.toggle('has-clients', on && clients > 0);
  btn.title = on
    ? clients > 0
      ? `iPhone подключён (${clients}) — открыть QR и настройки`
      : `Companion активен (${state.companion?.ip}:${state.companion?.port})`
    : 'iPhone Companion / QR / Share Sheet';
}

function companionTrackPayload(track: Track): Record<string, unknown> {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationMs: track.durationMs,
    codec: track.codec,
    bitrate: track.bitrate,
    favorite: Boolean(track.favorite),
    hasCover: Boolean(track.cover),
  };
}

function pushCompanionState(force = false): void {
  if (!state.companion?.running) return;
  const now = performance.now();
  if (!force && now - lastCompPushMs < 350) return;
  lastCompPushMs = now;
  const cur = player.current;
  const payload: Record<string, unknown> = {
    playing: player.playing,
    positionMs: Math.round(player.position),
    durationMs: Math.round(player.duration || cur?.durationMs || 0),
    volume: player.volume,
    shuffle: player.shuffle,
    repeat: player.repeat,
    eqEnabled: state.settings.eqEnabled,
    eqPreset: state.settings.eqPreset,
    ambientColor: activeSeed(),
    accentColor: (state.settings.chameleon && currentAmbientAccent()) || activeSeed(),
    dark: isDarkNow(state.settings.mode),
    sleepEndAt,
    track: cur ? companionTrackPayload(cur) : null,
    queue: player.orderedQueue.slice(0, 40).map(companionTrackPayload),
  };
  void api.companionSyncState(payload).catch(() => {});
}

function handleCompanionCommand(cmd: CompanionCommand): void {
  switch (cmd.cmd) {
    case 'toggle':
      player.toggle();
      break;
    case 'play':
      player.play();
      break;
    case 'pause':
      player.pause();
      break;
    case 'next':
      player.next(false);
      break;
    case 'prev':
      player.previous();
      break;
    case 'seek':
      if (typeof cmd.positionMs === 'number' && Number.isFinite(cmd.positionMs)) {
        player.seek(Math.max(0, cmd.positionMs));
        pushCompanionState(true);
      }
      break;
    case 'volume':
      if (typeof cmd.value === 'number' && Number.isFinite(cmd.value)) {
        const v = Math.min(1, Math.max(0, cmd.value));
        player.setVolume(v);
        state.settings.volume = v;
        persistSettings();
        renderPlayerBar();
        if (state.npOpen) renderNowPlaying();
        pushCompanionState(true);
      }
      break;
    case 'shuffle': {
      const next = !player.shuffle;
      player.setShuffle(next);
      state.settings.shuffle = next;
      persistSettings();
      renderPlayerBar();
      if (state.npOpen) renderNowPlaying();
      pushCompanionState(true);
      break;
    }
    case 'repeat': {
      const mode = player.cycleRepeat();
      state.settings.repeat = mode;
      persistSettings();
      renderPlayerBar();
      if (state.npOpen) renderNowPlaying();
      pushCompanionState(true);
      break;
    }
    case 'playTrack':
      if (cmd.id) {
        const idx = state.tracks.findIndex((t) => t.id === cmd.id);
        if (idx !== -1) player.setQueue(state.tracks, idx, true);
      }
      break;
    case 'jumpQueue':
      if (cmd.id) player.jumpTo(cmd.id);
      break;
    case 'toggleEq':
      state.settings.eqEnabled = !state.settings.eqEnabled;
      syncDspUi();
      break;
    case 'setEqPreset': {
      const preset = EQ_PRESETS.find((item) => item.id === cmd.preset);
      if (preset) {
        state.settings.eqEnabled = true;
        state.settings.eqPreset = preset.id;
        state.settings.eqGains = [...preset.gains];
        syncDspUi();
      }
      break;
    }
    case 'toggleFavorite': {
      const targetId = cmd.id || player.current?.id;
      if (targetId) void toggleFavorite(targetId);
      break;
    }
    case 'setSleepTimer': {
      setSleepTimer(Number(cmd.minutes ?? 0));
      break;
    }
  }
}

function showCompanionModal(): void {
  void openCompanionModal({
    getStatus: () => state.companion,
    onStatusChange: (next) => {
      state.companion = next;
      syncConnectBtn();
      if (state.view.kind === 'settings') renderView(false);
      if (next.running) pushCompanionState(true);
    },
    isMac: IS_MAC,
  });
}

async function sendToAirdrop(paths: string[], label: string): Promise<void> {
  if (!paths.length) return;
  const convert = isAirdropCompatEnabled();
  snackbar(paths.length > 1 ? `Готовлю ${paths.length} треков для AirDrop…` : `Готовлю «${label}» для AirDrop…`);
  try {
    const res = await api.airdropSend(paths, convert);
    const note = res.transcodedCount > 0 ? ` (сконвертировано в M4A: ${res.transcodedCount})` : '';
    snackbar(`AirDrop открыт: ${res.sentCount}${note}`);
  } catch (err) {
    snackbar(`AirDrop: ${String(err)}`);
  }
}

async function checkUniversalClipboard(manual = false): Promise<void> {
  if (!manual && !isClipboardWatchEnabled()) return;
  if (clipCheckBusy) return;
  const now = Date.now();
  if (!manual && now - lastClipCheckMs < 2500) return;
  lastClipCheckMs = now;
  clipCheckBusy = true;
  try {
    let raw = '';
    if (IS_MAC) {
      raw = await api.readClipboardText().catch(() => '');
    }
    if (!raw && (manual || document.hasFocus())) {
      raw = await navigator.clipboard.readText().catch(() => '');
    }
    const match = matchMusicUrl(raw);
    if (!match) {
      if (manual) snackbar('В буфере нет музыкальной ссылки');
      return;
    }
    if (!manual && match.url === lastClipOffered) return;
    lastClipOffered = match.url;
    snackbar(`Ссылка из буфера (${match.label})`, 'Скачать', () => {
      importLinkInput = match.url;
      importActiveTab = 'link';
      void openImportFlow();
    });
  } finally {
    clipCheckBusy = false;
  }
}

let vibeStopTimer = 0;

function syncVibe(justMounted = false): void {
  const enabled = state.npOpen && state.settings.vizMode !== 'off';
  const host = document.getElementById('np');
  if (!enabled) {
    host?.classList.remove('vibe-on');
    window.clearTimeout(vibeStopTimer);
    if (state.npOpen) {
      // Let opacity fade out cleanly before halting WebGL rendering.
      vibeStopTimer = window.setTimeout(() => {
        vibeStopTimer = 0;
        if (!state.npOpen || state.settings.vizMode === 'off') vibe.stop();
      }, 780);
    } else {
      vibe.stop();
    }
    return;
  }

  window.clearTimeout(vibeStopTimer);
  vibeStopTimer = 0;
  const canvas = document.getElementById('np-vibe') as HTMLCanvasElement | null;
  if (!canvas) {
    vibe.stop();
    return;
  }
  vibe.attach(canvas);
  vibe.setColors(
    activeSeed(),
    state.settings.chameleon ? currentAmbientAccent() ?? currentAmbientColor() : null,
  );
  vibe.setTheme(isDarkNow(state.settings.mode));
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  vibe.start(!reduced);
  if (justMounted) {
    requestAnimationFrame(() => {
      if (state.npOpen && state.settings.vizMode !== 'off') {
        host?.classList.add('vibe-on');
      }
    });
  } else {
    host?.classList.add('vibe-on');
  }
}

function refreshAmbient(): void {
  setAmbient(ambientCover());
}

function renderView(
  resetScroll = false,
  animate = false,
  morph?: { el?: HTMLElement; albumId?: string },
): void {
  const host = document.getElementById('view')!;
  const doc = document as ViewTransitionDocument;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let targetArt: HTMLElement | null = null;
  const rail = document.getElementById('rail');
  const topbar = document.getElementById('topbar');
  const playerBar = document.getElementById('player');

  const paint = () => {
    if (morph?.el) morph.el.style.viewTransitionName = '';
    host.innerHTML = viewHtml();
    playingEqDirty = true;
    if (resetScroll) {
      document.getElementById('scroll')!.scrollTop = 0;
    }
    if (morph?.albumId) {
      targetArt = document.querySelector<HTMLElement>(
        `[data-album-art="${CSS.escape(morph.albumId)}"]`,
      );
      if (targetArt) targetArt.style.viewTransitionName = 'album-cover';
    }
    renderRail();
    renderTopbar();
    refreshAmbient();
    pushCompanionState(true);
    requestAnimationFrame(syncScrollMask);
  };

  if (animate && morph?.albumId && doc.startViewTransition && !reduced) {
    if (morph?.el) morph.el.style.viewTransitionName = 'album-cover';
    if (rail) rail.style.viewTransitionName = 'rail';
    if (topbar) topbar.style.viewTransitionName = 'topbar';
    if (playerBar) playerBar.style.viewTransitionName = 'player';
    try {
      const vt = doc.startViewTransition(paint);
      void vt.finished
        .catch(() => {})
        .finally(() => {
          if (morph?.el) morph.el.style.viewTransitionName = '';
          if (targetArt) targetArt.style.viewTransitionName = '';
          if (rail) rail.style.viewTransitionName = '';
          if (topbar) topbar.style.viewTransitionName = '';
          if (playerBar) playerBar.style.viewTransitionName = '';
        });
      return;
    } catch {
      if (morph?.el) morph.el.style.viewTransitionName = '';
      if (rail) rail.style.viewTransitionName = '';
      if (topbar) topbar.style.viewTransitionName = '';
      if (playerBar) playerBar.style.viewTransitionName = '';
    }
  }
  paint();
}

function refreshTracksContent(): void {
  if (state.view.kind !== 'tracks') {
    renderView();
    return;
  }
  const body = document.getElementById('tracks-body');
  if (!body) {
    renderView();
    return;
  }
  const list = filteredTracks();
  const c = ctx();
  body.innerHTML = tracksBodyHtml(c, list);

  const sub = document.getElementById('tracks-subtitle');
  if (sub) {
    sub.textContent = `${pluralize(list.length, 'трек', 'трека', 'треков')}${state.genreFilter ? ` · ${state.genreFilter}` : ''}`;
  }
  const playAllBtn = document.querySelector<HTMLElement>('.toolbar [data-act="play-list"][data-queue="tracks"]');
  if (playAllBtn) {
    if (list.length > 0) playAllBtn.removeAttribute('disabled');
    else playAllBtn.setAttribute('disabled', '');
  }
  document.querySelectorAll<HTMLElement>('.toolbar md-filter-chip[data-act="filter"]').forEach((chip) => {
    const isFavChip = chip.dataset.filter === 'favorites';
    if (isFavChip === state.favoritesOnly) chip.setAttribute('selected', '');
    else chip.removeAttribute('selected');
  });

  playingEqDirty = true;
  requestAnimationFrame(syncScrollMask);
}

function refreshAlbumsContent(): void {
  if (state.view.kind !== 'albums') {
    renderView();
    return;
  }
  const body = document.getElementById('albums-body');
  if (!body) {
    renderView();
    return;
  }
  const query = state.search.trim().toLowerCase();
  const base = filterDisplayAlbums(state.albums, state.playlists, state.albumsShowSingles);
  const list = sortAlbums(
    base.filter((album) => !query || `${album.title} ${album.artist}`.toLowerCase().includes(query)),
    state.albumSort,
  );
  body.innerHTML = albumsBodyHtml(ctx(), list);
  const sub = document.getElementById('albums-subtitle');
  if (sub) {
    sub.textContent = pluralize(list.length, 'альбом', 'альбома', 'альбомов');
  }
  document.querySelectorAll<HTMLElement>('.toolbar md-filter-chip[data-act="albums-mode"]').forEach((chip) => {
    const wantSingles = chip.dataset.value === 'all';
    if (wantSingles === state.albumsShowSingles) chip.setAttribute('selected', '');
    else chip.removeAttribute('selected');
  });
  requestAnimationFrame(syncScrollMask);
}

function viewHtml(): string {
  const context = ctx();
  switch (state.view.kind) {
    case 'home':
      return homeView(context);
    case 'tracks':
      return tracksView(context);
    case 'albums':
      return albumsView(context);
    case 'album': {
      const id = state.view.id;
      const album = state.albums.find((item) => item.id === id);
      if (!album) return homeView(context);
      return albumView(context, album);
    }
    case 'artist':
      return artistView(context, state.view.name);
    case 'favorites':
      return favoritesView(context);
    case 'stats':
      return statsView(context);
    case 'playlists':
      return playlistsView(context);
    case 'playlist': {
      const id = state.view.id;
      const playlist = state.playlists.find((item) => item.id === id);
      if (!playlist) return playlistsView(context);
      return playlistView(context, playlist);
    }
    case 'settings':
      return settingsView(context);
  }
}

// ---------------------------------------------------------------------------
// Player UI
// ---------------------------------------------------------------------------

let playerBarTrackId: string | null = null;

function syncPlayerBarControls(): void {
  const host = document.getElementById('player');
  const track = player.current;
  if (!host || !track) return;

  const playBtn = host.querySelector<HTMLElement>('.transport [data-act="toggle-play"]');
  if (playBtn) {
    playBtn.innerHTML = icon(player.playing ? 'pause' : 'play_arrow');
    playBtn.title = player.playing ? 'Пауза' : 'Слушать';
  }
  host.querySelector('.transport [data-act="shuffle"]')?.classList.toggle('toggle-active', player.shuffle);
  const repeatBtn = host.querySelector<HTMLElement>('.transport [data-act="repeat"]');
  if (repeatBtn) {
    repeatBtn.classList.toggle('toggle-active', player.repeat !== 'off');
    repeatBtn.innerHTML = icon(player.repeat === 'one' ? 'repeat_one' : 'repeat');
  }
  const favBtn = host.querySelector<HTMLElement>('.player-now [data-act="fav"]');
  if (favBtn) {
    favBtn.classList.toggle('is-fav', track.favorite);
    favBtn.innerHTML = icon('favorite', track.favorite ? 'is-filled' : '');
  }
  const muteBtn = host.querySelector<HTMLElement>('.volume [data-act="mute"]');
  if (muteBtn) {
    muteBtn.innerHTML = icon(player.volume === 0 ? 'volume_off' : 'volume_up');
  }
  host.querySelector('[data-act="toggle-eq-pop"]')?.classList.toggle('toggle-active', state.settings.eqEnabled);
}

function renderPlayerBar(force = false): void {
  const host = document.getElementById('player')!;
  const track = player.current;

  if (!track) {
    playerBarTrackId = null;
    host.className = 'player empty';
    host.innerHTML = `
      <div class="player-now">
        <div class="player-cover">${icon('music_note')}</div>
        <div class="player-text">
          <div class="player-title muted">Ничего не играет</div>
          <div class="player-artist">Выбери трек или альбом</div>
        </div>
      </div>
      <div class="player-center"></div>
      <div class="player-right"></div>`;
    return;
  }

  if (!force && playerBarTrackId === track.id && host.querySelector('#seek')) {
    syncPlayerBarControls();
    return;
  }
  playerBarTrackId = track.id;

  host.className = 'player';
  const duration = Math.max(1, Math.round(player.duration || track.durationMs));
  host.innerHTML = `
    <div class="player-now">
      <button class="player-cover" data-act="open-np" title="Развернуть">${
        track.cover ? `<img src="${esc(api.fileUrl(track.cover))}" alt="" decoding="async" />` : icon('music_note')
      }</button>
      <div class="player-text">
        <div class="player-title" title="${esc(track.title)}">${esc(track.title)}</div>
        <div class="player-artist"><span class="link-text" data-act="open-artist" data-value="${esc(track.artist)}" title="${esc(track.artist)}">${esc(track.artist)}</span></div>
      </div>
      <button class="icon-button${track.favorite ? ' is-fav' : ''}" data-act="fav" data-id="${esc(track.id)}" title="В избранное">
        ${icon('favorite', track.favorite ? 'is-filled' : '')}
      </button>
    </div>

    <div class="player-center">
      <div class="transport">
        <button class="icon-button${player.shuffle ? ' toggle-active' : ''}" data-act="shuffle" title="Перемешать">${icon('shuffle')}</button>
        <button class="icon-button" data-act="prev" title="Предыдущий">${icon('skip_previous', 'is-filled')}</button>
        <button class="play-button" data-act="toggle-play" title="${player.playing ? 'Пауза' : 'Слушать'}">
          ${icon(player.playing ? 'pause' : 'play_arrow')}
        </button>
        <button class="icon-button" data-act="next" title="Следующий">${icon('skip_next', 'is-filled')}</button>
        <button class="icon-button${player.repeat !== 'off' ? ' toggle-active' : ''}" data-act="repeat" title="Повтор">
          ${icon(player.repeat === 'one' ? 'repeat_one' : 'repeat')}
        </button>
      </div>
      <div class="seek-row">
        <span class="seek-time" id="seek-elapsed">0:00</span>
        <md-slider id="seek" min="0" max="${duration}" value="${Math.round(player.position)}" aria-label="Позиция"></md-slider>
        <span class="seek-time" id="seek-total">${fmt(duration)}</span>
      </div>
    </div>

    <div class="player-right">
      <div class="volume">
        <button class="icon-button" data-act="mute" title="Звук">${icon(player.volume === 0 ? 'volume_off' : 'volume_up')}</button>
        <md-slider id="volume" min="0" max="100" value="${Math.round(player.volume * 100)}" aria-label="Громкость"></md-slider>
      </div>
      <button class="icon-button${state.settings.eqEnabled ? ' toggle-active' : ''}" data-act="toggle-eq-pop" title="Эквалайзер и кроссфейд">${icon('tune')}</button>
      <button class="icon-button" data-act="open-np" title="Развернуть">${icon('expand_less')}</button>
    </div>`;

  bindSeek();
  bindVolume();
  updateTime(true);
}

function fmt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00';
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function sliderOf(id: string) {
  return document.getElementById(id) as
    | (HTMLElement & { value: number; max: number; min: number })
    | null;
}

function bindSeek(): void {
  const seek = sliderOf('seek');
  if (!seek) return;
  seek.addEventListener('input', () => {
    state.draggingSeek = true;
    const elapsed = document.getElementById('seek-elapsed');
    if (elapsed) elapsed.textContent = fmt(seek.value);
  });
  seek.addEventListener('change', () => {
    player.seek(Number(seek.value));
    state.draggingSeek = false;
  });
}

function bindVolume(): void {
  const volume = sliderOf('volume');
  if (!volume) return;
  volume.addEventListener('change', () => {
    const value = Number(volume.value) / 100;
    player.setVolume(value);
    state.settings.volume = value;
    persistSettings();
    syncPlayerBarControls();
  });
}

let lastPaint = 0;
let lastElapsedLabel = '';
let lastTotalLabel = '';

function updateTime(force = false): void {
  const now = performance.now();
  if (!force && now - lastPaint < 220) return;
  lastPaint = now;

  const position = player.position;
  const duration = Math.max(1, player.duration);
  const posRounded = Math.round(position);
  const durRounded = Math.round(duration);
  const elapsedStr = fmt(position);
  const totalStr = fmt(duration);

  if (!state.draggingSeek) {
    const seek = sliderOf('seek');
    if (seek) {
      if (seek.max !== durRounded) seek.max = durRounded;
      seek.value = posRounded;
    }
    if (force || elapsedStr !== lastElapsedLabel) {
      const elapsed = document.getElementById('seek-elapsed');
      if (elapsed) elapsed.textContent = elapsedStr;
    }
    if (force || totalStr !== lastTotalLabel) {
      const total = document.getElementById('seek-total');
      if (total) total.textContent = totalStr;
    }
  }

  if (state.npOpen) {
    if (!state.draggingSeek) {
      const seek = sliderOf('np-seek');
      if (seek) {
        if (seek.max !== durRounded) seek.max = durRounded;
        seek.value = posRounded;
      }
    }
    if (force || elapsedStr !== lastElapsedLabel) {
      const elapsed = document.getElementById('np-elapsed');
      if (elapsed) elapsed.textContent = elapsedStr;
    }
    if (force || totalStr !== lastTotalLabel) {
      const total = document.getElementById('np-total');
      if (total) total.textContent = totalStr;
    }
  }

  lastElapsedLabel = elapsedStr;
  lastTotalLabel = totalStr;
}

// ---------------------------------------------------------------------------
// Now playing
// ---------------------------------------------------------------------------

let npTrackId: string | null = null;
let npQueueSig = '';
let lastLyricIndex = -1;
let lyricsScrollPausedUntil = 0;

interface CachedLyrics {
  parsed: ParsedLyrics;
  source: LyricsPayload['source'] | 'lrclib';
  loading?: boolean;
  fetching?: boolean;
}

const lyricsCache = new Map<string, CachedLyrics>();

function queueSignature(): string {
  return `${player.currentIndex}:${player.length}:${player.shuffle ? 1 : 0}`;
}

function ensureLyricsLoaded(track: Track): void {
  if (lyricsCache.has(track.id)) return;
  lyricsCache.set(track.id, {
    parsed: { synced: false, lines: [] },
    source: 'none',
    loading: true,
  });
  void api
    .getLyrics(track.path)
    .then((payload) => {
      lyricsCache.set(track.id, {
        parsed: parseLyrics(payload.text),
        source: payload.source,
      });
      if (player.current?.id === track.id && state.npTab === 'lyrics') {
        renderNowPlayingPanel();
      }
    })
    .catch(() => {
      lyricsCache.set(track.id, {
        parsed: { synced: false, lines: [] },
        source: 'none',
      });
      if (player.current?.id === track.id && state.npTab === 'lyrics') {
        renderNowPlayingPanel();
      }
    });
}

function npPanelBodyHtml(track: Track): string {
  if (state.npTab === 'queue') {
    const start = Math.max(0, player.currentIndex);
    const queue = player.orderedQueue.slice(start, start + 60);
    return `
      <div class="np-queue-list" id="np-queue-list">
        ${queue
          .map((item, index) => {
            const orderIdx = start + index;
            const current = index === 0;
            return `
          <div class="queue-item${current ? ' current' : ''}" data-act="queue-jump" data-id="${esc(item.id)}"
               data-order-index="${orderIdx}" draggable="${current ? 'false' : 'true'}" role="button" tabindex="0">
            <span class="idx">${current ? icon('graphic_eq') : orderIdx + 1}</span>
            <span class="queue-art">${
              item.cover ? `<img src="${esc(api.fileUrl(item.cover))}" alt="" />` : icon('music_note')
            }</span>
            <span class="queue-text">
              <span class="queue-title">${esc(item.title)}</span>
              <span class="queue-artist">${esc(item.artist)}</span>
            </span>
            ${
              current
                ? ''
                : `<button class="icon-button queue-remove" data-act="queue-remove" data-index="${orderIdx}" title="Убрать из очереди">${icon('close')}</button>`
            }
          </div>`;
          })
          .join('')}
      </div>`;
  }

  ensureLyricsLoaded(track);
  const entry = lyricsCache.get(track.id);
  if (!entry || entry.loading) {
    return `<div class="np-lyrics-empty ts-body-medium muted">Ищу текст…</div>`;
  }

  if (entry.parsed.lines.length === 0) {
    return `
      <div class="np-lyrics-empty">
        ${icon('lyrics')}
        <div class="ts-title-small">Текста пока нет</div>
        <div class="ts-body-small muted">Не нашлось .lrc или тега Lyrics — можно поискать с другим именем или вставить вручную.</div>
        <div class="lyrics-empty-actions">
          <md-filled-tonal-button data-act="fetch-lyrics" ${entry.fetching ? 'disabled' : ''}>
            <md-icon slot="icon">cloud_download</md-icon>
            ${entry.fetching ? 'Ищу в LRCLIB…' : 'Найти автоматически'}
          </md-filled-tonal-button>
          <md-outlined-button data-act="search-lyrics-custom">Уточнить запрос</md-outlined-button>
          <md-text-button data-act="edit-lyrics">Вставить текст</md-text-button>
          <md-text-button data-act="edit-tags" data-id="${esc(track.id)}">Исправить теги</md-text-button>
        </div>
      </div>`;
  }

  const posMs = player.position;
  const activeIdx = entry.parsed.synced ? activeLyricIndex(entry.parsed.lines, posMs) : -1;
  lastLyricIndex = activeIdx;

  return `
    <div class="np-lyrics${entry.parsed.synced ? ' synced' : ''}" id="np-lyrics">
      ${entry.parsed.lines
        .map((line, index) => {
          const stateClass =
            activeIdx === -1
              ? ''
              : index === activeIdx
                ? ' active'
                : index < activeIdx
                  ? ' past'
                  : '';
          if (line.timeMs !== null) {
            return `<button class="lyric-line${stateClass}" data-act="seek-lyric" data-ms="${line.timeMs}" data-lidx="${index}">${esc(line.text)}</button>`;
          }
          return `<div class="lyric-line plain">${esc(line.text)}</div>`;
        })
        .join('')}
    </div>`;
}

function scrollLyricIntoCenter(container: HTMLElement, line: HTMLElement, smooth: boolean): void {
  const cRect = container.getBoundingClientRect();
  const lRect = line.getBoundingClientRect();
  if (!cRect.height) return;
  const delta = lRect.top - cRect.top - container.clientHeight / 2 + lRect.height / 2;
  container.scrollTo({
    top: Math.max(0, container.scrollTop + delta),
    behavior: smooth ? 'smooth' : 'auto',
  });
}

function renderNowPlayingPanel(): void {
  const host = document.getElementById('np');
  const track = player.current;
  const aside = host?.querySelector<HTMLElement>('.np-queue');
  if (!aside || !track) return;

  const bodyHtml = npPanelBodyHtml(track);
  const entry = state.npTab === 'lyrics' ? lyricsCache.get(track.id) : undefined;
  const syncBadge =
    state.npTab === 'lyrics' && entry && !entry.loading && entry.parsed.lines.length > 0
      ? `<span class="np-sync-tag${entry.parsed.synced ? ' synced' : ''}">${entry.parsed.synced ? 'Таймкоды' : 'Без таймкодов'}</span>`
      : '';

  aside.innerHTML = `
    <div class="np-queue-head">
      <div class="np-tabs" role="tablist">
        <button class="np-tab${state.npTab === 'lyrics' ? ' active' : ''}" data-act="np-tab" data-value="lyrics" role="tab">Текст</button>
        <button class="np-tab${state.npTab === 'queue' ? ' active' : ''}" data-act="np-tab" data-value="queue" role="tab">Очередь</button>
      </div>
      ${syncBadge}
      ${
        state.npTab === 'lyrics'
          ? `<div class="np-queue-head-tools">
               <button class="icon-button" data-act="search-lyrics-custom" title="Искать другой текст">${icon('manage_search')}</button>
               <button class="icon-button" data-act="edit-lyrics" title="Править текст">${icon('edit_note')}</button>
               <button class="icon-button" data-act="edit-tags" data-id="${esc(track.id)}" title="Исправить теги">${icon('sell')}</button>
             </div>`
          : `<span class="ts-body-small muted">${player.currentIndex + 1} / ${player.length}</span>`
      }
    </div>
    ${bodyHtml}
  `;

  const lyricsEl = aside.querySelector<HTMLElement>('#np-lyrics');
  if (lyricsEl) {
    const pauseScroll = () => {
      lyricsScrollPausedUntil = performance.now() + 3500;
    };
    lyricsEl.addEventListener('wheel', pauseScroll, { passive: true });
    lyricsEl.addEventListener('pointerdown', pauseScroll, { passive: true });
    const active = lyricsEl.querySelector<HTMLElement>('.lyric-line.active');
    if (active) {
      requestAnimationFrame(() => scrollLyricIntoCenter(lyricsEl, active, false));
    }
  }
}

function updateLyricsHighlight(): void {
  if (!state.npOpen || state.npTab !== 'lyrics') return;
  const track = player.current;
  if (!track) return;
  const entry = lyricsCache.get(track.id);
  if (!entry || !entry.parsed.synced) return;

  const nextIdx = activeLyricIndex(entry.parsed.lines, player.position);
  if (nextIdx === lastLyricIndex) return;
  lastLyricIndex = nextIdx;

  const container = document.getElementById('np-lyrics');
  if (!container) return;

  container.querySelectorAll<HTMLElement>('.lyric-line').forEach((node) => {
    const idx = Number(node.dataset.lidx);
    node.classList.toggle('active', idx === nextIdx);
    node.classList.toggle('past', nextIdx !== -1 && idx < nextIdx);
  });

  if (nextIdx >= 0 && performance.now() > lyricsScrollPausedUntil) {
    const lineEl = container.querySelector<HTMLElement>(`.lyric-line[data-lidx="${nextIdx}"]`);
    if (lineEl) scrollLyricIntoCenter(container, lineEl, true);
  }
}

function syncNowPlayingControls(): void {
  const host = document.getElementById('np');
  const track = player.current;
  if (!host || !track) return;

  const playBtn = host.querySelector<HTMLElement>('.np-transport [data-act="toggle-play"]');
  if (playBtn) {
    playBtn.innerHTML = icon(player.playing ? 'pause' : 'play_arrow');
    playBtn.title = player.playing ? 'Пауза' : 'Слушать';
  }

  const shuffleBtn = host.querySelector<HTMLElement>('.np-transport [data-act="shuffle"]');
  shuffleBtn?.classList.toggle('toggle-active', player.shuffle);

  const repeatBtn = host.querySelector<HTMLElement>('.np-transport [data-act="repeat"]');
  if (repeatBtn) {
    repeatBtn.classList.toggle('toggle-active', player.repeat !== 'off');
    repeatBtn.innerHTML = icon(player.repeat === 'one' ? 'repeat_one' : 'repeat');
  }

  const favBtn = host.querySelector<HTMLElement>('[data-act="fav"]');
  if (favBtn) {
    favBtn.classList.toggle('is-fav', track.favorite);
    favBtn.innerHTML = icon('favorite', track.favorite ? 'is-filled' : '');
  }

  const muteBtn = host.querySelector<HTMLElement>('.np-actions [data-act="mute"]');
  if (muteBtn) {
    muteBtn.innerHTML = icon(player.volume === 0 ? 'volume_off' : 'volume_up');
  }

  const chameleonBtn = host.querySelector<HTMLElement>('.np-actions [data-act="toggle-chameleon"]');
  if (chameleonBtn) {
    chameleonBtn.classList.toggle('toggle-active', state.settings.chameleon);
    chameleonBtn.innerHTML = icon('palette', state.settings.chameleon ? 'is-filled' : '');
  }

  const eqBtn = host.querySelector<HTMLElement>('.np-actions [data-act="toggle-eq-pop"]');
  eqBtn?.classList.toggle('toggle-active', state.settings.eqEnabled);

  const vizBtn = host.querySelector<HTMLElement>('.np-actions [data-act="cycle-viz"]');
  if (vizBtn) {
    const on = state.settings.vizMode !== 'off';
    vizBtn.classList.toggle('toggle-active', on);
    vizBtn.title = on ? 'Живой фон: вкл' : 'Живой фон: выкл';
  }
}

function renderNowPlaying(force = false): void {
  const host = document.getElementById('np')!;
  const track = player.current;
  host.classList.toggle('open', state.npOpen);

  if (!track) {
    npTrackId = null;
    npQueueSig = '';
    vibe.stop();
    host.innerHTML = '';
    return;
  }

  if (!state.npOpen) {
    if (force) {
      npTrackId = null;
      npQueueSig = '';
    }
    return;
  }

  const sig = queueSignature();
  if (!force && npTrackId === track.id && npQueueSig === sig && host.querySelector('.np-main')) {
    syncNowPlayingControls();
    return;
  }

  npTrackId = track.id;
  npQueueSig = sig;
  lastLyricIndex = -1;
  const duration = Math.max(1, Math.round(player.duration || track.durationMs));
  const tech = formatTech(track);
  const albumLink = track.album
    ? ` · <span class="link-text" data-act="open-album-by-track" data-id="${esc(track.id)}">${esc(track.album)}</span>`
    : '';

  let body = host.querySelector<HTMLElement>('#np-body');
  let mountedVibe = false;
  if (!host.querySelector('#np-vibe') || !body) {
    host.innerHTML = `
      <canvas class="np-vibe" id="np-vibe" aria-hidden="true"></canvas>
      <div class="np-body" id="np-body" data-tauri-drag-region></div>`;
    body = host.querySelector<HTMLElement>('#np-body')!;
    mountedVibe = true;
  }

  const vibeOn = state.settings.vizMode !== 'off';
  body.innerHTML = `
    <div class="np-backdrop" aria-hidden="true">${
      track.cover ? `<img src="${esc(api.fileUrl(track.cover))}" alt="" decoding="async" />` : ''
    }</div>
    <button class="icon-button np-close" data-act="close-np" title="Свернуть">${icon('keyboard_arrow_down')}</button>

    <div class="np-main">
      <div class="np-art">${
        track.cover
          ? `<img src="${esc(api.fileUrl(track.cover))}" alt="" />`
          : icon('music_note')
      }</div>
      <div class="np-info">
        <div class="np-meta-row">
          <div class="np-meta-text">
            <div class="np-title">${esc(track.title)}</div>
            <div class="np-artist">
              <span class="link-text" data-act="open-artist" data-value="${esc(track.artist)}">${esc(track.artist)}</span>${albumLink}${tech ? ` <span class="np-tech-inline">· ${esc(tech)}</span>` : ''}
            </div>
          </div>
          <div class="np-meta-actions">
            <button class="icon-button${track.favorite ? ' is-fav' : ''}" data-act="fav" data-id="${esc(track.id)}" title="В избранное">
              ${icon('favorite', track.favorite ? 'is-filled' : '')}
            </button>
            <button class="icon-button" data-act="more-current" title="Ещё">${icon('more_horiz')}</button>
          </div>
        </div>

        <div class="np-progress">
          <md-slider id="np-seek" min="0" max="${duration}" value="${Math.round(player.position)}" aria-label="Позиция"></md-slider>
          <div class="np-times"><span id="np-elapsed">0:00</span><span id="np-total">${fmt(duration)}</span></div>
        </div>

        <div class="np-transport">
          <button class="icon-button${player.shuffle ? ' toggle-active' : ''}" data-act="shuffle" title="Перемешать">${icon('shuffle')}</button>
          <button class="icon-button" data-act="prev" title="Предыдущий">${icon('skip_previous', 'is-filled')}</button>
          <button class="play-button" data-act="toggle-play" title="${player.playing ? 'Пауза' : 'Слушать'}">${icon(player.playing ? 'pause' : 'play_arrow')}</button>
          <button class="icon-button" data-act="next" title="Следующий">${icon('skip_next', 'is-filled')}</button>
          <button class="icon-button${player.repeat !== 'off' ? ' toggle-active' : ''}" data-act="repeat" title="Повтор">
            ${icon(player.repeat === 'one' ? 'repeat_one' : 'repeat')}
          </button>
        </div>

        <div class="np-actions">
          <button class="icon-button${state.settings.chameleon ? ' toggle-active' : ''}" data-act="toggle-chameleon" title="Палитра из обложки">
            ${icon('palette', state.settings.chameleon ? 'is-filled' : '')}
          </button>
          <button class="icon-button${vibeOn ? ' toggle-active' : ''}" data-act="cycle-viz" title="${vibeOn ? 'Живой фон: вкл' : 'Живой фон: выкл'}">
            ${icon('auto_awesome')}
          </button>
          <button class="icon-button${state.settings.eqEnabled ? ' toggle-active' : ''}" data-act="toggle-eq-pop" title="Эквалайзер и кроссфейд">
            ${icon('tune')}
          </button>
          <button class="icon-button" data-act="mute" title="Звук">${icon(player.volume === 0 ? 'volume_off' : 'volume_up')}</button>
        </div>
      </div>
    </div>

    <aside class="np-queue"></aside>`;

  renderNowPlayingPanel();
  syncVibe(mountedVibe);

  const seek = sliderOf('np-seek');
  if (seek) {
    seek.addEventListener('input', () => {
      state.draggingSeek = true;
      const elapsed = document.getElementById('np-elapsed');
      if (elapsed) elapsed.textContent = fmt(seek.value);
    });
    seek.addEventListener('change', () => {
      player.seek(Number(seek.value));
      state.draggingSeek = false;
    });
  }
  updateTime();
}

function openNowPlaying(): void {
  if (!player.current || state.npOpen) return;
  state.npOpen = true;
  renderNowPlaying();
  refreshAmbient();
  pushCompanionState(true);
  syncVibe();
}

function closeNowPlaying(): void {
  if (!state.npOpen) return;
  state.npOpen = false;
  document.getElementById('np')?.classList.remove('open');
  vibe.stop();
  refreshAmbient();
  pushCompanionState(true);
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

function go(
  view: View,
  options: { push?: boolean; resetScroll?: boolean; morphEl?: HTMLElement; morphAlbumId?: string } = {},
): void {
  const same = JSON.stringify(view) === JSON.stringify(state.view);
  if (options.push && !same) state.history.push(state.view);
  state.view = view;
  const morph =
    !same && options.morphAlbumId
      ? { el: options.morphEl, albumId: options.morphAlbumId }
      : undefined;
  renderView(options.resetScroll ?? !same, !same, morph);
  if (view.kind === 'stats') void loadListeningStats();
}

const NAV_VIEWS: Record<string, View> = {
  home: { kind: 'home' },
  tracks: { kind: 'tracks' },
  albums: { kind: 'albums' },
  playlists: { kind: 'playlists' },
  favorites: { kind: 'favorites' },
  stats: { kind: 'stats' },
  settings: { kind: 'settings' },
};

function back(): void {
  if (state.npOpen) {
    closeNowPlaying();
    return;
  }
  if (menuOpen()) {
    closeMenu();
    return;
  }
  const leavingAlbumId = state.view.kind === 'album' ? state.view.id : undefined;
  const leavingArt = leavingAlbumId
    ? document.querySelector<HTMLElement>(`.hero-art[data-album-art="${CSS.escape(leavingAlbumId)}"]`) ??
      undefined
    : undefined;
  const previous = state.history.pop();
  const next = previous ?? { kind: 'home' };
  const same = JSON.stringify(next) === JSON.stringify(state.view);
  if (same) return;
  state.view = next;
  renderView(true, true, leavingAlbumId ? { el: leavingArt, albumId: leavingAlbumId } : undefined);
}

function statsRangeCutoff(): number {
  if (state.statsRange === 'all') return 0;
  const days = state.statsRange === '7d' ? 7 : 30;
  return Date.now() - days * 86_400_000;
}

function statsTopTracks(): Track[] {
  const stats = state.stats;
  if (!stats) return [];
  const cutoff = statsRangeCutoff();
  const scores = new Map<string, number>();
  if (state.statsRange === 'all') {
    for (const [id, ms] of Object.entries(stats.listenByTrack)) scores.set(id, ms);
    for (const track of state.tracks) {
      if (track.playCount > 0 && !scores.has(track.id)) scores.set(track.id, 0);
    }
  } else {
    for (const session of stats.sessions) {
      if (session.startedAt < cutoff) continue;
      scores.set(session.trackId, (scores.get(session.trackId) ?? 0) + session.listenedMs);
    }
  }
  return state.tracks
    .filter((track) => scores.has(track.id))
    .sort(
      (a, b) =>
        (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) ||
        b.playCount - a.playCount ||
        a.title.localeCompare(b.title),
    );
}

function recentListenedTracks(): Track[] {
  const stats = state.stats;
  if (!stats) return [];
  const cutoff = statsRangeCutoff();
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const session of [...stats.sessions].sort((a, b) => b.startedAt - a.startedAt)) {
    if (session.startedAt < cutoff || seen.has(session.trackId)) continue;
    seen.add(session.trackId);
    ids.push(session.trackId);
    if (ids.length >= 50) break;
  }
  const byId = new Map(state.tracks.map((track) => [track.id, track]));
  return ids.map((id) => byId.get(id)).filter((track): track is Track => Boolean(track));
}

function resolveQueue(token: string, focusTrackId?: string): Track[] {
  if (token === 'favorites') return state.tracks.filter((track) => track.favorite);
  if (token === 'stats') return statsTopTracks();
  if (token === 'recent') return recentListenedTracks();
  if (token === 'top') {
    return state.tracks
      .filter((track) => track.playCount > 0)
      .sort((a, b) => b.playCount - a.playCount);
  }
  if (token === 'tracks') {
    const list = filteredTracks();
    // When searching or clicking near the tail of the list, append remaining library
    // tracks so playback continues smoothly instead of ending after 1 match.
    if (focusTrackId) {
      const idx = list.findIndex((t) => t.id === focusTrackId);
      const isNarrowed = Boolean(state.search.trim()) || Boolean(state.genreFilter) || state.favoritesOnly;
      if (isNarrowed) {
        const seen = new Set(list.map((t) => t.id));
        const tail = sortTracks(state.tracks, state.trackSort).filter((t) => !seen.has(t.id));
        return [...list, ...tail];
      }
      if (idx >= 0 && list.length > 2 && list.length - idx <= 2) {
        return [...list.slice(idx), ...list.slice(0, idx)];
      }
    }
    return list;
  }
  if (token.startsWith('artist:')) {
    return artistTracks(state.tracks, token.slice('artist:'.length));
  }
  if (token.startsWith('album:')) {
    const album = state.albums.find((item) => item.id === token.slice('album:'.length));
    return album ? albumTracks(album) : [];
  }
  if (token.startsWith('playlist:')) {
    const playlist = state.playlists.find((item) => item.id === token.slice('playlist:'.length));
    return playlist ? playlistTracks(playlist, state.tracks) : [];
  }
  return state.tracks;
}

function filteredTracks(): Track[] {
  const query = state.search.trim().toLowerCase();
  const list = state.tracks.filter((track) => {
    if (state.favoritesOnly && !track.favorite) return false;
    if (state.genreFilter && (track.genre?.trim() ?? '') !== state.genreFilter) return false;
    if (!query) return true;
    return `${track.title} ${track.artist} ${track.album} ${track.genre ?? ''}`.toLowerCase().includes(query);
  });
  return sortTracks(list, state.trackSort);
}

// ---------------------------------------------------------------------------
// Data actions
// ---------------------------------------------------------------------------

function setTracks(tracks: Track[]): void {
  state.tracks = tracks;
  state.albums = groupAlbums(tracks);
  player.reconcile(tracks);
  renderView();
  renderPlayerBar();
}

function applySnapshot(snapshot: { tracks: Track[]; playlists: Playlist[]; settings: Settings }): void {
  state.playlists = snapshot.playlists;
  state.settings = snapshot.settings;
  state.tracks = snapshot.tracks;
  state.albums = groupAlbums(snapshot.tracks);
  player.applySettings(snapshot.settings);
  syncTheme();
  player.reconcile(snapshot.tracks);
  renderView();
  renderPlayerBar();
  renderNowPlaying(true);
}

let settingsTimer = 0;
function persistSettings(): void {
  window.clearTimeout(settingsTimer);
  settingsTimer = window.setTimeout(() => {
    void api.updateSettings({ ...state.settings }).catch((error) => {
      console.error(error);
      snackbar('Не удалось сохранить настройки');
    });
  }, 220);
}

async function addFolder(): Promise<void> {
  try {
    const path = await api.pickFolder();
    if (!path) return;
    state.loading = true;
    renderView();
    const snapshot = await api.addFolder(path);
    state.loading = false;
    applySnapshot(snapshot);
    if (snapshot.tracks.length === 0) {
      snackbar('В папке не нашлось аудиофайлов');
    } else {
      snackbar(`Добавлено ${snapshot.tracks.length} треков`);
    }
  } catch (error) {
    state.loading = false;
    renderView();
    console.error(error);
    snackbar(`Ошибка: ${String(error)}`);
  }
}

async function rescan(): Promise<void> {
  try {
    state.loading = true;
    renderView();
    const tracks = await api.rescan();
    state.loading = false;
    setTracks(tracks);
    snackbar(`Библиотека обновлена: ${tracks.length}`);
  } catch (error) {
    state.loading = false;
    renderView();
    console.error(error);
    snackbar(`Ошибка сканирования: ${String(error)}`);
  }
}

async function toggleFavorite(id: string): Promise<void> {
  try {
    const favorite = await api.toggleFavorite(id);
    const track = state.tracks.find((item) => item.id === id);
    if (track) track.favorite = favorite;
    renderView();
    renderPlayerBar();
    if (state.npOpen) renderNowPlaying();
    pushCompanionState(true);
  } catch (error) {
    console.error(error);
    snackbar('Не удалось обновить избранное');
  }
}

async function createPlaylistFlow(): Promise<void> {
  const result = await dialog({
    headline: 'Новый плейлист',
    body: textField({ label: 'Название', placeholder: 'Например, «Ночная поездка»' }),
    confirm: 'Создать',
  });
  if (!result.confirmed) return;
  const name = result.value || `Плейлист ${state.playlists.length + 1}`;
  try {
    const playlist = await api.createPlaylist(name);
    state.playlists.unshift(playlist);
    renderView();
    snackbar(`Плейлист «${name}» создан`, 'Открыть', () => go({ kind: 'playlist', id: playlist.id }, { push: true }));
  } catch (error) {
    console.error(error);
    snackbar('Не удалось создать плейлист');
  }
}

async function renamePlaylistFlow(id: string): Promise<void> {
  const playlist = state.playlists.find((item) => item.id === id);
  if (!playlist) return;
  const result = await dialog({
    headline: 'Переименовать плейлист',
    body: textField({ label: 'Название', value: playlist.name }),
    confirm: 'Сохранить',
  });
  if (!result.confirmed || !result.value) return;
  try {
    const updated = await api.renamePlaylist(id, result.value);
    const index = state.playlists.findIndex((item) => item.id === id);
    if (index !== -1) state.playlists[index] = updated;
    renderView();
  } catch (error) {
    console.error(error);
    snackbar('Не удалось переименовать плейлист');
  }
}

async function deletePlaylistFlow(id: string): Promise<void> {
  const playlist = state.playlists.find((item) => item.id === id);
  if (!playlist) return;
  const result = await dialog({
    headline: 'Удалить плейлист?',
    body: `<span class="ts-body-medium">«${esc(playlist.name)}» будет удалён. Треки останутся в библиотеке.</span>`,
    confirm: 'Удалить',
    danger: true,
  });
  if (!result.confirmed) return;
  try {
    await api.deletePlaylist(id);
    state.playlists = state.playlists.filter((item) => item.id !== id);
    go({ kind: 'playlists' }, { resetScroll: true });
    snackbar('Плейлист удалён');
  } catch (error) {
    console.error(error);
    snackbar('Не удалось удалить плейлист');
  }
}

async function addToPlaylist(id: string, trackId: string): Promise<void> {
  try {
    const updated = await api.addToPlaylist(id, [trackId]);
    const index = state.playlists.findIndex((item) => item.id === id);
    if (index !== -1) state.playlists[index] = updated;
    renderView();
    snackbar(`Добавлено в «${updated.name}»`);
  } catch (error) {
    console.error(error);
    snackbar('Не удалось добавить трек');
  }
}

async function removeFromPlaylist(id: string, trackId: string): Promise<void> {
  try {
    const updated = await api.removeFromPlaylist(id, trackId);
    const index = state.playlists.findIndex((item) => item.id === id);
    if (index !== -1) state.playlists[index] = updated;
    renderView();
    snackbar('Трек убран из плейлиста');
  } catch (error) {
    console.error(error);
    snackbar('Не удалось убрать трек');
  }
}

async function removeFolder(path: string): Promise<void> {
  try {
    state.loading = true;
    renderView();
    const snapshot = await api.removeFolder(path);
    state.loading = false;
    applySnapshot(snapshot);
  } catch (error) {
    state.loading = false;
    renderView();
    console.error(error);
    snackbar('Не удалось убрать папку');
  }
}

function setMode(mode: Settings['mode']): void {
  state.settings.mode = mode;
  syncTheme();
  persistSettings();
  renderView();
  renderPlayerBar();
  (document.getElementById('top-theme') as HTMLElement).innerHTML = icon(
    isDarkNow(mode) ? 'light_mode' : 'dark_mode',
  );
}

function setSeed(seed: string): void {
  state.settings.seed = seed;
  state.settings.chameleon = false;
  syncTheme();
  persistSettings();
  renderView();
  if (state.npOpen) syncNowPlayingControls();
}

function toggleChameleon(): void {
  state.settings.chameleon = !state.settings.chameleon;
  syncTheme();
  persistSettings();
  if (state.view.kind === 'settings') renderView();
  if (state.npOpen) syncNowPlayingControls();
  snackbar(
    state.settings.chameleon
      ? 'Хамелеон включён — палитра подстраивается под обложку'
      : 'Хамелеон выключен — возвращён выбранный цвет',
  );
}

function renderEqPopover(): void {
  const host = document.getElementById('eq-popover');
  if (!host) return;
  host.hidden = !state.eqOpen;
  if (!state.eqOpen) return;
  host.innerHTML = `
    <div class="eq-popover-head">
      <span class="ts-title-small">Звук и DSP</span>
      <button class="icon-button" data-act="toggle-eq-pop" title="Закрыть">${icon('close')}</button>
    </div>
    ${eqPanelHtml(state.settings)}
  `;
}

function closeEqPopover(): void {
  if (!state.eqOpen) return;
  state.eqOpen = false;
  renderEqPopover();
}

function syncDspUi(): void {
  player.setCrossfade(state.settings.crossfadeSecs);
  player.setEq(state.settings.eqEnabled, state.settings.eqGains);
  player.setNormalize(state.settings.normalize);
  persistSettings();
  renderEqPopover();
  pushCompanionState(true);
  if (state.view.kind === 'settings') renderView();
  if (state.npOpen) syncNowPlayingControls();
  document.querySelectorAll<HTMLElement>('[data-act="toggle-eq-pop"]').forEach((btn) => {
    btn.classList.toggle('toggle-active', state.settings.eqEnabled);
  });
}

function mergeUpdatedTracks(updatedList: Track[]): void {
  if (updatedList.length === 0) return;
  const byId = new Map(updatedList.map((t) => [t.id, t]));
  state.tracks = state.tracks.map((t) => byId.get(t.id) ?? t);
  state.albums = groupAlbums(state.tracks);
  player.updateTrackMeta(updatedList);
  renderView();
  renderPlayerBar();
  if (state.npOpen) renderNowPlaying(true);
  refreshAmbient();
  pushCompanionState(true);
}

function mountCustomDialog(
  headline: string,
  bodyHtml: string,
  confirmLabel = 'Сохранить',
  cancelLabel: string | null = 'Отмена',
  wide = false,
): {
  node: HTMLElement & { show: () => Promise<void>; close: (v?: string) => Promise<void>; returnValue: string };
  finish: Promise<boolean>;
} {
  const node = document.createElement('md-dialog') as unknown as HTMLElement & {
    show: () => Promise<void>;
    close: (value?: string) => Promise<void>;
    returnValue: string;
  };
  if (wide || bodyHtml.includes('tag-form')) node.classList.add('dialog-wide');
  node.innerHTML = `
    <div slot="headline" class="ts-headline-small">${esc(headline)}</div>
    <div slot="content" class="dialog-body">${bodyHtml}</div>
    <div slot="actions">
      ${cancelLabel ? `<md-text-button data-dlg="cancel">${esc(cancelLabel)}</md-text-button>` : ''}
      <md-filled-button data-dlg="ok">${esc(confirmLabel)}</md-filled-button>
    </div>`;
  document.body.appendChild(node);
  node.querySelectorAll<HTMLElement>('[data-dlg]').forEach((btn) => {
    btn.addEventListener('click', () => void node.close(btn.dataset.dlg));
  });
  const finish = new Promise<boolean>((resolve) => {
    node.addEventListener('closed', () => {
      const ok = node.returnValue === 'ok';
      node.remove();
      resolve(ok);
    });
  });
  void node.show();
  return { node, finish };
}

function splitArtistTitleFilename(base: string): { artist: string; title: string } | null {
  for (const sep of [' — ', ' – ', ' - ', '—', '–']) {
    const idx = base.indexOf(sep);
    if (idx > 0 && idx + sep.length < base.length) {
      return {
        artist: base.slice(0, idx).trim(),
        title: base.slice(idx + sep.length).trim(),
      };
    }
  }
  const hyphen = base.indexOf('-');
  if (hyphen > 0 && hyphen + 1 < base.length) {
    return {
      artist: base.slice(0, hyphen).trim(),
      title: base.slice(hyphen + 1).trim(),
    };
  }
  return null;
}

async function editTagsFlow(track: Track): Promise<void> {
  const body = `
    <div class="tag-form">
      <div class="tag-form-bar">
        <span class="ts-body-small muted truncate" title="${esc(track.path)}">${esc(track.path.split('/').pop() ?? track.path)}</span>
        <div class="tag-form-actions">
          <md-text-button type="button" id="tag-from-file">Из имени файла</md-text-button>
          <md-text-button type="button" id="tag-swap">Поменять ↔</md-text-button>
        </div>
      </div>
      <label class="tag-field"><span>Название</span><input id="tag-title" value="${esc(track.title)}" /></label>
      <label class="tag-field"><span>Исполнитель</span><input id="tag-artist" value="${esc(track.artist)}" /></label>
      <label class="tag-field"><span>Альбом</span><input id="tag-album" value="${esc(track.album)}" /></label>
      <label class="tag-field"><span>Исполнитель альбома</span><input id="tag-aa" value="${esc(track.albumArtist)}" /></label>
      <div class="tag-row-3">
        <label class="tag-field"><span>Жанр</span><input id="tag-genre" value="${esc(track.genre ?? '')}" /></label>
        <label class="tag-field"><span>Год</span><input id="tag-year" type="number" value="${track.year ?? ''}" /></label>
        <label class="tag-field"><span>№</span><input id="tag-num" type="number" value="${track.trackNo ?? ''}" /></label>
      </div>
    </div>`;

  const { node, finish } = mountCustomDialog('Исправить теги файла', body, 'Записать в файл');
  const titleEl = node.querySelector<HTMLInputElement>('#tag-title')!;
  const artistEl = node.querySelector<HTMLInputElement>('#tag-artist')!;
  const albumEl = node.querySelector<HTMLInputElement>('#tag-album')!;
  const aaEl = node.querySelector<HTMLInputElement>('#tag-aa')!;
  const genreEl = node.querySelector<HTMLInputElement>('#tag-genre')!;
  const yearEl = node.querySelector<HTMLInputElement>('#tag-year')!;
  const numEl = node.querySelector<HTMLInputElement>('#tag-num')!;

  node.querySelector('#tag-from-file')?.addEventListener('click', () => {
    const base = (track.path.split(/[\\/]/).pop() ?? '').replace(/\.[^.]+$/, '').trim();
    const parts = splitArtistTitleFilename(base);
    if (!parts) {
      snackbar('В имени файла не найден разделитель (например «Исполнитель - Название»)');
      return;
    }
    artistEl.value = parts.artist;
    titleEl.value = parts.title;
    if (!aaEl.value.trim() || aaEl.value === track.albumArtist) aaEl.value = parts.artist;
  });

  node.querySelector('#tag-swap')?.addEventListener('click', () => {
    const tmp = titleEl.value;
    titleEl.value = artistEl.value;
    artistEl.value = tmp;
    if (aaEl.value === tmp || !aaEl.value.trim()) aaEl.value = artistEl.value;
  });

  const ok = await finish;
  if (!ok) return;

  const yearNum = Number(yearEl.value);
  const trackNum = Number(numEl.value);
  try {
    const updated = await api.updateTags({
      path: track.path,
      title: titleEl.value.trim() || track.title,
      artist: artistEl.value.trim() || track.artist,
      album: albumEl.value.trim() || track.album,
      albumArtist: aaEl.value.trim() || artistEl.value.trim() || track.albumArtist,
      genre: genreEl.value.trim() || null,
      year: yearEl.value.trim() && Number.isFinite(yearNum) ? yearNum : null,
      trackNo: numEl.value.trim() && Number.isFinite(trackNum) ? trackNum : null,
    });
    lyricsCache.delete(track.id);
    mergeUpdatedTracks([updated]);
    snackbar('Теги записаны в файл');
  } catch (error) {
    console.error(error);
    snackbar(`Не удалось записать теги: ${String(error)}`);
  }
}

async function batchArtistFlow(paths: string[], currentArtist: string): Promise<void> {
  if (paths.length === 0) return;
  const body = `
    <div class="tag-form">
      <div class="ts-body-small muted">Будет обновлено треков: ${paths.length}</div>
      <label class="tag-field"><span>Исполнитель</span><input id="batch-artist" value="${esc(currentArtist)}" /></label>
      <label class="tag-field"><span>Исполнитель альбома (опц.)</span><input id="batch-aa" value="${esc(currentArtist)}" /></label>
    </div>`;

  const { node, finish } = mountCustomDialog('Исправить исполнителя', body, 'Применить ко всем');
  const artistEl = node.querySelector<HTMLInputElement>('#batch-artist')!;
  const aaEl = node.querySelector<HTMLInputElement>('#batch-aa')!;

  const ok = await finish;
  if (!ok || !artistEl.value.trim()) return;

  try {
    const updated = await api.batchUpdateArtist(
      paths,
      artistEl.value.trim(),
      aaEl.value.trim() || null,
    );
    mergeUpdatedTracks(updated);
    if (state.view.kind === 'artist') {
      state.view = { kind: 'artist', name: artistEl.value.trim() };
      renderView();
    }
    snackbar(`Обновлён исполнитель у ${updated.length} треков`);
  } catch (error) {
    console.error(error);
    snackbar(`Ошибка обновления тегов: ${String(error)}`);
  }
}

async function searchLyricsCustomFlow(track: Track): Promise<void> {
  const clean = cleanTrackQuery(track.artist, track.title);
  const saved = loadSavedLyricQuery(track.id);
  const initArtist = saved?.artist || clean.artist;
  const initTitle = saved?.title || clean.title;
  const body = `
    <div class="tag-form">
      <div class="tag-form-bar">
        <span class="ts-body-small muted">Сначала показываются варианты с таймкодами (LRCLIB)</span>
        <md-text-button type="button" id="lyr-swap">Поменять ↔</md-text-button>
      </div>
      <div class="lyrics-search-row">
        <label class="tag-field"><span>Исполнитель</span><input id="lyr-artist" value="${esc(initArtist)}" /></label>
        <label class="tag-field"><span>Название</span><input id="lyr-title" value="${esc(initTitle)}" /></label>
        <md-filled-tonal-button type="button" id="lyr-go">Искать</md-filled-tonal-button>
      </div>
      <label class="imp-check">
        <input type="checkbox" id="lyr-save-tags" />
        <span>Также обновить теги трека этим названием и исполнителем</span>
      </label>
      <div class="lrclib-status" id="lyr-status">Идёт поиск вариантов…</div>
      <div class="lrclib-list" id="lyr-results"></div>
    </div>`;

  const { node } = mountCustomDialog('Поиск текста песни', body, 'Закрыть', null);
  node.classList.add('dialog-wide');
  const artistEl = node.querySelector<HTMLInputElement>('#lyr-artist')!;
  const titleEl = node.querySelector<HTMLInputElement>('#lyr-title')!;
  const saveTagsEl = node.querySelector<HTMLInputElement>('#lyr-save-tags')!;
  const goBtn = node.querySelector<HTMLButtonElement>('#lyr-go')!;
  const statusEl = node.querySelector<HTMLElement>('#lyr-status')!;
  const resultsEl = node.querySelector<HTMLElement>('#lyr-results')!;

  node.querySelector('#lyr-swap')?.addEventListener('click', () => {
    const t = artistEl.value;
    artistEl.value = titleEl.value;
    titleEl.value = t;
  });

  const runSearch = async () => {
    saveLyricQuery(track.id, artistEl.value, titleEl.value);
    statusEl.className = 'lrclib-status';
    statusEl.textContent = 'Ищу в LRCLIB…';
    resultsEl.innerHTML = '';
    const list = await searchLrclibCandidates(artistEl.value, titleEl.value, track.durationMs);
    if (list.length === 0) {
      statusEl.className = 'lrclib-status no-sync';
      statusEl.textContent = 'Вариантов не найдено — попробуй убрать лишние слова';
      resultsEl.innerHTML = '';
      return;
    }

    const syncedCount = list.filter((c) => Boolean(c.syncedLyrics?.trim())).length;
    const plainCount = list.length - syncedCount;
    if (syncedCount > 0) {
      statusEl.className = 'lrclib-status has-sync';
      statusEl.textContent = `Есть таймкоды: ${syncedCount} · без таймкодов: ${plainCount}`;
    } else {
      statusEl.className = 'lrclib-status no-sync';
      statusEl.textContent = `Таймкодов нет — найдены только обычные тексты (${plainCount})`;
    }

    resultsEl.innerHTML = list
      .slice(0, 16)
      .map((item, i) => {
        const hasSynced = Boolean(item.syncedLyrics?.trim());
        const dur = item.duration ? ` · ${fmt(item.duration * 1000)}` : '';
        return `
      <button class="lrclib-item" type="button" data-cand="${i}">
        <span class="lrclib-main">
          <strong>${esc(item.trackName)}</strong>
          <span class="ts-body-small muted">${esc(item.artistName)}${item.albumName ? ` · ${esc(item.albumName)}` : ''}${dur}</span>
        </span>
        <span class="lrclib-badge ${hasSynced ? 'synced' : 'plain'}">${hasSynced ? 'LRC · с таймкодами' : 'Без таймкодов'}</span>
      </button>`;
      })
      .join('');

    resultsEl.querySelectorAll<HTMLElement>('[data-cand]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const picked = list[Number(btn.dataset.cand)];
        const raw = picked?.syncedLyrics?.trim() || picked?.plainLyrics?.trim();
        if (!raw) return;
        saveLyricQuery(track.id, artistEl.value, titleEl.value);
        try {
          await api.saveLyrics(track.path, raw);
        } catch {
          // Non-fatal cache error.
        }
        lyricsCache.set(track.id, { parsed: parseLyrics(raw), source: 'lrclib' });

        if (saveTagsEl.checked) {
          const nextTitle = titleEl.value.trim() || track.title;
          const nextArtist = artistEl.value.trim() || track.artist;
          if (nextTitle !== track.title || nextArtist !== track.artist) {
            try {
              const updated = await api.updateTags({
                path: track.path,
                title: nextTitle,
                artist: nextArtist,
                album: track.album,
                albumArtist: nextArtist,
                genre: track.genre ?? null,
                year: track.year ?? null,
                trackNo: track.trackNo ?? null,
              });
              mergeUpdatedTracks([updated]);
            } catch {
              // Keep saved lyrics even if tag write fails.
            }
          }
        }

        if (player.current?.id === track.id && state.npTab === 'lyrics') renderNowPlayingPanel();
        void node.close('cancel');
        snackbar(saveTagsEl.checked ? 'Текст и теги сохранены' : 'Текст сохранён');
      });
    });
  };

  goBtn.addEventListener('click', () => void runSearch());
  for (const field of [artistEl, titleEl]) {
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void runSearch();
      }
    });
  }
  void runSearch();
}

async function editLyricsFlow(track: Track): Promise<void> {
  let existing = '';
  try {
    const payload = await api.getLyrics(track.path);
    existing = payload.text;
  } catch {
    existing = '';
  }

  const body = `
    <div class="tag-form">
      <div class="ts-body-small muted">Поддерживаются как обычный текст, так и таймкоды формата [00:15.20]</div>
      <textarea class="lyrics-edit-area" id="lyr-raw" placeholder="[00:12.00] Первая строка...">${esc(existing)}</textarea>
    </div>`;

  const { node, finish } = mountCustomDialog(`Текст: ${track.title}`, body, 'Сохранить');
  const area = node.querySelector<HTMLTextAreaElement>('#lyr-raw')!;
  const ok = await finish;
  if (!ok) return;

  const text = area.value.trim();
  try {
    await api.saveLyrics(track.path, text);
    lyricsCache.set(track.id, { parsed: parseLyrics(text), source: text ? 'cache' : 'none' });
    if (player.current?.id === track.id && state.npTab === 'lyrics') renderNowPlayingPanel();
    snackbar(text ? 'Текст сохранён' : 'Текст очищен');
  } catch (error) {
    console.error(error);
    snackbar('Не удалось сохранить текст');
  }
}

async function importM3uFlow(): Promise<void> {
  try {
    const src = await api.pickM3u();
    if (!src) return;
    const res = await api.importM3u(src);
    state.tracks = res.tracks;
    state.albums = groupAlbums(res.tracks);
    state.playlists.unshift(res.playlist);
    go({ kind: 'playlist', id: res.playlist.id }, { push: true, resetScroll: true });
    snackbar(`Импортирован «${res.playlist.name}» (${res.playlist.tracks.length})`);
  } catch (error) {
    console.error(error);
    snackbar(`Не удалось импортировать плейлист: ${String(error)}`);
  }
}

async function exportM3uFlow(playlistId: string): Promise<void> {
  const playlist = state.playlists.find((p) => p.id === playlistId);
  if (!playlist) return;
  try {
    const dest = await api.saveM3u(playlist.name);
    if (!dest) return;
    const count = await api.exportM3u(playlist.id, dest);
    snackbar(`Экспортировано треков: ${count}`);
  } catch (error) {
    console.error(error);
    snackbar(`Не удалось экспортировать: ${String(error)}`);
  }
}

function triggerPalette(): void {
  openPalette({
    tracks: state.tracks,
    albums: state.albums,
    playlists: state.playlists,
    commands: [
      {
        id: 'play-pause',
        label: player.playing ? 'Пауза' : 'Продолжить воспроизведение',
        icon: player.playing ? 'pause' : 'play_arrow',
        hint: 'Space',
        run: () => player.toggle(),
      },
      {
        id: 'next',
        label: 'Следующий трек',
        icon: 'skip_next',
        run: () => player.next(false),
      },
      {
        id: 'prev',
        label: 'Предыдущий трек',
        icon: 'skip_previous',
        run: () => player.previous(),
      },
      {
        id: 'np',
        label: state.npOpen ? 'Свернуть Now Playing' : 'Открыть Now Playing',
        icon: 'open_in_full',
        run: () => (state.npOpen ? closeNowPlaying() : openNowPlaying()),
      },
      {
        id: 'chameleon',
        label: state.settings.chameleon ? 'Выключить Хамелеон' : 'Включить Хамелеон (палитра из обложки)',
        icon: 'palette',
        run: () => toggleChameleon(),
      },
      {
        id: 'theme',
        label: isDarkNow(state.settings.mode) ? 'Светлая тема' : 'Тёмная тема',
        icon: isDarkNow(state.settings.mode) ? 'light_mode' : 'dark_mode',
        run: () => setMode(isDarkNow(state.settings.mode) ? 'light' : 'dark'),
      },
      ...NAV_LAYOUT_ORDER.filter((layout) => layout !== state.navLayout).map((layout) => ({
        id: `nav-${layout}`,
        label: `Навигация: ${NAV_LAYOUT_LABEL[layout].toLowerCase()}`,
        icon: NAV_LAYOUT_ICON[layout],
        run: () => setNavLayout(layout),
      })),
      {
        id: 'shuffle-all',
        label: 'Перемешать всю библиотеку',
        icon: 'shuffle',
        run: () => {
          if (!player.shuffle) {
            player.setShuffle(true);
            state.settings.shuffle = true;
            persistSettings();
          }
          if (state.tracks.length) player.setQueue(state.tracks, 0, true);
        },
      },
      {
        id: 'eq',
        label: 'Эквалайзер и кроссфейд',
        icon: 'tune',
        run: () => {
          state.eqOpen = !state.eqOpen;
          renderEqPopover();
        },
      },
      {
        id: 'import-media',
        label: 'Скачать с YouTube / Spotify / Яндекс…',
        icon: 'cloud_download',
        run: () => void openImportFlow(),
      },
      {
        id: 'companion',
        label: 'iPhone Companion (QR-пульт, стрим, караоке)…',
        icon: 'devices',
        run: () => showCompanionModal(),
      },
      ...(IS_MAC && player.current
        ? [
            {
              id: 'airdrop-current',
              label: `AirDrop: «${player.current.title}»`,
              icon: 'ios_share',
              run: () => {
                if (player.current) void sendToAirdrop([player.current.path], player.current.title);
              },
            },
          ]
        : []),
      {
        id: 'check-clip',
        label: 'Проверить ссылку в буфере обмена (iPhone)',
        icon: 'link',
        run: () => void checkUniversalClipboard(true),
      },
      {
        id: 'deps-setup',
        label: 'Компоненты загрузки (yt-dlp / FFmpeg / Deno)…',
        icon: 'downloading',
        run: () => void openDepsSetupFlow(),
      },
      {
        id: 'check-update',
        label: 'Проверить обновления…',
        icon: 'system_update_alt',
        run: () => void checkForUpdate({ silent: false, openDialogIfAvailable: true }),
      },
      {
        id: 'settings',
        label: 'Настройки',
        icon: 'settings',
        run: () => go({ kind: 'settings' }, { resetScroll: true }),
      },
      {
        id: 'rescan',
        label: 'Обновить библиотеку',
        icon: 'refresh',
        run: () => void rescan(),
      },
    ],
    onPlayTrack: (track) => player.playRow(state.tracks, track.id),
    onOpenAlbum: (album) => go({ kind: 'album', id: album.id }, { push: true, resetScroll: true }),
    onOpenPlaylist: (pl) => go({ kind: 'playlist', id: pl.id }, { push: true, resetScroll: true }),
  });
}

// ---------------------------------------------------------------------------
// Menus
// ---------------------------------------------------------------------------

function trackMenu(trackId: string, x: number, y: number): void {
  const track = state.tracks.find((item) => item.id === trackId);
  if (!track) return;
  openMenuAt(
    x,
    y,
    `
      <button class="menu-item" data-act="menu-play" data-id="${esc(track.id)}">${icon('play_arrow')}Слушать</button>
      <button class="menu-item" data-act="menu-queue" data-id="${esc(track.id)}">${icon('queue_play_next')}Играть следующим</button>
      <button class="menu-item" data-act="menu-add" data-id="${esc(track.id)}">${icon('playlist_add')}Добавить в плейлист</button>
      <div class="menu-sep"></div>
      <button class="menu-item" data-act="edit-tags" data-id="${esc(track.id)}">${icon('edit')}Исправить теги…</button>
      <button class="menu-item" data-act="open-artist" data-value="${esc(track.artist)}">${icon('person')}К исполнителю</button>
      ${IS_MAC ? `<button class="menu-item" data-act="airdrop-track" data-id="${esc(track.id)}">${icon('ios_share')}Отправить на iPhone (AirDrop)</button>` : ''}
      <button class="menu-item" data-act="reveal" data-path="${esc(track.path)}">${icon('folder_open')}Показать в Finder</button>
    `,
  );
}

function addToPlaylistMenu(trackId: string, x: number, y: number): void {
  openMenuAt(
    x,
    y,
    `
      <div class="menu-label">Добавить в плейлист</div>
      <button class="menu-item" data-act="menu-new-playlist" data-id="${esc(trackId)}">${icon('add')}Новый плейлист…</button>
      ${state.playlists.length ? '<div class="menu-sep"></div>' : ''}
      ${state.playlists
        .map(
          (playlist) => `
        <button class="menu-item" data-act="menu-add-to" data-id="${esc(trackId)}" data-playlist="${playlist.id}">
          ${icon('queue_music')}<span class="truncate">${esc(playlist.name)}</span>
        </button>`,
        )
        .join('')}
    `,
  );
}

// ---------------------------------------------------------------------------
// Click handling
// ---------------------------------------------------------------------------

interface ActElement extends HTMLElement {
  dataset: DOMStringMap & {
    act?: string;
    id?: string;
    view?: string;
    queue?: string;
    path?: string;
    filter?: string;
    value?: string;
    playlist?: string;
    index?: string;
    ms?: string;
  };
}

document.addEventListener('click', (event) => {
  const rawTarget = event.target as HTMLElement | null;
  if (state.eqOpen && !rawTarget?.closest('#eq-popover') && !rawTarget?.closest('[data-act="toggle-eq-pop"]')) {
    closeEqPopover();
  }
  const target = rawTarget?.closest<ActElement>('[data-act]');
  if (menuOpen() && !target) closeMenu();
  if (!target) return;

  const act = target.dataset.act!;
  const id = target.dataset.id ?? '';
  const rect = target.getBoundingClientRect();

  switch (act) {
    case 'nav':
      closeMenu();
      state.favoritesOnly = false;
      state.genreFilter = '';
      state.search = '';
      (document.getElementById('search-input') as HTMLInputElement).value = '';
      go(NAV_VIEWS[target.dataset.view ?? 'home'] ?? { kind: 'home' }, { resetScroll: true });
      break;

    case 'back':
      back();
      break;

    case 'stats-range': {
      const value = target.dataset.value;
      if (value === '7d' || value === '30d' || value === 'all') {
        state.statsRange = value;
        localStorage.setItem('phonon.statsRange', value);
        renderView(false);
      }
      break;
    }

    case 'open-album': {
      const albumId = target.dataset.id;
      if (!albumId) break;
      const morphEl =
        target
          .closest('.album-card, .hero-card')
          ?.querySelector<HTMLElement>(`[data-album-art="${CSS.escape(albumId)}"]`) ?? undefined;
      go({ kind: 'album', id: albumId }, { push: true, resetScroll: true, morphEl, morphAlbumId: albumId });
      break;
    }

    case 'open-album-by-track': {
      const track = state.tracks.find((item) => item.id === id) ?? player.current;
      if (!track) break;
      if (state.npOpen) closeNowPlaying();
      go({ kind: 'album', id: albumIdOf(track) }, { push: true, resetScroll: true });
      break;
    }

    case 'open-artist': {
      const name = target.dataset.value?.trim();
      if (!name) break;
      closeMenu();
      if (state.npOpen) closeNowPlaying();
      go({ kind: 'artist', name }, { push: true, resetScroll: true });
      break;
    }

    case 'shuffle-artist': {
      const name = target.dataset.value ?? '';
      const list = artistTracks(state.tracks, name);
      if (!list.length) break;
      if (!player.shuffle) {
        player.setShuffle(true);
        state.settings.shuffle = true;
        persistSettings();
      }
      player.setQueue(list, 0, true);
      break;
    }

    case 'batch-artist': {
      const name = target.dataset.value ?? '';
      const paths = artistTracks(state.tracks, name).map((t) => t.path);
      void batchArtistFlow(paths, name);
      break;
    }

    case 'batch-album-artist': {
      closeMenu();
      const album = state.albums.find((a) => a.id === id);
      if (album) {
        void batchArtistFlow(
          album.tracks.map((t) => t.path),
          album.artist,
        );
      }
      break;
    }

    case 'edit-tags': {
      closeMenu();
      const track = state.tracks.find((t) => t.id === id) ?? player.current;
      if (track) void editTagsFlow(track);
      break;
    }

    case 'pick-genre': {
      state.genreFilter = target.dataset.value ?? '';
      state.favoritesOnly = false;
      go({ kind: 'tracks' }, { push: true, resetScroll: true });
      break;
    }

    case 'genre': {
      state.genreFilter = target.dataset.value ?? '';
      refreshTracksContent();
      break;
    }

    case 'import-m3u':
      void importM3uFlow();
      break;

    case 'export-m3u':
      closeMenu();
      void exportM3uFlow(id);
      break;

    case 'open-playlist':
      if (target.dataset.id) go({ kind: 'playlist', id: target.dataset.id }, { push: true, resetScroll: true });
      break;

    case 'play-row': {
      const queue = resolveQueue(target.dataset.queue ?? 'tracks', id);
      if (queue.length) player.playRow(queue, id);
      break;
    }

    case 'play-list': {
      const queue = resolveQueue(target.dataset.queue ?? 'tracks');
      if (queue.length) player.setQueue(queue, 0, true);
      break;
    }

    case 'play-album': {
      const album = state.albums.find((item) => item.id === id);
      if (album) player.setQueue(albumTracks(album), 0, true);
      break;
    }

    case 'shuffle-album': {
      const album = state.albums.find((item) => item.id === id);
      if (!album) return;
      if (!player.shuffle) {
        player.setShuffle(true);
        state.settings.shuffle = true;
        persistSettings();
      }
      player.setQueue(albumTracks(album), 0, true);
      break;
    }

    case 'play-playlist': {
      const playlist = state.playlists.find((item) => item.id === id);
      if (!playlist) return;
      const tracks = playlistTracks(playlist, state.tracks);
      if (tracks.length) player.setQueue(tracks, 0, true);
      break;
    }

    case 'toggle-play':
      player.toggle();
      break;

    case 'prev':
      player.previous();
      break;

    case 'next':
      player.next();
      break;

    case 'shuffle': {
      player.setShuffle(!player.shuffle);
      state.settings.shuffle = player.shuffle;
      persistSettings();
      snackbar(player.shuffle ? 'Перемешивание включено' : 'Перемешивание выключено');
      break;
    }

    case 'repeat': {
      const mode = player.cycleRepeat();
      state.settings.repeat = mode;
      persistSettings();
      snackbar(
        mode === 'off' ? 'Повтор выключен' : mode === 'all' ? 'Повтор всей очереди' : 'Повтор одного трека',
      );
      renderPlayerBar();
      if (state.npOpen) renderNowPlaying();
      break;
    }

    case 'mute': {
      if (player.volume > 0) {
        player.setVolume(0);
        state.settings.volume = 0;
      } else {
        player.setVolume(0.85);
        state.settings.volume = 0.85;
      }
      persistSettings();
      renderPlayerBar();
      if (state.npOpen) renderNowPlaying();
      break;
    }

    case 'fav':
      void toggleFavorite(id);
      break;

    case 'more':
      event.stopPropagation();
      trackMenu(id, rect.left + rect.width / 2, rect.bottom + 6);
      break;

    case 'more-current':
      if (player.current) {
        trackMenu(player.current.id, rect.left + rect.width / 2, rect.bottom + 6);
      }
      break;

    case 'album-menu': {
      const album = state.albums.find((item) => item.id === id);
      if (!album) return;
      const first = albumTracks(album)[0];
      openMenuAt(
        rect.left,
        rect.bottom + 6,
        `
          <button class="menu-item" data-act="play-album" data-id="${album.id}">${icon('play_arrow')}Слушать альбом</button>
          <button class="menu-item" data-act="shuffle-album" data-id="${album.id}">${icon('shuffle')}Перемешать</button>
          <button class="menu-item" data-act="batch-album-artist" data-id="${album.id}">${icon('edit')}Исправить исполнителя…</button>
          ${IS_MAC ? `<button class="menu-item" data-act="airdrop-album" data-id="${album.id}">${icon('ios_share')}Отправить альбом на iPhone (AirDrop)</button>` : ''}
          ${first ? `<div class="menu-sep"></div><button class="menu-item" data-act="reveal" data-path="${esc(first.path)}">${icon('folder_open')}Показать в Finder</button>` : ''}
        `,
      );
      break;
    }

    case 'playlist-menu':
      openMenuAt(
        rect.left,
        rect.bottom + 6,
        `
          <button class="menu-item" data-act="rename-playlist" data-id="${id}">${icon('edit')}Переименовать</button>
          ${IS_MAC ? `<button class="menu-item" data-act="airdrop-playlist" data-id="${id}">${icon('ios_share')}Отправить плейлист на iPhone (AirDrop)</button>` : ''}
          <button class="menu-item" data-act="export-m3u" data-id="${id}">${icon('ios_share')}Экспорт .m3u8</button>
          <div class="menu-sep"></div>
          <button class="menu-item danger" data-act="delete-playlist" data-id="${id}">${icon('delete')}Удалить плейлист</button>
        `,
      );
      break;

    case 'menu-play':
      if (id) player.jumpTo(id);
      else if (player.current) player.play();
      closeMenu();
      break;

    case 'menu-queue': {
      const track = state.tracks.find((item) => item.id === id);
      if (track) {
        const result = player.playNext(track);
        snackbar(
          result === 'current'
            ? 'Этот трек уже играет'
            : result === 'started'
              ? `Включён «${track.title}»`
              : 'Трек заиграет следующим',
        );
      }
      closeMenu();
      break;
    }

    case 'menu-add':
      addToPlaylistMenu(id, rect.left, rect.top);
      break;

    case 'menu-add-to':
      void addToPlaylist(target.dataset.playlist ?? '', id);
      closeMenu();
      break;

    case 'menu-new-playlist':
      closeMenu();
      void (async () => {
        const result = await dialog({
          headline: 'Новый плейлист',
          body: textField({ label: 'Название', placeholder: 'Например, «В дорогу»' }),
          confirm: 'Создать',
        });
        if (!result.confirmed) return;
        const name = result.value || `Плейлист ${state.playlists.length + 1}`;
        try {
          const playlist = await api.createPlaylist(name);
          state.playlists.unshift(playlist);
          const updated = await api.addToPlaylist(playlist.id, [id]);
          const index = state.playlists.findIndex((item) => item.id === playlist.id);
          if (index !== -1) state.playlists[index] = updated;
          renderView();
          snackbar(`Добавлено в «${name}»`);
        } catch (error) {
          console.error(error);
          snackbar('Не удалось создать плейлист');
        }
      })();
      break;

    case 'reveal':
      if (target.dataset.path) void api.reveal(target.dataset.path);
      closeMenu();
      break;

    case 'new-playlist':
      void createPlaylistFlow();
      break;

    case 'rename-playlist':
      void renamePlaylistFlow(id);
      closeMenu();
      break;

    case 'delete-playlist':
      void deletePlaylistFlow(id);
      closeMenu();
      break;

    case 'pl-remove':
      void removeFromPlaylist(target.dataset.playlist ?? '', id);
      break;

    case 'add-folder':
      void addFolder();
      break;

    case 'remove-folder':
      void removeFolder(target.dataset.value ?? '');
      break;

    case 'rescan':
      void rescan();
      break;

    case 'mode':
      setMode((target.dataset.value ?? 'system') as Settings['mode']);
      break;

    case 'nav-layout': {
      const next = target.dataset.value as NavLayout | undefined;
      if (next && NAV_LAYOUT_ORDER.includes(next)) setNavLayout(next);
      break;
    }

    case 'seed':
      if (target.dataset.value) setSeed(target.dataset.value);
      break;

    case 'toggle-chameleon':
      toggleChameleon();
      break;

    case 'toggle-theme':
      setMode(isDarkNow(state.settings.mode) ? 'light' : 'dark');
      break;

    case 'filter': {
      const filter = target.dataset.filter ?? 'all';
      state.favoritesOnly = filter === 'favorites';
      refreshTracksContent();
      break;
    }

    case 'albums-mode': {
      state.albumsShowSingles = target.dataset.value === 'all';
      refreshAlbumsContent();
      break;
    }

    case 'open-np':
      openNowPlaying();
      break;

    case 'close-np':
      closeNowPlaying();
      break;

    case 'queue-jump':
      player.jumpTo(id);
      break;

    case 'queue-remove':
      event.stopPropagation();
      player.removeFromQueue(Number(target.dataset.index));
      break;

    case 'open-palette':
      triggerPalette();
      break;

    case 'shuffle-all':
      if (!player.shuffle) {
        player.setShuffle(true);
        state.settings.shuffle = true;
        persistSettings();
      }
      if (state.tracks.length) player.setQueue(state.tracks, 0, true);
      break;

    case 'toggle-eq-pop':
      state.eqOpen = !state.eqOpen;
      renderEqPopover();
      break;

    case 'eq-toggle':
      state.settings.eqEnabled = !state.settings.eqEnabled;
      syncDspUi();
      break;

    case 'eq-preset': {
      const preset = EQ_PRESETS.find((item) => item.id === (target.dataset.value ?? 'flat'));
      if (preset) {
        state.settings.eqEnabled = true;
        state.settings.eqPreset = preset.id;
        state.settings.eqGains = [...preset.gains];
        syncDspUi();
      }
      break;
    }

    case 'crossfade': {
      const secs = Number(target.dataset.value ?? 0);
      if (Number.isFinite(secs)) {
        state.settings.crossfadeSecs = Math.min(12, Math.max(0, Math.round(secs)));
        syncDspUi();
      }
      break;
    }

    case 'normalize-toggle':
      state.settings.normalize = !state.settings.normalize;
      syncDspUi();
      break;

    case 'viz-mode': {
      const mode = target.dataset.value as VizMode | undefined;
      if (mode === 'ring' || mode === 'wave' || mode === 'off') {
        state.settings.vizMode = mode;
        syncDspUi();
        syncVibe();
      }
      break;
    }

    case 'cycle-viz': {
      state.settings.vizMode = state.settings.vizMode === 'off' ? 'ring' : 'off';
      syncDspUi();
      syncVibe();
      break;
    }

    case 'search-lyrics-custom':
      if (player.current) void searchLyricsCustomFlow(player.current);
      break;

    case 'edit-lyrics':
      if (player.current) void editLyricsFlow(player.current);
      break;

    case 'np-tab': {
      const tab = target.dataset.value === 'lyrics' ? 'lyrics' : 'queue';
      if (state.npTab !== tab) {
        state.npTab = tab;
        renderNowPlayingPanel();
      }
      break;
    }

    case 'seek-lyric': {
      const ms = Number(target.dataset.ms);
      if (Number.isFinite(ms)) player.seek(ms);
      break;
    }

    case 'fetch-lyrics': {
      const track = player.current;
      if (!track) break;
      lyricsCache.set(track.id, {
        parsed: { synced: false, lines: [] },
        source: 'none',
        fetching: true,
      });
      renderNowPlayingPanel();
      void fetchOnlineLyrics(track).then(async (raw) => {
        if (!raw) {
          lyricsCache.set(track.id, { parsed: { synced: false, lines: [] }, source: 'none' });
          if (player.current?.id === track.id && state.npTab === 'lyrics') renderNowPlayingPanel();
          snackbar('Текст не найден в LRCLIB');
          return;
        }
        try {
          await api.saveLyrics(track.path, raw);
        } catch {
          // Cache write failure should not block rendering fetched lyrics.
        }
        lyricsCache.set(track.id, { parsed: parseLyrics(raw), source: 'lrclib' });
        if (player.current?.id === track.id && state.npTab === 'lyrics') renderNowPlayingPanel();
      });
      break;
    }

    case 'open-import':
      void openImportFlow();
      break;

    case 'open-companion':
      showCompanionModal();
      break;

    case 'check-clipboard':
      void checkUniversalClipboard(true);
      break;

    case 'airdrop-track': {
      closeMenu();
      const track = state.tracks.find((item) => item.id === id);
      if (track) void sendToAirdrop([track.path], track.title);
      break;
    }

    case 'airdrop-album': {
      closeMenu();
      const album = state.albums.find((item) => item.id === id);
      if (album) {
        const paths = albumTracks(album).map((t) => t.path);
        void sendToAirdrop(paths, album.title);
      }
      break;
    }

    case 'airdrop-playlist': {
      closeMenu();
      const playlist = state.playlists.find((item) => item.id === id);
      if (playlist) {
        const paths = playlistTracks(playlist, state.tracks).map((t) => t.path);
        void sendToAirdrop(paths, playlist.name);
      }
      break;
    }

    case 'open-deps-setup':
      void openDepsSetupFlow();
      break;

    case 'check-update':
      void checkForUpdate({ silent: false, openDialogIfAvailable: true });
      break;

    case 'open-update':
      openUpdateDialog();
      break;

    case 'toggle-auto-update':
      setAutoUpdateCheck(!getUpdaterState().autoCheck);
      break;

    default:
      break;
  }
});

// Colour input lives inside a <button>; forwarding its value needs its own listener.
document.addEventListener('input', (event) => {
  const el = event.target as HTMLElement | null;
  const seedInput = el?.closest<HTMLInputElement>('input[data-act="seed-input"]');
  if (seedInput?.value) {
    setSeed(seedInput.value);
    return;
  }
  const bandInput = el?.closest<HTMLInputElement>('input[data-eq-band]');
  if (bandInput) {
    const idx = Number(bandInput.dataset.eqBand);
    const val = Number(bandInput.value);
    if (!Number.isFinite(idx) || idx < 0 || idx >= 10 || !Number.isFinite(val)) return;
    state.settings.eqEnabled = true;
    state.settings.eqPreset = 'custom';
    state.settings.eqGains[idx] = val;
    player.setEq(true, state.settings.eqGains);
    const db = bandInput.closest('.eq-band')?.querySelector<HTMLElement>('.eq-db');
    if (db) db.textContent = val > 0 ? `+${val}` : `${val}`;
    persistSettings();
    document.querySelectorAll<HTMLElement>('[data-act="toggle-eq-pop"]').forEach((btn) => {
      btn.classList.toggle('toggle-active', true);
    });
  }
});

document.addEventListener('change', (event) => {
  const el = event.target as HTMLElement | null;
  const bandInput = el?.closest<HTMLInputElement>('input[data-eq-band]');
  if (bandInput) {
    syncDspUi();
    return;
  }
  const sortSelect = el?.closest<HTMLSelectElement>('select[data-sort]');
  if (sortSelect) {
    const kind = sortSelect.dataset.sort;
    const value = sortSelect.value;
    // Defer DOM update out of WebKit's synchronous WebPopupMenu::didChangeSelectedIndex
    // callback frame so native popup tear-down never touches a replaced select node.
    requestAnimationFrame(() => {
      if (kind === 'tracks') {
        state.trackSort = value as TrackSort;
        localStorage.setItem('phonon.trackSort', state.trackSort);
        refreshTracksContent();
      } else if (kind === 'albums') {
        state.albumSort = value as AlbumSort;
        localStorage.setItem('phonon.albumSort', state.albumSort);
        refreshAlbumsContent();
      }
    });
  }
});

let dragOrderIdx: number | null = null;

document.addEventListener('dragstart', (event) => {
  const item = (event.target as HTMLElement | null)?.closest<HTMLElement>('#np-queue-list .queue-item[draggable="true"]');
  if (!item) return;
  dragOrderIdx = Number(item.dataset.orderIndex);
  item.classList.add('dragging');
  event.dataTransfer?.setData('text/plain', String(dragOrderIdx));
});

document.addEventListener('dragover', (event) => {
  if (dragOrderIdx === null) return;
  const item = (event.target as HTMLElement | null)?.closest<HTMLElement>('#np-queue-list .queue-item');
  if (!item) return;
  event.preventDefault();
  document.querySelectorAll('#np-queue-list .queue-item.drag-over').forEach((n) => n.classList.remove('drag-over'));
  item.classList.add('drag-over');
});

document.addEventListener('drop', (event) => {
  if (dragOrderIdx === null) return;
  const item = (event.target as HTMLElement | null)?.closest<HTMLElement>('#np-queue-list .queue-item');
  document.querySelectorAll('#np-queue-list .queue-item.drag-over').forEach((n) => n.classList.remove('drag-over'));
  if (!item) return;
  event.preventDefault();
  const targetIdx = Number(item.dataset.orderIndex);
  const fromIdx = dragOrderIdx;
  dragOrderIdx = null;
  if (Number.isFinite(fromIdx) && Number.isFinite(targetIdx) && targetIdx > player.currentIndex) {
    player.moveInQueue(fromIdx, targetIdx);
  }
});

document.addEventListener('dragend', () => {
  dragOrderIdx = null;
  document.querySelectorAll('#np-queue-list .queue-item').forEach((n) => n.classList.remove('dragging', 'drag-over'));
});

let tiltedArt: HTMLElement | null = null;
let hoverRaf = 0;
let lastPointerEvent: PointerEvent | null = null;
let cachedHoverEl: HTMLElement | null = null;
let cachedHoverRect: DOMRect | null = null;

function resetTilt(): void {
  if (!tiltedArt) return;
  tiltedArt.classList.remove('tilting');
  tiltedArt.style.setProperty('--rx', '0deg');
  tiltedArt.style.setProperty('--ry', '0deg');
  tiltedArt = null;
}

function invalidateHoverCache(): void {
  cachedHoverEl = null;
  cachedHoverRect = null;
}

document.addEventListener(
  'scroll',
  invalidateHoverCache,
  { passive: true, capture: true },
);
window.addEventListener('resize', invalidateHoverCache, { passive: true });

function flushPointerEffects(): void {
  hoverRaf = 0;
  const event = lastPointerEvent;
  if (!event) return;

  const target = event.target as HTMLElement | null;
  const surface = target?.closest<HTMLElement>('.hero-card, .album-art, .np-art') ?? null;
  if (!surface) {
    invalidateHoverCache();
    resetTilt();
    return;
  }

  if (surface !== cachedHoverEl || !cachedHoverRect) {
    cachedHoverEl = surface;
    cachedHoverRect = surface.getBoundingClientRect();
  }
  const rect = cachedHoverRect;
  if (!rect.width || !rect.height) return;

  const px = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const py = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
  surface.style.setProperty('--mx', `${(px * 100).toFixed(1)}%`);
  surface.style.setProperty('--my', `${(py * 100).toFixed(1)}%`);

  if (surface.classList.contains('np-art')) {
    if (tiltedArt && tiltedArt !== surface) resetTilt();
    tiltedArt = surface;
    surface.classList.add('tilting');
    surface.style.setProperty('--rx', `${((0.5 - py) * 10).toFixed(2)}deg`);
    surface.style.setProperty('--ry', `${((px - 0.5) * 10).toFixed(2)}deg`);
  } else {
    resetTilt();
  }
}

document.addEventListener(
  'pointermove',
  (event) => {
    lastPointerEvent = event;
    if (!hoverRaf) hoverRaf = requestAnimationFrame(flushPointerEffects);
  },
  { passive: true },
);

document.addEventListener('pointerleave', () => {
  lastPointerEvent = null;
  invalidateHoverCache();
  resetTilt();
});

document.addEventListener('keydown', (event) => {
  const active = document.activeElement;
  const typing =
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active?.tagName === 'MD-OUTLINED-TEXT-FIELD';

  if (event.key === 'Escape') {
    if (paletteOpen()) {
      closePalette();
      return;
    }
    if (state.eqOpen) {
      closeEqPopover();
      return;
    }
    // Material dialogs handle Escape themselves; don't also navigate.
    if (document.querySelector('md-dialog[open]')) return;
    back();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    triggerPalette();
    return;
  }
  if (event.key === ' ' && !typing) {
    event.preventDefault();
    player.toggle();
    return;
  }
  if (
    (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
    !typing &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    active?.tagName !== 'MD-SLIDER' &&
    player.current
  ) {
    event.preventDefault();
    player.seek(player.position + (event.key === 'ArrowRight' ? 5000 : -5000));
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    const search = document.getElementById('search-input') as HTMLInputElement | null;
    search?.focus();
  }
});

// ---------------------------------------------------------------------------
// Player wiring
// ---------------------------------------------------------------------------

let playingEqCache: HTMLElement[] = [];
let playingEqDirty = true;
let lastAudioDomMs = 0;

function getPlayingEqs(): HTMLElement[] {
  if (playingEqDirty || playingEqCache.some((el) => !el.isConnected)) {
    playingEqCache = [
      ...document.querySelectorAll<HTMLElement>('.track-row.playing .eq, .queue-item.current .eq'),
    ];
    playingEqDirty = false;
  }
  return playingEqCache;
}

function syncPlayingRows(): void {
  const currentId = player.current?.id ?? null;
  document.querySelectorAll<HTMLElement>('.track-row.playing').forEach((row) => {
    if (row.dataset.id === currentId) return;
    row.classList.remove('playing');
    const idxEl = row.querySelector<HTMLElement>('.track-index');
    if (idxEl) {
      idxEl.innerHTML = `<span class="num">${esc(row.dataset.idx ?? '')}</span><span class="play-hover">${icon('play_arrow', 'is-filled')}</span>`;
    }
  });
  if (currentId) {
    document
      .querySelectorAll<HTMLElement>(`.track-row[data-id="${CSS.escape(currentId)}"]`)
      .forEach((row) => {
        if (!row.classList.contains('playing')) {
          row.classList.add('playing');
          const idxEl = row.querySelector<HTMLElement>('.track-index');
          if (idxEl) {
            idxEl.innerHTML = `<span class="eq${player.playing ? '' : ' paused'}"><span></span><span></span><span></span><span></span></span>`;
          }
        }
      });
  }
  playingEqDirty = true;
}

player.on('track', () => {
  renderPlayerBar();
  renderNowPlaying(true);
  if (state.view.kind === 'home') renderView();
  else syncPlayingRows();
  refreshAmbient();
  pushCompanionState(true);

  const track = player.current;
  if (!track) {
    if (listenSession) {
      void flushListenSession();
      listenSession = null;
    }
    return;
  }
  if (listenSession && listenSession.trackId !== track.id) {
    void flushListenSession();
    listenSession = null;
  }
  if (player.playing && !listenSession) beginListenSession(track);
});

player.on('state', () => {
  if (!player.playing) {
    void flushListenSession();
  } else if (player.current && !listenSession) {
    beginListenSession(player.current);
  }
  // Never credit the time the player spent paused or suspended.
  if (listenSession) listenSession.lastTick = Date.now();
});

player.on('queue', () => {
  if (state.npOpen) renderNowPlaying(true);
  else {
    npTrackId = null;
    npQueueSig = '';
  }
  pushCompanionState(true);
});

function resetAmbientPulse(): void {
  const amb = document.getElementById('ambient');
  if (!amb) return;
  amb.style.transform = '';
  amb.style.opacity = '';
}

player.on('state', () => {
  renderPlayerBar();
  if (state.npOpen && player.current) renderNowPlaying();
  if (!player.playing) {
    vibe.setAudio(0, 0, false, 0);
    resetAmbientPulse();
  }
  pushCompanionState(true);
  playingEqDirty = true;
  getPlayingEqs().forEach((eq) => {
    eq.classList.toggle('paused', !player.playing);
    if (!player.playing) {
      eq.classList.remove('live-eq');
      eq.querySelectorAll<HTMLElement>('span').forEach((s) => {
        s.style.transform = '';
      });
    }
  });
});

player.on('time', () => {
  updateTime();
  updateLyricsHighlight();
  pushCompanionState(false);
});

player.on('audio', (metrics) => {
  vibe.setAudio(metrics.bass, metrics.energy, player.playing, metrics.kick);

  const live = player.graphActive && player.playing;
  if (!live) return;

  if (state.companion?.running && state.companion.clients > 0) {
    const pNow = performance.now();
    if (pNow - lastCompPulseMs >= 80) {
      lastCompPulseMs = pNow;
      void api.companionSyncPulse(metrics.bass, metrics.energy, metrics.kick).catch(() => {});
    }
  }

  if (!state.npOpen && document.documentElement.classList.contains('ambient-on')) {
    const amb = document.getElementById('ambient');
    if (amb) {
      const scale = 1 + metrics.bass * 0.045 + metrics.kick * 0.055;
      const alpha = Math.min(1, 0.78 + metrics.energy * 0.25 + metrics.kick * 0.28);
      amb.style.transform = `scale(${scale.toFixed(3)})`;
      amb.style.opacity = alpha.toFixed(3);
    }
  }

  const now = performance.now();
  if (now - lastAudioDomMs < 60) return;
  lastAudioDomMs = now;

  getPlayingEqs().forEach((eq) => {
    eq.classList.add('live-eq');
    const spans = eq.querySelectorAll<HTMLElement>('span');
    spans.forEach((span, idx) => {
      const v = metrics.eq4[idx] ?? 0;
      span.style.transform = `scaleY(${(0.2 + v * 0.8).toFixed(2)})`;
    });
  });
});

player.on('played', (track) => {
  if (listenSession?.trackId === track.id) listenSession.played = true;
  void api
    .recordPlay(track.id)
    .then((count) => {
      const local = state.tracks.find((item) => item.id === track.id);
      if (local) local.playCount = count;
    })
    .catch(() => {});
  void flushListenSession();
});

player.on('loop', () => {
  // Repeat-one restarts inside the native audio element, so each pass needs a
  // fresh listening session for the statistics view.
  const track = player.current;
  if (listenSession) {
    void flushListenSession();
    listenSession = null;
  }
  if (track && player.playing) beginListenSession(track);
});

player.on('error', () => {
  snackbar('Не удалось воспроизвести файл — возможно, формат не поддерживается');
});

// WKWebView can leave the audio session interrupted after sleep, a device
// switch, or returning from another app; re-arm it on the next user activity.
window.addEventListener('focus', () => {
  player.resumeAudio();
  void checkUniversalClipboard(false);
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    void flushListenSession();
  } else {
    player.resumeAudio();
  }
  if (listenSession) listenSession.lastTick = Date.now();
});
window.addEventListener('beforeunload', () => {
  void flushListenSession();
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

type ImportTab = 'search' | 'link' | 'jobs';

interface ImportJob {
  id: string;
  label: string;
  query: string;
  running: boolean;
  failed: boolean;
  cancelled: boolean;
  progress: ImportProgress;
  logs: string[];
  importedTracks: Track[];
  playlistId: string | null;
  error: string | null;
  opts: {
    targetDir: string | null;
    format: 'mp3' | 'opus' | 'm4a' | 'flac';
    cookiesBrowser: string | null;
    duplicateMode: DuplicateMode;
    meta?: ImportTrackMeta;
  };
}

const importJobs = new Map<string, ImportJob>();
const expandedLogJobIds = new Set<string>();
let importJobSeq = 0;
let importSearchQuery = '';
let importSearchResults: RemoteSearchItem[] = [];
let importSearchLoading = false;
let importSearchError: string | null = null;
let importSearchSearched = false;
let importSearchSeq = 0;
let importLinkInput = '';
let importActiveTab: ImportTab = 'search';
let importOptsExpanded = false;
let activeImportDialog: HTMLElement | null = null;
let wavyRaf = 0;
let wavyLastMs = 0;
let wavyDisplayFrac = 0.08;

function emptyImportProgress(jobId: string, title: string): ImportProgress {
  return {
    jobId,
    running: true,
    stage: 'Подготовка',
    title,
    done: 0,
    total: 1,
    percent: 4,
    downloaded: 0,
    skipped: 0,
    replaced: 0,
    failed: 0,
    logLine: null,
  };
}

function deriveJobLabel(source: string): string {
  const clean = source.trim();
  if (/music\.yandex\./i.test(clean)) return 'Яндекс Музыка';
  if (/open\.spotify\.com/i.test(clean)) return 'Spotify';
  if (/soundcloud\.com/i.test(clean)) return 'SoundCloud';
  if (/list=lm\b|^lm$/i.test(clean)) return 'YouTube · Мне нравится';
  if (/music\.youtube\.com/i.test(clean)) return 'YouTube Music';
  if (/youtube\.com|youtu\.be/i.test(clean)) return 'YouTube';
  return clean.length > 28 ? `${clean.slice(0, 27)}…` : clean;
}

function detectSource(raw: string): { kind: 'url' | 'lm' | 'text'; label: string; hint: string; needsCookies?: boolean } | null {
  const q = raw.trim();
  if (!q) return null;
  if (/^(lm|list=lm)$/i.test(q)) {
    return { kind: 'lm', label: 'YouTube Music · Мне нравится', hint: 'Нужны cookies браузера', needsCookies: true };
  }
  if (/^https?:\/\//i.test(q)) {
    if (/music\.yandex\./i.test(q)) {
      const sub = /playlist/i.test(q) ? 'плейлист' : /album/i.test(q) ? 'альбом' : /track/i.test(q) ? 'трек' : 'ссылка';
      return { kind: 'url', label: `Яндекс Музыка · ${sub}`, hint: 'Для закрытых плейлистов нужны cookies', needsCookies: true };
    }
    if (/open\.spotify\.com/i.test(q)) {
      const sub = /playlist/i.test(q) ? 'плейлист' : /album/i.test(q) ? 'альбом' : /track/i.test(q) ? 'трек' : 'ссылка';
      return { kind: 'url', label: `Spotify · ${sub}`, hint: 'Треки найдутся через YouTube' };
    }
    if (/soundcloud\.com/i.test(q)) {
      return { kind: 'url', label: 'SoundCloud', hint: 'Прямая загрузка' };
    }
    if (/music\.youtube\.com/i.test(q)) {
      const isLm = /list=lm\b/i.test(q);
      return {
        kind: 'url',
        label: isLm ? 'YouTube Music · Мне нравится' : /list=/i.test(q) ? 'YouTube Music · плейлист' : 'YouTube Music',
        hint: isLm ? 'Нужны cookies браузера' : 'Прямая загрузка с обложкой',
        needsCookies: isLm,
      };
    }
    if (/youtube\.com|youtu\.be/i.test(q)) {
      return {
        kind: 'url',
        label: /list=/i.test(q) ? 'YouTube · плейлист' : 'YouTube · видео',
        hint: 'Скачается аудиодорожка и обложка',
      };
    }
    return { kind: 'url', label: 'Ссылка', hint: 'Попробую скачать через yt-dlp' };
  }
  return { kind: 'text', label: 'Поиск', hint: 'Похоже на название трека' };
}

function getRunningImportJobs(): ImportJob[] {
  const out: ImportJob[] = [];
  for (const job of importJobs.values()) {
    if (job.running) out.push(job);
  }
  return out;
}

function latestJobForUrl(url: string): ImportJob | null {
  const clean = url.trim();
  let match: ImportJob | null = null;
  for (const job of importJobs.values()) {
    if (job.query === clean) match = job;
  }
  return match;
}

function isImportIndeterminate(p: ImportProgress): boolean {
  if (p.total > 1 || p.done > 0) return false;
  return (
    p.stage === 'Подготовка' ||
    p.stage === 'Spotify' ||
    p.stage === 'Яндекс Музыка' ||
    p.stage === 'Чтение списка' ||
    p.stage === ''
  );
}

function calcImportFraction(p: ImportProgress): number {
  const total = Math.max(1, p.total);
  const done = Math.min(p.done, total);
  if (p.total <= 1) {
    if (done >= 1 || p.stage === 'Готово') return 1;
    return Math.max(0.05, Math.min(1, p.percent / 100));
  }
  const settled =
    p.stage === 'Скачано' ||
    p.stage === 'Проверка дубликатов' ||
    p.stage === 'Пропуск файла' ||
    p.stage === 'Ошибка трека' ||
    p.stage === 'Готово' ||
    (p.stage === 'Замена трека' && p.percent >= 99.5);
  const exact = settled
    ? done / total
    : (Math.min(done, Math.max(0, total - 1)) + Math.min(1, Math.max(0, p.percent / 100))) / total;
  return Math.max(0.03, Math.min(1, exact));
}

function aggregateRunningStats(running: ImportJob[]): {
  indeterminate: boolean;
  done: number;
  total: number;
  fraction: number;
} {
  const known = running.filter((j) => !isImportIndeterminate(j.progress));
  if (known.length === 0) {
    return { indeterminate: true, done: 0, total: running.length, fraction: 0.08 };
  }
  let done = 0;
  let total = 0;
  let weighted = 0;
  for (const job of known) {
    const jt = Math.max(1, job.progress.total);
    done += Math.min(job.progress.done, jt);
    total += jt;
    weighted += calcImportFraction(job.progress) * jt;
  }
  return {
    indeterminate: false,
    done,
    total,
    fraction: total > 0 ? Math.max(0.04, Math.min(1, weighted / total)) : 0.08,
  };
}

function buildWavyArcPath(startAngle: number, sweep: number, phase: number, amp: number): string {
  if (sweep <= 0.01) return '';
  const cx = 16;
  const cy = 16;
  const R = 11.3;
  const waves = 9;
  const steps = Math.max(18, Math.round((sweep / (Math.PI * 2)) * 96));
  const taperLimit = Math.min(0.32, sweep * 0.22);
  let d = '';
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const angle = startAngle + sweep * t;
    const distStart = t * sweep;
    const distEnd = (1 - t) * sweep;
    const taper = taperLimit > 0 ? Math.min(1, distStart / taperLimit, distEnd / taperLimit) : 1;
    const r = R + amp * taper * Math.sin(waves * angle - phase);
    const x = (cx + r * Math.cos(angle)).toFixed(2);
    const y = (cy + r * Math.sin(angle)).toFixed(2);
    d += i === 0 ? `M${x} ${y}` : ` L${x} ${y}`;
  }
  return d;
}

function buildTrackArcPath(startAngle: number, sweep: number): string {
  const cx = 16;
  const cy = 16;
  const R = 11.3;
  const gap = 0.28;
  const trackSweep = Math.PI * 2 - sweep - gap * 2;
  if (trackSweep <= 0.14) return '';
  const a1 = startAngle + sweep + gap;
  const a2 = a1 + trackSweep;
  const x1 = (cx + R * Math.cos(a1)).toFixed(2);
  const y1 = (cy + R * Math.sin(a1)).toFixed(2);
  const x2 = (cx + R * Math.cos(a2)).toFixed(2);
  const y2 = (cy + R * Math.sin(a2)).toFixed(2);
  const large = trackSweep > Math.PI ? 1 : 0;
  return `M${x1} ${y1} A${R} ${R} 0 ${large} 1 ${x2} ${y2}`;
}

function renderWavyFrame(nowMs: number): void {
  const btn = document.getElementById('top-import');
  const running = getRunningImportJobs();
  if (running.length === 0 || !btn) {
    wavyRaf = 0;
    return;
  }
  if (!document.hidden && nowMs - wavyLastMs >= 32) {
    wavyLastMs = nowMs;
    const trackEl = btn.querySelector<SVGPathElement>('.imp-wavy-track');
    const arcEl = btn.querySelector<SVGPathElement>('.imp-wavy-arc');
    if (trackEl && arcEl) {
      const tSec = nowMs * 0.001;
      const agg = aggregateRunningStats(running);
      let startAngle = -Math.PI / 2;
      let sweep = Math.PI * 2;
      if (agg.indeterminate) {
        startAngle = -Math.PI / 2 + tSec * 2.5;
        sweep = Math.PI * (1.12 + 0.34 * Math.sin(tSec * 2.1));
        wavyDisplayFrac = 0.08;
      } else {
        wavyDisplayFrac += (agg.fraction - wavyDisplayFrac) * 0.22;
        if (Math.abs(agg.fraction - wavyDisplayFrac) < 0.002) wavyDisplayFrac = agg.fraction;
        sweep = Math.max(0.24, Math.min(Math.PI * 2 - 0.01, wavyDisplayFrac * Math.PI * 2));
      }
      const amp = wavyDisplayFrac > 0.99 ? 0.45 : 1.35;
      const phase = tSec * 6.8;
      arcEl.setAttribute('d', buildWavyArcPath(startAngle, sweep, phase, amp));
      trackEl.setAttribute('d', buildTrackArcPath(startAngle, sweep));
    }
  }
  wavyRaf = requestAnimationFrame(renderWavyFrame);
}

function stopWavyLoop(): void {
  if (wavyRaf) {
    cancelAnimationFrame(wavyRaf);
    wavyRaf = 0;
  }
  wavyDisplayFrac = 0.08;
}

function syncTopImportPill(): void {
  const btn = document.getElementById('top-import');
  if (!btn) return;
  const running = getRunningImportJobs();
  if (running.length === 0) {
    stopWavyLoop();
    if (btn.classList.contains('importing')) {
      btn.classList.remove('importing');
      btn.innerHTML = icon('cloud_download');
      btn.title = 'Скачать с YouTube / Spotify / Яндекс';
    }
    return;
  }

  if (!btn.classList.contains('importing')) {
    btn.classList.add('importing');
    btn.innerHTML = `
      <svg class="imp-wavy" viewBox="0 0 32 32" width="24" height="24" aria-hidden="true">
        <path class="imp-wavy-track" d="" />
        <path class="imp-wavy-arc" d="" />
      </svg>
      <span class="imp-pill-count"></span>
    `;
  }

  const agg = aggregateRunningStats(running);
  const countEl = btn.querySelector<HTMLElement>('.imp-pill-count');
  if (countEl) {
    const prefix = running.length > 1 ? `${running.length} · ` : '';
    countEl.textContent = agg.indeterminate ? `${prefix}…` : `${prefix}${agg.done}/${agg.total}`;
  }

  const lines = running.map((job) => {
    const p = job.progress;
    const count = isImportIndeterminate(p) ? p.stage || '…' : `${Math.min(p.done, Math.max(1, p.total))}/${Math.max(1, p.total)}`;
    return `• ${job.label}: ${count}${p.title ? ` — ${p.title}` : ''}`;
  });
  btn.title = `${lines.join('\n')}\nНажми, чтобы открыть окно`;

  if (!wavyRaf) {
    wavyLastMs = 0;
    wavyRaf = requestAnimationFrame(renderWavyFrame);
  }
}

function pushJobLog(job: ImportJob, line: string | null | undefined): void {
  if (!line) return;
  if (job.logs[job.logs.length - 1] === line) return;
  job.logs.push(line);
  if (job.logs.length > 140) job.logs.shift();
}

function logLineClass(line: string): string {
  if (line.startsWith('✓') || line.startsWith('✔')) return 'ok';
  if (line.startsWith('↻')) return 'replace';
  if (line.startsWith('⏭')) return 'skip';
  if (line.startsWith('✕') || line.startsWith('⚠') || line.startsWith('ERROR:')) return 'err';
  return '';
}

function renderImportJobCard(j: ImportJob): string {
  const { stage, title, done, total, downloaded, skipped, replaced, failed } = j.progress;
  const pct = Math.max(4, Math.min(100, Math.round(calcImportFraction(j.progress) * 100)));
  const indeterminate = j.running && isImportIndeterminate(j.progress);
  const stateCls = j.running ? 'is-running' : j.cancelled ? 'is-cancel' : j.failed ? 'is-err' : 'is-done';
  const stateLabel = j.running ? 'Качается' : j.cancelled ? 'Отменено' : j.failed ? 'Ошибка' : 'Готово';
  const countText = total > 1 ? `${Math.min(done, total)} / ${total}` : !indeterminate && !j.running && j.importedTracks.length > 0 ? `${j.importedTracks.length} тр.` : '';
  const stageText = j.running
    ? stage || 'Обработка…'
    : j.error
      ? j.error
      : [stage && stage !== 'Готово' ? stage : '', countText].filter(Boolean).join(' · ') || 'Завершено';
  const subText = j.running
    ? title && title !== j.query
      ? title
      : 'Подготовка…'
    : title && title !== j.query && !j.error
      ? title
      : '';

  const badges: string[] = [];
  if (downloaded > 0) badges.push(`<span class="imp-stat ok">✓ ${downloaded}</span>`);
  if (replaced > 0) badges.push(`<span class="imp-stat replace">↻ ${replaced}</span>`);
  if (skipped > 0) badges.push(`<span class="imp-stat">⏭ ${skipped}</span>`);
  if (failed > 0) badges.push(`<span class="imp-stat err">✕ ${failed}</span>`);

  const logOpen = expandedLogJobIds.has(j.id);
  const logHtml = logOpen && j.logs.length > 0
    ? `<div class="imp-log dl-job-log" data-job-log="${esc(j.id)}">${j.logs
        .map((line) => `<div class="imp-log-line ${logLineClass(line)}">${esc(line)}</div>`)
        .join('')}</div>`
    : '';

  return `
    <div class="dl-job ${stateCls}" data-job-id="${esc(j.id)}">
      <div class="dl-job-top">
        <span class="dl-job-ico">${icon(j.running ? 'progress_activity' : j.failed || j.cancelled ? 'error' : j.playlistId ? 'queue_music' : 'check_circle', j.running ? 'dl-spin' : '')}</span>
        <div class="dl-job-meta">
          <div class="dl-job-name truncate" title="${esc(j.query)}">${esc(j.label)}</div>
          <div class="dl-job-stage ts-body-small muted truncate">${esc(stageText)}${countText && j.running ? ` · ${countText}` : ''}${subText ? ` — ${esc(subText)}` : ''}</div>
        </div>
        <span class="dl-job-pill">${stateLabel}</span>
      </div>
      ${
        j.running || (j.failed && pct > 4)
          ? `<div class="scanbar dl-bar${indeterminate ? ' is-indeterminate' : ''}"><i style="width:${indeterminate ? 36 : pct}%"></i></div>`
          : ''
      }
      <div class="dl-job-foot">
        <div class="imp-stats">${badges.join('')}</div>
        <div class="dl-job-btns">
          ${
            j.logs.length > 0
              ? `<button type="button" class="dl-mini-btn" data-job-act="toggle-log" data-job-id="${esc(j.id)}">${icon('terminal')}<span>Лог (${j.logs.length})</span></button>`
              : ''
          }
          ${
            j.running
              ? `<button type="button" class="dl-mini-btn danger" data-job-act="cancel" data-job-id="${esc(j.id)}">${icon('cancel')}<span>Отмена</span></button>`
              : ''
          }
          ${
            !j.running && (j.failed || j.cancelled)
              ? `<button type="button" class="dl-mini-btn" data-job-act="retry" data-job-id="${esc(j.id)}">${icon('replay')}<span>Повтор</span></button>`
              : ''
          }
          ${
            !j.running && j.playlistId
              ? `<button type="button" class="dl-mini-btn primary" data-job-act="open-playlist" data-job-id="${esc(j.id)}">${icon('playlist_play')}<span>Открыть</span></button>`
              : !j.running && j.importedTracks.length > 0
                ? `<button type="button" class="dl-mini-btn primary" data-job-act="play" data-job-id="${esc(j.id)}">${icon('play_arrow')}<span>Слушать</span></button>`
                : ''
          }
        </div>
      </div>
      ${logHtml}
    </div>`;
}

function renderSearchRowActionHtml(url: string, idx: number, canDownload: boolean): string {
  const job = latestJobForUrl(url);
  if (job?.running) {
    return `<button type="button" class="dl-hit-btn is-running" data-dl-jump-jobs="1">${icon('progress_activity', 'dl-spin')}<span>Качаю…</span></button>`;
  }
  if (job && !job.failed && !job.cancelled && job.importedTracks.length > 0) {
    return `<button type="button" class="dl-hit-btn is-done" data-dl-play-job="${esc(job.id)}" title="Воспроизвести">${icon('play_arrow')}<span>Слушать</span></button>`;
  }
  if (job && (job.failed || job.cancelled)) {
    return `<button type="button" class="dl-hit-btn is-err" data-dl-idx="${idx}" ${canDownload ? '' : 'disabled'}>${icon('replay')}<span>Повтор</span></button>`;
  }
  return `<button type="button" class="dl-hit-btn" data-dl-idx="${idx}" ${canDownload ? '' : 'disabled'}>${icon('download')}<span>Скачать</span></button>`;
}

function syncImportSearchRowStates(container: HTMLElement): void {
  const canDownload = Boolean(state.downloader?.available);
  container.querySelectorAll<HTMLElement>('.dl-hit[data-url]').forEach((row) => {
    const url = row.dataset.url ?? '';
    const idx = Number(row.dataset.idx ?? '0');
    const slot = row.querySelector<HTMLElement>('.dl-hit-slot');
    if (slot) slot.innerHTML = renderSearchRowActionHtml(url, idx, canDownload);
  });
}

function updateImportProgressUi(container: HTMLElement | null = activeImportDialog): void {
  syncTopImportPill();
  if (!container) return;

  const allJobs = [...importJobs.values()].reverse();
  const runningCount = allJobs.filter((j) => j.running).length;
  const doneCount = allJobs.length - runningCount;

  const badgeEl = container.querySelector<HTMLElement>('#dl-jobs-badge');
  if (badgeEl) {
    badgeEl.hidden = allJobs.length === 0;
    badgeEl.textContent = String(runningCount > 0 ? runningCount : allJobs.length);
    badgeEl.classList.toggle('is-running', runningCount > 0);
  }

  const jobsListEl = container.querySelector<HTMLElement>('#dl-jobs-list');
  const jobsHeadEl = container.querySelector<HTMLElement>('#dl-jobs-head');
  if (jobsHeadEl) {
    jobsHeadEl.hidden = allJobs.length === 0;
    const summaryEl = jobsHeadEl.querySelector<HTMLElement>('#dl-jobs-summary');
    if (summaryEl) {
      const parts: string[] = [];
      if (runningCount > 0) parts.push(`Активно: ${runningCount}`);
      if (doneCount > 0) parts.push(`Завершено: ${doneCount}`);
      summaryEl.textContent = parts.join(' · ');
    }
    const clearBtn = jobsHeadEl.querySelector<HTMLElement>('#dl-jobs-clear');
    if (clearBtn) clearBtn.hidden = doneCount === 0;
  }

  if (jobsListEl) {
    if (allJobs.length === 0) {
      jobsListEl.innerHTML = `
        <div class="dl-empty">
          ${icon('cloud_download')}
          <div class="ts-title-small">Пока пусто</div>
          <div class="ts-body-small muted">Найди трек или вставь ссылку — прогресс появится здесь</div>
        </div>`;
    } else {
      const prevStick = new Map<string, { scrollTop: number; atBottom: boolean }>();
      jobsListEl.querySelectorAll<HTMLElement>('.dl-job-log[data-job-log]').forEach((el) => {
        const id = el.dataset.jobLog;
        if (id) {
          prevStick.set(id, {
            scrollTop: el.scrollTop,
            atBottom: el.scrollHeight - el.scrollTop - el.clientHeight < 20,
          });
        }
      });
      jobsListEl.innerHTML = allJobs.map(renderImportJobCard).join('');
      jobsListEl.querySelectorAll<HTMLElement>('.dl-job-log[data-job-log]').forEach((el) => {
        const id = el.dataset.jobLog;
        const prev = id ? prevStick.get(id) : undefined;
        el.scrollTop = prev && !prev.atBottom ? prev.scrollTop : el.scrollHeight;
      });
    }
  }

  syncImportSearchRowStates(container);
}

async function runImportTask(opts: {
  source: string;
  label?: string;
  targetDir: string | null;
  format: 'mp3' | 'opus' | 'm4a' | 'flac';
  cookiesBrowser: string | null;
  duplicateMode: DuplicateMode;
  meta?: ImportTrackMeta;
}): Promise<void> {
  const clean = opts.source.trim();
  if (!clean) return;

  // Trim older finished jobs so the list stays compact.
  const finishedIds = [...importJobs.values()].filter((j) => !j.running).map((j) => j.id);
  while (finishedIds.length >= 6) {
    const drop = finishedIds.shift();
    if (drop) {
      importJobs.delete(drop);
      expandedLogJobIds.delete(drop);
    }
  }

  const jobId = `imp-${++importJobSeq}`;
  const job: ImportJob = {
    id: jobId,
    label: opts.label?.trim() || deriveJobLabel(clean),
    query: clean,
    running: true,
    failed: false,
    cancelled: false,
    progress: emptyImportProgress(jobId, clean),
    logs: [],
    importedTracks: [],
    playlistId: null,
    error: null,
    opts: {
      targetDir: opts.targetDir,
      format: opts.format,
      cookiesBrowser: opts.cookiesBrowser,
      duplicateMode: opts.duplicateMode,
      meta: opts.meta,
    },
  };
  importJobs.set(jobId, job);
  updateImportProgressUi();

  try {
    const res = await api.importMedia({
      jobId,
      input: clean,
      targetDir: opts.targetDir,
      format: opts.format,
      cookiesBrowser: opts.cookiesBrowser,
      duplicateMode: opts.duplicateMode,
      meta: opts.meta,
    });
    job.running = false;
    job.progress.running = false;
    job.importedTracks = res.importedTracks;
    job.playlistId = res.playlistId;
    if (job.progress.stage === 'Отменено') job.cancelled = true;
    updateImportProgressUi();
    if (res.replacedCount > 0) api.bumpCoverVersion();
    applySnapshot(res.snapshot);

    const parts: string[] = [];
    const newCount = res.importedTracks.length - res.replacedCount;
    if (newCount > 0) parts.push(`новых: ${newCount}`);
    if (res.replacedCount > 0) parts.push(`заменено: ${res.replacedCount}`);
    if (res.skippedCount > 0) parts.push(`пропущено: ${res.skippedCount}`);
    if (res.failed.length > 0) parts.push(`ошибок: ${res.failed.length}`);
    const summary = parts.length ? parts.join(', ') : 'треков не добавлено';

    if (res.importedTracks.length > 0) {
      snackbar(`${job.label}: ${summary}`, 'Слушать', () => {
        player.setQueue(res.importedTracks, 0, true);
      });
    } else {
      snackbar(`${job.label}: ${summary}`);
    }
    if (res.playlistId && getRunningImportJobs().length === 0 && !activeImportDialog) {
      go({ kind: 'playlist', id: res.playlistId }, { push: true, resetScroll: true });
    }
  } catch (error) {
    job.running = false;
    job.failed = true;
    job.error = String(error);
    job.progress.running = false;
    updateImportProgressUi();
    snackbar(`${job.label}: ${String(error)}`);
  }
}

let activeDepsDialog: HTMLElement | null = null;
let depsInstalling = false;

function fmtMb(bytes: number): string {
  if (bytes <= 0) return '0 КБ';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function emptyDownloaderStatus(): DownloaderStatus {
  return {
    available: false,
    ytDlp: false,
    ffmpeg: false,
    jsRuntime: false,
    jsRuntimeName: null,
    os: 'macos',
    arch: 'aarch64',
    binDir: '',
    allReady: false,
    browsers: [],
  };
}

function depsChecklistHtml(st: DownloaderStatus): string {
  const rows = [
    {
      id: 'yt-dlp',
      title: 'yt-dlp',
      desc: 'Извлечение аудио, плейлистов и обложек (YouTube, Яндекс Музыка, SoundCloud)',
      ok: st.ytDlp,
    },
    {
      id: 'ffmpeg',
      title: 'FFmpeg & FFprobe',
      desc: 'Конвертация в MP3 / M4A / OPUS / FLAC и запись тегов',
      ok: st.ffmpeg,
    },
    {
      id: 'deno',
      title: st.jsRuntimeName ? `JS Runtime (${st.jsRuntimeName})` : 'Deno JS',
      desc: 'Обработка YouTube-потоков и обход JS-проверок',
      ok: st.jsRuntime,
    },
  ];
  return rows
    .map(
      (r) => `
      <div class="deps-item ${r.ok ? 'is-ok' : 'is-miss'}" data-dep-tool="${r.id}">
        <span class="deps-item-icon">${icon(r.ok ? 'check_circle' : 'downloading')}</span>
        <div class="deps-item-body">
          <div class="deps-item-title">${esc(r.title)}</div>
          <div class="ts-body-small muted">${esc(r.desc)}</div>
        </div>
        <span class="deps-item-state ts-label-medium">${r.ok ? 'Готов' : 'Не найден'}</span>
      </div>`,
    )
    .join('');
}

async function openDepsSetupFlow(opts: { firstRun?: boolean; onComplete?: () => void } = {}): Promise<void> {
  if (activeDepsDialog) return;

  const initial = await api.downloaderStatus().catch(emptyDownloaderStatus);
  state.downloader = initial;

  const headline = opts.firstRun ? 'Подготовка Phonon' : 'Компоненты загрузки';
  const body = `
    <div class="deps-modal">
      <div class="deps-hero">
        <span class="deps-os-pill">${esc(formatOsArch(initial.os, initial.arch))}</span>
        <span class="ts-body-small muted truncate" title="${esc(initial.binDir)}">Папка: ${esc(initial.binDir || 'app data / bin')}</span>
      </div>
      <div class="ts-body-medium muted">
        Для скачивания треков и плейлистов нужны официальные утилиты. Они ставятся напрямую в папку приложения без Homebrew и Python.
      </div>
      <div class="deps-list" id="deps-list">
        ${depsChecklistHtml(initial)}
      </div>
      <div class="imp-prog" id="deps-prog" hidden>
        <div class="imp-prog-head">
          <div class="imp-prog-title">
            <span class="ts-label-medium" id="deps-prog-step">Подготовка…</span>
            <span class="ts-body-small muted truncate" id="deps-prog-bytes"></span>
          </div>
          <span class="ts-label-medium" id="deps-prog-pct">0%</span>
        </div>
        <div class="scanbar"><i id="deps-prog-bar" style="width:4%"></i></div>
        <div class="imp-log" id="deps-log"></div>
      </div>
      <div class="imp-warn" id="deps-err" hidden></div>
    </div>`;

  const node = document.createElement('md-dialog') as unknown as HTMLElement & {
    show: () => Promise<void>;
    close: (value?: string) => Promise<void>;
  };
  node.classList.add('dialog-wide');
  node.innerHTML = `
    <div slot="headline" class="ts-headline-small">${headline}</div>
    <div slot="content" class="dialog-body">${body}</div>
    <div slot="actions">
      <md-text-button type="button" id="deps-skip">${opts.firstRun && !initial.allReady ? 'Пока только локальная музыка' : 'Закрыть'}</md-text-button>
      ${
        initial.allReady
          ? `<md-outlined-button type="button" id="deps-go"><md-icon slot="icon">refresh</md-icon>Переустановить</md-outlined-button>`
          : `<md-filled-button type="button" id="deps-go"><md-icon slot="icon">download</md-icon>Установить автоматически</md-filled-button>`
      }
    </div>`;
  document.body.appendChild(node);
  activeDepsDialog = node;

  const listEl = node.querySelector<HTMLElement>('#deps-list')!;
  const progEl = node.querySelector<HTMLElement>('#deps-prog')!;
  const stepEl = node.querySelector<HTMLElement>('#deps-prog-step')!;
  const bytesEl = node.querySelector<HTMLElement>('#deps-prog-bytes')!;
  const pctEl = node.querySelector<HTMLElement>('#deps-prog-pct')!;
  const barEl = node.querySelector<HTMLElement>('#deps-prog-bar')!;
  const logEl = node.querySelector<HTMLElement>('#deps-log')!;
  const errEl = node.querySelector<HTMLElement>('#deps-err')!;
  const skipBtn = node.querySelector<HTMLButtonElement>('#deps-skip')!;
  const goBtn = node.querySelector<HTMLButtonElement>('#deps-go')!;

  const logs: string[] = [];
  let unlisten: (() => void) | null = null;
  let currentStatus = initial;

  const renderChecklist = (st: DownloaderStatus) => {
    currentStatus = st;
    listEl.innerHTML = depsChecklistHtml(st);
  };

  node.addEventListener('cancel', (event) => {
    if (depsInstalling) event.preventDefault();
  });

  node.addEventListener('closed', () => {
    if (unlisten) {
      unlisten();
      unlisten = null;
    }
    if (activeDepsDialog === node) activeDepsDialog = null;
    node.remove();
  });

  skipBtn.addEventListener('click', () => {
    if (depsInstalling) return;
    if (opts.firstRun && !currentStatus.allReady) {
      localStorage.setItem('phonon.depsSkipped', '1');
    }
    void node.close('skip');
  });

  goBtn.addEventListener('click', async () => {
    if (depsInstalling) return;
    const reinstall = currentStatus.allReady;
    depsInstalling = true;
    localStorage.removeItem('phonon.depsSkipped');
    goBtn.setAttribute('disabled', '');
    skipBtn.setAttribute('disabled', '');
    errEl.hidden = true;
    errEl.textContent = '';
    progEl.hidden = false;
    logs.length = 0;
    logEl.textContent = '';
    stepEl.textContent = 'Подготовка…';
    bytesEl.textContent = '';
    pctEl.textContent = '0%';
    barEl.style.width = '4%';

    unlisten = await api.onDepProgress((p: DepProgress) => {
      if (p.error) {
        errEl.hidden = false;
        errEl.textContent = p.error;
      }
      stepEl.textContent = `${p.label}: ${p.step}`;
      bytesEl.textContent =
        p.bytesTotal && p.bytesTotal > 0
          ? `${fmtMb(p.bytesDone)} / ${fmtMb(p.bytesTotal)}`
          : p.bytesDone > 0
            ? fmtMb(p.bytesDone)
            : p.total > 0
              ? `Шаг ${Math.min(p.done + 1, p.total)} из ${p.total}`
              : '';
      const pct = Math.max(0, Math.min(100, Math.round(p.percent)));
      pctEl.textContent = `${pct}%`;
      barEl.style.width = `${Math.max(4, pct)}%`;
      if (p.logLine) {
        if (logs[logs.length - 1] !== p.logLine) {
          logs.push(p.logLine);
          if (logs.length > 30) logs.shift();
          logEl.textContent = logs.join('\n');
          logEl.scrollTop = logEl.scrollHeight;
        }
      }
    });

    try {
      const updated = await api.installDependencies(reinstall);
      state.downloader = updated;
      renderChecklist(updated);
      if (state.view.kind === 'settings') renderView(false);
      skipBtn.textContent = 'Готово';
      goBtn.textContent = 'Переустановить';
      snackbar('Компоненты установлены');
      if (opts.onComplete) {
        await node.close('done');
        opts.onComplete();
      }
    } catch (error) {
      errEl.hidden = false;
      errEl.textContent = String(error);
      snackbar('Не удалось установить компоненты');
    } finally {
      depsInstalling = false;
      goBtn.removeAttribute('disabled');
      skipBtn.removeAttribute('disabled');
      if (unlisten) {
        unlisten();
        unlisten = null;
      }
    }
  });

  void node.show();
}

async function openImportFlow(): Promise<void> {
  if (activeImportDialog) return;
  const st = await api.downloaderStatus().catch(emptyDownloaderStatus);
  state.downloader = st;

  const savedDir = localStorage.getItem('phonon.import.dir');
  let targetDir =
    savedDir !== null ? savedDir : (state.settings.folders[0] ?? '');

  let format = (localStorage.getItem('phonon.import.format') || 'mp3') as 'mp3' | 'm4a' | 'opus' | 'flac';
  if (!['mp3', 'm4a', 'opus', 'flac'].includes(format)) format = 'mp3';
  const savedDupMode = (localStorage.getItem('phonon.import.dupMode') || 'skip') as DuplicateMode;
  const savedCookie = localStorage.getItem('phonon.import.cookies');
  const defaultCookie =
    savedCookie !== null ? savedCookie : st.browsers.length > 0 ? 'auto' : '';

  const cookieOptions: { value: string; label: string }[] = [];
  if (st.browsers.length > 0) {
    cookieOptions.push({
      value: 'auto',
      label: `Авто (${st.browsers.length} брауз.)`,
    });
  }
  cookieOptions.push({ value: '', label: 'Без cookies' });
  for (const b of st.browsers) {
    cookieOptions.push({ value: b.id, label: b.label });
  }
  if (defaultCookie.startsWith('file:')) {
    const name = defaultCookie.slice(5).split('/').pop() || 'cookies.txt';
    cookieOptions.push({ value: defaultCookie, label: `Файл: ${name}` });
  }

  // Open straight on Downloads when a job is already running so clicking the topbar pill shows progress.
  if (getRunningImportJobs().length > 0) {
    importActiveTab = 'jobs';
  } else if (importActiveTab === 'jobs' && importJobs.size === 0) {
    importActiveTab = 'search';
  }

  const dupLabels: Record<DuplicateMode, string> = {
    skip: 'Пропускать дубли',
    mismatch: 'Обновлять расхождения',
    replace: 'Заменять все',
    keep: 'Сохранять копию',
  };

  const folderName = () => (targetDir ? targetDir.split('/').pop() || targetDir : 'Music/Phonon');
  const cookieLabel = (val: string) => {
    if (!val) return 'без cookies';
    if (val === 'auto') return 'авто';
    if (val.startsWith('file:')) return 'файл';
    return st.browsers.find((b) => b.id === val)?.label || val;
  };

  const body = `
    <div class="dl-shell">
      ${
        st.allReady
          ? ''
          : `<div class="imp-warn">
              <div class="imp-warn-text">
                ${
                  !st.available
                    ? `Нужны утилиты: ${[!st.ytDlp && 'yt-dlp', !st.ffmpeg && 'FFmpeg', !st.jsRuntime && 'Deno JS'].filter(Boolean).join(', ')}.`
                    : 'Не найден Deno JS — нужен для стабильной загрузки с YouTube.'
                }
              </div>
              <md-filled-tonal-button type="button" id="imp-install-deps">Установить</md-filled-tonal-button>
            </div>`
      }

      <div class="segmented dl-tabs" role="tablist" aria-label="Режим загрузки">
        <button type="button" role="tab" data-dl-tab="search" class="${importActiveTab === 'search' ? 'active' : ''}">
          ${icon('search')}<span>Поиск</span>
        </button>
        <button type="button" role="tab" data-dl-tab="link" class="${importActiveTab === 'link' ? 'active' : ''}">
          ${icon('link')}<span>По ссылке</span>
        </button>
        <button type="button" role="tab" data-dl-tab="jobs" class="${importActiveTab === 'jobs' ? 'active' : ''}">
          ${icon('downloading')}<span>Загрузки</span>
          <span class="dl-tab-badge" id="dl-jobs-badge" hidden>0</span>
        </button>
      </div>

      <div class="dl-pane" data-dl-pane="search"${importActiveTab === 'search' ? '' : ' hidden'}>
        <div class="dl-input-row">
          <div class="dl-input-wrap">
            ${icon('search')}
            <input id="dl-search-input" type="text" value="${esc(importSearchQuery)}" placeholder="Исполнитель или название трека…" spellcheck="false" autocomplete="off" />
            <button type="button" class="dl-clear-btn" id="dl-search-clear" title="Очистить"${importSearchQuery ? '' : ' hidden'}>${icon('close')}</button>
          </div>
          <md-filled-button type="button" id="dl-search-go" ${st.ytDlp ? '' : 'disabled'}>Найти</md-filled-button>
        </div>
        <div class="dl-detect" id="dl-search-detect" hidden></div>
        <div class="dl-results" id="dl-results"></div>
      </div>

      <div class="dl-pane" data-dl-pane="link"${importActiveTab === 'link' ? '' : ' hidden'}>
        <div class="dl-input-row">
          <div class="dl-input-wrap">
            ${icon('link')}
            <input id="dl-link-input" type="text" value="${esc(importLinkInput)}" placeholder="Вставь ссылку YouTube, Яндекс Музыки, Spotify или SoundCloud" spellcheck="false" autocomplete="off" />
            <button type="button" class="dl-icon-inline" id="dl-link-paste" title="Вставить из буфера">${icon('content_paste')}</button>
            <button type="button" class="dl-clear-btn" id="dl-link-clear" title="Очистить"${importLinkInput ? '' : ' hidden'}>${icon('close')}</button>
          </div>
          <md-filled-button type="button" id="dl-link-go" ${st.available ? '' : 'disabled'}>Скачать</md-filled-button>
        </div>
        <div class="dl-detect" id="dl-link-detect" hidden></div>
        <div class="dl-shortcuts">
          <button type="button" class="dl-shortcut" id="dl-shortcut-lm">
            <span class="dl-shortcut-ico">${icon('favorite')}</span>
            <span class="dl-shortcut-text">
              <strong>Мне нравится · YouTube Music</strong>
              <span class="ts-body-small muted">Импортировать лайки по cookies браузера</span>
            </span>
            ${icon('chevron_right')}
          </button>
          <div class="dl-sources">
            <span class="ts-body-small muted">Поддерживается:</span>
            <span class="dl-source-pill">YouTube</span>
            <span class="dl-source-pill">YouTube Music</span>
            <span class="dl-source-pill">Яндекс Музыка</span>
            <span class="dl-source-pill">Spotify</span>
            <span class="dl-source-pill">SoundCloud</span>
          </div>
        </div>
      </div>

      <div class="dl-pane" data-dl-pane="jobs"${importActiveTab === 'jobs' ? '' : ' hidden'}>
        <div class="dl-jobs-head" id="dl-jobs-head" hidden>
          <span class="ts-body-small muted" id="dl-jobs-summary"></span>
          <button type="button" class="dl-mini-btn" id="dl-jobs-clear">${icon('clear_all')}<span>Очистить завершённые</span></button>
        </div>
        <div class="dl-jobs-list" id="dl-jobs-list"></div>
      </div>

      <div class="dl-opts" id="dl-opts"${importActiveTab === 'jobs' ? ' hidden' : ''}>
        <button type="button" class="dl-opts-toggle" id="dl-opts-toggle" aria-expanded="${importOptsExpanded ? 'true' : 'false'}">
          <span class="dl-opts-summary" id="dl-opts-summary"></span>
          <span class="dl-opts-label">Параметры ${icon(importOptsExpanded ? 'keyboard_arrow_up' : 'keyboard_arrow_down')}</span>
        </button>
        <div class="dl-opts-drawer" id="dl-opts-drawer"${importOptsExpanded ? '' : ' hidden'}>
          <div class="dl-opt-block">
            <div class="dl-opt-title">Формат аудио</div>
            <div class="segmented dl-fmt-seg" role="radiogroup" aria-label="Формат аудио">
              ${(['mp3', 'm4a', 'opus', 'flac'] as const)
                .map(
                  (fmtId) =>
                    `<button type="button" data-dl-fmt="${fmtId}" class="${format === fmtId ? 'active' : ''}">${fmtId.toUpperCase()}</button>`,
                )
                .join('')}
            </div>
          </div>
          <div class="dl-opt-grid">
            <div class="dl-opt-block">
              <div class="dl-opt-title">Папка сохранения</div>
              <button type="button" class="imp-dir-btn dl-dir-btn" id="dl-dir" title="${esc(targetDir || '~/Music/Phonon')}">
                ${icon('folder_open')}
                <span class="truncate" id="dl-dir-label">${esc(folderName())}</span>
              </button>
            </div>
            <div class="dl-opt-block">
              <div class="dl-opt-title">Дубликаты в библиотеке</div>
              <select id="dl-dup" class="imp-select">
                <option value="skip"${savedDupMode === 'skip' ? ' selected' : ''}>Пропускать (добавить в плейлист)</option>
                <option value="mismatch"${savedDupMode === 'mismatch' ? ' selected' : ''}>Обновлять при расхождении</option>
                <option value="replace"${savedDupMode === 'replace' ? ' selected' : ''}>Заменять все файлы</option>
                <option value="keep"${savedDupMode === 'keep' ? ' selected' : ''}>Сохранять копию</option>
              </select>
            </div>
          </div>
          <div class="dl-opt-block">
            <div class="dl-opt-title">Cookies <span class="muted">(${st.browsers.length} брауз. — для закрытых плейлистов и «Мне нравится»)</span></div>
            <div class="imp-cookie-row">
              <select id="dl-cookies" class="imp-select">
                ${cookieOptions
                  .map(
                    (opt) =>
                      `<option value="${esc(opt.value)}"${opt.value === defaultCookie ? ' selected' : ''}>${esc(opt.label)}</option>`,
                  )
                  .join('')}
              </select>
              <button type="button" class="imp-cookie-file-btn" id="dl-cookie-file" title="Выбрать файл cookies.txt">${icon('description')}</button>
            </div>
          </div>
        </div>
      </div>
    </div>`;

  const node = document.createElement('md-dialog') as unknown as HTMLElement & {
    show: () => Promise<void>;
    close: (value?: string) => Promise<void>;
  };
  node.classList.add('dialog-wide', 'dialog-downloader');
  node.innerHTML = `
    <div slot="headline" class="dl-head">
      <div class="dl-head-title">
        ${icon('cloud_download')}
        <span class="ts-headline-small">Скачать музыку</span>
      </div>
      <button type="button" class="icon-button" id="dl-close" title="Закрыть (загрузки продолжатся в фоне)">${icon('close')}</button>
    </div>
    <div slot="content" class="dialog-body dl-body">${body}</div>`;
  document.body.appendChild(node);
  activeImportDialog = node;

  const searchInput = node.querySelector<HTMLInputElement>('#dl-search-input')!;
  const searchClear = node.querySelector<HTMLButtonElement>('#dl-search-clear')!;
  const searchGoBtn = node.querySelector<HTMLButtonElement>('#dl-search-go')!;
  const searchDetectEl = node.querySelector<HTMLElement>('#dl-search-detect')!;
  const resultsEl = node.querySelector<HTMLElement>('#dl-results')!;

  const linkInput = node.querySelector<HTMLInputElement>('#dl-link-input')!;
  const linkPasteBtn = node.querySelector<HTMLButtonElement>('#dl-link-paste')!;
  const linkClear = node.querySelector<HTMLButtonElement>('#dl-link-clear')!;
  const linkGoBtn = node.querySelector<HTMLButtonElement>('#dl-link-go')!;
  const linkDetectEl = node.querySelector<HTMLElement>('#dl-link-detect')!;

  const optsWrap = node.querySelector<HTMLElement>('#dl-opts')!;
  const optsToggle = node.querySelector<HTMLButtonElement>('#dl-opts-toggle')!;
  const optsSummary = node.querySelector<HTMLElement>('#dl-opts-summary')!;
  const optsDrawer = node.querySelector<HTMLElement>('#dl-opts-drawer')!;
  const dupEl = node.querySelector<HTMLSelectElement>('#dl-dup')!;
  const cookiesEl = node.querySelector<HTMLSelectElement>('#dl-cookies')!;
  const cookieFileBtn = node.querySelector<HTMLButtonElement>('#dl-cookie-file')!;
  const dirBtn = node.querySelector<HTMLButtonElement>('#dl-dir')!;
  const dirLabel = node.querySelector<HTMLElement>('#dl-dir-label')!;
  const installDepsBtn = node.querySelector<HTMLButtonElement>('#imp-install-deps');

  const closeDialog = () => void node.close('close');
  node.querySelector('#dl-close')?.addEventListener('click', closeDialog);
  node.addEventListener('closed', () => {
    if (activeImportDialog === node) activeImportDialog = null;
    node.remove();
  });

  installDepsBtn?.addEventListener('click', () => {
    void node.close('setup').then(() => {
      void openDepsSetupFlow({ onComplete: () => void openImportFlow() });
    });
  });

  const renderOptsSummary = () => {
    const dup = dupEl.value as DuplicateMode;
    optsSummary.innerHTML = [
      `<span class="dl-opt-chip">${esc(format.toUpperCase())}</span>`,
      `<span class="dl-opt-chip">${icon('folder')}${esc(folderName())}</span>`,
      `<span class="dl-opt-chip">${esc(dupLabels[dup] ?? dup)}</span>`,
      `<span class="dl-opt-chip">Cookies: ${esc(cookieLabel(cookiesEl.value))}</span>`,
    ].join('');
  };

  const switchTab = (tab: ImportTab, focus = true) => {
    importActiveTab = tab;
    node.querySelectorAll<HTMLElement>('[data-dl-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.dlTab === tab);
    });
    node.querySelectorAll<HTMLElement>('[data-dl-pane]').forEach((pane) => {
      pane.hidden = pane.dataset.dlPane !== tab;
    });
    optsWrap.hidden = tab === 'jobs';
    if (focus) {
      requestAnimationFrame(() => {
        if (tab === 'search') searchInput.focus();
        else if (tab === 'link') linkInput.focus();
      });
    }
  };

  node.querySelectorAll<HTMLElement>('[data-dl-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.dlTab as ImportTab;
      if (next) switchTab(next);
    });
  });

  const currentOpts = () => ({
    targetDir: targetDir || null,
    format,
    cookiesBrowser: cookiesEl.value || null,
    duplicateMode: dupEl.value as DuplicateMode,
  });

  const startDownload = (
    source: string,
    label?: string,
    jumpToJobs = false,
    meta?: ImportTrackMeta,
  ) => {
    const clean = source.trim();
    if (!clean || !st.available) return;
    if (jumpToJobs) switchTab('jobs', false);
    void runImportTask({ source: clean, label, meta, ...currentOpts() });
  };

  const renderSearchDetect = () => {
    const det = detectSource(searchInput.value);
    searchClear.hidden = !searchInput.value;
    if (det && (det.kind === 'url' || det.kind === 'lm')) {
      searchDetectEl.hidden = false;
      searchDetectEl.innerHTML = `
        <span class="dl-detect-pill">${icon('link')}<span>${esc(det.label)}</span></span>
        <span class="ts-body-small muted">${esc(det.hint)}</span>
        <button type="button" class="dl-mini-btn primary" id="dl-search-as-link" ${st.available ? '' : 'disabled'}>${icon('download')}<span>Скачать по ссылке</span></button>`;
      searchDetectEl.querySelector('#dl-search-as-link')?.addEventListener('click', () => {
        importLinkInput = searchInput.value.trim();
        linkInput.value = importLinkInput;
        renderLinkDetect();
        startDownload(importLinkInput, undefined, true);
      });
    } else {
      searchDetectEl.hidden = true;
      searchDetectEl.innerHTML = '';
    }
  };

  const renderLinkDetect = () => {
    const det = detectSource(linkInput.value);
    linkClear.hidden = !linkInput.value;
    if (!det) {
      linkDetectEl.hidden = true;
      linkDetectEl.innerHTML = '';
      return;
    }
    if (det.kind === 'text') {
      linkDetectEl.hidden = false;
      linkDetectEl.innerHTML = `
        <span class="dl-detect-pill warn">${icon('info')}<span>${esc(det.hint)}</span></span>
        <button type="button" class="dl-mini-btn primary" id="dl-link-as-search">${icon('search')}<span>Искать на YouTube</span></button>`;
      linkDetectEl.querySelector('#dl-link-as-search')?.addEventListener('click', () => {
        importSearchQuery = linkInput.value.trim();
        searchInput.value = importSearchQuery;
        renderSearchDetect();
        switchTab('search', false);
        void runSearch();
      });
      return;
    }
    const cookieWarn = det.needsCookies && !cookiesEl.value;
    linkDetectEl.hidden = false;
    linkDetectEl.innerHTML = `
      <span class="dl-detect-pill ok">${icon('check_circle')}<span>${esc(det.label)}</span></span>
      <span class="ts-body-small ${cookieWarn ? 'dl-warn-txt' : 'muted'}">${esc(cookieWarn ? 'Выбери cookies в Параметрах ниже' : det.hint)}</span>`;
  };

  const renderResults = () => {
    if (importSearchLoading) {
      resultsEl.innerHTML = Array.from({ length: 4 })
        .map(
          () => `
          <div class="dl-hit dl-hit-skel">
            <div class="skeleton dl-thumb"></div>
            <div class="dl-hit-main">
              <div class="skeleton dl-skel-line"></div>
              <div class="skeleton dl-skel-line short"></div>
            </div>
            <div class="skeleton dl-skel-btn"></div>
          </div>`,
        )
        .join('');
      return;
    }
    if (importSearchError) {
      resultsEl.innerHTML = `
        <div class="dl-empty">
          ${icon('error')}
          <div class="ts-title-small">Ошибка поиска</div>
          <div class="ts-body-small muted">${esc(importSearchError)}</div>
          <button type="button" class="dl-mini-btn primary" id="dl-search-retry">${icon('refresh')}<span>Повторить</span></button>
        </div>`;
      resultsEl.querySelector('#dl-search-retry')?.addEventListener('click', () => void runSearch());
      return;
    }
    if (!importSearchSearched) {
      resultsEl.innerHTML = `
        <div class="dl-empty">
          ${icon('music_note')}
          <div class="ts-title-small">Найди трек на YouTube</div>
          <div class="ts-body-small muted">Напиши исполнителя и название — или вставь ссылку</div>
        </div>`;
      return;
    }
    if (importSearchResults.length === 0) {
      resultsEl.innerHTML = `
        <div class="dl-empty">
          ${icon('search')}
          <div class="ts-title-small">Ничего не нашлось</div>
          <div class="ts-body-small muted">Попробуй уточнить запрос или вставь прямую ссылку</div>
        </div>`;
      return;
    }

    const canDownload = Boolean(st.available);
    resultsEl.innerHTML = importSearchResults
      .map(
        (item, idx) => `
        <div class="dl-hit" data-url="${esc(item.url)}" data-idx="${idx}">
          <div class="dl-thumb">${
            item.thumbnail
              ? `<img src="${esc(item.thumbnail)}" alt="" loading="lazy" decoding="async" />`
              : icon('music_note')
          }</div>
          <div class="dl-hit-main">
            <div class="dl-hit-title truncate" title="${esc(item.title)}">${esc(item.title)}</div>
            <div class="dl-hit-sub truncate">${esc(item.artist)} · <span>${fmt(item.durationSecs * 1000)}</span></div>
          </div>
          <div class="dl-hit-slot">${renderSearchRowActionHtml(item.url, idx, canDownload)}</div>
        </div>`,
      )
      .join('');
  };

  const runSearch = async () => {
    const q = searchInput.value.trim();
    if (!q || !st.ytDlp) return;
    const det = detectSource(q);
    if (det && (det.kind === 'url' || det.kind === 'lm')) {
      importLinkInput = q;
      linkInput.value = q;
      renderLinkDetect();
      startDownload(q, undefined, true);
      return;
    }
    importSearchQuery = q;
    importSearchLoading = true;
    importSearchError = null;
    importSearchSearched = true;
    const seq = ++importSearchSeq;
    renderResults();
    try {
      const items = await api.searchRemote(q);
      if (seq !== importSearchSeq) return;
      importSearchResults = items;
    } catch (error) {
      if (seq !== importSearchSeq) return;
      importSearchResults = [];
      importSearchError = String(error);
    } finally {
      if (seq === importSearchSeq) {
        importSearchLoading = false;
        if (activeImportDialog === node) renderResults();
      }
    }
  };

  resultsEl.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('[data-dl-jump-jobs]')) {
      switchTab('jobs');
      return;
    }
    const playBtn = target.closest<HTMLElement>('[data-dl-play-job]');
    if (playBtn?.dataset.dlPlayJob) {
      const job = importJobs.get(playBtn.dataset.dlPlayJob);
      if (job?.importedTracks.length) player.setQueue(job.importedTracks, 0, true);
      return;
    }
    const dlBtn = target.closest<HTMLElement>('[data-dl-idx]');
    if (dlBtn) {
      const item = importSearchResults[Number(dlBtn.dataset.dlIdx)];
      if (item) {
        startDownload(item.url, item.title, false, {
          title: item.title,
          artist: item.artist,
          durationSecs: item.durationSecs,
          thumbnail: item.thumbnail,
        });
      }
    }
  });

  node.querySelector('#dl-jobs-list')?.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-job-act]');
    if (!btn) return;
    const act = btn.dataset.jobAct;
    const jobId = btn.dataset.jobId ?? '';
    const job = importJobs.get(jobId);
    if (!job) return;
    if (act === 'cancel') {
      void api.cancelImport(job.id);
    } else if (act === 'toggle-log') {
      if (expandedLogJobIds.has(job.id)) expandedLogJobIds.delete(job.id);
      else expandedLogJobIds.add(job.id);
      updateImportProgressUi(node);
    } else if (act === 'retry') {
      void runImportTask({ source: job.query, label: job.label, meta: job.opts.meta, ...currentOpts() });
    } else if (act === 'play' && job.importedTracks.length > 0) {
      player.setQueue(job.importedTracks, 0, true);
    } else if (act === 'open-playlist' && job.playlistId) {
      closeDialog();
      go({ kind: 'playlist', id: job.playlistId }, { push: true, resetScroll: true });
    }
  });

  node.querySelector('#dl-jobs-clear')?.addEventListener('click', () => {
    for (const [id, job] of importJobs.entries()) {
      if (!job.running) {
        importJobs.delete(id);
        expandedLogJobIds.delete(id);
      }
    }
    updateImportProgressUi(node);
  });

  optsToggle.addEventListener('click', () => {
    importOptsExpanded = !importOptsExpanded;
    optsDrawer.hidden = !importOptsExpanded;
    optsToggle.setAttribute('aria-expanded', importOptsExpanded ? 'true' : 'false');
    const lbl = optsToggle.querySelector<HTMLElement>('.dl-opts-label');
    if (lbl) {
      lbl.innerHTML = `Параметры ${icon(importOptsExpanded ? 'keyboard_arrow_up' : 'keyboard_arrow_down')}`;
    }
  });

  node.querySelectorAll<HTMLElement>('[data-dl-fmt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.dlFmt as 'mp3' | 'm4a' | 'opus' | 'flac' | undefined;
      if (!next) return;
      format = next;
      localStorage.setItem('phonon.import.format', format);
      node.querySelectorAll<HTMLElement>('[data-dl-fmt]').forEach((b) => {
        b.classList.toggle('active', b.dataset.dlFmt === format);
      });
      renderOptsSummary();
    });
  });

  dupEl.addEventListener('change', () => {
    localStorage.setItem('phonon.import.dupMode', dupEl.value);
    renderOptsSummary();
  });

  cookiesEl.addEventListener('change', () => {
    localStorage.setItem('phonon.import.cookies', cookiesEl.value);
    renderOptsSummary();
    renderLinkDetect();
  });

  cookieFileBtn.addEventListener('click', async () => {
    const picked = await api.pickCookies();
    if (!picked) return;
    const val = `file:${picked}`;
    const name = picked.split('/').pop() || 'cookies.txt';
    let opt = [...cookiesEl.options].find((o) => o.value === val);
    if (!opt) {
      opt = document.createElement('option');
      opt.value = val;
      opt.textContent = `Файл: ${name}`;
      cookiesEl.appendChild(opt);
    }
    cookiesEl.value = val;
    localStorage.setItem('phonon.import.cookies', val);
    renderOptsSummary();
    renderLinkDetect();
  });

  dirBtn.addEventListener('click', async () => {
    const picked = await api.pickFolder();
    if (!picked) return;
    targetDir = picked;
    localStorage.setItem('phonon.import.dir', picked);
    dirLabel.textContent = folderName();
    dirBtn.title = picked;
    renderOptsSummary();
  });

  searchInput.addEventListener('input', () => {
    importSearchQuery = searchInput.value;
    renderSearchDetect();
  });
  searchClear.addEventListener('click', () => {
    importSearchQuery = '';
    searchInput.value = '';
    importSearchResults = [];
    importSearchError = null;
    importSearchSearched = false;
    renderSearchDetect();
    renderResults();
    searchInput.focus();
  });
  searchGoBtn.addEventListener('click', () => void runSearch());
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void runSearch();
    }
  });

  linkInput.addEventListener('input', () => {
    importLinkInput = linkInput.value;
    renderLinkDetect();
  });
  linkClear.addEventListener('click', () => {
    importLinkInput = '';
    linkInput.value = '';
    renderLinkDetect();
    linkInput.focus();
  });
  linkPasteBtn.addEventListener('click', async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) {
        importLinkInput = text;
        linkInput.value = text;
        renderLinkDetect();
      }
    } catch {
      // Clipboard may be unavailable; just focus the input.
    }
    linkInput.focus();
  });
  linkGoBtn.addEventListener('click', () => {
    const q = linkInput.value.trim();
    if (!q) return;
    const det = detectSource(q);
    if (det?.kind === 'text') {
      importSearchQuery = q;
      searchInput.value = q;
      renderSearchDetect();
      switchTab('search', false);
      void runSearch();
      return;
    }
    startDownload(q, undefined, true);
  });
  linkInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      linkGoBtn.click();
    }
  });

  node.querySelector('#dl-shortcut-lm')?.addEventListener('click', () => {
    importLinkInput = 'https://music.youtube.com/playlist?list=LM';
    linkInput.value = importLinkInput;
    renderLinkDetect();
    linkInput.focus();
  });

  renderOptsSummary();
  renderSearchDetect();
  renderLinkDetect();
  renderResults();
  updateImportProgressUi(node);
  void node.show();
  requestAnimationFrame(() => {
    if (importActiveTab === 'search') searchInput.focus();
    else if (importActiveTab === 'link') linkInput.focus();
  });
}

async function boot(): Promise<void> {
  shell();
  syncTheme();
  renderPlayerBar();
  renderView();
  if (state.view.kind === 'stats') void loadListeningStats();

  onAmbientChange(() => {
    if (state.settings.chameleon) syncTheme();
  });

  onSystemSchemeChange(() => {
    syncTheme();
    renderView();
    renderPlayerBar();
    if (state.npOpen) renderNowPlaying();
    (document.getElementById('top-theme') as HTMLElement).innerHTML = icon(
      isDarkNow(state.settings.mode) ? 'light_mode' : 'dark_mode',
    );
  });

  void api.onScanProgress((progress) => {
    state.scanning = progress.scanning;
    state.scanDone = progress.done;
    state.scanTotal = progress.total;
    updateScanUi();
  });

  void api.onImportProgress((progress) => {
    const job = importJobs.get(progress.jobId);
    if (!job) return;
    job.running = progress.running;
    if (progress.stage === 'Отменено') {
      job.cancelled = true;
      job.failed = true;
    } else if (progress.stage === 'Ошибка') {
      job.failed = true;
    }
    job.progress = progress;
    pushJobLog(job, progress.logLine);
    updateImportProgressUi();
  });

  const dropOverlay = document.getElementById('drop-overlay');
  void getCurrentWebview().onDragDropEvent((event) => {
    if (event.payload.type === 'enter' || event.payload.type === 'over') {
      dropOverlay?.classList.add('open');
      return;
    }
    if (event.payload.type === 'leave') {
      dropOverlay?.classList.remove('open');
      return;
    }
    if (event.payload.type === 'drop') {
      dropOverlay?.classList.remove('open');
      const paths = event.payload.paths;
      if (!paths.length) return;
      const m3us = paths.filter((p) => /\.(m3u8?|M3U8?)$/.test(p));
      const media = paths.filter((p) => !/\.(m3u8?|M3U8?)$/.test(p));
      if (m3us.length > 0) {
        void (async () => {
          for (const m3u of m3us) {
            try {
              const res = await api.importM3u(m3u);
              state.tracks = res.tracks;
              state.albums = groupAlbums(res.tracks);
              state.playlists.unshift(res.playlist);
              snackbar(`Импортирован «${res.playlist.name}»`);
            } catch {
              snackbar('Не удалось импортировать плейлист');
            }
          }
          renderView();
        })();
      }
      if (!media.length) return;
      void api
        .importDropped(media)
        .then((res) => {
          applySnapshot(res.snapshot);
          if (res.droppedTracks.length > 0) {
            player.setQueue(res.droppedTracks, 0, true);
            snackbar(`Запущено треков: ${res.droppedTracks.length}`);
          } else if (res.addedFolders > 0) {
            snackbar(`Добавлено папок: ${res.addedFolders}`);
          }
        })
        .catch((error) => {
          console.error(error);
          snackbar('Не удалось импортировать перетащенные файлы');
        });
    }
  });

  onUpdaterChange(() => {
    if (state.view.kind === 'settings') renderView(false);
  });

  void initUpdaterVersion().then((ver) => {
    state.appVersion = ver;
    if (state.view.kind === 'settings') renderView(false);
  });

  try {
    const snapshot = await api.snapshot();
    state.playlists = snapshot.playlists;
    state.settings = snapshot.settings;
    state.tracks = snapshot.tracks;
    state.albums = groupAlbums(snapshot.tracks);
    player.applySettings(snapshot.settings);
    syncTheme();
    state.loading = snapshot.settings.folders.length > 0;
    renderView();
    renderPlayerBar();

    if (snapshot.settings.folders.length > 0) {
      const tracks = await api.rescan();
      state.loading = false;
      setTracks(tracks);
    }

    void api.downloaderStatus().then((st) => {
      state.downloader = st;
      if (state.view.kind === 'settings') renderView(false);
      if (!st.allReady && localStorage.getItem('phonon.depsSkipped') !== '1') {
        void openDepsSetupFlow({ firstRun: true });
      }
    });

    void api.companionStatus().then((st) => {
      state.companion = st;
      syncConnectBtn();
      if (state.view.kind === 'settings') renderView(false);
      if (st.running) pushCompanionState(true);
    }).catch(() => {});

    void api.onCompanionCommand((cmd) => {
      handleCompanionCommand(cmd);
    });
    void api.onCompanionClients((count) => {
      if (state.companion) {
        state.companion = { ...state.companion, clients: count };
        syncConnectBtn();
        refreshCompanionModalIfOpen(state.companion);
        if (state.view.kind === 'settings') renderView(false);
      }
      if (count > 0) pushCompanionState(true);
    });
    void api.onCompanionImported((ev) => {
      applySnapshot(ev.snapshot);
      if (ev.importedTracks.length > 0) {
        if (ev.playNow) {
          player.setQueue(ev.importedTracks, 0, true);
          snackbar(`С iPhone: играет «${ev.importedTracks[0].title}»`);
        } else {
          snackbar(`С iPhone: скачано треков — ${ev.importedTracks.length}`, 'Слушать', () => {
            player.setQueue(ev.importedTracks, 0, true);
          });
        }
      }
    });
    void api.onCompanionImportStatus((info) => {
      if (state.companion) {
        state.companion = { ...state.companion, lastImport: info };
      }
      if (info.status === 'running') {
        snackbar('Загрузка ссылки с iPhone…');
      } else if (info.status === 'error') {
        snackbar(`Импорт с iPhone: ${info.message}`);
      }
    });

    window.setTimeout(() => {
      if (!activeDepsDialog && getUpdaterState().autoCheck) {
        void checkForUpdate({ silent: true, openDialogIfAvailable: true });
      }
    }, 2500);
  } catch (error) {
    state.loading = false;
    renderView();
    console.error(error);
    snackbar('Не удалось загрузить библиотеку');
  }
}

function updateScanUi(): void {
  const labels = document.querySelectorAll<HTMLElement>('.scan-label');
  const bars = document.querySelectorAll<HTMLElement>('.scanbar > i');
  const ratio = state.scanTotal > 0 ? Math.min(1, state.scanDone / state.scanTotal) : 0.06;
  labels.forEach((label) => {
    label.textContent = `Сканирую библиотеку — ${state.scanDone} из ${state.scanTotal}`;
  });
  bars.forEach((bar) => {
    bar.style.width = `${Math.max(6, ratio * 100)}%`;
  });
}


void boot();
