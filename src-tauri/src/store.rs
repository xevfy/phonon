//! Persistent application state: settings, playlists, favourites and the last
//! scan result. Everything lives in a single JSON document in the app data
//! directory — small enough that a real database would be overkill.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::model::{Playlist, Settings, Track};

const FILE_NAME: &str = "phonon.json";
/// Store file name used before the app was renamed from Resonance.
const LEGACY_FILE_NAME: &str = "resonance.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
#[derive(Default)]
pub struct Data {
    pub settings: Settings,
    pub playlists: Vec<Playlist>,
    pub favorites: BTreeSet<String>,
    pub play_counts: BTreeMap<String, u32>,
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
