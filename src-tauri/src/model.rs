//! Data shapes shared by the scanner, the on-disk store and the UI.
//!
//! Everything here is serialised straight to the webview, so field names are
//! camelCased to match TypeScript conventions on the other side of the IPC
//! boundary.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// A single audio file discovered somewhere in the library folders.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    /// Stable identifier — the absolute path of the file.
    pub id: String,
    pub path: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub genre: Option<String>,
    pub year: Option<u32>,
    pub track_no: Option<u32>,
    pub duration_ms: u64,
    /// Absolute path of the extracted cover art, if the file had any.
    pub cover: Option<String>,
    pub codec: Option<String>,
    pub bitrate: Option<u32>,
    pub sample_rate: Option<u32>,
    pub bit_depth: Option<u8>,
    pub play_count: u32,
    pub favorite: bool,
    /// File modification time in milliseconds — used for "recently added".
    pub added_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String,
    pub name: String,
    /// Track ids, in play order.
    pub tracks: Vec<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub folders: Vec<String>,
    /// `system` | `light` | `dark`
    pub mode: String,
    /// Seed colour the Material 3 scheme is generated from, e.g. `#6D5EF8`.
    pub seed: String,
    /// When enabled, derive the Material 3 scheme from the active cover tint.
    pub chameleon: bool,
    pub volume: f32,
    pub shuffle: bool,
    /// `off` | `all` | `one`
    pub repeat: String,
    /// Seconds to crossfade between tracks (`0` disables crossfade).
    pub crossfade_secs: u8,
    pub eq_enabled: bool,
    pub eq_preset: String,
    pub eq_gains: [f32; 10],
    /// Gently normalise loud/quiet tracks via compressor + makeup gain.
    pub normalize: bool,
    /// `ring` | `wave` | `off`
    pub viz_mode: String,
    /// Anonymous startup ping (hashed HWID + OS/arch/version, no IP stored).
    #[serde(default = "default_true")]
    pub telemetry_enabled: bool,
}

fn default_true() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            folders: Vec::new(),
            mode: "system".into(),
            seed: "#6D5EF8".into(),
            chameleon: true,
            volume: 0.85,
            shuffle: false,
            repeat: "off".into(),
            crossfade_secs: 2,
            eq_enabled: false,
            eq_preset: "flat".into(),
            eq_gains: [0.0; 10],
            normalize: false,
            viz_mode: "ring".into(),
            telemetry_enabled: true,
        }
    }
}

impl Settings {
    /// Clamp anything the UI could have got wrong before it hits the disk.
    pub fn sanitize(&mut self) {
        if !matches!(self.mode.as_str(), "system" | "light" | "dark") {
            self.mode = "system".into();
        }
        if !matches!(self.repeat.as_str(), "off" | "all" | "one") {
            self.repeat = "off".into();
        }
        if !matches!(self.viz_mode.as_str(), "ring" | "wave" | "off") {
            self.viz_mode = "ring".into();
        }
        if !(self.seed.starts_with('#') && (self.seed.len() == 7 || self.seed.len() == 9)) {
            self.seed = "#6D5EF8".into();
        }
        self.volume = self.volume.clamp(0.0, 1.0);
        self.crossfade_secs = self.crossfade_secs.min(12);
        if self.eq_preset.trim().is_empty() {
            self.eq_preset = "flat".into();
        }
        for gain in &mut self.eq_gains {
            if !gain.is_finite() {
                *gain = 0.0;
            } else {
                *gain = gain.clamp(-12.0, 12.0);
            }
        }
        self.folders.sort();
        self.folders.dedup();
    }
}

/// The whole application state, as handed to the frontend on boot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub tracks: Vec<Track>,
    pub playlists: Vec<Playlist>,
    pub settings: Settings,
}

/// Emitted while walking the library, so the UI can show real progress.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    pub scanning: bool,
    pub done: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsPayload {
    pub synced: bool,
    pub text: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedResult {
    pub snapshot: Snapshot,
    pub dropped_tracks: Vec<Track>,
    pub added_folders: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagUpdate {
    pub path: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_artist: String,
    pub genre: Option<String>,
    pub year: Option<u32>,
    pub track_no: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct M3uImportResult {
    pub playlist: Playlist,
    pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LrclibCandidate {
    pub id: Option<u64>,
    pub track_name: String,
    pub artist_name: String,
    pub album_name: Option<String>,
    pub duration: Option<f64>,
    pub synced_lyrics: Option<String>,
    pub plain_lyrics: Option<String>,
}

/// One continuous listen of a track.
///
/// The frontend keeps a session open across pauses and updates it with the
/// cumulative listened time. Keeping the session id makes retries and repeated
/// flushes idempotent: the store only applies the delta.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListenSession {
    pub id: String,
    pub track_id: String,
    pub started_at: i64,
    pub listened_ms: u64,
    /// Set once playback crossed the "counts as a play" threshold.
    pub played: bool,
}

impl Default for ListenSession {
    fn default() -> Self {
        Self {
            id: String::new(),
            track_id: String::new(),
            started_at: 0,
            listened_ms: 0,
            played: false,
        }
    }
}

/// Aggregated listening data handed to the statistics view.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningStats {
    pub total_listened_ms: u64,
    pub total_plays: u64,
    pub listen_by_track: BTreeMap<String, u64>,
    pub last_played: BTreeMap<String, i64>,
    pub sessions: Vec<ListenSession>,
}
