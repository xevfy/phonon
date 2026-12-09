/**
 * Lyrics parser and optional LRCLIB lookup (triggered explicitly by user click).
 */

import { type LrclibCandidate, type Track, api } from './api';

export type { LrclibCandidate as LrcLibCandidate };

export interface LyricLine {
  timeMs: number | null;
  text: string;
}

export interface ParsedLyrics {
  synced: boolean;
  lines: LyricLine[];
}

const TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const OFFSET_RE = /\[offset:([+-]?\d+)\]/i;
const META_RE = /^\[[a-z]+:.*\]$/i;

export function parseLyrics(raw: string): ParsedLyrics {
  if (!raw.trim()) return { synced: false, lines: [] };

  let offsetMs = 0;
  const timed: { timeMs: number; text: string }[] = [];
  const plain: LyricLine[] = [];

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const offsetMatch = line.match(OFFSET_RE);
    if (offsetMatch) {
      offsetMs = Number(offsetMatch[1]) || 0;
      continue;
    }

    TIMESTAMP_RE.lastIndex = 0;
    const matches = [...line.matchAll(TIMESTAMP_RE)];
    if (matches.length === 0) {
      if (!META_RE.test(line)) plain.push({ timeMs: null, text: line });
      continue;
    }

    const cleanText = line.replace(TIMESTAMP_RE, '').trim();
    for (const match of matches) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fracRaw = match[3] ?? '0';
      const millis = fracRaw.length === 3 ? Number(fracRaw) : Number(fracRaw.padEnd(2, '0')) * 10;
      const timeMs = Math.max(0, minutes * 60000 + seconds * 1000 + millis + offsetMs);
      timed.push({ timeMs, text: cleanText || '♪' });
    }
  }

  if (timed.length > 0) {
    timed.sort((a, b) => a.timeMs - b.timeMs);
    return { synced: true, lines: timed };
  }

  return { synced: false, lines: plain };
}

/** Returns the index of the latest line whose timestamp <= `positionMs`. */
export function activeLyricIndex(lines: LyricLine[], positionMs: number): number {
  if (lines.length === 0 || lines[0].timeMs === null) return -1;
  let lo = 0;
  let hi = lines.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = lines[mid].timeMs ?? 0;
    if (t <= positionMs) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function cleanTrackQuery(artist: string, title: string): { artist: string; title: string } {
  const stripNoise = (value: string) =>
    value
      .replace(/[\(\[]\s*(official|lyric|audio|video|music\s*video|visualizer|prod\.|feat\.|ft\.|лучшая версия|remix|slowed|reverb|sped up).*?[\)\]]/gi, '')
      .replace(/\s+(feat\.|ft\.|при уч\.).*$/i, '')
      .replace(/\s{2,}/g, ' ')
      .trim();

  // If title itself still contains "artist - track" (e.g. missing spaces around '-'), split it.
  if (title.includes('-') && !title.includes(' - ')) {
    const parts = title.split('-');
    if (parts.length === 2 && parts[0].trim().length >= 2 && parts[1].trim().length >= 2) {
      return {
        artist: stripNoise(parts[0]),
        title: stripNoise(parts[1]),
      };
    }
  }

  return {
    artist: stripNoise(artist.split(',')[0] ?? artist),
    title: stripNoise(title),
  };
}

export async function searchLrclibCandidates(
  artist: string,
  title: string,
  targetDurationMs?: number,
): Promise<LrclibCandidate[]> {
  const list = await api.searchLyrics(artist, title);
  const valid = list.filter((c) => Boolean(c.syncedLyrics?.trim() || c.plainLyrics?.trim()));
  const targetSec = targetDurationMs && targetDurationMs > 0 ? targetDurationMs / 1000 : null;
  valid.sort((a, b) => {
    const as = a.syncedLyrics?.trim() ? 0 : 1;
    const bs = b.syncedLyrics?.trim() ? 0 : 1;
    if (as !== bs) return as - bs;
    if (targetSec !== null) {
      const ad = a.duration != null ? Math.abs(a.duration - targetSec) : 9999;
      const bd = b.duration != null ? Math.abs(b.duration - targetSec) : 9999;
      if (Math.abs(ad - bd) > 1.5) return ad - bd;
    }
    return 0;
  });
  return valid;
}

const LYRIC_QUERY_STORAGE_KEY = 'resonance.lyricQueries';

function readSavedLyricQueries(): Record<string, { artist: string; title: string }> {
  try {
    const raw = localStorage.getItem(LYRIC_QUERY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function loadSavedLyricQuery(trackId: string): { artist: string; title: string } | null {
  const map = readSavedLyricQueries();
  const hit = map[trackId];
  if (!hit || (typeof hit.artist !== 'string' && typeof hit.title !== 'string')) return null;
  const artist = (hit.artist ?? '').trim();
  const title = (hit.title ?? '').trim();
  if (!artist && !title) return null;
  return { artist, title };
}

export function saveLyricQuery(trackId: string, artist: string, title: string): void {
  const a = artist.trim();
  const t = title.trim();
  if (!a && !t) return;
  const map = readSavedLyricQueries();
  map[trackId] = { artist: a, title: t };
  const keys = Object.keys(map);
  if (keys.length > 500) {
    for (const k of keys.slice(0, keys.length - 500)) delete map[k];
  }
  try {
    localStorage.setItem(LYRIC_QUERY_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore quota limits.
  }
}

export async function fetchOnlineLyrics(track: Track): Promise<string | null> {
  const saved = loadSavedLyricQuery(track.id);
  const clean = cleanTrackQuery(track.artist, track.title);
  let list: LrclibCandidate[] = [];
  if (saved) {
    list = await searchLrclibCandidates(saved.artist, saved.title, track.durationMs);
  }
  if (list.length === 0) {
    list = await searchLrclibCandidates(track.artist, track.title, track.durationMs);
  }
  if (list.length === 0 && (clean.artist !== track.artist || clean.title !== track.title)) {
    list = await searchLrclibCandidates(clean.artist, clean.title, track.durationMs);
  }
  const match = list[0];
  return match?.syncedLyrics?.trim() || match?.plainLyrics?.trim() || null;
}
