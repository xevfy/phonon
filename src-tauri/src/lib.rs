//! Phonon — a local music player.
//!
//! The Rust side owns everything the webview should not: walking the library,
//! parsing audio tags, extracting cover art, and persisting playlists. The
//! webview only ever sees plain JSON and `asset:` URLs for the actual media.

mod airdrop;
mod companion;
mod downloader;
pub mod library;
pub mod model;
pub mod store;
mod telemetry;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use downloader::{DownloaderStatus, ImportArgs, ImportStats, RemoteSearchItem};
use model::{
    DroppedResult, ListenSession, ListeningStats, LrclibCandidate, LyricsPayload, M3uImportResult,
    Playlist, ScanProgress, Settings, Snapshot, TagUpdate, Track,
};
use store::Store;

struct AppState {
    store: Mutex<Store>,
    data_dir: PathBuf,
    cache_dir: PathBuf,
    covers_dir: PathBuf,
    lyrics_dir: PathBuf,
    import_cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
    companion: Arc<companion::CompanionState>,
}

static IMPORT_JOB_SEQ: AtomicU64 = AtomicU64::new(1);

struct ImportCancelGuard<'a> {
    cancels: &'a Mutex<HashMap<String, Arc<AtomicBool>>>,
    job_id: String,
}

impl Drop for ImportCancelGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.cancels.lock() {
            guard.remove(&self.job_id);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportResult {
    snapshot: Snapshot,
    imported_tracks: Vec<Track>,
    playlist_id: Option<String>,
    failed: Vec<String>,
    skipped_count: usize,
    replaced_count: usize,
}

impl AppState {
    fn snapshot(&self) -> Snapshot {
        let store = self.store.lock().unwrap_or_else(|e| e.into_inner());
        Snapshot {
            tracks: store.tracks.clone(),
            playlists: store.data.playlists.clone(),
            settings: store.data.settings.clone(),
        }
    }
}

/// Bundle identifier used before the app was renamed to Phonon.
const LEGACY_IDENTIFIER: &str = "com.resonance.player";

/// Old app data directory for the pre-rename Resonance build.
fn legacy_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME")?;
        return Some(
            PathBuf::from(home)
                .join("Library/Application Support")
                .join(LEGACY_IDENTIFIER),
        );
    }
    #[cfg(target_os = "windows")]
    {
        let appdata = std::env::var_os("APPDATA")?;
        return Some(PathBuf::from(appdata).join(LEGACY_IDENTIFIER));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let base = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
            .or_else(|| {
                std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share"))
            })?;
        return Some(base.join(LEGACY_IDENTIFIER));
    }
    #[allow(unreachable_code)]
    None
}

fn copy_dir_contents(from: &Path, to: &Path) -> std::io::Result<()> {
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        // Never follow symlinks: a hostile link could point outside the data dir.
        if file_type.is_symlink() {
            continue;
        }
        let target = to.join(entry.file_name());
        if file_type.is_dir() {
            fs::create_dir_all(&target)?;
            copy_dir_contents(&entry.path(), &target)?;
        } else if file_type.is_file() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Move the library/settings from the old Resonance data directory once.
///
/// The old directory is left in place so a rollback to a Resonance build still
/// works. The store reader also understands the legacy file name, so a failed
/// copy never loses data.
fn migrate_legacy_data(data_dir: &Path) {
    if data_dir.join("phonon.json").is_file() || data_dir.join("resonance.json").is_file() {
        return;
    }

    let Some(legacy) = legacy_data_dir() else {
        return;
    };
    if !legacy.is_dir() || legacy == data_dir {
        return;
    }

    if fs::create_dir_all(data_dir).is_err() {
        return;
    }
    let _ = copy_dir_contents(&legacy, data_dir);
}

/// Whether the running binary lives inside Lattice's managed apps directory.
#[tauri::command]
fn lattice_managed() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let path = exe.to_string_lossy().replace('\\', "/");
    path.contains("/Applications/Lattice/")
        || path.contains("/AppData/Local/Lattice/apps/")
        || path.contains("/.local/share/lattice/apps/")
}

/// Write every panic (message, location and backtrace) to a bounded log file.
/// A panic on a background thread otherwise leaves no trace at all, and a
/// panic while unwinding can abort the process before the message is seen.
fn install_panic_logger(data_dir: &Path) {
    let log_path = data_dir.join("panic.log");
    std::panic::set_hook(Box::new(move |info| {
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
            .unwrap_or("unknown panic");
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown location".to_string());
        let thread = std::thread::current()
            .name()
            .unwrap_or("unnamed")
            .to_string();
        let entry = format!(
            "\n=== panic on `{thread}` ===\nmessage: {payload}\nlocation: {location}\n{}\n",
            std::backtrace::Backtrace::force_capture()
        );

        if let Ok(meta) = fs::metadata(&log_path)
            && meta.len() > 256 * 1024
        {
            let _ = fs::rename(&log_path, log_path.with_extension("log.old"));
        }
        if let Ok(mut file) = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
        {
            use std::io::Write;
            let _ = file.write_all(entry.as_bytes());
            let _ = file.flush();
        }
        eprintln!("{entry}");
    }));
}

fn scan_into(app: &AppHandle, state: &AppState, store: &mut Store) -> Vec<Track> {
    let folders = store.data.settings.folders.clone();
    let favorites = store.stored_favorites();

    let total_hint = folders.len();
    let _ = app.emit(
        "library:progress",
        ScanProgress {
            scanning: true,
            done: 0,
            total: total_hint,
        },
    );

    let mut tracks = library::scan(&folders, &state.covers_dir, |done, total| {
        let _ = app.emit(
            "library:progress",
            ScanProgress {
                scanning: true,
                done,
                total,
            },
        );
    });

    for track in &mut tracks {
        track.favorite = favorites.contains(&track.id);
        track.play_count = store.play_count(&track.id);
    }

    store.replace_tracks(tracks.clone());
    prune_playlists(store);

    let _ = app.emit(
        "library:progress",
        ScanProgress {
            scanning: false,
            done: tracks.len(),
            total: tracks.len(),
        },
    );

    tracks
}

/// Drop playlist entries whose file disappeared from disk.
fn prune_playlists(store: &mut Store) {
    let alive: std::collections::BTreeSet<String> =
        store.tracks.iter().map(|t| t.id.clone()).collect();
    let mut changed = false;
    for playlist in &mut store.data.playlists {
        let before = playlist.tracks.len();
        playlist.tracks.retain(|id| alive.contains(id));
        changed |= playlist.tracks.len() != before;
    }
    if changed {
        store.save();
    }
}

#[tauri::command]
fn snapshot(state: State<'_, Arc<AppState>>) -> Snapshot {
    state.snapshot()
}

#[tauri::command(async)]
fn rescan(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<Vec<Track>, String> {
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    Ok(scan_into(&app, &state, &mut store))
}

#[tauri::command(async)]
fn add_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<Snapshot, String> {
    let canonical = fs::canonicalize(&path).map_err(|e| format!("{path}: {e}"))?;
    let folder = canonical.to_string_lossy().to_string();

    // The asset protocol is scoped at runtime: only folders the user picked can
    // be served to the webview, never the whole disk.
    let _ = app.asset_protocol_scope().allow_directory(&canonical, true);

    {
        let mut store = state.store.lock().map_err(|_| "store poisoned")?;
        if !store.data.settings.folders.contains(&folder) {
            store.data.settings.folders.push(folder);
            store.data.settings.sanitize();
            store.save();
        }
        scan_into(&app, &state, &mut store);
    }

    Ok(state.snapshot())
}

#[tauri::command(async)]
fn remove_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<Snapshot, String> {
    {
        let mut store = state.store.lock().map_err(|_| "store poisoned")?;
        store.data.settings.folders.retain(|f| f != &path);
        store.save();
        scan_into(&app, &state, &mut store);
    }
    Ok(state.snapshot())
}

#[tauri::command]
fn update_settings(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    settings: Settings,
) -> Result<Settings, String> {
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    let mut next = settings;
    // Folder management goes through add_folder/remove_folder only.
    next.folders = store.data.settings.folders.clone();
    next.sanitize();
    store.data.settings = next.clone();
    store.save();
    if next.telemetry_enabled {
        let ver = app.package_info().version.to_string();
        telemetry::maybe_ping_async(state.data_dir.clone(), ver, true);
    }
    Ok(next)
}

#[tauri::command]
fn toggle_favorite(state: State<'_, Arc<AppState>>, path: String) -> Result<bool, String> {
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    Ok(store.toggle_favorite(&path))
}

#[tauri::command]
fn create_playlist(state: State<'_, Arc<AppState>>, name: String) -> Result<Playlist, String> {
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    Ok(store.create_playlist(&name))
}

#[tauri::command]
fn delete_playlist(state: State<'_, Arc<AppState>>, id: String) -> Result<(), String> {
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    store.delete_playlist(&id);
    Ok(())
}

#[tauri::command]
fn rename_playlist(
    state: State<'_, Arc<AppState>>,
    id: String,
    name: String,
) -> Result<Playlist, String> {
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    store
        .rename_playlist(&id, &name)
        .ok_or_else(|| "playlist not found".to_string())
}

#[tauri::command]
fn add_to_playlist(
    state: State<'_, Arc<AppState>>,
    id: String,
    tracks: Vec<String>,
) -> Result<Playlist, String> {
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    store
        .add_to_playlist(&id, &tracks)
        .ok_or_else(|| "playlist not found".to_string())
}

#[tauri::command]
fn remove_from_playlist(
    state: State<'_, Arc<AppState>>,
    id: String,
    track: String,
) -> Result<Playlist, String> {
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    store
        .remove_from_playlist(&id, &track)
        .ok_or_else(|| "playlist not found".to_string())
}

#[tauri::command]
fn reveal(app: AppHandle, path: String) -> Result<(), String> {
    tauri_plugin_opener::reveal_item_in_dir(&path).map_err(|e| e.to_string())?;
    let _ = app;
    Ok(())
}

#[tauri::command]
fn record_play(state: State<'_, Arc<AppState>>, path: String) -> Result<u32, String> {
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    Ok(store.record_play(&path))
}

#[tauri::command]
fn record_listen(
    state: State<'_, Arc<AppState>>,
    id: String,
    track_id: String,
    started_at: i64,
    listened_ms: u64,
    played: bool,
) -> Result<(), String> {
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    store.record_listen(ListenSession {
        id,
        track_id,
        started_at,
        listened_ms,
        played,
    });
    Ok(())
}

#[tauri::command]
fn listening_stats(state: State<'_, Arc<AppState>>) -> Result<ListeningStats, String> {
    let store = state.store.lock().map_err(|_| "store poisoned")?;
    Ok(store.listening_stats())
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

fn lyrics_cache_path(lyrics_dir: &Path, path: &str) -> PathBuf {
    lyrics_dir.join(format!("{}.lrc", library::fnv1a_hex(path.as_bytes())))
}

pub(crate) fn read_lyrics_for_path(lyrics_dir: &Path, path: &str) -> LyricsPayload {
    let sidecar = Path::new(path).with_extension("lrc");
    if let Ok(text) = fs::read_to_string(&sidecar)
        && !text.trim().is_empty()
    {
        return LyricsPayload {
            synced: has_lrc_timestamps(&text),
            text,
            source: "lrc".into(),
        };
    }

    let cached = lyrics_cache_path(lyrics_dir, path);
    if let Ok(text) = fs::read_to_string(&cached)
        && !text.trim().is_empty()
    {
        return LyricsPayload {
            synced: has_lrc_timestamps(&text),
            text,
            source: "cache".into(),
        };
    }

    if let Some(text) = library::read_embedded_lyrics(Path::new(path)) {
        return LyricsPayload {
            synced: has_lrc_timestamps(&text),
            text,
            source: "tag".into(),
        };
    }

    LyricsPayload {
        synced: false,
        text: String::new(),
        source: "none".into(),
    }
}

#[tauri::command(async)]
fn get_lyrics(state: State<'_, Arc<AppState>>, path: String) -> LyricsPayload {
    read_lyrics_for_path(&state.lyrics_dir, &path)
}

#[tauri::command]
fn save_lyrics(state: State<'_, Arc<AppState>>, path: String, text: String) -> Result<(), String> {
    fs::create_dir_all(&state.lyrics_dir).map_err(|e| e.to_string())?;
    let target = lyrics_cache_path(&state.lyrics_dir, &path);
    let tmp = target.with_extension(format!("lrc.{}.tmp", std::process::id()));
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &target).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn import_dropped(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    paths: Vec<String>,
) -> Result<DroppedResult, String> {
    let scope = app.asset_protocol_scope();
    let mut added_folders = 0usize;
    let mut dropped_tracks = Vec::new();
    let mut rescan_needed = false;

    for raw in paths {
        let Ok(canonical) = fs::canonicalize(&raw) else {
            continue;
        };
        if canonical.is_dir() {
            let _ = scope.allow_directory(&canonical, true);
            let folder = canonical.to_string_lossy().to_string();
            let mut store = state.store.lock().map_err(|_| "store poisoned")?;
            if !store.data.settings.folders.contains(&folder) {
                store.data.settings.folders.push(folder);
                store.data.settings.sanitize();
                store.save();
                added_folders += 1;
            }
            rescan_needed = true;
        } else if canonical.is_file() && library::is_audio(&canonical) {
            let _ = scope.allow_file(&canonical);
            if let Some(mut track) = library::read_track(&canonical, &state.covers_dir) {
                let store = state.store.lock().map_err(|_| "store poisoned")?;
                track.favorite = store.stored_favorites().contains(&track.id);
                track.play_count = store.play_count(&track.id);
                dropped_tracks.push(track);
            }
        }
    }

    if rescan_needed {
        let mut store = state.store.lock().map_err(|_| "store poisoned")?;
        scan_into(&app, &state, &mut store);
    }

    Ok(DroppedResult {
        snapshot: state.snapshot(),
        dropped_tracks,
        added_folders,
    })
}

#[tauri::command(async)]
fn update_tags(state: State<'_, Arc<AppState>>, args: TagUpdate) -> Result<Track, String> {
    library::write_tags(&args)?;
    let mut track = library::read_track(Path::new(&args.path), &state.covers_dir)
        .ok_or_else(|| "failed to re-read track".to_string())?;
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    track.favorite = store.stored_favorites().contains(&track.id);
    track.play_count = store.play_count(&track.id);
    store.update_track(&track);
    Ok(track)
}

#[tauri::command(async)]
fn batch_update_artist(
    state: State<'_, Arc<AppState>>,
    paths: Vec<String>,
    artist: String,
    album_artist: Option<String>,
) -> Result<Vec<Track>, String> {
    let mut updated = Vec::new();
    for raw in &paths {
        let path = Path::new(raw);
        library::write_artist_batch(path, &artist, album_artist.as_deref())?;
        if let Some(track) = library::read_track(path, &state.covers_dir) {
            updated.push(track);
        }
    }
    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    let favs = store.stored_favorites();
    for track in &mut updated {
        track.favorite = favs.contains(&track.id);
        track.play_count = store.play_count(&track.id);
        store.update_track(track);
    }
    Ok(updated)
}

#[tauri::command]
fn export_m3u(state: State<'_, Arc<AppState>>, id: String, dest: String) -> Result<usize, String> {
    let store = state.store.lock().map_err(|_| "store poisoned")?;
    let playlist = store
        .data
        .playlists
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| "playlist not found".to_string())?;

    let mut out = String::from("#EXTM3U\n");
    let mut count = 0usize;
    for track_id in &playlist.tracks {
        if let Some(track) = store.tracks.iter().find(|t| &t.id == track_id) {
            let secs = track.duration_ms / 1000;
            out.push_str(&format!(
                "#EXTINF:{secs},{} - {}\n{}\n",
                track.artist, track.title, track.path
            ));
            count += 1;
        }
    }
    fs::write(&dest, out).map_err(|e| e.to_string())?;
    Ok(count)
}

#[tauri::command(async)]
fn import_m3u(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    src: String,
) -> Result<M3uImportResult, String> {
    let src_path = Path::new(&src);
    let base_dir = src_path.parent().unwrap_or_else(|| Path::new("/"));
    let raw = fs::read_to_string(src_path).map_err(|e| e.to_string())?;
    let scope = app.asset_protocol_scope();

    let mut ids = Vec::new();
    let mut new_tracks = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let candidate = Path::new(trimmed);
        let joined = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            base_dir.join(candidate)
        };
        let Ok(canon) = fs::canonicalize(&joined) else {
            continue;
        };
        if !canon.is_file() || !library::is_audio(&canon) {
            continue;
        }
        let id = canon.to_string_lossy().to_string();
        let _ = scope.allow_file(&canon);
        let exists = {
            let store = state.store.lock().map_err(|_| "store poisoned")?;
            store.tracks.iter().any(|t| t.id == id)
        };
        if !exists && let Some(track) = library::read_track(&canon, &state.covers_dir) {
            new_tracks.push(track);
        }
        ids.push(id);
    }

    let name = src_path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Импорт")
        .to_string();

    let mut store = state.store.lock().map_err(|_| "store poisoned")?;
    let favs = store.stored_favorites();
    for track in &mut new_tracks {
        track.favorite = favs.contains(&track.id);
        track.play_count = store.play_count(&track.id);
        store.tracks.push(track.clone());
    }
    let playlist = store.create_playlist_with_tracks(&name, ids);
    let tracks = store.tracks.clone();
    Ok(M3uImportResult { playlist, tracks })
}

#[tauri::command(async)]
fn search_lyrics(artist: String, title: String) -> Result<Vec<LrclibCandidate>, String> {
    downloader::search_lrclib(&artist, &title)
}

#[tauri::command]
fn downloader_status() -> DownloaderStatus {
    downloader::status()
}

#[tauri::command(async)]
fn install_dependencies(
    app: AppHandle,
    reinstall: Option<bool>,
) -> Result<DownloaderStatus, String> {
    downloader::install_dependencies(&app, reinstall.unwrap_or(false))
}

#[tauri::command(async)]
fn search_remote(query: String) -> Result<Vec<RemoteSearchItem>, String> {
    downloader::search_remote(&query)
}

#[tauri::command]
fn cancel_import(state: State<'_, Arc<AppState>>, job_id: Option<String>) {
    if let Ok(guard) = state.import_cancels.lock() {
        match job_id.as_deref().filter(|s| !s.is_empty()) {
            Some(id) => {
                if let Some(flag) = guard.get(id) {
                    flag.store(true, Ordering::Relaxed);
                }
            }
            None => {
                for flag in guard.values() {
                    flag.store(true, Ordering::Relaxed);
                }
            }
        }
    }
}

#[tauri::command(async)]
fn import_media(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    args: ImportArgs,
) -> Result<ImportResult, String> {
    run_import_job(&app, &state, args)
}

pub(crate) fn run_import_job(
    app: &AppHandle,
    state: &AppState,
    args: ImportArgs,
) -> Result<ImportResult, String> {
    let job_id = args
        .job_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("job-{}", IMPORT_JOB_SEQ.fetch_add(1, Ordering::Relaxed)));
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut guard) = state.import_cancels.lock() {
        guard.insert(job_id.clone(), Arc::clone(&cancel));
    }
    let _cancel_guard = ImportCancelGuard {
        cancels: &state.import_cancels,
        job_id: job_id.clone(),
    };

    let norm_input = downloader::normalize_import_input(&args.input);
    if norm_input.is_empty() {
        return Err("Вставь ссылку или запрос".to_string());
    }

    let dup_mode = match args.duplicate_mode.as_str() {
        "replace" | "keep" | "mismatch" => args.duplicate_mode.as_str(),
        _ => "skip",
    };

    let base_dir: PathBuf = {
        if let Some(dir) = args
            .target_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            PathBuf::from(dir)
        } else {
            let store = state.store.lock().map_err(|_| "store poisoned")?;
            if let Some(first) = store.data.settings.folders.first() {
                PathBuf::from(first)
            } else {
                app.path()
                    .audio_dir()
                    .unwrap_or_else(|_| PathBuf::from("/tmp"))
                    .join("Phonon")
            }
        }
    };
    fs::create_dir_all(&base_dir).map_err(|e| e.to_string())?;
    let base_canon = fs::canonicalize(&base_dir).unwrap_or(base_dir.clone());

    let mut stats = ImportStats::default();
    let mut saved_paths: Vec<PathBuf> = Vec::new();
    let mut playlist_track_ids: Vec<String> = Vec::new();
    let mut failed: Vec<String> = Vec::new();

    let attempts = downloader::cookie_attempts(args.cookies_browser.as_deref());
    let is_url = norm_input.starts_with("http://") || norm_input.starts_with("https://");

    downloader::emit_progress(
        &app,
        &job_id,
        true,
        "Подготовка",
        &norm_input,
        0,
        1,
        2.0,
        &stats,
        Some(format!("Старт: {norm_input} (дубликаты: {dup_mode})")),
    );

    let collection_res: Result<downloader::RemoteCollection, String> = if is_url
        && let Some(ref meta) = args.meta
    {
        Ok(downloader::collection_from_search_meta(&norm_input, meta))
    } else if let Some((kind, id)) = downloader::parse_spotify_url(&norm_input) {
        downloader::emit_progress(
            &app,
            &job_id,
            true,
            "Spotify",
            "Читаю список треков…",
            0,
            1,
            4.0,
            &stats,
            Some("Читаю метаданные Spotify…".into()),
        );
        downloader::fetch_spotify(&kind, &id)
    } else if norm_input.contains("music.yandex.") {
        downloader::fetch_yandex_collection(&app, &job_id, &norm_input, &attempts, &stats)
    } else {
        let public_attempts = [(None, "YouTube".to_string())];
        let is_private_yt = {
            let lower = norm_input.to_ascii_lowercase();
            lower.contains("list=lm")
                || lower.contains("list=wl")
                || lower.contains("list=ll")
                || lower.contains("/library/")
        };
        let mut yt_attempts: Vec<(Option<String>, String)> = Vec::new();
        if is_url && !is_private_yt {
            // Try public YouTube/SoundCloud without cookies first to avoid slow DB locks & reload errors.
            yt_attempts.push((None, "Без cookies".to_string()));
            for item in &attempts {
                if item.0.is_some() {
                    yt_attempts.push(item.clone());
                }
            }
        }
        let (source, col_attempts): (String, &[(Option<String>, String)]) = if !is_url {
            (format!("ytsearch1:{norm_input} audio"), &public_attempts)
        } else if !is_private_yt {
            (norm_input.clone(), &yt_attempts)
        } else {
            (norm_input.clone(), &attempts)
        };
        downloader::resolve_yt_dlp_collection(&app, &job_id, &cancel, &source, col_attempts, &stats)
    };

    let collection = match collection_res {
        Ok(c) => c,
        Err(e) => {
            downloader::emit_progress(
                &app,
                &job_id,
                false,
                "Ошибка",
                "",
                0,
                0,
                0.0,
                &stats,
                Some(format!("✕ {e}")),
            );
            return Err(e);
        }
    };

    let total = collection.items.len().max(1);
    let target_dir = if collection.items.len() > 1 {
        base_canon.join(downloader::sanitize_folder_name(&collection.name))
    } else {
        base_canon.clone()
    };
    let created_playlist_name = collection.make_playlist.then(|| collection.name.clone());
    let active_cookie = collection.working_cookie.as_deref();

    downloader::emit_progress(
        &app,
        &job_id,
        true,
        "Список готов",
        &collection.name,
        0,
        total,
        5.0,
        &stats,
        Some(format!(
            "▶ «{}» — треков: {}{}",
            collection.name,
            collection.items.len(),
            active_cookie
                .map(|c| format!(" (cookies: {c})"))
                .unwrap_or_default()
        )),
    );

    // Build lookup index of current library tracks to catch duplicates reliably.
    let mut dup_index: std::collections::HashMap<String, Track> = {
        let store = state.store.lock().map_err(|_| "store poisoned")?;
        let mut map = std::collections::HashMap::new();
        for t in &store.tracks {
            for k in library::match_keys(&t.artist, &t.title) {
                map.entry(k).or_insert_with(|| t.clone());
            }
        }
        map
    };

    for (index, item) in collection.items.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            downloader::emit_progress(
                &app,
                &job_id,
                false,
                "Отменено",
                "",
                index,
                total,
                0.0,
                &stats,
                Some("⏹ Отменено пользователем".into()),
            );
            return Err("Загрузка отменена".to_string());
        }

        let label = format!("{} — {}", item.artist, item.title);
        let existing = library::match_keys(&item.artist, &item.title)
            .into_iter()
            .find_map(|k| dup_index.get(&k).cloned())
            .filter(|t| Path::new(&t.path).is_file());

        let mut mismatch_reason: Option<String> = None;
        if let Some(ref ex) = existing {
            match dup_mode {
                "skip" => {
                    stats.skipped += 1;
                    playlist_track_ids.push(ex.id.clone());
                    downloader::emit_progress(
                        &app,
                        &job_id,
                        true,
                        "Проверка дубликатов",
                        &label,
                        index + 1,
                        total,
                        100.0,
                        &stats,
                        Some(format!("⏭ Скип (уже в либе): {label}")),
                    );
                    continue;
                }
                "mismatch" => {
                    if let Some(reason) = downloader::detect_track_mismatch(ex, item) {
                        mismatch_reason = Some(reason);
                    } else {
                        stats.skipped += 1;
                        playlist_track_ids.push(ex.id.clone());
                        downloader::emit_progress(
                            &app,
                            &job_id,
                            true,
                            "Проверка дубликатов",
                            &label,
                            index + 1,
                            total,
                            100.0,
                            &stats,
                            Some(format!("⏭ Совпал: {label}")),
                        );
                        continue;
                    }
                }
                _ => {}
            }
        }

        let is_replacing = matches!(dup_mode, "replace" | "mismatch") && existing.is_some();
        if let (true, Some(ex)) = (is_replacing, existing.as_ref()) {
            let msg = if let Some(ref reason) = mismatch_reason {
                format!("↻ Несовпадение ({reason}): {label}")
            } else {
                format!("↻ Замена (обновление файла и обложки): {label}")
            };
            downloader::emit_progress(
                &app,
                &job_id,
                true,
                "Замена трека",
                &label,
                index,
                total,
                0.0,
                &stats,
                Some(msg),
            );
            library::invalidate_cover_cache(ex, &state.covers_dir);
        } else {
            downloader::emit_progress(
                &app,
                &job_id,
                true,
                "Скачивание",
                &label,
                index,
                total,
                0.0,
                &stats,
                None,
            );
        }

        let fallback_query = format!("ytsearch1:{} - {} audio", item.artist, item.title);
        let primary_src = item.direct_url.as_deref().unwrap_or(&fallback_query);
        let is_youtube_src = primary_src.starts_with("ytsearch")
            || primary_src.contains("youtube.com")
            || primary_src.contains("youtu.be");
        // Public YouTube/search downloads fail with cookies on yt-dlp ("The page needs to be reloaded");
        // download without cookies first and only fall back to cookies if auth/age-gate requires them.
        let primary_cookie = if is_youtube_src { None } else { active_cookie };

        let mut dl_res = downloader::run_yt_dlp(
            &app,
            &job_id,
            &cancel,
            &target_dir,
            primary_src,
            &args.format,
            primary_cookie,
            true,
            is_replacing,
            index,
            total,
            Some(&label),
            &stats,
        );

        let fallback_cookie = active_cookie.or_else(|| {
            is_youtube_src
                .then(|| attempts.iter().find_map(|(c, _)| c.as_deref()))
                .flatten()
        });
        if dl_res.is_err()
            && is_youtube_src
            && primary_cookie.is_none()
            && fallback_cookie.is_some()
            && !cancel.load(Ordering::Relaxed)
        {
            dl_res = downloader::run_yt_dlp(
                &app,
                &job_id,
                &cancel,
                &target_dir,
                primary_src,
                &args.format,
                fallback_cookie,
                true,
                is_replacing,
                index,
                total,
                Some(&label),
                &stats,
            );
        }

        let mut used_fallback = item.direct_url.is_none();
        if dl_res.is_err() && item.direct_url.is_some() && !cancel.load(Ordering::Relaxed) {
            downloader::emit_progress(
                &app,
                &job_id,
                true,
                "Резерв YouTube",
                &label,
                index,
                total,
                0.0,
                &stats,
                Some(format!("⚠ Не отдал напрямую, ищу на YouTube: {label}")),
            );
            used_fallback = true;
            dl_res = downloader::run_yt_dlp(
                &app,
                &job_id,
                &cancel,
                &target_dir,
                &fallback_query,
                &args.format,
                None,
                true,
                is_replacing,
                index,
                total,
                Some(&label),
                &stats,
            );
        }

        match dl_res {
            Ok(mut paths) => {
                if paths.is_empty() {
                    // File already existed when force_overwrite=false; try matching existing path cleanly.
                    if let Some(ref ex) = existing {
                        playlist_track_ids.push(ex.id.clone());
                        stats.skipped += 1;
                        downloader::emit_progress(
                            &app,
                            &job_id,
                            true,
                            "Пропуск файла",
                            &label,
                            index + 1,
                            total,
                            100.0,
                            &stats,
                            Some(format!("⏭ Файл уже на диске: {label}")),
                        );
                        continue;
                    }
                }
                for p in &paths {
                    if used_fallback || !item.title.is_empty() {
                        downloader::apply_clean_tags(p, item);
                    }
                    let canon_new = fs::canonicalize(p).unwrap_or_else(|_| p.clone());
                    let canon_str = canon_new.to_string_lossy().to_string();
                    playlist_track_ids.push(canon_str.clone());
                    if is_replacing && let Some(ref ex) = existing {
                        if ex.path != canon_str {
                            let _ = fs::remove_file(&ex.path);
                        }
                        library::invalidate_cover_cache(ex, &state.covers_dir);
                    }
                    if let Some(fresh) = library::read_track(&canon_new, &state.covers_dir) {
                        for k in library::match_keys(&fresh.artist, &fresh.title) {
                            dup_index.insert(k, fresh.clone());
                        }
                    }
                }
                if !paths.is_empty() {
                    if is_replacing {
                        stats.replaced += paths.len();
                        downloader::emit_progress(
                            &app,
                            &job_id,
                            true,
                            "Замена трека",
                            &label,
                            index + 1,
                            total,
                            100.0,
                            &stats,
                            Some(format!("✓ Заменён: {label}")),
                        );
                    } else {
                        stats.downloaded += paths.len();
                        downloader::emit_progress(
                            &app,
                            &job_id,
                            true,
                            "Скачано",
                            &label,
                            index + 1,
                            total,
                            100.0,
                            &stats,
                            Some(format!("✓ Скачан: {label}")),
                        );
                    }
                    saved_paths.append(&mut paths);
                }
            }
            Err(e) if e == "Загрузка отменена" => {
                downloader::emit_progress(
                    &app,
                    &job_id,
                    false,
                    "Отменено",
                    "",
                    index,
                    total,
                    0.0,
                    &stats,
                    Some("⏹ Отменено пользователем".into()),
                );
                return Err(e);
            }
            Err(e) => {
                stats.failed += 1;
                failed.push(label.clone());
                let short = e
                    .lines()
                    .last()
                    .unwrap_or(&e)
                    .chars()
                    .take(90)
                    .collect::<String>();
                downloader::emit_progress(
                    &app,
                    &job_id,
                    true,
                    "Ошибка трека",
                    &label,
                    index + 1,
                    total,
                    100.0,
                    &stats,
                    Some(format!("✕ {label}: {short}")),
                );
            }
        }
    }

    let _ = app
        .asset_protocol_scope()
        .allow_directory(&base_canon, true);
    let folder_str = base_canon.to_string_lossy().to_string();

    let mut playlist_id: Option<String> = None;
    {
        let mut store = state.store.lock().map_err(|_| "store poisoned")?;
        if !store.data.settings.folders.contains(&folder_str) {
            store.data.settings.folders.push(folder_str);
            store.data.settings.sanitize();
            store.save();
        }
        scan_into(&app, &state, &mut store);

        if let Some(pl_name) = created_playlist_name {
            playlist_track_ids.dedup();
            if !playlist_track_ids.is_empty() {
                let pl = store.create_playlist_with_tracks(&pl_name, playlist_track_ids);
                playlist_id = Some(pl.id);
            }
        }
    }

    let snapshot = state.snapshot();
    let canon_set: std::collections::BTreeSet<String> = saved_paths
        .iter()
        .map(|p| fs::canonicalize(p).unwrap_or_else(|_| p.clone()))
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    let imported_tracks: Vec<Track> = snapshot
        .tracks
        .iter()
        .filter(|t| canon_set.contains(&t.id))
        .cloned()
        .collect();

    downloader::emit_progress(
        &app,
        &job_id,
        false,
        "Готово",
        "",
        total,
        total,
        100.0,
        &stats,
        Some(format!(
            "✔ Завершено: новых {}, заменено {}, пропущено {}, ошибок {}",
            stats.downloaded, stats.replaced, stats.skipped, stats.failed
        )),
    );

    Ok(ImportResult {
        snapshot,
        imported_tracks,
        playlist_id,
        failed,
        skipped_count: stats.skipped,
        replaced_count: stats.replaced,
    })
}

#[tauri::command]
fn companion_status(
    state: State<'_, Arc<AppState>>,
    preferred_ip: Option<String>,
) -> companion::CompanionStatus {
    state.companion.status(preferred_ip)
}

#[tauri::command]
async fn companion_start(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    port: Option<u16>,
    preferred_ip: Option<String>,
) -> Result<companion::CompanionStatus, String> {
    companion::CompanionState::start(app, Arc::clone(&*state), port, preferred_ip).await
}

#[tauri::command]
fn companion_stop(state: State<'_, Arc<AppState>>) -> companion::CompanionStatus {
    state.companion.stop()
}

#[tauri::command]
fn companion_rotate_token(state: State<'_, Arc<AppState>>) -> companion::CompanionStatus {
    state.companion.rotate_token()
}

#[tauri::command]
fn companion_set_auto_start(
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> companion::CompanionStatus {
    state.companion.set_auto_start(enabled)
}

#[tauri::command]
fn companion_sync_state(state: State<'_, Arc<AppState>>, payload: serde_json::Value) {
    state.companion.sync_state(payload);
}

#[tauri::command]
fn companion_sync_pulse(state: State<'_, Arc<AppState>>, bass: f32, energy: f32, kick: f32) {
    state.companion.sync_pulse(bass, energy, kick);
}

#[tauri::command(async)]
fn airdrop_send(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    paths: Vec<String>,
    convert_compat: bool,
) -> Result<airdrop::AirdropResult, String> {
    airdrop::send_via_airdrop(&app, paths, convert_compat, &state.cache_dir)
}

#[tauri::command(async)]
fn read_clipboard_text() -> Result<String, String> {
    airdrop::read_clipboard_text()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder
            .plugin(tauri_plugin_process::init())
            .plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            migrate_legacy_data(&data_dir);
            install_panic_logger(&data_dir);
            let cache_dir = app.path().app_cache_dir()?;
            let covers_dir = cache_dir.join("covers");
            let lyrics_dir = cache_dir.join("lyrics");
            let bin_dir = data_dir.join("bin");
            fs::create_dir_all(&covers_dir)?;
            fs::create_dir_all(&lyrics_dir)?;
            let _ = fs::create_dir_all(&bin_dir);
            downloader::init_bin_dir(bin_dir);
            library::prune_legacy_covers(&covers_dir);

            let store = Store::load(&data_dir);
            let telemetry_on = store.data.settings.telemetry_enabled;
            let app_ver = app.package_info().version.to_string();

            let scope = app.asset_protocol_scope();
            let _ = scope.allow_directory(&covers_dir, true);
            for folder in &store.data.settings.folders {
                let _ = scope.allow_directory(folder, true);
            }

            telemetry::maybe_ping_async(data_dir.clone(), app_ver, telemetry_on);

            let companion = companion::CompanionState::load(&data_dir);
            let auto_start_companion = companion.auto_start_enabled();
            let app_state = Arc::new(AppState {
                store: Mutex::new(store),
                data_dir,
                cache_dir,
                covers_dir,
                lyrics_dir,
                import_cancels: Mutex::new(HashMap::new()),
                companion,
            });
            app.manage(Arc::clone(&app_state));

            if auto_start_companion {
                let handle = app.handle().clone();
                let st = Arc::clone(&app_state);
                tauri::async_runtime::spawn(async move {
                    if let Err(err) =
                        companion::CompanionState::start(handle, st, None, None).await
                    {
                        eprintln!("[companion] auto-start failed: {err}");
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            snapshot,
            rescan,
            add_folder,
            remove_folder,
            update_settings,
            toggle_favorite,
            create_playlist,
            delete_playlist,
            rename_playlist,
            add_to_playlist,
            remove_from_playlist,
            reveal,
            record_play,
            record_listen,
            listening_stats,
            get_lyrics,
            save_lyrics,
            search_lyrics,
            import_dropped,
            update_tags,
            batch_update_artist,
            export_m3u,
            import_m3u,
            downloader_status,
            install_dependencies,
            search_remote,
            cancel_import,
            import_media,
            lattice_managed,
            companion_status,
            companion_start,
            companion_stop,
            companion_rotate_token,
            companion_set_auto_start,
            companion_sync_state,
            companion_sync_pulse,
            airdrop_send,
            read_clipboard_text
        ])
        .run(tauri::generate_context!())
        .expect("error while running Phonon");
}
