/**
 * Raycast-style Command Palette (⌘K) for instant search across tracks, albums,
 * playlists and player commands.
 */

import { type Playlist, type Track, api } from './api';
import { esc, icon } from './ui';
import type { Album } from './views';

export interface PaletteCommand {
  id: string;
  label: string;
  hint?: string;
  icon: string;
  run: () => void;
}

export interface PaletteData {
  tracks: Track[];
  albums: Album[];
  playlists: Playlist[];
  commands: PaletteCommand[];
  onPlayTrack: (track: Track) => void;
  onOpenAlbum: (album: Album) => void;
  onOpenPlaylist: (playlist: Playlist) => void;
}

interface Entry {
  group: string;
  title: string;
  subtitle: string;
  icon?: string;
  cover?: string | null;
  hint?: string;
  run: () => void;
}

let hostEl: HTMLElement | null = null;
let selectedIndex = 0;
let currentEntries: Entry[] = [];

export function paletteOpen(): boolean {
  return hostEl !== null;
}

export function closePalette(): void {
  if (!hostEl) return;
  hostEl.remove();
  hostEl = null;
  currentEntries = [];
}

export function openPalette(data: PaletteData): void {
  if (hostEl) {
    closePalette();
    return;
  }

  const overlay = document.createElement('div');
  overlay.className = 'palette-backdrop';
  overlay.innerHTML = `
    <div class="palette" role="dialog" aria-label="Палитра команд">
      <div class="palette-head">
        ${icon('search')}
        <input id="palette-input" type="text" placeholder="Трек, альбом, плейлист или команда…" spellcheck="false" autocomplete="off" />
        <kbd>Esc</kbd>
      </div>
      <div class="palette-list" id="palette-list"></div>
    </div>
  `;

  document.body.appendChild(overlay);
  hostEl = overlay;
  selectedIndex = 0;

  const input = overlay.querySelector<HTMLInputElement>('#palette-input')!;
  const list = overlay.querySelector<HTMLElement>('#palette-list')!;

  const render = () => {
    currentEntries = buildEntries(input.value, data);
    if (selectedIndex >= currentEntries.length) selectedIndex = Math.max(0, currentEntries.length - 1);

    if (currentEntries.length === 0) {
      list.innerHTML = `<div class="palette-empty ts-body-medium muted">Ничего не нашлось</div>`;
      return;
    }

    let lastGroup = '';
    list.innerHTML = currentEntries
      .map((entry, idx) => {
        const heading =
          entry.group !== lastGroup
            ? `<div class="palette-group">${esc(entry.group)}</div>`
            : '';
        lastGroup = entry.group;
        const thumb = entry.cover
          ? `<img src="${esc(api.fileUrl(entry.cover))}" alt="" decoding="async" />`
          : icon(entry.icon ?? 'music_note');
        return `
          ${heading}
          <button class="palette-item${idx === selectedIndex ? ' active' : ''}" data-pidx="${idx}">
            <span class="palette-thumb">${thumb}</span>
            <span class="palette-meta">
              <span class="palette-title">${esc(entry.title)}</span>
              ${entry.subtitle ? `<span class="palette-sub">${esc(entry.subtitle)}</span>` : ''}
            </span>
            ${entry.hint ? `<span class="palette-hint">${esc(entry.hint)}</span>` : ''}
          </button>`;
      })
      .join('');
  };

  const runSelected = (index = selectedIndex) => {
    const entry = currentEntries[index];
    if (!entry) return;
    closePalette();
    entry.run();
  };

  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) {
      closePalette();
      return;
    }
    const item = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-pidx]');
    if (item) runSelected(Number(item.dataset.pidx));
  });

  input.addEventListener('input', () => {
    selectedIndex = 0;
    render();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePalette();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (currentEntries.length > 0) {
        selectedIndex = (selectedIndex + 1) % currentEntries.length;
        render();
        list.querySelector('.palette-item.active')?.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (currentEntries.length > 0) {
        selectedIndex = (selectedIndex - 1 + currentEntries.length) % currentEntries.length;
        render();
        list.querySelector('.palette-item.active')?.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      runSelected();
    }
  });

  render();
  requestAnimationFrame(() => input.focus());
}

function buildEntries(rawQuery: string, data: PaletteData): Entry[] {
  const q = rawQuery.trim().toLowerCase();
  const out: Entry[] = [];

  const matchedCmds = data.commands.filter(
    (cmd) => !q || `${cmd.label} ${cmd.hint ?? ''}`.toLowerCase().includes(q),
  );
  for (const cmd of matchedCmds.slice(0, q ? 6 : 7)) {
    out.push({
      group: 'Команды',
      title: cmd.label,
      subtitle: '',
      icon: cmd.icon,
      hint: cmd.hint,
      run: cmd.run,
    });
  }

  if (!q) {
    for (const album of data.albums.slice(0, 4)) {
      out.push({
        group: 'Недавние альбомы',
        title: album.title,
        subtitle: album.artist,
        cover: album.cover,
        icon: 'album',
        run: () => data.onOpenAlbum(album),
      });
    }
    return out;
  }

  for (const album of data.albums.filter((a) => `${a.title} ${a.artist}`.toLowerCase().includes(q)).slice(0, 5)) {
    out.push({
      group: 'Альбомы',
      title: album.title,
      subtitle: album.artist,
      cover: album.cover,
      icon: 'album',
      run: () => data.onOpenAlbum(album),
    });
  }

  for (const pl of data.playlists.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 4)) {
    out.push({
      group: 'Плейлисты',
      title: pl.name,
      subtitle: `${pl.tracks.length} треков`,
      icon: 'queue_music',
      run: () => data.onOpenPlaylist(pl),
    });
  }

  for (const track of data.tracks
    .filter((t) => `${t.title} ${t.artist} ${t.album}`.toLowerCase().includes(q))
    .slice(0, 8)) {
    out.push({
      group: 'Треки',
      title: track.title,
      subtitle: `${track.artist} · ${track.album}`,
      cover: track.cover,
      icon: 'music_note',
      run: () => data.onPlayTrack(track),
    });
  }

  return out;
}
