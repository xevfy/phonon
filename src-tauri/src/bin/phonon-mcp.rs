//! phonon-mcp — a stdio MCP (Model Context Protocol) server for Phonon.
//!
//! Exposes the local music library — tracks, tags, lyrics, favourites,
//! playlists — to AI agents such as Antigravity. Speaks JSON-RPC 2.0 over
//! newline-delimited stdio (MCP "stdio" transport). No network access.
//!
//! The server reads the same `phonon.json` store the app writes
//! (`<app_data_dir>/com.phonon.player`, override with `PHONON_DATA_DIR`)
//! and scans the same library folders. Tracks are re-scanned at startup; call
//! the `rescan` tool after adding files. Store changes are applied atomically;
//! stop the Phonon app or avoid concurrent writes while mutating.
//!
//! Environment:
//!   PHONON_DATA_DIR    app data directory (where `phonon.json` lives)
//!   PHONON_CACHE_DIR   cache directory (covers/lyrics cache)
//!   PHONON_COVERS_DIR  cover cache directory
//!   PHONON_LYRICS_DIR  lyrics cache directory
//!
//! The old `RESONANCE_*` names are still accepted for compatibility.

use std::collections::BTreeMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use phonon_lib::library;
use phonon_lib::model::{TagUpdate, Track};
use phonon_lib::store::Store;

const SERVER_NAME: &str = "phonon";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";
/// Tauri bundle identifier — app data lives under a directory with this name.
const IDENTIFIER: &str = "com.phonon.player";
/// Pre-rename identifier, kept so the MCP can read data before the app migrates it.
const LEGACY_IDENTIFIER: &str = "com.resonance.player";
const MAX_LIMIT: usize = 500;
const DEFAULT_LIMIT: usize = 50;

fn main() {
    let mut server = Server::new();

    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                // JSON-RPC parse error; no id known, reply with null id.
                reply_error(
                    &mut stdout,
                    Value::Null,
                    -32700,
                    &format!("parse error: {e}"),
                );
                continue;
            }
        };

        // Batched requests (array) are not required by MCP; ignore them.
        let Some(obj) = msg.as_object() else { continue };

        let id = obj.get("id").cloned();
        let method = obj.get("method").and_then(Value::as_str).unwrap_or("");
        let params = obj.get("params").cloned().unwrap_or(Value::Null);

        // Notifications (no `id`) never get a response.
        let is_notification = id.is_none();

        let result: Result<Value, (i64, String)> = match method {
            "initialize" => Ok(server.initialize(&params)),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({ "tools": tools() })),
            "tools/call" => Ok(server.tools_call(&params)),
            "resources/list" => Ok(json!({ "resources": [] })),
            "resources/templates/list" => Ok(json!({ "resourceTemplates": [] })),
            "prompts/list" => Ok(json!({ "prompts": [] })),
            m if m.starts_with("notifications/") => continue,
            "" => Err((-32600, "invalid request: missing method".to_string())),
            other => Err((-32601, format!("method not found: {other}"))),
        };

        if is_notification {
            continue;
        }

        let id = id.unwrap_or(Value::Null);
        match result {
            Ok(value) => reply_result(&mut stdout, id, value),
            Err((code, message)) => reply_error(&mut stdout, id, code, &message),
        }
    }
}

fn reply_result(out: &mut impl Write, id: Value, result: Value) {
    let msg = json!({ "jsonrpc": "2.0", "id": id, "result": result });
    let _ = writeln!(out, "{msg}");
    let _ = out.flush();
}

fn reply_error(out: &mut impl Write, id: Value, code: i64, message: &str) {
    let msg = json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    });
    let _ = writeln!(out, "{msg}");
    let _ = out.flush();
}

struct Server {
    data_dir: PathBuf,
    covers_dir: PathBuf,
    lyrics_dir: PathBuf,
    tracks: Vec<Track>,
}

impl Server {
    fn new() -> Self {
        let data_dir = data_dir();
        let cache_dir = cache_dir();
        let covers_dir = env_first("PHONON_COVERS_DIR", "RESONANCE_COVERS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| cache_dir.join("covers"));
        let lyrics_dir = env_first("PHONON_LYRICS_DIR", "RESONANCE_LYRICS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| cache_dir.join("lyrics"));
        let _ = std::fs::create_dir_all(&covers_dir);
        let _ = std::fs::create_dir_all(&lyrics_dir);

        let mut server = Server {
            data_dir,
            covers_dir,
            lyrics_dir,
            tracks: Vec::new(),
        };
        server.rescan();
        server
    }

    fn initialize(&self, params: &Value) -> Value {
        // Echo back the client's requested protocol version when present.
        let requested = params
            .get("protocolVersion")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty());
        json!({
            "protocolVersion": requested.unwrap_or(DEFAULT_PROTOCOL_VERSION),
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": SERVER_NAME, "version": SERVER_VERSION },
            "instructions": "Phonon local music library. Track ids are absolute file paths. \
                Playback itself happens inside the app; these tools cover library, tags, lyrics, \
                favourites and playlists."
        })
    }

    fn store(&self) -> Store {
        Store::load(&self.data_dir)
    }

    /// Re-scan every configured library folder. Returns track count.
    fn rescan(&mut self) -> usize {
        let store = self.store();
        let folders = store.data.settings.folders.clone();
        let favorites = store.data.favorites.clone();
        let play_counts = store.data.play_counts.clone();
        let mut tracks = library::scan(&folders, &self.covers_dir, |_, _| {});
        tracks.sort_by_key(|a| a.path.to_lowercase());
        for track in &mut tracks {
            track.favorite = favorites.contains(&track.id);
            track.play_count = play_counts.get(&track.id).copied().unwrap_or(0);
        }
        self.tracks = tracks;
        self.tracks.len()
    }

    fn find_track(&self, key: &str) -> Option<&Track> {
        // Exact id/path match first; then a canonicalised absolute path.
        if let Some(t) = self.tracks.iter().find(|t| t.id == key || t.path == key) {
            return Some(t);
        }
        let canon = std::fs::canonicalize(key).ok()?;
        let canon = canon.to_string_lossy().to_string();
        self.tracks
            .iter()
            .find(|t| t.id == canon || t.path == canon)
    }

    fn track_path(&self, key: &str) -> Result<String, String> {
        if let Some(t) = self.find_track(key) {
            return Ok(t.path.clone());
        }
        // Accept a raw filesystem path even if it isn't in the scanned library.
        let p = Path::new(key);
        if p.is_file() && library::is_audio(p) {
            let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            return Ok(canon.to_string_lossy().to_string());
        }
        Err(format!("track not found: {key}"))
    }

    fn tools_call(&mut self, params: &Value) -> Value {
        let name = params.get("name").and_then(Value::as_str).unwrap_or("");
        let args = params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));

        match self.dispatch(name, &args) {
            Ok(value) => {
                let text =
                    serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string());
                json!({
                    "content": [{ "type": "text", "text": text }],
                    "structuredContent": value,
                    "isError": false
                })
            }
            Err(message) => json!({
                "content": [{ "type": "text", "text": message }],
                "isError": true
            }),
        }
    }

    fn dispatch(&mut self, name: &str, args: &Value) -> Result<Value, String> {
        match name {
            "library_status" => self.library_status(),
            "list_tracks" => self.list_tracks(args),
            "search_tracks" => self.search_tracks(args),
            "get_track" => self.get_track(args),
            "get_lyrics" => self.get_lyrics(args),
            "list_playlists" => self.list_playlists(),
            "get_playlist" => self.get_playlist(args),
            "list_favorites" => self.list_favorites(),
            "library_stats" => self.library_stats(),
            "rescan" => {
                let count = self.rescan();
                Ok(json!({ "trackCount": count }))
            }
            "update_tags" => self.update_tags(args),
            "toggle_favorite" => self.toggle_favorite(args),
            "create_playlist" => self.create_playlist(args),
            "rename_playlist" => self.rename_playlist(args),
            "delete_playlist" => self.delete_playlist(args),
            "add_to_playlist" => self.add_to_playlist(args),
            "remove_from_playlist" => self.remove_from_playlist(args),
            "export_playlist_m3u" => self.export_playlist_m3u(args),
            other => Err(format!("unknown tool: {other}")),
        }
    }

    fn library_status(&self) -> Result<Value, String> {
        let store = self.store();
        Ok(json!({
            "server": SERVER_NAME,
            "version": SERVER_VERSION,
            "dataDir": self.data_dir.to_string_lossy(),
            "storeFile": store.file_path().to_string_lossy(),
            "folders": store.data.settings.folders,
            "trackCount": self.tracks.len(),
            "playlistCount": store.data.playlists.len(),
            "favoriteCount": store.data.favorites.len(),
            "scanNote": "Tracks are scanned in-memory at startup; call rescan after changing files. \
                         The app's own in-memory state may overwrite store changes made while it runs."
        }))
    }

    fn list_tracks(&self, args: &Value) -> Result<Value, String> {
        let query = opt_str(args, "query").unwrap_or_default().to_lowercase();
        let artist = opt_str(args, "artist").unwrap_or_default().to_lowercase();
        let album = opt_str(args, "album").unwrap_or_default().to_lowercase();
        let genre = opt_str(args, "genre").unwrap_or_default().to_lowercase();
        let favorite_only = args
            .get("favorite")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let limit = limit_arg(args);
        let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        let sort = opt_str(args, "sort").unwrap_or_else(|| "artist".to_string());
        let descending = opt_str(args, "order").map(|o| o == "desc").unwrap_or(false);

        let mut filtered: Vec<&Track> = self
            .tracks
            .iter()
            .filter(|t| {
                (query.is_empty()
                    || t.title.to_lowercase().contains(&query)
                    || t.artist.to_lowercase().contains(&query)
                    || t.album.to_lowercase().contains(&query)
                    || t.genre
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&query)
                    || t.path.to_lowercase().contains(&query))
                    && (artist.is_empty() || t.artist.to_lowercase().contains(&artist))
                    && (album.is_empty() || t.album.to_lowercase().contains(&album))
                    && (genre.is_empty()
                        || t.genre
                            .as_deref()
                            .unwrap_or("")
                            .to_lowercase()
                            .contains(&genre))
                    && (!favorite_only || t.favorite)
            })
            .collect();

        sort_tracks(&mut filtered, &sort);
        if descending {
            filtered.reverse();
        }

        let total = filtered.len();
        let page: Vec<&Track> = filtered.into_iter().skip(offset).take(limit).collect();
        let tracks_json = page.iter().map(|t| track_json(t)).collect::<Vec<_>>();
        Ok(json!({ "total": total, "offset": offset, "limit": limit, "tracks": tracks_json }))
    }

    fn search_tracks(&self, args: &Value) -> Result<Value, String> {
        let query = req_str(args, "query")?;
        let mut merged = args.clone();
        merged["query"] = Value::String(query);
        self.list_tracks(&merged)
    }

    fn get_track(&self, args: &Value) -> Result<Value, String> {
        let key = req_str(args, "path").or_else(|_| req_str(args, "id"))?;
        let track = self
            .find_track(&key)
            .ok_or_else(|| format!("track not found: {key}"))?;
        Ok(track_json(track))
    }

    fn get_lyrics(&self, args: &Value) -> Result<Value, String> {
        let key = req_str(args, "path").or_else(|_| req_str(args, "id"))?;
        let path = self.track_path(&key)?;
        Ok(lyrics_for(Path::new(&path), &self.lyrics_dir))
    }

    fn list_playlists(&self) -> Result<Value, String> {
        let store = self.store();
        let playlists = store
            .data
            .playlists
            .iter()
            .map(playlist_json)
            .collect::<Vec<_>>();
        Ok(json!({ "total": playlists.len(), "playlists": playlists }))
    }

    fn get_playlist(&self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        let store = self.store();
        let playlist = store
            .data
            .playlists
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(|| format!("playlist not found: {id}"))?;
        let tracks = playlist
            .tracks
            .iter()
            .filter_map(|tid| self.find_track(tid))
            .map(track_json)
            .collect::<Vec<_>>();
        let mut out = playlist_json(playlist);
        out["tracks"] = Value::Array(tracks);
        out["missingTrackIds"] = Value::Array(
            playlist
                .tracks
                .iter()
                .filter(|tid| self.find_track(tid).is_none())
                .map(|s| Value::String(s.clone()))
                .collect(),
        );
        Ok(out)
    }

    fn list_favorites(&self) -> Result<Value, String> {
        let store = self.store();
        let mut favs = store
            .data
            .favorites
            .iter()
            .filter_map(|p| self.find_track(p))
            .map(track_json)
            .collect::<Vec<_>>();
        // Favourites for files not currently in the scan are reported as paths.
        let missing = store
            .data
            .favorites
            .iter()
            .filter(|p| self.find_track(p).is_none())
            .cloned()
            .collect::<Vec<_>>();
        favs.sort_by(|a, b| {
            a.get("artist")
                .and_then(Value::as_str)
                .unwrap_or("")
                .cmp(b.get("artist").and_then(Value::as_str).unwrap_or(""))
        });
        Ok(json!({
            "total": store.data.favorites.len(),
            "tracks": favs,
            "missingPaths": missing
        }))
    }

    fn library_stats(&self) -> Result<Value, String> {
        let mut artists: BTreeMap<String, usize> = BTreeMap::new();
        let mut albums: BTreeMap<String, usize> = BTreeMap::new();
        let mut genres: BTreeMap<String, usize> = BTreeMap::new();
        let mut formats: BTreeMap<String, usize> = BTreeMap::new();
        let mut total_ms: u64 = 0;
        let mut favorite_count = 0usize;
        let mut play_count_total: u64 = 0;

        for t in &self.tracks {
            *artists.entry(t.artist.clone()).or_default() += 1;
            *albums
                .entry(format!("{} — {}", t.album_artist, t.album))
                .or_default() += 1;
            *genres
                .entry(t.genre.clone().unwrap_or_else(|| "(no genre)".into()))
                .or_default() += 1;
            *formats
                .entry(t.codec.clone().unwrap_or_else(|| "(unknown)".into()))
                .or_default() += 1;
            total_ms += t.duration_ms;
            if t.favorite {
                favorite_count += 1;
            }
            play_count_total += t.play_count as u64;
        }

        Ok(json!({
            "trackCount": self.tracks.len(),
            "totalDurationMs": total_ms,
            "favoriteCount": favorite_count,
            "totalPlayCount": play_count_total,
            "artistCount": artists.len(),
            "albumCount": albums.len(),
            "topArtists": top_n(&artists, 10),
            "topAlbums": top_n(&albums, 10),
            "genres": top_n(&genres, 15),
            "formats": top_n(&formats, 15),
        }))
    }

    fn update_tags(&mut self, args: &Value) -> Result<Value, String> {
        let key = req_str(args, "path").or_else(|_| req_str(args, "id"))?;
        let path = self.track_path(&key)?;

        // Merge provided fields over the current tag values.
        let current = self.find_track(&path).cloned();
        let mut update = TagUpdate {
            path: path.clone(),
            title: current
                .as_ref()
                .map(|t| t.title.clone())
                .unwrap_or_default(),
            artist: current
                .as_ref()
                .map(|t| t.artist.clone())
                .unwrap_or_default(),
            album: current
                .as_ref()
                .map(|t| t.album.clone())
                .unwrap_or_default(),
            album_artist: current
                .as_ref()
                .map(|t| t.album_artist.clone())
                .unwrap_or_default(),
            genre: current.as_ref().and_then(|t| t.genre.clone()),
            year: current.as_ref().and_then(|t| t.year),
            track_no: current.as_ref().and_then(|t| t.track_no),
        };

        if let Some(v) = args.get("title").and_then(Value::as_str) {
            update.title = v.to_string();
        }
        if let Some(v) = args.get("artist").and_then(Value::as_str) {
            update.artist = v.to_string();
        }
        if let Some(v) = args.get("album").and_then(Value::as_str) {
            update.album = v.to_string();
        }
        if let Some(v) = args.get("albumArtist").and_then(Value::as_str) {
            update.album_artist = v.to_string();
        }
        if let Some(v) = args.get("genre") {
            update.genre = v.as_str().map(str::to_string);
        }
        if let Some(v) = args.get("year") {
            update.year = v.as_u64().map(|n| n as u32);
        }
        if let Some(v) = args.get("trackNo") {
            update.track_no = v.as_u64().map(|n| n as u32);
        }

        library::write_tags(&update)?;

        let mut track = library::read_track(Path::new(&path), &self.covers_dir)
            .ok_or_else(|| "failed to re-read track after writing tags".to_string())?;
        track.favorite = current.as_ref().map(|t| t.favorite).unwrap_or(false);
        track.play_count = current.as_ref().map(|t| t.play_count).unwrap_or(0);

        if let Some(slot) = self.tracks.iter_mut().find(|t| t.id == track.id) {
            *slot = track.clone();
        }
        Ok(track_json(&track))
    }

    fn toggle_favorite(&mut self, args: &Value) -> Result<Value, String> {
        let key = req_str(args, "path").or_else(|_| req_str(args, "id"))?;
        let path = self.track_path(&key)?;
        let mut store = self.store();
        let now_favorite = store.toggle_favorite(&path);
        if let Some(track) = self.tracks.iter_mut().find(|t| t.id == path) {
            track.favorite = now_favorite;
        }
        Ok(json!({ "path": path, "favorite": now_favorite }))
    }

    fn create_playlist(&mut self, args: &Value) -> Result<Value, String> {
        let name = req_str(args, "name")?;
        let mut tracks: Vec<String> = Vec::new();
        if let Some(list) = args.get("tracks").and_then(Value::as_array) {
            for raw in list.iter().filter_map(Value::as_str) {
                tracks.push(self.track_path(raw)?);
            }
        }
        let mut store = self.store();
        // Build a deduped playlist the same way the app does.
        let playlist = store.create_playlist(&name);
        let id = playlist.id.clone();
        let _ = store.add_to_playlist(&id, &tracks);
        let playlist = store
            .data
            .playlists
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .unwrap_or(playlist);
        Ok(playlist_json(&playlist))
    }

    fn rename_playlist(&mut self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        let name = req_str(args, "name")?;
        let mut store = self.store();
        let playlist = store
            .rename_playlist(&id, &name)
            .ok_or_else(|| format!("playlist not found: {id}"))?;
        Ok(playlist_json(&playlist))
    }

    fn delete_playlist(&mut self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        let mut store = self.store();
        if !store.delete_playlist(&id) {
            return Err(format!("playlist not found: {id}"));
        }
        Ok(
            json!({ "id": id, "deleted": true, "note": "Only the playlist entry was removed; audio files are untouched." }),
        )
    }

    fn add_to_playlist(&mut self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        let list = args
            .get("tracks")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                "missing required argument: tracks (array of track paths/ids)".to_string()
            })?;
        let mut paths = Vec::new();
        for raw in list.iter().filter_map(Value::as_str) {
            paths.push(self.track_path(raw)?);
        }
        let mut store = self.store();
        let playlist = store
            .add_to_playlist(&id, &paths)
            .ok_or_else(|| format!("playlist not found: {id}"))?;
        Ok(playlist_json(&playlist))
    }

    fn remove_from_playlist(&mut self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        let track = req_str(args, "track").or_else(|_| req_str(args, "path"))?;
        let path = self.track_path(&track).unwrap_or(track);
        let mut store = self.store();
        let playlist = store
            .remove_from_playlist(&id, &path)
            .ok_or_else(|| format!("playlist not found: {id}"))?;
        Ok(playlist_json(&playlist))
    }

    fn export_playlist_m3u(&self, args: &Value) -> Result<Value, String> {
        let id = req_str(args, "id")?;
        let dest = req_str(args, "dest")?;
        let store = self.store();
        let playlist = store
            .data
            .playlists
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(|| format!("playlist not found: {id}"))?;

        let mut out = String::from("#EXTM3U\n");
        let mut count = 0usize;
        for track_id in &playlist.tracks {
            if let Some(track) = self.find_track(track_id) {
                let secs = track.duration_ms / 1000;
                out.push_str(&format!(
                    "#EXTINF:{secs},{} - {}\n{}\n",
                    track.artist, track.title, track.path
                ));
                count += 1;
            }
        }
        std::fs::write(&dest, out).map_err(|e| format!("{dest}: {e}"))?;
        Ok(json!({ "id": id, "dest": dest, "tracksWritten": count }))
    }
}

// ---------------------------------------------------------------------------
// helpers

fn track_json(t: &Track) -> Value {
    json!({
        "id": t.id,
        "path": t.path,
        "title": t.title,
        "artist": t.artist,
        "album": t.album,
        "albumArtist": t.album_artist,
        "genre": t.genre,
        "year": t.year,
        "trackNo": t.track_no,
        "durationMs": t.duration_ms,
        "cover": t.cover,
        "codec": t.codec,
        "bitrate": t.bitrate,
        "sampleRate": t.sample_rate,
        "bitDepth": t.bit_depth,
        "playCount": t.play_count,
        "favorite": t.favorite,
        "addedAt": t.added_at,
    })
}

fn playlist_json(p: &phonon_lib::model::Playlist) -> Value {
    json!({
        "id": p.id,
        "name": p.name,
        "tracks": p.tracks,
        "trackCount": p.tracks.len(),
        "createdAt": p.created_at,
    })
}

fn sort_tracks(tracks: &mut Vec<&Track>, sort: &str) {
    match sort {
        "title" => tracks.sort_by_key(|a| a.title.to_lowercase()),
        "album" => tracks.sort_by_key(|a| a.album.to_lowercase()),
        "addedAt" | "recent" => tracks.sort_by_key(|a| std::cmp::Reverse(a.added_at)),
        "playCount" => tracks.sort_by_key(|a| a.play_count),
        "duration" => tracks.sort_by_key(|a| a.duration_ms),
        "path" => tracks.sort_by_key(|a| a.path.to_lowercase()),
        _ => tracks.sort_by(|a, b| {
            a.artist
                .to_lowercase()
                .cmp(&b.artist.to_lowercase())
                .then_with(|| a.album.to_lowercase().cmp(&b.album.to_lowercase()))
                .then_with(|| a.track_no.cmp(&b.track_no))
                .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
        }),
    }
}

fn top_n(map: &BTreeMap<String, usize>, n: usize) -> Vec<Value> {
    let mut entries: Vec<(&String, &usize)> = map.iter().collect();
    entries.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
    entries
        .into_iter()
        .take(n)
        .map(|(k, v)| json!({ "name": k, "count": v }))
        .collect()
}

fn limit_arg(args: &Value) -> usize {
    args.get("limit")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_LIMIT)
        .clamp(1, MAX_LIMIT)
}

fn opt_str(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn req_str(args: &Value, key: &str) -> Result<String, String> {
    // `path`/`id` aliasing is handled by callers; here just require presence.
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| format!("missing required argument: {key}"))
}

fn has_lrc_timestamps(raw: &str) -> bool {
    raw.lines().any(|line| {
        let trimmed = line.trim_start();
        trimmed.starts_with('[')
            && trimmed.as_bytes().get(1).is_some_and(u8::is_ascii_digit)
            && trimmed.contains(':')
            && trimmed.contains(']')
    })
}

fn lyrics_for(path: &Path, lyrics_dir: &Path) -> Value {
    // 1. sidecar .lrc next to the audio file
    let sidecar = path.with_extension("lrc");
    if let Ok(text) = std::fs::read_to_string(&sidecar)
        && !text.trim().is_empty()
    {
        return json!({ "synced": has_lrc_timestamps(&text), "text": text, "source": "lrc" });
    }
    // 2. app cache (saved via the app's "save lyrics" / LRCLIB flow)
    let cached = lyrics_dir.join(format!(
        "{}.lrc",
        library::fnv1a_hex(path.to_string_lossy().as_bytes())
    ));
    if let Ok(text) = std::fs::read_to_string(&cached)
        && !text.trim().is_empty()
    {
        return json!({ "synced": has_lrc_timestamps(&text), "text": text, "source": "cache" });
    }
    // 3. embedded tag
    if let Some(text) = library::read_embedded_lyrics(path) {
        return json!({ "synced": has_lrc_timestamps(&text), "text": text, "source": "tag" });
    }
    json!({ "synced": false, "text": "", "source": "none" })
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn env_first(primary: &str, legacy: &str) -> Option<std::ffi::OsString> {
    std::env::var_os(primary)
        .or_else(|| std::env::var_os(legacy))
        .filter(|value| !value.is_empty())
}

fn platform_data_dir(identifier: &str) -> PathBuf {
    if cfg!(target_os = "macos") {
        home_dir()
            .join("Library/Application Support")
            .join(identifier)
    } else if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(home_dir)
            .join(identifier)
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| home_dir().join(".local/share"))
            .join(identifier)
    }
}

fn platform_cache_dir(identifier: &str) -> PathBuf {
    if cfg!(target_os = "macos") {
        home_dir().join("Library/Caches").join(identifier)
    } else if cfg!(target_os = "windows") {
        std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(home_dir)
            .join(identifier)
    } else {
        std::env::var_os("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| home_dir().join(".cache"))
            .join(identifier)
    }
}

fn data_dir() -> PathBuf {
    if let Some(custom) = env_first("PHONON_DATA_DIR", "RESONANCE_DATA_DIR") {
        return PathBuf::from(custom);
    }

    // The app migrates on first launch, but the MCP may start earlier.
    let primary = platform_data_dir(IDENTIFIER);
    if primary.is_dir() {
        return primary;
    }
    let legacy = platform_data_dir(LEGACY_IDENTIFIER);
    if legacy.is_dir() { legacy } else { primary }
}

fn cache_dir() -> PathBuf {
    if let Some(custom) = env_first("PHONON_CACHE_DIR", "RESONANCE_CACHE_DIR") {
        return PathBuf::from(custom);
    }

    let primary = platform_cache_dir(IDENTIFIER);
    if primary.is_dir() {
        return primary;
    }
    let legacy = platform_cache_dir(LEGACY_IDENTIFIER);
    if legacy.is_dir() { legacy } else { primary }
}

// ---------------------------------------------------------------------------
// tool definitions

fn tools() -> Vec<Value> {
    let track_ref = json!({
        "type": "string",
        "description": "Track id or absolute path of the audio file."
    });

    vec![
        json!({
            "name": "library_status",
            "description": "Overview of the Phonon library: data directory, configured folders, counts of tracks/playlists/favourites. Call first to verify the server is connected.",
            "inputSchema": { "type": "object", "properties": {}, "required": [] },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_tracks",
            "description": "List tracks from the scanned library with optional filters, sorting and pagination. Track id == absolute file path.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Case-insensitive substring over title/artist/album/genre/path." },
                    "artist": { "type": "string", "description": "Case-insensitive substring filter on artist." },
                    "album": { "type": "string", "description": "Case-insensitive substring filter on album." },
                    "genre": { "type": "string", "description": "Case-insensitive substring filter on genre." },
                    "favorite": { "type": "boolean", "description": "Only favourited tracks." },
                    "sort": { "type": "string", "enum": ["artist", "title", "album", "addedAt", "recent", "playCount", "duration", "path"], "default": "artist" },
                    "order": { "type": "string", "enum": ["asc", "desc"], "default": "asc" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "default": DEFAULT_LIMIT },
                    "offset": { "type": "integer", "minimum": 0, "default": 0 }
                },
                "required": []
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "search_tracks",
            "description": "Case-insensitive substring search across title, artist, album, genre and path. Same output as list_tracks.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "default": DEFAULT_LIMIT },
                    "offset": { "type": "integer", "minimum": 0, "default": 0 }
                },
                "required": ["query"]
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_track",
            "description": "Full metadata for one track.",
            "inputSchema": { "type": "object", "properties": { "path": track_ref }, "required": ["path"] },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_lyrics",
            "description": "Lyrics for a track: sidecar .lrc file, then app cache, then embedded tag. Returns synced (LRC timestamps), text, source (lrc|cache|tag|none).",
            "inputSchema": { "type": "object", "properties": { "path": track_ref }, "required": ["path"] },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_playlists",
            "description": "List all playlists (id, name, track ids, createdAt).",
            "inputSchema": { "type": "object", "properties": {}, "required": [] },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "get_playlist",
            "description": "One playlist with resolved track metadata and missingTrackIds.",
            "inputSchema": { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "list_favorites",
            "description": "Favourited tracks (plus missingPaths for favourites whose files are not currently scanned).",
            "inputSchema": { "type": "object", "properties": {}, "required": [] },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "library_stats",
            "description": "Library statistics: counts, total duration, top artists/albums, genres, formats.",
            "inputSchema": { "type": "object", "properties": {}, "required": [] },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "rescan",
            "description": "Re-scan all configured library folders for added/removed/changed audio files. Call after changing files on disk.",
            "inputSchema": { "type": "object", "properties": {}, "required": [] },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "update_tags",
            "description": "Write tag fields into the audio file itself (title/artist/album/albumArtist/genre/year/trackNo). Omitted fields keep current values; genre/year/trackNo null clears. REWRITES USER FILES — confirm before bulk edits. Returns updated track.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": track_ref,
                    "title": { "type": "string" },
                    "artist": { "type": "string" },
                    "album": { "type": "string" },
                    "albumArtist": { "type": "string" },
                    "genre": { "type": ["string", "null"] },
                    "year": { "type": ["integer", "null"], "minimum": 1000, "maximum": 2999 },
                    "trackNo": { "type": ["integer", "null"], "minimum": 1 }
                },
                "required": ["path"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "toggle_favorite",
            "description": "Flip the favourite flag for a track (persisted in Phonon's store, not in the file).",
            "inputSchema": { "type": "object", "properties": { "path": track_ref }, "required": ["path"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "create_playlist",
            "description": "Create a playlist, optionally seeded with tracks.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "tracks": { "type": "array", "items": { "type": "string" }, "description": "Track ids/paths to add." }
                },
                "required": ["name"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "rename_playlist",
            "description": "Rename a playlist.",
            "inputSchema": { "type": "object", "properties": { "id": { "type": "string" }, "name": { "type": "string" } }, "required": ["id", "name"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "delete_playlist",
            "description": "Delete a playlist entry. Does NOT delete audio files.",
            "inputSchema": { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "add_to_playlist",
            "description": "Append tracks to a playlist, skipping duplicates already present.",
            "inputSchema": {
                "type": "object",
                "properties": { "id": { "type": "string" }, "tracks": { "type": "array", "items": { "type": "string" } } },
                "required": ["id", "tracks"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
        json!({
            "name": "remove_from_playlist",
            "description": "Remove one track from a playlist.",
            "inputSchema": { "type": "object", "properties": { "id": { "type": "string" }, "track": { "type": "string" } }, "required": ["id", "track"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false }
        }),
        json!({
            "name": "export_playlist_m3u",
            "description": "Export a playlist as .m3u8 text file. Returns number of tracks written.",
            "inputSchema": { "type": "object", "properties": { "id": { "type": "string" }, "dest": { "type": "string", "description": "Absolute output path." } }, "required": ["id", "dest"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }
        }),
    ]
}
