import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';

export interface Track {
  id: string;
  path: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  genre: string | null;
  year: number | null;
  trackNo: number | null;
  durationMs: number;
  cover: string | null;
  codec: string | null;
  bitrate: number | null;
  sampleRate: number | null;
  bitDepth: number | null;
  playCount: number;
  favorite: boolean;
  addedAt: number;
}

export interface Playlist {
  id: string;
  name: string;
  tracks: string[];
  createdAt: number;
}

export type ThemeMode = 'system' | 'light' | 'dark';
export type RepeatMode = 'off' | 'all' | 'one';
export type VizMode = 'ring' | 'wave' | 'off';

export interface Settings {
  folders: string[];
  mode: ThemeMode;
  seed: string;
  chameleon: boolean;
  volume: number;
  shuffle: boolean;
  repeat: RepeatMode;
  crossfadeSecs: number;
  eqEnabled: boolean;
  eqPreset: string;
  eqGains: number[];
  normalize: boolean;
  vizMode: VizMode;
  telemetryEnabled: boolean;
}

export interface TagUpdate {
  path: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  genre: string | null;
  year: number | null;
  trackNo: number | null;
}

export interface M3uImportResult {
  playlist: Playlist;
  tracks: Track[];
}

export interface LrclibCandidate {
  id?: number;
  trackName: string;
  artistName: string;
  albumName?: string;
  duration?: number;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
}

export interface BrowserCookieSource {
  id: string;
  label: string;
}

export interface DownloaderStatus {
  available: boolean;
  ytDlp: boolean;
  ffmpeg: boolean;
  jsRuntime: boolean;
  jsRuntimeName: string | null;
  os: string;
  arch: string;
  binDir: string;
  allReady: boolean;
  browsers: BrowserCookieSource[];
}

export interface DepProgress {
  running: boolean;
  tool: string;
  label: string;
  step: string;
  percent: number;
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number | null;
  logLine: string | null;
  error: string | null;
}

export interface RemoteSearchItem {
  id: string;
  title: string;
  artist: string;
  durationSecs: number;
  url: string;
  thumbnail: string | null;
}

export type DuplicateMode = 'skip' | 'mismatch' | 'replace' | 'keep';

export interface ImportProgress {
  jobId: string;
  running: boolean;
  stage: string;
  title: string;
  done: number;
  total: number;
  percent: number;
  downloaded: number;
  skipped: number;
  replaced: number;
  failed: number;
  logLine: string | null;
}

export interface ImportTrackMeta {
  title: string;
  artist: string;
  durationSecs?: number;
  thumbnail?: string | null;
}

export interface ImportArgs {
  jobId?: string;
  input: string;
  targetDir: string | null;
  format: 'mp3' | 'opus' | 'm4a' | 'flac';
  cookiesBrowser: string | null;
  duplicateMode: DuplicateMode;
  meta?: ImportTrackMeta;
}

export interface ImportResult {
  snapshot: Snapshot;
  importedTracks: Track[];
  playlistId: string | null;
  failed: string[];
  skippedCount: number;
  replacedCount: number;
}

export interface ListenSession {
  id: string;
  trackId: string;
  startedAt: number;
  listenedMs: number;
  played: boolean;
}

export interface ListeningStats {
  totalListenedMs: number;
  totalPlays: number;
  listenByTrack: Record<string, number>;
  lastPlayed: Record<string, number>;
  sessions: ListenSession[];
}

export interface Snapshot {
  tracks: Track[];
  playlists: Playlist[];
  settings: Settings;
}

export interface ScanProgress {
  scanning: boolean;
  done: number;
  total: number;
}

export interface LyricsPayload {
  synced: boolean;
  text: string;
  source: 'lrc' | 'cache' | 'tag' | 'none';
}

export interface DroppedResult {
  snapshot: Snapshot;
  droppedTracks: Track[];
  addedFolders: number;
}

export interface CompanionLastImport {
  input: string;
  status: 'running' | 'done' | 'error';
  message: string;
  atMs: number;
}

export interface CompanionStatus {
  running: boolean;
  port: number;
  token: string;
  ip: string;
  ips: string[];
  url: string;
  mdnsHost?: string | null;
  mdnsUrl?: string | null;
  shortcutUrl: string;
  qrSvg: string;
  clients: number;
  autoStart: boolean;
  lastImport: CompanionLastImport | null;
}

export interface CompanionCommand {
  cmd: string;
  id?: string;
  positionMs?: number;
  value?: number;
  preset?: string;
  minutes?: number;
}

export interface CompanionImportedEvent {
  snapshot: Snapshot;
  importedTracks: Track[];
  playlistId: string | null;
  playNow: boolean;
  source: string;
}

export interface AirdropResult {
  sentCount: number;
  transcodedCount: number;
}

export const api = {
  snapshot: () => invoke<Snapshot>('snapshot'),
  rescan: () => invoke<Track[]>('rescan'),
  addFolder: (path: string) => invoke<Snapshot>('add_folder', { path }),
  removeFolder: (path: string) => invoke<Snapshot>('remove_folder', { path }),
  updateSettings: (settings: Settings) => invoke<Settings>('update_settings', { settings }),
  toggleFavorite: (path: string) => invoke<boolean>('toggle_favorite', { path }),
  createPlaylist: (name: string) => invoke<Playlist>('create_playlist', { name }),
  deletePlaylist: (id: string) => invoke<void>('delete_playlist', { id }),
  renamePlaylist: (id: string, name: string) => invoke<Playlist>('rename_playlist', { id, name }),
  addToPlaylist: (id: string, tracks: string[]) => invoke<Playlist>('add_to_playlist', { id, tracks }),
  removeFromPlaylist: (id: string, track: string) => invoke<Playlist>('remove_from_playlist', { id, track }),
  reveal: (path: string) => invoke<void>('reveal', { path }),
  recordPlay: (path: string) => invoke<number>('record_play', { path }),
  recordListen: (session: ListenSession) => invoke<void>('record_listen', { ...session }),
  listeningStats: () => invoke<ListeningStats>('listening_stats'),
  getLyrics: (path: string) => invoke<LyricsPayload>('get_lyrics', { path }),
  saveLyrics: (path: string, text: string) => invoke<void>('save_lyrics', { path, text }),
  searchLyrics: (artist: string, title: string) => invoke<LrclibCandidate[]>('search_lyrics', { artist, title }),
  importDropped: (paths: string[]) => invoke<DroppedResult>('import_dropped', { paths }),
  updateTags: (args: TagUpdate) => invoke<Track>('update_tags', { args }),
  batchUpdateArtist: (paths: string[], artist: string, albumArtist: string | null) =>
    invoke<Track[]>('batch_update_artist', { paths, artist, albumArtist }),
  exportM3u: (id: string, dest: string) => invoke<number>('export_m3u', { id, dest }),
  importM3u: (src: string) => invoke<M3uImportResult>('import_m3u', { src }),
  downloaderStatus: () => invoke<DownloaderStatus>('downloader_status'),
  installDependencies: (reinstall = false) =>
    invoke<DownloaderStatus>('install_dependencies', { reinstall }),
  onDepProgress: (cb: (progress: DepProgress) => void) =>
    listen<DepProgress>('deps:progress', (event) => cb(event.payload)),
  searchRemote: (query: string) => invoke<RemoteSearchItem[]>('search_remote', { query }),
  cancelImport: (jobId?: string) => invoke<void>('cancel_import', { jobId: jobId ?? null }),
  importMedia: (args: ImportArgs) => invoke<ImportResult>('import_media', { args }),
  onImportProgress: (cb: (progress: ImportProgress) => void) =>
    listen<ImportProgress>('import:progress', (event) => cb(event.payload)),
  pickFolder: async (): Promise<string | null> => {
    const picked = await open({ directory: true, multiple: false, title: 'Выберите папку с музыкой' });
    return typeof picked === 'string' ? picked : null;
  },
  pickM3u: async (): Promise<string | null> => {
    const picked = await open({
      multiple: false,
      title: 'Импортировать плейлист (.m3u / .m3u8)',
      filters: [{ name: 'Playlist', extensions: ['m3u', 'm3u8'] }],
    });
    return typeof picked === 'string' ? picked : null;
  },
  pickCookies: async (): Promise<string | null> => {
    const picked = await open({
      multiple: false,
      title: 'Выбрать файл cookies.txt (Netscape)',
      filters: [{ name: 'Cookies', extensions: ['txt'] }],
    });
    return typeof picked === 'string' ? picked : null;
  },
  saveM3u: async (defaultName: string): Promise<string | null> => {
    const picked = await save({
      title: 'Сохранить плейлист',
      defaultPath: `${defaultName}.m3u8`,
      filters: [{ name: 'M3U8 Playlist', extensions: ['m3u8', 'm3u'] }],
    });
    return typeof picked === 'string' ? picked : null;
  },
  onScanProgress: (cb: (progress: ScanProgress) => void) =>
    listen<ScanProgress>('library:progress', (event) => cb(event.payload)),
  companionStatus: (preferredIp?: string) =>
    invoke<CompanionStatus>('companion_status', { preferredIp: preferredIp ?? null }),
  companionStart: (port?: number, preferredIp?: string) =>
    invoke<CompanionStatus>('companion_start', { port: port ?? null, preferredIp: preferredIp ?? null }),
  companionStop: () => invoke<CompanionStatus>('companion_stop'),
  companionRotateToken: () => invoke<CompanionStatus>('companion_rotate_token'),
  companionSetAutoStart: (enabled: boolean) =>
    invoke<CompanionStatus>('companion_set_auto_start', { enabled }),
  companionSyncState: (payload: Record<string, unknown>) =>
    invoke<void>('companion_sync_state', { payload }),
  companionSyncPulse: (bass: number, energy: number, kick: number) =>
    invoke<void>('companion_sync_pulse', { bass, energy, kick }),
  airdropSend: (paths: string[], convertCompat = true) =>
    invoke<AirdropResult>('airdrop_send', { paths, convertCompat }),
  readClipboardText: () => invoke<string>('read_clipboard_text'),
  onCompanionCommand: (cb: (cmd: CompanionCommand) => void) =>
    listen<CompanionCommand>('companion:command', (event) => cb(event.payload)),
  onCompanionImported: (cb: (ev: CompanionImportedEvent) => void) =>
    listen<CompanionImportedEvent>('companion:imported', (event) => cb(event.payload)),
  onCompanionClients: (cb: (count: number) => void) =>
    listen<number>('companion:clients', (event) => cb(event.payload)),
  onCompanionImportStatus: (cb: (info: CompanionLastImport) => void) =>
    listen<CompanionLastImport>('companion:import', (event) => cb(event.payload)),
  bumpCoverVersion: () => {
    coverBust = Date.now();
  },
  /** Local file → URL the webview is allowed to load. */
  fileUrl: (path: string) => {
    const base = convertFileSrc(path);
    if (coverBust > 0 && /\.(jpe?g|png|webp|gif)$/i.test(path)) {
      return `${base}${base.includes('?') ? '&' : '?'}v=${coverBust}`;
    }
    return base;
  },
};

let coverBust = 0;
