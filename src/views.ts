import type { DownloaderStatus, Playlist, Settings, Track } from './api';
import { EQ_LABELS, EQ_PRESETS } from './eq';
import { SEEDS } from './theme';
import { coverArt, esc, fmtDuration, fmtLong, icon, pluralize } from './ui';
import type { UpdaterState } from './updater';

// ---------------------------------------------------------------------------
// Derived data
// ---------------------------------------------------------------------------

export interface Album {
  id: string;
  title: string;
  artist: string;
  year: number | null;
  cover: string | null;
  tracks: Track[];
  durationMs: number;
  addedAt: number;
}

function fnv1a(value: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= BigInt(value.charCodeAt(i));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16);
}

export function albumIdOf(track: Track): string {
  return `al_${fnv1a(`${track.albumArtist}\u0001${track.album}`)}`;
}

const NOISE_ALBUM_TITLES = new Set([
  '',
  'unknown album',
  'без альбома',
  'мне нравится (youtube music)',
  'liked music',
  'youtube music liked',
  'phonon',
  'resonance',
  'downloads',
  'imported',
]);

export function isRealAlbum(album: Album, playlistNames: Set<string>): boolean {
  if (album.tracks.length < 2) return false;
  const title = album.title.trim().toLowerCase();
  if (NOISE_ALBUM_TITLES.has(title) || playlistNames.has(title)) return false;
  if (title === album.artist.trim().toLowerCase() && album.year === null) return false;
  return true;
}

export function filterDisplayAlbums(
  albums: Album[],
  playlists: Playlist[],
  includeSingles: boolean,
): Album[] {
  const plNames = new Set(playlists.map((p) => p.name.trim().toLowerCase()).filter(Boolean));
  if (includeSingles) {
    return albums.filter((a) => {
      const t = a.title.trim().toLowerCase();
      return Boolean(t) && t !== 'unknown album' && t !== 'без альбома' && !NOISE_ALBUM_TITLES.has(t);
    });
  }
  return albums.filter((a) => isRealAlbum(a, plNames));
}

export function groupAlbums(tracks: Track[]): Album[] {
  const map = new Map<string, Album>();
  for (const track of tracks) {
    const id = albumIdOf(track);
    const existing = map.get(id);
    if (existing) {
      existing.tracks.push(track);
      existing.durationMs += track.durationMs;
      existing.addedAt = Math.max(existing.addedAt, track.addedAt);
      if (!existing.cover && track.cover) existing.cover = track.cover;
      if (!existing.year && track.year) existing.year = track.year;
      continue;
    }
    map.set(id, {
      id,
      title: track.album || 'Без альбома',
      artist: track.albumArtist || track.artist,
      year: track.year,
      cover: track.cover,
      tracks: [track],
      durationMs: track.durationMs,
      addedAt: track.addedAt,
    });
  }
  return [...map.values()].sort((a, b) => b.addedAt - a.addedAt);
}

export function albumTracks(album: Album): Track[] {
  return [...album.tracks].sort((a, b) => (a.trackNo ?? 0) - (b.trackNo ?? 0) || a.title.localeCompare(b.title));
}

export function playlistTracks(playlist: Playlist, tracks: Track[]): Track[] {
  const byId = new Map(tracks.map((track) => [track.id, track]));
  return playlist.tracks.map((id) => byId.get(id)).filter((track): track is Track => Boolean(track));
}

export type TrackSort = 'default' | 'added' | 'title' | 'artist' | 'plays' | 'duration';
export type AlbumSort = 'recent' | 'title' | 'artist' | 'year' | 'tracks';

export function collectGenres(tracks: Track[]): string[] {
  const counts = new Map<string, number>();
  for (const track of tracks) {
    const g = track.genre?.trim();
    if (!g) continue;
    counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

export function sortTracks(list: Track[], sort: TrackSort): Track[] {
  if (sort === 'default') return list;
  const copy = [...list];
  switch (sort) {
    case 'added':
      return copy.sort((a, b) => b.addedAt - a.addedAt);
    case 'title':
      return copy.sort((a, b) => a.title.localeCompare(b.title));
    case 'artist':
      return copy.sort((a, b) => a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title));
    case 'plays':
      return copy.sort((a, b) => b.playCount - a.playCount || b.addedAt - a.addedAt);
    case 'duration':
      return copy.sort((a, b) => b.durationMs - a.durationMs);
  }
}

export function sortAlbums(list: Album[], sort: AlbumSort): Album[] {
  if (sort === 'recent') return list;
  const copy = [...list];
  switch (sort) {
    case 'title':
      return copy.sort((a, b) => a.title.localeCompare(b.title));
    case 'artist':
      return copy.sort((a, b) => a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title));
    case 'year':
      return copy.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || b.addedAt - a.addedAt);
    case 'tracks':
      return copy.sort((a, b) => b.tracks.length - a.tracks.length || b.addedAt - a.addedAt);
  }
}

function splitArtistNames(value: string): string[] {
  return value
    .split(/,|&|\bfeat\.|\bft\./i)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function artistTracks(tracks: Track[], name: string): Track[] {
  const target = name.trim().toLowerCase();
  if (!target) return [];
  return tracks.filter(
    (track) =>
      track.artist.toLowerCase() === target ||
      track.albumArtist.toLowerCase() === target ||
      splitArtistNames(track.artist).includes(target),
  );
}

export function artistAlbums(albums: Album[], name: string): Album[] {
  const target = name.trim().toLowerCase();
  if (!target) return [];
  return albums.filter(
    (album) =>
      album.artist.toLowerCase() === target ||
      splitArtistNames(album.artist).includes(target) ||
      album.tracks.some((t) => t.artist.toLowerCase() === target || splitArtistNames(t.artist).includes(target)),
  );
}

export interface Ctx {
  tracks: Track[];
  albums: Album[];
  playlists: Playlist[];
  settings: Settings;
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
  downloader: DownloaderStatus | null;
  appVersion: string;
  updater: UpdaterState;
  currentId: string | null;
  playing: boolean;
}

export function formatOsArch(os: string, arch: string): string {
  const osLabel =
    os === 'macos' ? 'macOS' : os === 'windows' ? 'Windows' : os === 'linux' ? 'Linux' : os;
  const archLabel =
    arch === 'aarch64' || arch === 'arm64'
      ? os === 'macos'
        ? 'Apple Silicon'
        : 'ARM64'
      : arch === 'x86_64'
        ? 'x64'
        : arch;
  return `${osLabel} · ${archLabel}`;
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

export function formatTech(track: Track): string {
  const parts: string[] = [];
  if (track.codec) parts.push(track.codec);
  if (track.bitDepth && track.sampleRate) {
    parts.push(`${track.bitDepth}-bit`);
  } else if (track.bitrate) {
    parts.push(`${track.bitrate} kbps`);
  }
  if (track.sampleRate) {
    const khz = track.sampleRate / 1000;
    parts.push(`${Number.isInteger(khz) ? khz : khz.toFixed(1)} kHz`);
  }
  return parts.join(' · ');
}

export function eqPanelHtml(settings: Settings): string {
  const crossfadeChoices = [0, 2, 4, 6, 8, 12];
  return `
    <div class="dsp-block">
      <div class="dsp-row">
        <div>
          <div class="ts-label-large">Кроссфейд</div>
          <div class="ts-body-small muted">Плавное перетекание треков и затухание на паузе</div>
        </div>
        <div class="chip-row">
          ${crossfadeChoices
            .map(
              (sec) => `
            <md-filter-chip label="${sec === 0 ? 'Выкл' : `${sec} с`}" data-act="crossfade" data-value="${sec}" ${settings.crossfadeSecs === sec ? 'selected' : ''}></md-filter-chip>`,
            )
            .join('')}
        </div>
      </div>

      <div class="dsp-row">
        <div>
          <div class="ts-label-large">Эквалайзер (10 полос)</div>
          <div class="ts-body-small muted">Пресеты и полосы работают в реальном времени</div>
        </div>
        <md-filter-chip label="${settings.eqEnabled ? 'Включён' : 'Выключен'}" data-act="eq-toggle" ${settings.eqEnabled ? 'selected' : ''}></md-filter-chip>
      </div>

      <div class="chip-row">
        ${EQ_PRESETS.map(
          (preset) => `
          <md-filter-chip label="${preset.label}" data-act="eq-preset" data-value="${preset.id}" ${settings.eqEnabled && settings.eqPreset === preset.id ? 'selected' : ''}></md-filter-chip>`,
        ).join('')}
      </div>

      <div class="eq-bands${settings.eqEnabled ? '' : ' eq-disabled'}">
        ${EQ_LABELS.map((label, index) => {
          const val = settings.eqGains[index] ?? 0;
          const sign = val > 0 ? `+${val}` : `${val}`;
          return `
            <label class="eq-band">
              <span class="eq-db">${sign}</span>
              <div class="eq-track-wrap">
                <input class="eq-slider" type="range" min="-12" max="12" step="0.5" value="${val}" data-eq-band="${index}" aria-label="${label} Hz" />
              </div>
              <span class="eq-hz">${label}</span>
            </label>`;
        }).join('')}
      </div>

      <div class="dsp-row">
        <div>
          <div class="ts-label-large">Выравнивание громкости</div>
          <div class="ts-body-small muted">Компрессор подтягивает тихие рипы и сдерживает пики</div>
        </div>
        <md-filter-chip label="${settings.normalize ? 'Включено' : 'Выключено'}" data-act="normalize-toggle" ${settings.normalize ? 'selected' : ''}></md-filter-chip>
      </div>

      <div class="dsp-row">
        <div>
          <div class="ts-label-large">Живой фон (Vibe)</div>
          <div class="ts-body-small muted">Переливающийся WebGL-шейдер в Now Playing под бит музыки</div>
        </div>
        <div class="chip-row">
          ${(
            [
              ['ring', 'Вкл'],
              ['off', 'Выкл'],
            ] as const
          )
            .map(([id, label]) => {
              const selected = id === 'off' ? settings.vizMode === 'off' : settings.vizMode !== 'off';
              return `
            <md-filter-chip label="${label}" data-act="viz-mode" data-value="${id}" ${selected ? 'selected' : ''}></md-filter-chip>`;
            })
            .join('')}
        </div>
      </div>
    </div>`;
}

function eqHtml(playing: boolean): string {
  return `<span class="eq${playing ? '' : ' paused'}"><span></span><span></span><span></span><span></span></span>`;
}

function albumCard(album: Album, index: number): string {
  return `
    <div class="album-card" data-act="open-album" data-id="${album.id}" role="button" tabindex="0"
         style="animation-delay:${Math.min(index * 26, 260)}ms">
      <div class="album-art" data-album-art="${album.id}">
        ${album.cover ? coverArt(album.cover) : `<div class="placeholder">${icon('album')}</div>`}
        <span class="play-fab" data-act="play-album" data-id="${album.id}" role="button" title="Слушать альбом">
          ${icon('play_arrow', 'is-filled')}
        </span>
      </div>
      <div class="album-meta">
        <div class="album-title" title="${esc(album.title)}">${esc(album.title)}</div>
        <div class="album-sub"><span class="link-text" data-act="open-artist" data-value="${esc(album.artist)}">${esc(album.artist)}</span></div>
      </div>
    </div>`;
}

function mosaic(covers: (string | null)[]): string {
  const cells = Array.from({ length: 4 }, (_, index) =>
    covers.length ? (covers[index % covers.length] ?? null) : null,
  );
  return `<div class="mosaic">${cells
    .map((cover) => `<div class="mosaic-cell">${coverArt(cover, 'album')}</div>`)
    .join('')}</div>`;
}

function playlistCovers(playlist: Playlist, tracks: Track[]): (string | null)[] {
  return playlistTracks(playlist, tracks)
    .map((track) => track.cover)
    .filter((cover): cover is string => Boolean(cover));
}

interface RowOptions {
  queue: string;
  index: number;
  playlistId?: string;
}

function trackRow(ctx: Ctx, track: Track, options: RowOptions): string {
  const isCurrent = ctx.currentId === track.id;
  return `
    <div class="track-row${isCurrent ? ' playing' : ''}" data-act="play-row"
         data-id="${esc(track.id)}" data-queue="${esc(options.queue)}" data-idx="${options.index + 1}">
      <div class="track-index">
        ${isCurrent ? eqHtml(ctx.playing) : `<span class="num">${options.index + 1}</span>`}
        ${isCurrent ? '' : `<span class="play-hover">${icon('play_arrow', 'is-filled')}</span>`}
      </div>
      <div class="track-main">
        <div class="track-thumb">${coverArt(track.cover)}</div>
        <div class="track-text">
          <div class="track-title" title="${esc(track.title)}">${esc(track.title)}</div>
          <div class="track-artist"><span class="link-text" data-act="open-artist" data-value="${esc(track.artist)}" title="${esc(track.artist)}">${esc(track.artist)}</span></div>
        </div>
      </div>
      <div class="track-album">${
        track.album
          ? `<span class="link-text" data-act="open-album" data-id="${albumIdOf(track)}" title="${esc(track.album)}">${esc(track.album)}</span>`
          : '—'
      }</div>
      <div class="track-time">${fmtDuration(track.durationMs)}</div>
      <div class="track-actions">
        <button class="icon-button${track.favorite ? ' is-fav' : ''}" data-act="fav" data-id="${esc(track.id)}"
                title="${track.favorite ? 'Убрать из избранного' : 'В избранное'}">
          ${icon('favorite', track.favorite ? 'is-filled' : '')}
        </button>
        ${
          options.playlistId
            ? `<button class="icon-button" data-act="pl-remove" data-id="${esc(track.id)}" data-playlist="${esc(options.playlistId)}" title="Убрать из плейлиста">${icon('remove_from_queue')}</button>`
            : ''
        }
        <button class="icon-button" data-act="more" data-id="${esc(track.id)}" title="Ещё">${icon('more_vert')}</button>
      </div>
    </div>`;
}

function tracklist(
  ctx: Ctx,
  list: Track[],
  options: { queue: string; showAlbum?: boolean; playlistId?: string },
): string {
  if (list.length === 0) return '';
  return `
    <div class="tracklist">
      <div class="tracklist-head">
        <div>#</div>
        <div>Название</div>
        <div>Альбом</div>
        <div style="text-align:right">Время</div>
        <div></div>
      </div>
      ${list
        .map((track, index) =>
          trackRow(ctx, track, {
            queue: options.queue,
            index,
            playlistId: options.playlistId,
          }),
        )
        .join('')}
    </div>`;
}

function scanBanner(ctx: Ctx): string {
  if (!ctx.scanning) return '';
  const ratio = ctx.scanTotal > 0 ? Math.min(1, ctx.scanDone / ctx.scanTotal) : 0.08;
  return `
    <div style="display:flex;flex-direction:column;gap:6px;margin:4px 0 0">
      <div class="ts-body-small muted scan-label">Сканирую библиотеку — ${ctx.scanDone} из ${ctx.scanTotal}</div>
      <div class="scanbar"><i style="width:${Math.max(6, ratio * 100)}%"></i></div>
    </div>`;
}

function skeletonGrid(count = 6): string {
  return `<div class="card-grid">${Array.from(
    { length: count },
    () => `<div><div class="album-art skeleton"></div><div class="skeleton" style="height:12px;width:70%;margin-top:12px"></div></div>`,
  ).join('')}</div>`;
}

function emptyLibrary(ctx: Ctx): string {
  return `
    <div class="empty">
      <div class="empty-badge">${icon('graphic_eq')}</div>
      <h2>Библиотека пуста</h2>
      <p class="ts-body-medium">Добавь папку с музыкой — Phonon прочитает теги, найдёт обложки и соберёт альбомы автоматически.</p>
      <div class="empty-actions">
        <md-filled-button data-act="add-folder">
          <md-icon slot="icon">folder_open</md-icon>
          Выбрать папку
        </md-filled-button>
        <md-filled-tonal-button data-act="open-import">
          <md-icon slot="icon">cloud_download</md-icon>
          Скачать с YouTube / Spotify
        </md-filled-tonal-button>
        ${ctx.settings.folders.length > 0 ? `<md-outlined-button data-act="rescan">Обновить</md-outlined-button>` : ''}
      </div>
      ${scanBanner(ctx)}
    </div>`;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 5) return 'Доброй ночи';
  if (hour < 12) return 'Доброе утро';
  if (hour < 18) return 'Добрый день';
  return 'Добрый вечер';
}

export function homeView(ctx: Ctx): string {
  if (ctx.loading && ctx.tracks.length === 0) {
    return `
      <div class="page-header"><div><h1 class="page-title">${greeting()}</h1>
      <div class="page-subtitle ts-body-medium">Читаю библиотеку…</div></div></div>
      ${skeletonGrid(6)}`;
  }

  if (ctx.tracks.length === 0) {
    return `<div class="page-header"><div><h1 class="page-title">${greeting()}</h1></div></div>${emptyLibrary(ctx)}`;
  }

  const realAlbums = filterDisplayAlbums(ctx.albums, ctx.playlists, false);
  const shelfAlbums = realAlbums.length > 0 ? realAlbums : ctx.albums;
  const recent = shelfAlbums.slice(0, 10);
  const favorites = ctx.tracks.filter((track) => track.favorite).slice(0, 6);
  const topPlayed = ctx.tracks
    .filter((track) => track.playCount > 0)
    .sort((a, b) => b.playCount - a.playCount)
    .slice(0, 5);
  const totalMs = ctx.tracks.reduce((sum, track) => sum + track.durationMs, 0);
  const featured = shelfAlbums[0];
  const preview = ctx.tracks.slice(0, 8);
  const genres = collectGenres(ctx.tracks).slice(0, 12);

  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">${greeting()}</h1>
        <div class="page-subtitle ts-body-medium">
          ${pluralize(ctx.tracks.length, 'трек', 'трека', 'треков')} ·
          ${pluralize(ctx.albums.length, 'альбом', 'альбома', 'альбомов')} ·
          ${fmtLong(totalMs)}
        </div>
        ${scanBanner(ctx)}
      </div>
    </div>

    ${
      featured
        ? `<section class="hero-card">
            <div class="hero-card-deco" aria-hidden="true">
              <i></i><i></i><i></i><i></i><i></i>
            </div>
            <div class="hero-card-art" data-album-art="${featured.id}">${coverArt(featured.cover, 'album')}</div>
            <div class="hero-card-body">
              <div class="hero-card-eyebrow">Недавно добавлено</div>
              <div class="hero-card-title">${esc(featured.title)}</div>
              <div class="hero-card-sub">${esc(featured.artist)} · ${pluralize(
                featured.tracks.length,
                'трек',
                'трека',
                'треков',
              )} · ${fmtLong(featured.durationMs)}</div>
              <div class="hero-card-actions">
                <md-filled-button data-act="play-album" data-id="${featured.id}">
                  <md-icon slot="icon">play_arrow</md-icon>
                  Слушать
                </md-filled-button>
                <md-outlined-button data-act="open-album" data-id="${featured.id}">Открыть альбом</md-outlined-button>
              </div>
            </div>
          </section>`
        : ''
    }

    <section class="section">
      <div class="section-head">
        <h2 class="section-title">Недавно добавленные</h2>
        <div class="spacer"></div>
        <md-text-button data-act="nav" data-view="albums">Все альбомы</md-text-button>
      </div>
      <div class="h-scroller">
        ${recent.map((album, index) => albumCard(album, index)).join('')}
      </div>
    </section>

    ${
      favorites.length
        ? `<section class="section">
            <div class="section-head">
              <h2 class="section-title">Любимые треки</h2>
              <div class="spacer"></div>
              <md-text-button data-act="nav" data-view="favorites">Все избранные</md-text-button>
            </div>
            ${tracklist(ctx, favorites, { queue: 'favorites' })}
          </section>`
        : ''
    }

    ${
      ctx.playlists.length
        ? `<section class="section">
            <div class="section-head">
              <h2 class="section-title">Плейлисты</h2>
              <div class="spacer"></div>
              <md-text-button data-act="nav" data-view="playlists">Все плейлисты</md-text-button>
            </div>
            <div class="card-grid">
              ${ctx.playlists
                .slice(0, 6)
                .map(
                  (playlist) => `
                <div class="album-card" data-act="open-playlist" data-id="${playlist.id}" role="button" tabindex="0">
                  <div class="album-art">${mosaic(playlistCovers(playlist, ctx.tracks))}</div>
                  <div class="album-meta">
                    <div class="album-title">${esc(playlist.name)}</div>
                    <div class="album-sub">${pluralize(playlist.tracks.length, 'трек', 'трека', 'треков')}</div>
                  </div>
                </div>`,
                )
                .join('')}
            </div>
          </section>`
        : ''
    }

    ${
      topPlayed.length
        ? `<section class="section">
            <div class="section-head">
              <h2 class="section-title">На повторе</h2>
              <div class="spacer"></div>
              <md-text-button data-act="play-list" data-queue="top">Слушать топ</md-text-button>
            </div>
            ${tracklist(ctx, topPlayed, { queue: 'top' })}
          </section>`
        : ''
    }

    ${
      genres.length
        ? `<section class="section">
            <div class="section-head">
              <h2 class="section-title">Жанры</h2>
            </div>
            <div class="chip-row">
              ${genres
                .map(
                  (g) => `<md-assist-chip label="${esc(g)}" data-act="pick-genre" data-value="${esc(g)}"></md-assist-chip>`,
                )
                .join('')}
            </div>
          </section>`
        : ''
    }

    <section class="section">
      <div class="section-head">
        <h2 class="section-title">Вся музыка</h2>
        <div class="spacer"></div>
        <md-text-button data-act="shuffle-all">Перемешать всё</md-text-button>
        <md-text-button data-act="nav" data-view="tracks">Все треки</md-text-button>
      </div>
      ${tracklist(ctx, preview, { queue: 'tracks' })}
    </section>
  `;
}

export function tracksBodyHtml(ctx: Ctx, precomputedList?: Track[]): string {
  const query = ctx.search.trim().toLowerCase();
  const list =
    precomputedList ??
    sortTracks(
      ctx.tracks.filter((track) => {
        if (ctx.favoritesOnly && !track.favorite) return false;
        if (ctx.genreFilter && (track.genre?.trim() ?? '') !== ctx.genreFilter) return false;
        if (!query) return true;
        return `${track.title} ${track.artist} ${track.album} ${track.genre ?? ''}`.toLowerCase().includes(query);
      }),
      ctx.trackSort,
    );
  const genres = collectGenres(ctx.tracks);

  return `
    ${
      genres.length > 0
        ? `<div class="chip-row genre-strip">
             <md-filter-chip label="Все жанры" data-act="genre" data-value="" ${ctx.genreFilter === '' ? 'selected' : ''}></md-filter-chip>
             ${genres
               .slice(0, 14)
               .map(
                 (g) => `<md-filter-chip label="${esc(g)}" data-act="genre" data-value="${esc(g)}" ${ctx.genreFilter === g ? 'selected' : ''}></md-filter-chip>`,
               )
               .join('')}
           </div>`
        : ''
    }

    ${
      list.length === 0
        ? `<div class="empty" style="padding:48px 24px">
             <div class="empty-badge">${icon('search_off')}</div>
             <h2>Ничего не нашлось</h2>
             <p class="ts-body-medium">Попробуй другой запрос или сбрось фильтр.</p>
           </div>`
        : tracklist(ctx, list, { queue: 'tracks', showAlbum: true })
    }
  `;
}

export function tracksView(ctx: Ctx): string {
  const query = ctx.search.trim().toLowerCase();
  const filtered = ctx.tracks.filter((track) => {
    if (ctx.favoritesOnly && !track.favorite) return false;
    if (ctx.genreFilter && (track.genre?.trim() ?? '') !== ctx.genreFilter) return false;
    if (!query) return true;
    return `${track.title} ${track.artist} ${track.album} ${track.genre ?? ''}`.toLowerCase().includes(query);
  });
  const list = sortTracks(filtered, ctx.trackSort);

  if (ctx.tracks.length === 0) {
    return `<div class="page-header"><div><h1 class="page-title">Треки</h1></div></div>${emptyLibrary(ctx)}`;
  }

  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">Треки</h1>
        <div class="page-subtitle ts-body-medium" id="tracks-subtitle">${pluralize(list.length, 'трек', 'трека', 'треков')}${ctx.genreFilter ? ` · ${esc(ctx.genreFilter)}` : ''}</div>
      </div>
    </div>

    <div class="toolbar">
      <div class="chip-row">
        <md-filter-chip label="Все" data-act="filter" data-filter="all" ${ctx.favoritesOnly ? '' : 'selected'}></md-filter-chip>
        <md-filter-chip label="Избранное" data-act="filter" data-filter="favorites" ${ctx.favoritesOnly ? 'selected' : ''}></md-filter-chip>
      </div>
      <div style="flex:1"></div>
      <label class="sort-select">
        ${icon('sort')}
        <select data-sort="tracks" aria-label="Сортировка треков">
          <option value="default" ${ctx.trackSort === 'default' ? 'selected' : ''}>По умолчанию</option>
          <option value="added" ${ctx.trackSort === 'added' ? 'selected' : ''}>Сначала свежие</option>
          <option value="title" ${ctx.trackSort === 'title' ? 'selected' : ''}>По названию</option>
          <option value="artist" ${ctx.trackSort === 'artist' ? 'selected' : ''}>По исполнителю</option>
          <option value="plays" ${ctx.trackSort === 'plays' ? 'selected' : ''}>По прослушиваниям</option>
          <option value="duration" ${ctx.trackSort === 'duration' ? 'selected' : ''}>По длительности</option>
        </select>
      </label>
      <md-filled-button data-act="play-list" data-queue="tracks" ${list.length ? '' : 'disabled'}>
        <md-icon slot="icon">play_arrow</md-icon>
        Слушать всё
      </md-filled-button>
    </div>

    <div id="tracks-body">${tracksBodyHtml(ctx, list)}</div>
  `;
}

export function albumsBodyHtml(ctx: Ctx, precomputedList?: Album[]): string {
  const query = ctx.search.trim().toLowerCase();
  const base = filterDisplayAlbums(ctx.albums, ctx.playlists, ctx.albumsShowSingles);
  const list =
    precomputedList ??
    sortAlbums(
      base.filter((album) => !query || `${album.title} ${album.artist}`.toLowerCase().includes(query)),
      ctx.albumSort,
    );
  if (list.length === 0) {
    return `
      <div class="empty" style="padding:48px 24px">
        <div class="empty-badge">${icon('album')}</div>
        <h2>${query ? 'Ничего не нашлось' : 'Полноформатных альбомов пока нет'}</h2>
        <p class="ts-body-medium">${
          query
            ? 'Попробуй другой запрос.'
            : 'Одиночные треки и плейлисты скрыты, чтобы не засорять сетку — включи «Все с синглами», если хочешь увидеть и их.'
        }</p>
      </div>`;
  }
  return `
    <div class="card-grid" style="margin-top:18px">
      ${list.map((album, index) => albumCard(album, index)).join('')}
    </div>
  `;
}

export function albumsView(ctx: Ctx): string {
  const query = ctx.search.trim().toLowerCase();
  const base = filterDisplayAlbums(ctx.albums, ctx.playlists, ctx.albumsShowSingles);
  const filtered = base.filter(
    (album) =>
      !query || `${album.title} ${album.artist}`.toLowerCase().includes(query),
  );
  const list = sortAlbums(filtered, ctx.albumSort);

  if (ctx.tracks.length === 0) {
    return `<div class="page-header"><div><h1 class="page-title">Альбомы</h1></div></div>${emptyLibrary(ctx)}`;
  }

  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">Альбомы</h1>
        <div class="page-subtitle ts-body-medium" id="albums-subtitle">${pluralize(list.length, 'альбом', 'альбома', 'альбомов')}</div>
      </div>
    </div>
    <div class="toolbar">
      <div class="chip-row">
        <md-filter-chip label="Альбомы" data-act="albums-mode" data-value="albums" ${ctx.albumsShowSingles ? '' : 'selected'}></md-filter-chip>
        <md-filter-chip label="Все с синглами" data-act="albums-mode" data-value="all" ${ctx.albumsShowSingles ? 'selected' : ''}></md-filter-chip>
      </div>
      <div style="flex:1"></div>
      <label class="sort-select">
        ${icon('sort')}
        <select data-sort="albums" aria-label="Сортировка альбомов">
          <option value="recent" ${ctx.albumSort === 'recent' ? 'selected' : ''}>Недавно добавленные</option>
          <option value="title" ${ctx.albumSort === 'title' ? 'selected' : ''}>По названию</option>
          <option value="artist" ${ctx.albumSort === 'artist' ? 'selected' : ''}>По исполнителю</option>
          <option value="year" ${ctx.albumSort === 'year' ? 'selected' : ''}>По году</option>
          <option value="tracks" ${ctx.albumSort === 'tracks' ? 'selected' : ''}>По числу треков</option>
        </select>
      </label>
    </div>
    <div id="albums-body">${albumsBodyHtml(ctx, list)}</div>
  `;
}

export function artistView(ctx: Ctx, name: string): string {
  const list = artistTracks(ctx.tracks, name);
  const albums = artistAlbums(ctx.albums, name);
  const covers = albums.map((a) => a.cover).filter((c): c is string => Boolean(c));
  const totalMs = list.reduce((sum, t) => sum + t.durationMs, 0);

  return `
    <div class="hero">
      <div class="hero-art">${mosaic(covers)}</div>
      <div class="hero-body">
        <div class="hero-eyebrow">Исполнитель</div>
        <h1 class="hero-title">${esc(name)}</h1>
        <div class="hero-sub ts-body-medium">
          ${pluralize(albums.length, 'альбом', 'альбома', 'альбомов')} ·
          ${pluralize(list.length, 'трек', 'трека', 'треков')} · ${fmtLong(totalMs)}
        </div>
        <div class="hero-actions">
          <md-filled-button data-act="play-list" data-queue="artist:${esc(name)}" ${list.length ? '' : 'disabled'}>
            <md-icon slot="icon">play_arrow</md-icon>
            Слушать
          </md-filled-button>
          <md-filled-tonal-button data-act="shuffle-artist" data-value="${esc(name)}" ${list.length ? '' : 'disabled'}>
            <md-icon slot="icon">shuffle</md-icon>
            Перемешать
          </md-filled-tonal-button>
          <md-outlined-button data-act="batch-artist" data-value="${esc(name)}" ${list.length ? '' : 'disabled'}>
            <md-icon slot="icon">edit</md-icon>
            Исправить имя
          </md-outlined-button>
        </div>
      </div>
    </div>

    ${
      albums.length
        ? `<section class="section">
             <div class="section-head"><h2 class="section-title">Альбомы</h2></div>
             <div class="card-grid">${albums.map((a, i) => albumCard(a, i)).join('')}</div>
           </section>`
        : ''
    }

    <section class="section">
      <div class="section-head"><h2 class="section-title">Треки</h2></div>
      ${
        list.length
          ? tracklist(ctx, list, { queue: `artist:${name}`, showAlbum: true })
          : `<div class="empty" style="padding:36px 24px"><h2>Треки не найдены</h2></div>`
      }
    </section>
  `;
}

export function albumView(ctx: Ctx, album: Album): string {
  const list = albumTracks(album);
  const tech = list[0] ? formatTech(list[0]) : '';
  return `
    <div class="hero">
      <div class="hero-art" data-album-art="${album.id}">${coverArt(album.cover, 'album')}</div>
      <div class="hero-body">
        <div class="hero-eyebrow">Альбом${tech ? ` · ${esc(tech)}` : ''}</div>
        <h1 class="hero-title">${esc(album.title)}</h1>
        <div class="hero-sub ts-body-medium">
          <span class="link-text" data-act="open-artist" data-value="${esc(album.artist)}">${esc(album.artist)}</span>${album.year ? ` · ${album.year}` : ''} ·
          ${pluralize(list.length, 'трек', 'трека', 'треков')} · ${fmtLong(album.durationMs)}
        </div>
        <div class="hero-actions">
          <md-filled-button data-act="play-album" data-id="${album.id}">
            <md-icon slot="icon">play_arrow</md-icon>
            Слушать
          </md-filled-button>
          <md-filled-tonal-button data-act="shuffle-album" data-id="${album.id}">
            <md-icon slot="icon">shuffle</md-icon>
            Перемешать
          </md-filled-tonal-button>
          <button class="icon-button" data-act="album-menu" data-id="${album.id}" title="Ещё">${icon('more_vert')}</button>
        </div>
      </div>
    </div>
    ${tracklist(ctx, list, { queue: `album:${album.id}`, showAlbum: false })}
  `;
}

export function favoritesView(ctx: Ctx): string {
  const list = ctx.tracks.filter((track) => track.favorite);
  const totalMs = list.reduce((sum, track) => sum + track.durationMs, 0);

  return `
    <div class="hero">
      <div class="hero-art" style="display:grid;place-items:center;background:linear-gradient(150deg,var(--md-sys-color-primary-container),var(--md-sys-color-tertiary-container));color:var(--md-sys-color-on-primary-container)">
        ${icon('favorite', 'is-filled')}
      </div>
      <div class="hero-body">
        <div class="hero-eyebrow">Коллекция</div>
        <h1 class="hero-title">Избранное</h1>
        <div class="hero-sub ts-body-medium">${pluralize(list.length, 'трек', 'трека', 'треков')} · ${fmtLong(totalMs)}</div>
        <div class="hero-actions">
          <md-filled-button data-act="play-list" data-queue="favorites" ${list.length ? '' : 'disabled'}>
            <md-icon slot="icon">play_arrow</md-icon>
            Слушать
          </md-filled-button>
        </div>
      </div>
    </div>
    ${
      list.length
        ? tracklist(ctx, list, { queue: 'favorites', showAlbum: true })
        : `<div class="empty" style="padding:44px 24px">
             <div class="empty-badge">${icon('favorite')}</div>
             <h2>Пока пусто</h2>
             <p class="ts-body-medium">Нажми на сердечко рядом с треком, чтобы добавить его сюда.</p>
             <div class="empty-actions"><md-filled-tonal-button data-act="nav" data-view="tracks">Перейти к трекам</md-filled-tonal-button></div>
           </div>`
    }
  `;
}

export function playlistsView(ctx: Ctx): string {
  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">Плейлисты</h1>
        <div class="page-subtitle ts-body-medium">${pluralize(ctx.playlists.length, 'плейлист', 'плейлиста', 'плейлистов')}</div>
      </div>
      <div style="flex:1"></div>
      <md-outlined-button data-act="import-m3u">
        <md-icon slot="icon">file_open</md-icon>
        Импорт .m3u8
      </md-outlined-button>
      <md-filled-button data-act="new-playlist">
        <md-icon slot="icon">add</md-icon>
        Новый плейлист
      </md-filled-button>
    </div>

    <div class="card-grid" style="margin-top:18px">
      <button class="album-card" data-act="new-playlist">
        <div class="album-art" style="display:grid;place-items:center;background:var(--md-sys-color-surface-container-low);box-shadow:inset 0 0 0 1.5px var(--md-sys-color-outline-variant);border-radius:var(--md-sys-shape-corner-large)">
          <div class="empty-badge" style="width:64px;height:64px;margin:0;background:var(--md-sys-color-secondary-container);color:var(--md-sys-color-on-secondary-container)">${icon('add')}</div>
        </div>
        <div class="album-meta">
          <div class="album-title">Создать плейлист</div>
          <div class="album-sub">Собери свою подборку</div>
        </div>
      </button>

      ${ctx.playlists
        .map(
          (playlist) => `
        <div class="album-card" data-act="open-playlist" data-id="${playlist.id}" role="button" tabindex="0">
          <div class="album-art">
            ${mosaic(playlistCovers(playlist, ctx.tracks))}
            <span class="play-fab" data-act="play-playlist" data-id="${playlist.id}" role="button" title="Слушать">
              ${icon('play_arrow', 'is-filled')}
            </span>
          </div>
          <div class="album-meta">
            <div class="album-title">${esc(playlist.name)}</div>
            <div class="album-sub">${pluralize(playlist.tracks.length, 'трек', 'трека', 'треков')}</div>
          </div>
        </div>`,
        )
        .join('')}
    </div>
  `;
}

export function playlistView(ctx: Ctx, playlist: Playlist): string {
  const list = playlistTracks(playlist, ctx.tracks);
  const totalMs = list.reduce((sum, track) => sum + track.durationMs, 0);

  return `
    <div class="hero">
      <div class="hero-art">${mosaic(playlistCovers(playlist, ctx.tracks))}</div>
      <div class="hero-body">
        <div class="hero-eyebrow">Плейлист</div>
        <h1 class="hero-title">${esc(playlist.name)}</h1>
        <div class="hero-sub ts-body-medium">${pluralize(list.length, 'трек', 'трека', 'треков')} · ${fmtLong(totalMs)}</div>
        <div class="hero-actions">
          <md-filled-button data-act="play-playlist" data-id="${playlist.id}" ${list.length ? '' : 'disabled'}>
            <md-icon slot="icon">play_arrow</md-icon>
            Слушать
          </md-filled-button>
          <md-outlined-button data-act="rename-playlist" data-id="${playlist.id}">
            <md-icon slot="icon">edit</md-icon>
            Переименовать
          </md-outlined-button>
          <md-outlined-button data-act="export-m3u" data-id="${playlist.id}" ${list.length ? '' : 'disabled'}>
            <md-icon slot="icon">ios_share</md-icon>
            Экспорт .m3u8
          </md-outlined-button>
          <button class="icon-button" data-act="playlist-menu" data-id="${playlist.id}" title="Ещё">${icon('more_vert')}</button>
        </div>
      </div>
    </div>
    ${
      list.length
        ? tracklist(ctx, list, { queue: `playlist:${playlist.id}`, showAlbum: true, playlistId: playlist.id })
        : `<div class="empty" style="padding:44px 24px">
             <div class="empty-badge">${icon('queue_music')}</div>
             <h2>В плейлисте пока пусто</h2>
             <p class="ts-body-medium">Открой любой трек через меню «Ещё» и выбери «Добавить в плейлист».</p>
             <div class="empty-actions"><md-filled-tonal-button data-act="nav" data-view="tracks">Перейти к трекам</md-filled-tonal-button></div>
           </div>`
    }
  `;
}

export function settingsView(ctx: Ctx): string {
  const totalMs = ctx.tracks.reduce((sum, track) => sum + track.durationMs, 0);
  const favorites = ctx.tracks.filter((track) => track.favorite).length;
  const mode = ctx.settings.mode;

  return `
    <div class="page-header">
      <div>
        <h1 class="page-title">Настройки</h1>
        <div class="page-subtitle ts-body-medium">Оформление, библиотека и данные</div>
      </div>
    </div>

    <div class="settings-grid">
      <section class="panel">
        <div class="panel-head">${icon('palette')}<span class="panel-title">Оформление</span></div>
        <p class="panel-desc">Схема Material 3 генерируется из одного seed-цвета: 34 роли цвета, светлая и тёмная темы.</p>

        <div class="segmented" role="tablist" aria-label="Тема">
          <button data-act="mode" data-value="system" class="${mode === 'system' ? 'active' : ''}" role="tab">${icon('brightness_auto')}Системная</button>
          <button data-act="mode" data-value="light" class="${mode === 'light' ? 'active' : ''}" role="tab">${icon('light_mode')}Светлая</button>
          <button data-act="mode" data-value="dark" class="${mode === 'dark' ? 'active' : ''}" role="tab">${icon('dark_mode')}Тёмная</button>
        </div>

        <div>
          <div class="ts-label-medium muted" style="margin-bottom:10px">Seed-цвет</div>
          <div class="swatches${ctx.settings.chameleon ? ' muted-swatches' : ''}">
            ${SEEDS.map(
              (seed) => `
              <button class="swatch${!ctx.settings.chameleon && seed.value.toLowerCase() === ctx.settings.seed.toLowerCase() ? ' selected' : ''}"
                      style="background:${seed.value}" data-act="seed" data-value="${seed.value}"
                      title="${seed.name}"></button>`,
            ).join('')}
            <button class="swatch swatch-custom${!ctx.settings.chameleon && !SEEDS.some((s) => s.value.toLowerCase() === ctx.settings.seed.toLowerCase()) ? ' selected' : ''}"
                    data-act="seed" data-value="${esc(ctx.settings.seed)}" title="Свой цвет">
              ${SEEDS.some((s) => s.value.toLowerCase() === ctx.settings.seed.toLowerCase()) ? icon('colorize') : ''}
              <input type="color" value="${esc(ctx.settings.seed)}" data-act="seed-input" aria-label="Свой цвет" />
            </button>
          </div>
          <div class="settings-chameleon">
            <md-filter-chip label="Хамелеон: палитра из обложки" data-act="toggle-chameleon" ${ctx.settings.chameleon ? 'selected' : ''}></md-filter-chip>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">${icon('folder_open')}<span class="panel-title">Библиотека</span></div>
        <p class="panel-desc">Rust обходит папки, читает теги и вытаскивает обложки. Всё локально, ничего не уходит в сеть.</p>

        <div class="stat-row">
          <div class="stat"><div class="stat-value">${ctx.tracks.length}</div><div class="stat-label">треков</div></div>
          <div class="stat"><div class="stat-value">${ctx.albums.length}</div><div class="stat-label">альбомов</div></div>
          <div class="stat"><div class="stat-value">${favorites}</div><div class="stat-label">в избранном</div></div>
          <div class="stat"><div class="stat-value">${fmtLong(totalMs)}</div><div class="stat-label">всего</div></div>
        </div>

        <div class="folder-list">
          ${
            ctx.settings.folders.length
              ? ctx.settings.folders
                  .map(
                    (folder) => `
              <div class="folder-row">
                ${icon('folder')}
                <span class="folder-path" title="${esc(folder)}">${esc(folder)}</span>
                <button class="icon-button" data-act="remove-folder" data-value="${esc(folder)}" title="Убрать папку">${icon('close')}</button>
              </div>`,
                  )
                  .join('')
              : `<div class="folder-row"><span class="folder-path">Папки не добавлены</span></div>`
          }
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <md-filled-tonal-button data-act="add-folder">
            <md-icon slot="icon">add</md-icon>
            Добавить папку
          </md-filled-tonal-button>
          <md-outlined-button data-act="rescan">
            <md-icon slot="icon">refresh</md-icon>
            Обновить
          </md-outlined-button>
        </div>
        ${scanBanner(ctx)}
      </section>

      <section class="panel panel-wide">
        <div class="panel-head">${icon('equalizer')}<span class="panel-title">Звук и DSP</span></div>
        <p class="panel-desc">Две деки на Web Audio API: 10-полосный эквалайзер с лимитером, кроссфейд и живой фон Vibe в реальном времени.</p>
        ${eqPanelHtml(ctx.settings)}
      </section>

      <section class="panel">
        <div class="panel-head">${icon('cloud_download')}<span class="panel-title">Загрузки и компоненты</span></div>
        <p class="panel-desc">Внешние утилиты для импорта с YouTube, Яндекс Музыки и Spotify без системного менеджера пакетов.</p>
        ${(() => {
          const st = ctx.downloader;
          if (!st) {
            return `<div class="ts-body-small muted">Проверяю компоненты…</div>`;
          }
          const items = [
            { label: 'yt-dlp', sub: 'Движок загрузки аудио', ok: st.ytDlp },
            { label: 'FFmpeg', sub: 'Конвертация и обложки', ok: st.ffmpeg },
            {
              label: st.jsRuntimeName ? `JS Runtime (${st.jsRuntimeName})` : 'Deno JS',
              sub: 'Решатель YouTube JS',
              ok: st.jsRuntime,
            },
          ];
          return `
            <div class="deps-plat-row">
              <span class="deps-os-pill">${esc(formatOsArch(st.os, st.arch))}</span>
              <span class="ts-body-small muted truncate" title="${esc(st.binDir)}">${esc(st.binDir)}</span>
            </div>
            <div class="deps-mini-list">
              ${items
                .map(
                  (it) => `
                <div class="deps-mini-row">
                  <span class="deps-mini-badge ${it.ok ? 'ok' : 'miss'}">${icon(it.ok ? 'check_circle' : 'error_outline')}</span>
                  <div class="deps-mini-info">
                    <span class="ts-label-medium">${esc(it.label)}</span>
                    <span class="ts-body-small muted">${esc(it.sub)}</span>
                  </div>
                  <span class="ts-label-small ${it.ok ? 'deps-ok-txt' : 'deps-miss-txt'}">${it.ok ? 'Готов' : 'Нет'}</span>
                </div>`,
                )
                .join('')}
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px">
              <md-filled-tonal-button data-act="open-deps-setup">
                <md-icon slot="icon">${st.allReady ? 'tune' : 'download'}</md-icon>
                ${st.allReady ? 'Проверить / Обновить' : 'Установить недостающие'}
              </md-filled-tonal-button>
            </div>`;
        })()}
      </section>

      <section class="panel">
        <div class="panel-head">${icon('keyboard')}<span class="panel-title">Горячие клавиши</span></div>
        <div class="shortcut-list">
          <div><kbd>⌘</kbd> <kbd>K</kbd><span>Палитра команд</span></div>
          <div><kbd>Space</kbd><span>Плей / пауза</span></div>
          <div><kbd>←</kbd> <kbd>→</kbd><span>−5 / +5 секунд</span></div>
          <div><kbd>⌘</kbd> <kbd>F</kbd><span>Поиск по библиотеке</span></div>
          <div><kbd>Esc</kbd><span>Назад / закрыть</span></div>
        </div>
      </section>

      <section class="panel panel-wide">
        <div class="panel-head">${icon('system_update_alt')}<span class="panel-title">Обновления</span></div>
        ${(() => {
          const u = ctx.updater;
          const verLine = `Phonon v${esc(ctx.appVersion)} · Rust · Tauri 2 · Material Design 3`;
          let statusTxt = 'Проверка не выполнялась';
          let statusCls = 'muted';
          if (u.managed) {
            statusTxt = 'Установлено через Lattice: обновления ставит магазин';
          } else if (u.status === 'checking') statusTxt = 'Проверяю обновления на GitHub…';
          else if (u.status === 'available' && u.latestVersion) {
            statusTxt = `Доступна новая версия v${u.latestVersion}`;
            statusCls = 'deps-ok-txt';
          } else if (u.status === 'latest') {
            statusTxt = 'Установлена актуальная версия';
          } else if (u.status === 'error' && u.error) {
            statusTxt = u.error;
            statusCls = 'deps-miss-txt';
          }
          return `
            <div class="dsp-block">
              <div class="dsp-row">
                <div>
                  <div class="ts-label-large">${verLine}</div>
                  <div class="ts-body-small ${statusCls}">${esc(statusTxt)}</div>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                  ${
                    u.managed
                      ? `<span class="ts-label-medium muted">Обновления через Lattice</span>`
                      : u.status === 'available'
                        ? `<md-filled-button data-act="open-update">
                            <md-icon slot="icon">download</md-icon>
                            Установить v${esc(u.latestVersion ?? '')}
                          </md-filled-button>`
                        : `<md-filled-tonal-button data-act="check-update" ${u.status === 'checking' ? 'disabled' : ''}>
                            <md-icon slot="icon">refresh</md-icon>
                            ${u.status === 'checking' ? 'Проверяю…' : 'Проверить обновления'}
                          </md-filled-tonal-button>`
                  }
                </div>
              </div>

              <div class="dsp-row">
                <div>
                  <div class="ts-label-large">Автоматическая проверка обновлений</div>
                  <div class="ts-body-small muted">
                    ${
                      u.managed
                        ? 'Не используется: обновления и откат выполняет Lattice'
                        : 'Фоновый запрос подписанного latest.json на GitHub Releases при запуске'
                    }
                  </div>
                </div>
                ${
                  u.managed
                    ? `<span class="ts-label-medium muted">Lattice</span>`
                    : `<md-filter-chip label="${u.autoCheck ? 'Включена' : 'Выключена'}" data-act="toggle-auto-update" ${u.autoCheck ? 'selected' : ''}></md-filter-chip>`
                }
              </div>
            </div>`;
        })()}
      </section>
    </div>
  `;
}
