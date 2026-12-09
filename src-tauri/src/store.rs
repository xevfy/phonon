//! Persistent application state: settings, playlists, favourites and the last
//! scan result. Everything lives in a single JSON document in the app data
//! directory — small enough that a real database would be overkill.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::model::{ListenSession, ListeningStats, Playlist, Settings, Track};

const FILE_NAME: &str = "phonon.json";
/// Store file name used before the app was renamed from Resonance.
const LEGACY_FILE_NAME: &str = "resonance.json";
/// Enough history for charts and recently played without growing the JSON
/// document without bound. Old sessions are dropped oldest-first.
const MAX_LISTEN_SESSIONS: usize = 2_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
#[derive(Default)]
pub struct Data {
    pub settings: Settings,
    pub playlists: Vec<Playlist>,
    pub favorites: BTreeSet<String>,
    pub play_counts: BTreeMap<String, u32>,
    /// All-time listened milliseconds per track, keyed by track id.
    #[serde(default)]
    pub listen_ms: BTreeMap<String, u64>,
    /// Bounded recent listen sessions used by the statistics view.
    #[serde(default)]
    pub listen_sessions: Vec<ListenSession>,
    /// Last time a track produced listening time, in Unix milliseconds.
    #[serde(default)]
    pub last_played: BTreeMap<String, i64>,
    /// One-time reset flag: play counts inherited from Resonance were counted
    /// under different rules and cannot be recomputed from listening time.
    #[serde(default)]
    pub stats_reset: bool,
}

pub struct Store {
    path: PathBuf,
    pub data: Data,
    pub tracks: Vec<Track>,
}

impl Store {
    pub fn load(dir: &Path) -> Self {
        let path = dir.join(FILE_NAME);
        let legacy_path = dir.join(LEGACY_FILE_NAME);
        let read_path = if path.is_file() {
            path.as_path()
        } else if legacy_path.is_file() {
            legacy_path.as_path()
        } else {
            path.as_path()
        };
        let data = fs::read_to_string(read_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Data>(&raw).ok())
            .map(|mut d| {
                d.settings.sanitize();
                // Play counts migrated from Resonance were tracked under
                // different rules; drop them exactly once and start honest
                // counting from zero.
                if !d.stats_reset {
                    d.play_counts.clear();
                    d.stats_reset = true;
                }
                d
            })
            .unwrap_or_default();

        Self {
            // Saving always targets the new name, even when the data was read
            // from the legacy Resonance file.
            path,
            data,
            tracks: Vec::new(),
        }
    }

    /// Path of the file that will be written by `save`.
    pub fn file_path(&self) -> &Path {
        &self.path
    }

    /// Write the document atomically: a half-written file would lose the whole
    /// library, and playlists are the one thing the scanner can't rebuild.
    pub fn save(&self) {
        let Some(parent) = self.path.parent() else {
            return;
        };
        if fs::create_dir_all(parent).is_err() {
            return;
        }
        let Ok(raw) = serde_json::to_string_pretty(&self.data) else {
            return;
        };
        let tmp = self.path.with_extension("json.tmp");
        if fs::write(&tmp, raw).is_ok() {
            let _ = fs::rename(&tmp, &self.path);
        }
    }

    pub fn replace_tracks(&mut self, mut tracks: Vec<Track>) {
        tracks.sort_by_key(|a| a.path.to_lowercase());
        self.tracks = tracks;
    }

    pub fn update_track(&mut self, updated: &Track) {
        if let Some(slot) = self.tracks.iter_mut().find(|t| t.id == updated.id) {
            *slot = updated.clone();
        }
    }

    pub fn stored_favorites(&self) -> BTreeSet<String> {
        self.data.favorites.clone()
    }

    pub fn play_count(&self, path: &str) -> u32 {
        self.data.play_counts.get(path).copied().unwrap_or(0)
    }

    pub fn record_play(&mut self, path: &str) -> u32 {
        let next = self.play_count(path).saturating_add(1);
        self.data.play_counts.insert(path.to_string(), next);
        if let Some(track) = self.tracks.iter_mut().find(|t| t.id == path) {
            track.play_count = next;
        }
        self.save();
        next
    }

    /// Merge a cumulative listening session update.
    ///
    /// The frontend sends the total time for the session, not an increment, so
    /// a retry after a failed IPC call cannot double-count time.
    pub fn record_listen(&mut self, session: ListenSession) {
        let track_id = session.track_id.clone();
        let played = session.played;
        let delta = if let Some(existing) = self
            .data
            .listen_sessions
            .iter_mut()
            .find(|item| item.id == session.id)
        {
            let before = existing.listened_ms;
            existing.listened_ms = existing.listened_ms.max(session.listened_ms);
            existing.played |= session.played;
            if existing.started_at == 0 {
                existing.started_at = session.started_at;
            }
            existing.listened_ms.saturating_sub(before)
        } else {
            let listened = session.listened_ms;
            self.data.listen_sessions.push(session);
            if self.data.listen_sessions.len() > MAX_LISTEN_SESSIONS {
                self.data
                    .listen_sessions
                    .sort_by_key(|item| item.started_at);
                let excess = self.data.listen_sessions.len() - MAX_LISTEN_SESSIONS;
                self.data.listen_sessions.drain(0..excess);
            }
            listened
        };

        if delta > 0 {
            let total = self.data.listen_ms.entry(track_id.clone()).or_insert(0);
            *total = total.saturating_add(delta);
        }
        if delta > 0 || played {
            self.data.last_played.insert(track_id, now_ms());
        }
        self.save();
    }

    pub fn listening_stats(&self) -> ListeningStats {
        ListeningStats {
            total_listened_ms: self.data.listen_ms.values().copied().sum(),
            total_plays: self
                .data
                .play_counts
                .values()
                .map(|count| *count as u64)
                .sum(),
            listen_by_track: self.data.listen_ms.clone(),
            last_played: self.data.last_played.clone(),
            sessions: self.data.listen_sessions.clone(),
        }
    }

    /// Flip the favourite flag for a track, returning the new value.
    pub fn toggle_favorite(&mut self, path: &str) -> bool {
        let now_favorite = if self.data.favorites.contains(path) {
            self.data.favorites.remove(path);
            false
        } else {
            self.data.favorites.insert(path.to_string());
            true
        };
        if let Some(track) = self.tracks.iter_mut().find(|t| t.id == path) {
            track.favorite = now_favorite;
        }
        self.save();
        now_favorite
    }

    pub fn create_playlist(&mut self, name: &str) -> Playlist {
        self.create_playlist_with_tracks(name, Vec::new())
    }

    pub fn create_playlist_with_tracks(&mut self, name: &str, tracks: Vec<String>) -> Playlist {
        let now = now_ms();
        let mut id = format!("pl_{now}");
        // Guard against two playlists created inside the same millisecond.
        let mut n = 1;
        while self.data.playlists.iter().any(|p| p.id == id) {
            id = format!("pl_{now}_{n}");
            n += 1;
        }
        let mut deduped = Vec::new();
        for track in tracks {
            if !deduped.contains(&track) {
                deduped.push(track);
            }
        }
        let playlist = Playlist {
            id,
            name: name.trim().to_string(),
            tracks: deduped,
            created_at: now,
        };
        self.data.playlists.insert(0, playlist.clone());
        self.save();
        playlist
    }

    pub fn delete_playlist(&mut self, id: &str) -> bool {
        let before = self.data.playlists.len();
        self.data.playlists.retain(|p| p.id != id);
        let changed = self.data.playlists.len() != before;
        if changed {
            self.save();
        }
        changed
    }

    pub fn rename_playlist(&mut self, id: &str, name: &str) -> Option<Playlist> {
        let playlist = self.data.playlists.iter_mut().find(|p| p.id == id)?;
        playlist.name = name.trim().to_string();
        let out = playlist.clone();
        self.save();
        Some(out)
    }

    /// Append tracks, skipping duplicates already in the playlist.
    pub fn add_to_playlist(&mut self, id: &str, tracks: &[String]) -> Option<Playlist> {
        let playlist = self.data.playlists.iter_mut().find(|p| p.id == id)?;
        for track in tracks {
            if !playlist.tracks.contains(track) {
                playlist.tracks.push(track.clone());
            }
        }
        let out = playlist.clone();
        self.save();
        Some(out)
    }

    pub fn remove_from_playlist(&mut self, id: &str, track: &str) -> Option<Playlist> {
        let playlist = self.data.playlists.iter_mut().find(|p| p.id == id)?;
        playlist.tracks.retain(|t| t != track);
        let out = playlist.clone();
        self.save();
        Some(out)
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listening_sessions_are_cumulative_and_idempotent() {
        let path = std::env::temp_dir().join(format!(
            "phonon-listen-test-{}-{}.json",
            std::process::id(),
            now_ms()
        ));
        let mut store = Store {
            path: path.clone(),
            data: Data::default(),
            tracks: Vec::new(),
        };

        store.record_listen(ListenSession {
            id: "session-1".into(),
            track_id: "track-1".into(),
            started_at: 1_000,
            listened_ms: 60_000,
            played: false,
        });
        store.record_listen(ListenSession {
            id: "session-1".into(),
            track_id: "track-1".into(),
            started_at: 1_000,
            listened_ms: 90_000,
            played: true,
        });
        // A retry with the same cumulative total must not add time twice.
        store.record_listen(ListenSession {
            id: "session-1".into(),
            track_id: "track-1".into(),
            started_at: 1_000,
            listened_ms: 90_000,
            played: true,
        });

        let stats = store.listening_stats();
        assert_eq!(stats.total_listened_ms, 90_000);
        assert_eq!(stats.sessions.len(), 1);
        assert_eq!(stats.sessions[0].listened_ms, 90_000);
        assert!(stats.sessions[0].played);
        assert_eq!(stats.listen_by_track.get("track-1"), Some(&90_000));

        let _ = std::fs::remove_file(path);
    }
}
