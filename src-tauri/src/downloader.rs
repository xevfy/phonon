//! Remote music importer powered by `yt-dlp` + `ffmpeg` + Spotify embed JSON.
//!
//! Works out of the box with YouTube, YouTube Music, Yandex Music, SoundCloud,
//! Bandcamp, Spotify tracks/albums/playlists and plain search queries, emitting
//! live progress events to the webview.

use std::collections::BTreeSet;
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::library;
use crate::model::{LrclibCandidate, TagUpdate};

static APP_BIN_DIR: OnceLock<PathBuf> = OnceLock::new();
static DEPS_INSTALLING: AtomicBool = AtomicBool::new(false);

pub fn init_bin_dir(dir: PathBuf) {
    let _ = APP_BIN_DIR.set(dir);
}

pub fn app_bin_dir() -> Option<&'static PathBuf> {
    APP_BIN_DIR.get()
}

fn exe_name(base: &str) -> String {
    if cfg!(target_os = "windows") && !base.to_ascii_lowercase().ends_with(".exe") {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

pub(crate) fn curl_bin() -> &'static str {
    if cfg!(target_os = "windows") {
        "curl.exe"
    } else if Path::new("/usr/bin/curl").is_file() {
        "/usr/bin/curl"
    } else {
        "curl"
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCookieSource {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloaderStatus {
    pub available: bool,
    pub yt_dlp: bool,
    pub ffmpeg: bool,
    pub js_runtime: bool,
    pub js_runtime_name: Option<String>,
    pub os: String,
    pub arch: String,
    pub bin_dir: String,
    pub all_ready: bool,
    pub browsers: Vec<BrowserCookieSource>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DepProgress {
    pub running: bool,
    pub tool: String,
    pub label: String,
    pub step: String,
    pub percent: f32,
    pub done: usize,
    pub total: usize,
    pub bytes_done: u64,
    pub bytes_total: Option<u64>,
    pub log_line: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSearchItem {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub duration_secs: u64,
    pub url: String,
    pub thumbnail: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ImportStats {
    pub downloaded: usize,
    pub skipped: usize,
    pub replaced: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgress {
    pub job_id: String,
    pub running: bool,
    pub stage: String,
    pub title: String,
    pub done: usize,
    pub total: usize,
    pub percent: f32,
    pub downloaded: usize,
    pub skipped: usize,
    pub replaced: usize,
    pub failed: usize,
    pub log_line: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportTrackMeta {
    pub title: String,
    pub artist: String,
    #[serde(default)]
    pub duration_secs: Option<u64>,
    #[serde(default)]
    pub thumbnail: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportArgs {
    #[serde(default)]
    pub job_id: Option<String>,
    pub input: String,
    pub target_dir: Option<String>,
    pub format: String,
    pub cookies_browser: Option<String>,
    #[serde(default = "default_dup_mode")]
    pub duplicate_mode: String,
    #[serde(default)]
    pub meta: Option<ImportTrackMeta>,
}

fn default_dup_mode() -> String {
    "skip".to_string()
}

#[derive(Debug, Clone)]
pub struct RemoteTrackItem {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub direct_url: Option<String>,
    pub cover_url: Option<String>,
    pub duration_ms: Option<u64>,
    pub album_from_meta: bool,
    pub expect_square_cover: bool,
}

#[derive(Debug, Clone)]
pub struct RemoteCollection {
    pub name: String,
    pub make_playlist: bool,
    pub working_cookie: Option<String>,
    pub items: Vec<RemoteTrackItem>,
}

#[allow(clippy::too_many_arguments)]
pub fn emit_progress(
    app: &AppHandle,
    job_id: &str,
    running: bool,
    stage: &str,
    title: &str,
    done: usize,
    total: usize,
    percent: f32,
    stats: &ImportStats,
    log_line: Option<String>,
) {
    let _ = app.emit(
        "import:progress",
        ImportProgress {
            job_id: job_id.to_string(),
            running,
            stage: stage.to_string(),
            title: title.to_string(),
            done,
            total,
            percent,
            downloaded: stats.downloaded,
            skipped: stats.skipped,
            replaced: stats.replaced,
            failed: stats.failed,
            log_line,
        },
    );
}

pub fn find_bin(name: &str) -> Option<PathBuf> {
    let file = exe_name(name);
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(bin_dir) = app_bin_dir() {
        candidates.push(bin_dir.join(&file));
    }
    #[cfg(not(target_os = "windows"))]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin").join(&file));
        candidates.push(PathBuf::from("/usr/local/bin").join(&file));
        candidates.push(PathBuf::from("/usr/bin").join(&file));
    }
    if let Some(home) = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
    {
        candidates.push(home.join(".deno/bin").join(&file));
        candidates.push(home.join(".bun/bin").join(&file));
        candidates.push(home.join(".local/bin").join(&file));
    }
    for path in candidates {
        if path.is_file() {
            return Some(path);
        }
    }
    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            let p = dir.join(&file);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// Prefers a system (Homebrew/pip) `yt-dlp` script over the app-bundled
/// PyInstaller binary on Unix: the standalone macOS one-file binary unpacks on
/// every spawn (~14s cold/warm) whereas the Homebrew script starts in ~0.3s.
pub fn find_yt_dlp() -> Option<PathBuf> {
    #[cfg(not(target_os = "windows"))]
    {
        let file = exe_name("yt-dlp");
        let mut sys_candidates = vec![
            PathBuf::from("/opt/homebrew/bin").join(&file),
            PathBuf::from("/usr/local/bin").join(&file),
            PathBuf::from("/usr/bin").join(&file),
        ];
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            sys_candidates.push(home.join(".local/bin").join(&file));
        }
        for path in sys_candidates {
            if path.is_file() {
                return Some(path);
            }
        }
        if let Some(path_env) = std::env::var_os("PATH") {
            let app_dir = app_bin_dir();
            for dir in std::env::split_paths(&path_env) {
                if app_dir.is_some_and(|a| a.as_path() == dir.as_path()) {
                    continue;
                }
                let p = dir.join(&file);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    find_bin("yt-dlp")
}

pub fn find_js_runtime() -> Option<(&'static str, PathBuf)> {
    for rt in ["deno", "node", "bun"] {
        if let Some(path) = find_bin(rt) {
            return Some((rt, path));
        }
    }
    None
}

fn apply_js_runtime_arg(cmd: &mut Command) {
    if let Some((name, path)) = find_js_runtime() {
        cmd.args([
            "--js-runtimes",
            &format!("{name}:{}", path.to_string_lossy()),
        ]);
    }
}

fn non_empty_file(path: &Path) -> bool {
    path.is_file() && path.metadata().map(|m| m.len() > 0).unwrap_or(false)
}

fn collect_gecko_profiles(base: &Path, engine_label: &str, out: &mut Vec<BrowserCookieSource>) {
    let profiles_dir = base.join("Profiles");
    let root = if profiles_dir.is_dir() {
        &profiles_dir
    } else {
        base
    };
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut found: Vec<(SystemTime, PathBuf, String)> = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let db = dir.join("cookies.sqlite");
        if !non_empty_file(&db) {
            continue;
        }
        let mtime = db
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(UNIX_EPOCH);
        let raw_name = entry.file_name().to_string_lossy().to_string();
        let short = raw_name
            .split_once('.')
            .map(|(_, r)| r)
            .unwrap_or(&raw_name)
            .to_string();
        found.push((mtime, dir, short));
    }
    found.sort_by_key(|item| std::cmp::Reverse(item.0));
    for (idx, (_, dir, short)) in found.into_iter().enumerate() {
        let label = if idx == 0 {
            format!("{engine_label} ({short})")
        } else {
            format!("{engine_label} — {short}")
        };
        out.push(BrowserCookieSource {
            id: format!("firefox:{}", dir.to_string_lossy()),
            label,
        });
    }
}

fn collect_chromium_profiles(
    base: &Path,
    engine_id: &str,
    label_base: &str,
    use_abs_path: bool,
    out: &mut Vec<BrowserCookieSource>,
) {
    if !base.is_dir() {
        return;
    }
    let single = base.join("Cookies");
    if non_empty_file(&single) {
        let id = if use_abs_path {
            format!("{engine_id}:{}", base.to_string_lossy())
        } else {
            engine_id.to_string()
        };
        out.push(BrowserCookieSource {
            id,
            label: label_base.to_string(),
        });
        return;
    }

    let Ok(entries) = fs::read_dir(base) else {
        return;
    };
    let mut profiles = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name != "Default" && !name.starts_with("Profile ") {
            continue;
        }
        let dir = entry.path();
        if non_empty_file(&dir.join("Cookies")) {
            profiles.push((name, dir));
        }
    }
    profiles.sort_by(|a, b| a.0.cmp(&b.0));
    for (name, dir) in profiles {
        let id = if use_abs_path {
            format!("{engine_id}:{}", dir.to_string_lossy())
        } else if name == "Default" {
            engine_id.to_string()
        } else {
            format!("{engine_id}:{name}")
        };
        let label = if name == "Default" {
            label_base.to_string()
        } else {
            format!("{label_base} ({name})")
        };
        out.push(BrowserCookieSource { id, label });
    }
}

pub fn detect_cookie_browsers() -> Vec<BrowserCookieSource> {
    let mut out = Vec::new();
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return out;
    };

    #[cfg(target_os = "macos")]
    {
        let app_sup = home.join("Library/Application Support");
        // Gecko-based browsers first (direct SQLite read without Keychain prompt on macOS).
        collect_gecko_profiles(&app_sup.join("zen"), "Zen Browser", &mut out);
        collect_gecko_profiles(&app_sup.join("Firefox"), "Firefox", &mut out);

        // Chromium-based browsers.
        collect_chromium_profiles(
            &app_sup.join("Google/Chrome"),
            "chrome",
            "Google Chrome",
            false,
            &mut out,
        );
        collect_chromium_profiles(
            &app_sup.join("BraveSoftware/Brave-Browser"),
            "brave",
            "Brave",
            false,
            &mut out,
        );
        collect_chromium_profiles(
            &app_sup.join("Microsoft Edge"),
            "edge",
            "Microsoft Edge",
            false,
            &mut out,
        );
        collect_chromium_profiles(
            &app_sup.join("Vivaldi"),
            "vivaldi",
            "Vivaldi",
            false,
            &mut out,
        );
        collect_chromium_profiles(
            &app_sup.join("Chromium"),
            "chromium",
            "Chromium",
            false,
            &mut out,
        );
        collect_chromium_profiles(
            &app_sup.join("com.operasoftware.Opera"),
            "opera",
            "Opera",
            false,
            &mut out,
        );
        collect_chromium_profiles(
            &app_sup.join("Arc/User Data"),
            "chrome",
            "Arc",
            true,
            &mut out,
        );
        collect_chromium_profiles(
            &app_sup.join("Yandex/YandexBrowser"),
            "chrome",
            "Яндекс Браузер",
            true,
            &mut out,
        );

        // WebKit browsers (.binarycookies).
        let orion = home.join("Library/HTTPStorages/com.kagi.kagimacOS.binarycookies");
        if non_empty_file(&orion) {
            out.push(BrowserCookieSource {
                id: format!("safari:{}", orion.to_string_lossy()),
                label: "Orion".to_string(),
            });
        }
        let safari_c = home
            .join("Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies");
        let safari_l = home.join("Library/Cookies/Cookies.binarycookies");
        if non_empty_file(&safari_c) || non_empty_file(&safari_l) {
            out.push(BrowserCookieSource {
                id: "safari".to_string(),
                label: "Safari".to_string(),
            });
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        collect_gecko_profiles(&home.join(".mozilla/firefox"), "Firefox", &mut out);
        for (dir, id, label) in [
            (".config/google-chrome", "chrome", "Google Chrome"),
            (".config/BraveSoftware/Brave-Browser", "brave", "Brave"),
            (".config/chromium", "chromium", "Chromium"),
            (".config/microsoft-edge", "edge", "Microsoft Edge"),
            (".config/vivaldi", "vivaldi", "Vivaldi"),
        ] {
            collect_chromium_profiles(&home.join(dir), id, label, false, &mut out);
        }
    }

    let mut seen = BTreeSet::new();
    out.retain(|b| seen.insert(b.id.clone()));
    out
}

pub fn status() -> DownloaderStatus {
    let yt_dlp = find_yt_dlp().is_some();
    let ffmpeg = find_bin("ffmpeg").is_some();
    let js = find_js_runtime();
    let js_runtime = js.is_some();
    let js_runtime_name = js.map(|(n, _)| n.to_string());
    let bin_dir = app_bin_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    DownloaderStatus {
        available: yt_dlp && ffmpeg,
        yt_dlp,
        ffmpeg,
        js_runtime,
        js_runtime_name,
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        bin_dir,
        all_ready: yt_dlp && ffmpeg && js_runtime,
        browsers: detect_cookie_browsers(),
    }
}

pub fn search_remote(query: &str) -> Result<Vec<RemoteSearchItem>, String> {
    let yt_dlp = find_yt_dlp().ok_or_else(|| "yt-dlp не найден в системе".to_string())?;
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }

    let search_arg = if q.starts_with("http://") || q.starts_with("https://") {
        q.to_string()
    } else {
        format!("ytsearch10:{q}")
    };

    let mut cmd = Command::new(yt_dlp);
    cmd.env("PATH", augmented_path());
    cmd.args([
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        "--ignore-errors",
    ]);
    // Flat playlist search does not solve JS player challenges; skip JS runtime probing.
    cmd.arg(&search_arg);
    let output = cmd
        .output()
        .map_err(|e| format!("Не удалось запустить yt-dlp: {e}"))?;

    if !output.status.success() && output.stdout.is_empty() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "Поиск не дал результатов".to_string()
        } else {
            err
        });
    }

    let root: serde_json::Value =
        serde_json::from_slice(&output.stdout).map_err(|e| format!("Ошибка разбора JSON: {e}"))?;

    let mut out = Vec::new();
    let entries = root
        .get("entries")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_else(|| vec![root.clone()]);

    for entry in entries {
        let Some(duration) = entry.get("duration").and_then(|v| v.as_f64()) else {
            continue;
        };
        if duration <= 0.0 || duration > 2400.0 {
            continue;
        }
        let id = entry
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let title = entry
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Без названия")
            .to_string();
        let artist = entry
            .get("artist")
            .or_else(|| entry.get("uploader"))
            .or_else(|| entry.get("channel"))
            .and_then(|v| v.as_str())
            .unwrap_or("YouTube")
            .to_string();
        let url = entry
            .get("webpage_url")
            .or_else(|| entry.get("url"))
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| format!("https://www.youtube.com/watch?v={id}"));

        let thumbnail = entry
            .get("thumbnails")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.last())
            .and_then(|t| t.get("url"))
            .and_then(|v| v.as_str())
            .map(str::to_string);

        out.push(RemoteSearchItem {
            id,
            title,
            artist,
            duration_secs: duration.round() as u64,
            url,
            thumbnail,
        });
        if out.len() >= 8 {
            break;
        }
    }

    Ok(out)
}

pub fn parse_spotify_url(input: &str) -> Option<(String, String)> {
    let trimmed = input.trim();
    if !trimmed.contains("open.spotify.com/") {
        return None;
    }
    let without_query = trimmed.split(['?', '#']).next()?;
    let parts: Vec<&str> = without_query.split('/').filter(|s| !s.is_empty()).collect();
    for (idx, part) in parts.iter().enumerate() {
        if matches!(*part, "track" | "album" | "playlist")
            && let Some(id) = parts.get(idx + 1)
        {
            return Some(((*part).to_string(), (*id).to_string()));
        }
    }
    None
}

pub fn normalize_import_input(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("lm") || trimmed.eq_ignore_ascii_case("list=lm") {
        return "https://music.youtube.com/playlist?list=LM".to_string();
    }
    trimmed.to_string()
}

pub fn apply_cookie_arg(cmd: &mut Command, cookie: Option<&str>) {
    let Some(spec) = cookie
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "auto")
    else {
        return;
    };
    if let Some(file_path) = spec.strip_prefix("file:") {
        cmd.args(["--cookies", file_path]);
    } else {
        cmd.args(["--cookies-from-browser", spec]);
    }
}

pub fn cookie_attempts(cookies_browser: Option<&str>) -> Vec<(Option<String>, String)> {
    match cookies_browser.map(str::trim).filter(|s| !s.is_empty()) {
        None => vec![(None, "Без cookies".into())],
        Some("auto") => {
            let detected = detect_cookie_browsers();
            if detected.is_empty() {
                vec![(None, "Без cookies".into())]
            } else {
                detected
                    .into_iter()
                    .map(|b| (Some(b.id), b.label))
                    .collect()
            }
        }
        Some(spec) => {
            let label = if let Some(p) = spec.strip_prefix("file:") {
                Path::new(p)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("cookies.txt")
                    .to_string()
            } else {
                detect_cookie_browsers()
                    .into_iter()
                    .find(|b| b.id == spec)
                    .map(|b| b.label)
                    .unwrap_or_else(|| spec.to_string())
            };
            vec![(Some(spec.to_string()), label)]
        }
    }
}

struct TempCookieFile {
    path: PathBuf,
    delete_on_drop: bool,
}

impl Drop for TempCookieFile {
    fn drop(&mut self) {
        if self.delete_on_drop {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn find_yt_dlp_python(yt_dlp: &Path) -> Option<String> {
    let raw = fs::read(yt_dlp).ok()?;
    let end = raw
        .iter()
        .position(|&b| b == b'\n')
        .unwrap_or(raw.len().min(256));
    let line = std::str::from_utf8(&raw[..end]).ok()?.trim();
    let rest = line.strip_prefix("#!")?.trim();
    if let Some(after_env) = rest.strip_prefix("/usr/bin/env ") {
        let mut parts = after_env.split_whitespace();
        let first = parts.next()?;
        if first == "-S" {
            return parts.next().map(str::to_string);
        }
        return Some(first.to_string());
    }
    rest.split_whitespace().next().map(str::to_string)
}

fn augmented_path() -> OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(bin_dir) = app_bin_dir() {
        dirs.push(bin_dir.clone());
    }
    #[cfg(not(target_os = "windows"))]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    if let Some(home) = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
    {
        for rel in [".deno/bin", ".bun/bin", ".local/bin"] {
            let p = home.join(rel);
            if p.is_dir() {
                dirs.push(p);
            }
        }
    }
    if let Some(cur) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&cur));
    }
    std::env::join_paths(dirs)
        .unwrap_or_else(|_| OsString::from("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"))
}

fn export_netscape_cookies(spec: &str) -> Result<TempCookieFile, String> {
    if let Some(path) = spec.strip_prefix("file:") {
        let pb = PathBuf::from(path);
        if pb.is_file() {
            return Ok(TempCookieFile {
                path: pb,
                delete_on_drop: false,
            });
        }
        return Err(format!("Файл cookies не найден: {path}"));
    }

    let yt_dlp = find_yt_dlp().ok_or_else(|| "yt-dlp не найден".to_string())?;
    static COOKIE_SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = COOKIE_SEQ.fetch_add(1, Ordering::Relaxed);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!(
        "phonon_ck_{}_{nonce}_{seq}.txt",
        std::process::id()
    ));

    if let Some(python) = find_yt_dlp_python(&yt_dlp) {
        let script = concat!(
            "import os, sys, yt_dlp\n",
            "from yt_dlp.cookies import load_cookies\n",
            "_, _, _, opts = yt_dlp.parse_options(['--cookies-from-browser', sys.argv[1]])\n",
            "jar = load_cookies(None, opts['cookiesfrombrowser'], None)\n",
            "fd = os.open(sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)\n",
            "os.close(fd)\n",
            "jar.save(sys.argv[2], ignore_discard=True, ignore_expires=True)\n",
        );

        let out = Command::new(&python)
            .env("PATH", augmented_path())
            .args(["-c", script, spec])
            .arg(&tmp)
            .output()
            .map_err(|e| format!("Не удалось извлечь куки: {e}"))?;

        if out.status.success() && non_empty_file(&tmp) {
            return Ok(TempCookieFile {
                path: tmp,
                delete_on_drop: true,
            });
        }
        let _ = fs::remove_file(&tmp);
        if find_yt_dlp_python(&yt_dlp).is_some() {
            // Standalone fallback still worth attempting only when python couldn't import yt_dlp,
            // otherwise surface the real browser/keyring/TCC error immediately.
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            if !err.contains("No module named") {
                let short = err.lines().last().unwrap_or(&err);
                return Err(if short.is_empty() {
                    "Ошибка чтения кук браузера".to_string()
                } else {
                    short.to_string()
                });
            }
        }
    }

    // Standalone yt-dlp binary fallback (no external Python needed):
    // yt-dlp loads `--cookies-from-browser` into its jar and saves back to `--cookies` on exit.
    let dummy_html = std::env::temp_dir().join(format!(
        "phonon_ck_dummy_{}_{nonce}_{seq}.html",
        std::process::id()
    ));
    let _ = fs::write(&dummy_html, "<html></html>");
    let raw_path = dummy_html.to_string_lossy().replace('\\', "/");
    let file_url = if raw_path.starts_with('/') {
        format!("file://{raw_path}")
    } else {
        format!("file:///{raw_path}")
    };

    let out = Command::new(&yt_dlp)
        .env("PATH", augmented_path())
        .args([
            "--enable-file-urls",
            "--no-warnings",
            "--skip-download",
            "--simulate",
            "--cookies-from-browser",
            spec,
            "--cookies",
        ])
        .arg(&tmp)
        .arg(&file_url)
        .output();
    let _ = fs::remove_file(&dummy_html);

    let out = out.map_err(|e| format!("Не удалось извлечь куки: {e}"))?;
    if non_empty_file(&tmp) {
        return Ok(TempCookieFile {
            path: tmp,
            delete_on_drop: true,
        });
    }
    let _ = fs::remove_file(&tmp);
    let err = String::from_utf8_lossy(&out.stderr);
    let meaningful = err
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.contains("Unsupported URL:"))
        .unwrap_or("Ошибка чтения кук браузера");
    Err(meaningful.to_string())
}

enum YandexTarget {
    PlaylistUuid(String),
    UsersPlaylist(String, String),
    Album(String),
    Track(Option<String>, String),
    Artist(String),
    Likes,
}

fn parse_yandex_target(input: &str) -> Option<YandexTarget> {
    let trimmed = input.trim();
    if !trimmed.contains("music.yandex.") {
        return None;
    }
    let without_query = trimmed.split(['?', '#']).next()?;
    let after_scheme = without_query.split("://").nth(1).unwrap_or(without_query);
    let path = after_scheme.split_once('/').map(|(_, p)| p).unwrap_or("");
    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();

    if parts.is_empty() || matches!(parts[0], "collection" | "mylibrary" | "likes") {
        return Some(YandexTarget::Likes);
    }
    for (idx, part) in parts.iter().enumerate() {
        match *part {
            "playlists" | "playlist" => {
                if let Some(uuid) = parts.get(idx + 1) {
                    if idx >= 2 && parts[idx - 2] == "users" {
                        return Some(YandexTarget::UsersPlaylist(
                            parts[idx - 1].to_string(),
                            (*uuid).to_string(),
                        ));
                    }
                    return Some(YandexTarget::PlaylistUuid((*uuid).to_string()));
                }
            }
            "track" => {
                if let Some(tid) = parts.get(idx + 1) {
                    let aid =
                        (idx >= 2 && parts[idx - 2] == "album").then(|| parts[idx - 1].to_string());
                    return Some(YandexTarget::Track(aid, (*tid).to_string()));
                }
            }
            "album" => {
                if let Some(aid) = parts.get(idx + 1)
                    && parts.get(idx + 2) != Some(&"track")
                {
                    return Some(YandexTarget::Album((*aid).to_string()));
                }
            }
            "artist" => {
                if let Some(art_id) = parts.get(idx + 1) {
                    return Some(YandexTarget::Artist((*art_id).to_string()));
                }
            }
            _ => {}
        }
    }
    None
}

fn curl_yandex_json(url: &str, cookie_file: Option<&Path>) -> Result<serde_json::Value, String> {
    let mut cmd = Command::new(curl_bin());
    cmd.args([
        "-sL",
        "--max-time",
        "18",
        "-H",
        "Accept: application/json",
        "-H",
        "Accept-Language: ru-RU,ru;q=0.9",
        "-H",
        "Origin: https://music.yandex.ru",
        "-H",
        "Referer: https://music.yandex.ru/",
        "-A",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    ]);
    if let Some(jar) = cookie_file {
        cmd.arg("-b").arg(jar);
    }
    cmd.arg(url);
    let out = cmd.output().map_err(|e| format!("curl failed: {e}"))?;
    let json: serde_json::Value = serde_json::from_slice(&out.stdout)
        .map_err(|_| "Яндекс Музыка вернула не-JSON ответ".to_string())?;
    if let Some(err_name) = json.pointer("/error/name").and_then(|v| v.as_str()) {
        return Err(err_name.to_string());
    }
    Ok(json)
}

fn parse_yandex_track_obj(
    track: &serde_json::Value,
    fallback_album: &str,
) -> Option<RemoteTrackItem> {
    let title = track
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let artist = track
        .get("artists")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown artist".to_string());
    let first_album = track
        .get("albums")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first());
    let album_meta_title = first_album
        .and_then(|a| a.get("title"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let album_from_meta = album_meta_title.is_some();
    let album = album_meta_title
        .unwrap_or_else(|| {
            if fallback_album == "Яндекс Плейлист" {
                ""
            } else {
                fallback_album
            }
        })
        .to_string();
    let duration_ms = track
        .get("durationMs")
        .and_then(|v| v.as_u64())
        .filter(|&d| d > 0);
    let tid = track.get("id").and_then(|v| {
        v.as_str()
            .map(str::to_string)
            .or_else(|| v.as_u64().map(|n| n.to_string()))
    });
    let aid = first_album.and_then(|a| a.get("id")).and_then(|v| {
        v.as_u64()
            .map(|n| n.to_string())
            .or_else(|| v.as_str().map(str::to_string))
    });
    let direct_url = tid
        .zip(aid)
        .map(|(t, a)| format!("https://music.yandex.ru/album/{a}/track/{t}"));
    let cover_url = track
        .get("coverUri")
        .or_else(|| first_album.and_then(|a| a.get("coverUri")))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|uri| {
            let sized = uri.replace("%%", "1000x1000");
            if sized.starts_with("http://") || sized.starts_with("https://") {
                sized
            } else {
                format!("https://{sized}")
            }
        });
    Some(RemoteTrackItem {
        title,
        artist,
        album,
        direct_url,
        cover_url,
        duration_ms,
        album_from_meta,
        expect_square_cover: true,
    })
}

fn hydrate_yandex_track_entries(
    entries: &[serde_json::Value],
    fallback_album: &str,
    cookie_file: Option<&Path>,
) -> Vec<RemoteTrackItem> {
    let mut direct_items = Vec::new();
    let mut missing_ids = Vec::new();

    for entry in entries {
        let track_obj = entry.get("track").unwrap_or(entry);
        if let Some(item) = parse_yandex_track_obj(track_obj, fallback_album) {
            direct_items.push(item);
        } else if let Some(id_val) = track_obj.get("id").or_else(|| entry.get("id")) {
            let s = id_val
                .as_str()
                .map(str::to_string)
                .or_else(|| id_val.as_u64().map(|n| n.to_string()))
                .unwrap_or_default();
            if !s.is_empty() {
                missing_ids.push(s);
            }
        }
    }

    if !missing_ids.is_empty() {
        for chunk in missing_ids.chunks(80) {
            let joined = chunk.join(",");
            for host in ["api.music.yandex.ru", "api.music.yandex.net"] {
                let url = format!("https://{host}/tracks?track-ids={joined}");
                if let Ok(json) = curl_yandex_json(&url, cookie_file)
                    && let Some(arr) = json.get("result").and_then(|v| v.as_array())
                {
                    for t in arr {
                        if let Some(item) = parse_yandex_track_obj(t, fallback_album) {
                            direct_items.push(item);
                        }
                    }
                    break;
                }
            }
        }
    }
    direct_items
}

fn fetch_yandex_once(
    target: &YandexTarget,
    cookie_file: Option<&Path>,
) -> Result<(String, bool, Vec<RemoteTrackItem>), String> {
    let hosts = ["api.music.yandex.ru", "api.music.yandex.net"];
    let mut last_err = "Пустой ответ Яндекс Музыки".to_string();

    for host in hosts {
        let res: Result<(String, bool, Vec<RemoteTrackItem>), String> = match target {
            YandexTarget::PlaylistUuid(uuid) => {
                let url =
                    format!("https://{host}/playlist/{uuid}?rich-tracks=true&resume-stream=false");
                curl_yandex_json(&url, cookie_file).map(|json| {
                    let result = json.get("result").cloned().unwrap_or_default();
                    let name = result
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Яндекс Плейлист")
                        .to_string();
                    let entries = result
                        .get("tracks")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let items = hydrate_yandex_track_entries(&entries, &name, cookie_file);
                    (name, true, items)
                })
            }
            YandexTarget::UsersPlaylist(user, kind) => {
                let url = format!("https://{host}/users/{user}/playlists/{kind}?rich-tracks=true");
                curl_yandex_json(&url, cookie_file).map(|json| {
                    let result = json.get("result").cloned().unwrap_or_default();
                    let name = result
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Яндекс Плейлист")
                        .to_string();
                    let entries = result
                        .get("tracks")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let items = hydrate_yandex_track_entries(&entries, &name, cookie_file);
                    (name, true, items)
                })
            }
            YandexTarget::Album(aid) => {
                let url = format!("https://{host}/album/{aid}/with-tracks");
                curl_yandex_json(&url, cookie_file).map(|json| {
                    let result = json.get("result").cloned().unwrap_or_default();
                    let name = result
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Яндекс Альбом")
                        .to_string();
                    let mut entries = Vec::new();
                    if let Some(vols) = result.get("volumes").and_then(|v| v.as_array()) {
                        for vol in vols {
                            if let Some(arr) = vol.as_array() {
                                entries.extend(arr.iter().cloned());
                            }
                        }
                    }
                    let items = hydrate_yandex_track_entries(&entries, &name, cookie_file);
                    (name, false, items)
                })
            }
            YandexTarget::Track(aid, tid) => {
                let url = format!("https://{host}/tracks?track-ids={tid}");
                curl_yandex_json(&url, cookie_file).map(|json| {
                    let entries = json
                        .get("result")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let mut items = hydrate_yandex_track_entries(&entries, "", cookie_file);
                    if let (Some(a), Some(first)) = (aid.as_deref(), items.first_mut())
                        && first.direct_url.is_none()
                    {
                        first.direct_url =
                            Some(format!("https://music.yandex.ru/album/{a}/track/{tid}"));
                    }
                    let name = items.first().map(|i| i.title.clone()).unwrap_or_default();
                    (name, false, items)
                })
            }
            YandexTarget::Artist(art_id) => {
                let url = format!("https://{host}/artists/{art_id}/tracks?page-size=100");
                curl_yandex_json(&url, cookie_file).map(|json| {
                    let result = json.get("result").cloned().unwrap_or_default();
                    let entries = result
                        .get("tracks")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let items =
                        hydrate_yandex_track_entries(&entries, "Яндекс Музыка", cookie_file);
                    let name = items
                        .first()
                        .map(|i| i.artist.clone())
                        .unwrap_or_else(|| "Артист".into());
                    (name, true, items)
                })
            }
            YandexTarget::Likes => {
                let status_url = format!("https://{host}/account/status");
                match curl_yandex_json(&status_url, cookie_file) {
                    Ok(st) => {
                        let uid = st.pointer("/result/account/uid").and_then(|v| {
                            v.as_u64()
                                .map(|n| n.to_string())
                                .or_else(|| v.as_str().map(str::to_string))
                        });
                        if let Some(uid) = uid {
                            let likes_url = format!("https://{host}/users/{uid}/likes/tracks");
                            curl_yandex_json(&likes_url, cookie_file).map(|json| {
                                let entries = json
                                    .pointer("/result/library/tracks")
                                    .and_then(|v| v.as_array())
                                    .cloned()
                                    .unwrap_or_default();
                                let items = hydrate_yandex_track_entries(
                                    &entries,
                                    "Мне нравится",
                                    cookie_file,
                                );
                                ("Мне нравится (Яндекс Музыка)".to_string(), true, items)
                            })
                        } else {
                            Err("Нужна авторизация в Яндекс Музыке".to_string())
                        }
                    }
                    Err(e) => Err(e),
                }
            }
        };

        match res {
            Ok((name, make_pl, items)) if !items.is_empty() => return Ok((name, make_pl, items)),
            Ok(_) => {
                last_err =
                    "Треки не найдены (возможно приватный плейлист или нужна авторизация)".into()
            }
            Err(e) => last_err = e,
        }
    }

    Err(last_err)
}

pub fn fetch_yandex_collection(
    app: &AppHandle,
    job_id: &str,
    input: &str,
    cookie_attempts_list: &[(Option<String>, String)],
    stats: &ImportStats,
) -> Result<RemoteCollection, String> {
    let target =
        parse_yandex_target(input).ok_or_else(|| "Неизвестная ссылка Яндекс Музыки".to_string())?;
    let mut errors = Vec::new();

    for (cookie_spec, label) in cookie_attempts_list {
        emit_progress(
            app,
            job_id,
            true,
            "Яндекс Музыка",
            input,
            0,
            1,
            5.0,
            stats,
            Some(format!("Читаю Яндекс Музыку ({label})…")),
        );

        let jar_guard = match cookie_spec.as_deref() {
            Some(spec) => match export_netscape_cookies(spec) {
                Ok(g) => Some(g),
                Err(e) => {
                    errors.push(format!("{label}: {e}"));
                    continue;
                }
            },
            None => None,
        };

        match fetch_yandex_once(&target, jar_guard.as_ref().map(|g| g.path.as_path())) {
            Ok((name, make_playlist, items)) => {
                return Ok(RemoteCollection {
                    name,
                    make_playlist,
                    working_cookie: cookie_spec.clone(),
                    items,
                });
            }
            Err(e) => {
                errors.push(format!("{label}: {e}"));
            }
        }
    }

    let summary = errors.into_iter().take(3).collect::<Vec<_>>().join(" | ");
    Err(format!(
        "Яндекс Музыка не отдала плейлист ({summary}). Если стоит VPN вне РФ/СНГ — отключи или выбери браузер с активным входом / cookies.txt."
    ))
}

pub fn fetch_spotify(kind: &str, id: &str) -> Result<RemoteCollection, String> {
    let embed_url = format!("https://open.spotify.com/embed/{kind}/{id}");
    let out = Command::new(curl_bin())
        .args([
            "-sL",
            "--max-time",
            "20",
            "-A",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
            &embed_url,
        ])
        .output()
        .map_err(|e| format!("curl failed: {e}"))?;

    let html = String::from_utf8_lossy(&out.stdout);
    let marker = r#"<script id="__NEXT_DATA__" type="application/json">"#;
    let start = html
        .find(marker)
        .ok_or_else(|| "Не удалось прочитать метаданные Spotify (нет __NEXT_DATA__)".to_string())?
        + marker.len();
    let end = html[start..]
        .find("</script>")
        .ok_or_else(|| "Повреждённый JSON Spotify".to_string())?
        + start;

    let json: serde_json::Value =
        serde_json::from_str(&html[start..end]).map_err(|e| format!("JSON Spotify: {e}"))?;

    let entity = json
        .pointer("/props/pageProps/state/data/entity")
        .ok_or_else(|| "Spotify не вернул entity".to_string())?;

    let name = entity
        .get("name")
        .or_else(|| entity.get("title"))
        .and_then(|v| v.as_str())
        .unwrap_or("Spotify")
        .replace('\u{00a0}', " ");

    let entity_cover = entity
        .pointer("/visualIdentity/image/0/url")
        .or_else(|| entity.pointer("/coverArt/sources/0/url"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut items = Vec::new();
    if kind == "track" {
        let title = entity
            .get("title")
            .or_else(|| entity.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown")
            .replace('\u{00a0}', " ");
        let artist = entity
            .get("artists")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Unknown artist".to_string())
            .replace('\u{00a0}', " ");
        items.push(RemoteTrackItem {
            title,
            artist,
            album: name.clone(),
            direct_url: None,
            cover_url: entity_cover.clone(),
            duration_ms: entity
                .get("duration")
                .and_then(|v| v.as_u64())
                .filter(|&d| d > 0),
            album_from_meta: false,
            expect_square_cover: true,
        });
    } else if let Some(track_list) = entity.get("trackList").and_then(|v| v.as_array()) {
        let album_label = if kind == "album" {
            name.clone()
        } else {
            String::new()
        };
        let album_cover = (kind == "album").then(|| entity_cover.clone()).flatten();
        for item in track_list {
            let title = item
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .replace('\u{00a0}', " ")
                .trim()
                .to_string();
            let artist = item
                .get("subtitle")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .replace('\u{00a0}', " ")
                .trim()
                .to_string();
            if !title.is_empty() {
                items.push(RemoteTrackItem {
                    title,
                    artist: if artist.is_empty() {
                        "Unknown artist".to_string()
                    } else {
                        artist
                    },
                    album: album_label.clone(),
                    direct_url: None,
                    cover_url: album_cover.clone(),
                    duration_ms: item
                        .get("duration")
                        .and_then(|v| v.as_u64())
                        .filter(|&d| d > 0),
                    album_from_meta: kind == "album",
                    expect_square_cover: true,
                });
            }
        }
    }

    if items.is_empty() {
        return Err("В ссылке Spotify не нашлось треков".to_string());
    }

    Ok(RemoteCollection {
        name,
        make_playlist: kind == "playlist",
        working_cookie: None,
        items,
    })
}

fn clean_yt_artist(raw: &str) -> String {
    let t = raw.trim();
    t.strip_suffix(" - Topic")
        .or_else(|| t.strip_suffix(" – Topic"))
        .unwrap_or(t)
        .trim()
        .to_string()
}

fn parse_flat_yt_entry(entry: &serde_json::Value, fallback_album: &str) -> Option<RemoteTrackItem> {
    let raw_title = entry.get("title").and_then(|v| v.as_str()).map(str::trim)?;
    if raw_title.is_empty() || raw_title == "[Private video]" || raw_title == "[Deleted video]" {
        return None;
    }

    let mut artist = entry
        .get("artist")
        .or_else(|| entry.get("creator"))
        .or_else(|| entry.get("uploader"))
        .or_else(|| entry.get("channel"))
        .and_then(|v| v.as_str())
        .map(clean_yt_artist)
        .filter(|s| !s.is_empty() && s != "NA")
        .unwrap_or_default();

    let mut title = raw_title.to_string();
    if artist.is_empty() {
        for sep in [" — ", " – ", " - "] {
            if let Some((a, t)) = raw_title.split_once(sep)
                && !a.trim().is_empty()
                && !t.trim().is_empty()
            {
                artist = clean_yt_artist(a);
                title = t.trim().to_string();
                break;
            }
        }
    }
    if artist.is_empty() {
        artist = "YouTube".to_string();
    }

    let album_meta = entry
        .get("album")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "NA");
    let album_from_meta = album_meta.is_some();
    let album = album_meta.unwrap_or(fallback_album).to_string();
    let duration_ms = entry
        .get("duration")
        .and_then(|v| v.as_f64())
        .filter(|&d| d > 0.0)
        .map(|d| (d * 1000.0).round() as u64);
    let expect_square_cover = entry
        .get("thumbnails")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .filter_map(|t| {
                    let w = t.get("width")?.as_u64()?;
                    let h = t.get("height")?.as_u64()?;
                    (w > 0 && h > 0).then_some((w, h))
                })
                .max_by_key(|(w, h)| w * h)
        })
        .is_some_and(|(w, h)| {
            let max_d = w.max(h) as f32;
            let min_d = w.min(h).max(1) as f32;
            max_d / min_d <= 1.08
        });

    let id = entry.get("id").and_then(|v| v.as_str()).unwrap_or_default();
    let direct_url = entry
        .get("webpage_url")
        .or_else(|| entry.get("url"))
        .and_then(|v| v.as_str())
        .map(|u| {
            if u.starts_with("http://") || u.starts_with("https://") {
                u.to_string()
            } else {
                format!("https://www.youtube.com/watch?v={u}")
            }
        })
        .or_else(|| (!id.is_empty()).then(|| format!("https://www.youtube.com/watch?v={id}")));

    Some(RemoteTrackItem {
        title,
        artist,
        album,
        direct_url,
        cover_url: None,
        duration_ms,
        album_from_meta,
        expect_square_cover,
    })
}

pub fn collection_from_search_meta(url: &str, meta: &ImportTrackMeta) -> RemoteCollection {
    let raw_title = meta.title.trim();
    let mut artist = clean_yt_artist(&meta.artist);
    let mut title = if raw_title.is_empty() {
        "Без названия".to_string()
    } else {
        raw_title.to_string()
    };
    if artist.is_empty() || artist.eq_ignore_ascii_case("YouTube") {
        for sep in [" — ", " – ", " - "] {
            if let Some((a, t)) = title.split_once(sep)
                && !a.trim().is_empty()
                && !t.trim().is_empty()
            {
                artist = clean_yt_artist(a);
                title = t.trim().to_string();
                break;
            }
        }
    }
    if artist.is_empty() {
        artist = "YouTube".to_string();
    }
    let duration_ms = meta
        .duration_secs
        .filter(|&d| d > 0)
        .map(|d| d.saturating_mul(1000));
    let _ = &meta.thumbnail;
    RemoteCollection {
        name: title.clone(),
        make_playlist: false,
        working_cookie: None,
        items: vec![RemoteTrackItem {
            title,
            artist,
            album: String::new(),
            direct_url: Some(url.to_string()),
            // yt-dlp already embeds the thumbnail; skipping cover_url avoids a redundant curl fetch.
            cover_url: None,
            duration_ms,
            album_from_meta: false,
            expect_square_cover: false,
        }],
    }
}

pub fn resolve_yt_dlp_collection(
    app: &AppHandle,
    job_id: &str,
    cancel: &AtomicBool,
    source: &str,
    cookie_attempts_list: &[(Option<String>, String)],
    stats: &ImportStats,
) -> Result<RemoteCollection, String> {
    let yt_dlp = find_yt_dlp().ok_or_else(|| "yt-dlp не найден".to_string())?;
    let mut errors = Vec::new();

    for (cookie_spec, label) in cookie_attempts_list {
        emit_progress(
            app,
            job_id,
            true,
            "Чтение списка",
            source,
            0,
            1,
            4.0,
            stats,
            Some(format!("Читаю метаданные ({label})…")),
        );

        let mut cmd = Command::new(&yt_dlp);
        cmd.env("PATH", augmented_path());
        cmd.args([
            "--flat-playlist",
            "--dump-single-json",
            "--no-warnings",
            "--ignore-errors",
        ]);
        apply_js_runtime_arg(&mut cmd);
        apply_cookie_arg(&mut cmd, cookie_spec.as_deref());
        cmd.arg(source);
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Ошибка запуска yt-dlp: {e}"))?;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let out_handle = std::thread::spawn(move || -> Vec<u8> {
            let mut buf = Vec::new();
            if let Some(mut s) = stdout {
                let _ = std::io::Read::read_to_end(&mut s, &mut buf);
            }
            buf
        });

        let app_clone = app.clone();
        let job_clone = job_id.to_string();
        let stats_clone = stats.clone();
        let label_clone = label.clone();
        let err_handle = std::thread::spawn(move || -> String {
            let mut collected = Vec::new();
            let Some(err) = stderr else {
                return String::new();
            };
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                let t = line.trim().to_string();
                if t.is_empty() {
                    continue;
                }
                if t.contains("Downloading") || t.contains("Extracting") || t.contains("ERROR:") {
                    emit_progress(
                        &app_clone,
                        &job_clone,
                        true,
                        "Чтение списка",
                        &label_clone,
                        0,
                        1,
                        8.0,
                        &stats_clone,
                        Some(t.clone()),
                    );
                }
                collected.push(t);
                if collected.len() > 8 {
                    collected.remove(0);
                }
            }
            collected.join("\n")
        });

        loop {
            if cancel.load(Ordering::Relaxed) {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_handle.join();
                let _ = err_handle.join();
                return Err("Загрузка отменена".to_string());
            }
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => std::thread::sleep(Duration::from_millis(80)),
                Err(e) => return Err(format!("Ошибка yt-dlp: {e}")),
            }
        }

        let raw_out = out_handle.join().unwrap_or_default();
        let err_tail = err_handle.join().unwrap_or_default();

        if let Ok(root) = serde_json::from_slice::<serde_json::Value>(&raw_out) {
            let is_playlist = root.get("_type").and_then(|v| v.as_str()) == Some("playlist")
                || root.get("entries").and_then(|v| v.as_array()).is_some();
            let raw_name = root
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("Импорт")
                .trim();
            let name = if raw_name.eq_ignore_ascii_case("Liked Music") || source.contains("list=LM")
            {
                if raw_name.is_empty() || raw_name.eq_ignore_ascii_case("Liked Music") {
                    "Мне нравится (YouTube Music)".to_string()
                } else {
                    raw_name.to_string()
                }
            } else {
                raw_name.to_string()
            };

            let album_fallback = if is_playlist { "" } else { name.as_str() };
            let items: Vec<RemoteTrackItem> =
                if let Some(entries) = root.get("entries").and_then(|v| v.as_array()) {
                    entries
                        .iter()
                        .filter_map(|e| parse_flat_yt_entry(e, album_fallback))
                        .collect()
                } else {
                    parse_flat_yt_entry(&root, album_fallback)
                        .into_iter()
                        .collect()
                };

            if !items.is_empty() {
                return Ok(RemoteCollection {
                    name,
                    make_playlist: is_playlist && items.len() > 1,
                    working_cookie: cookie_spec.clone(),
                    items,
                });
            }
        }

        errors.push(format!(
            "{label}: {}",
            if err_tail.is_empty() {
                "пустой ответ / требуется вход"
            } else {
                &err_tail
            }
        ));
    }

    Err(errors.into_iter().take(3).collect::<Vec<_>>().join("\n"))
}

#[allow(clippy::too_many_arguments)]
pub fn run_yt_dlp(
    app: &AppHandle,
    job_id: &str,
    cancel: &AtomicBool,
    target_dir: &Path,
    source: &str,
    format: &str,
    cookie_spec: Option<&str>,
    is_single: bool,
    force_overwrite: bool,
    base_done: usize,
    base_total: usize,
    label_hint: Option<&str>,
    stats: &ImportStats,
) -> Result<Vec<PathBuf>, String> {
    let yt_dlp = find_yt_dlp().ok_or_else(|| "yt-dlp не найден".to_string())?;
    let ffmpeg_dir = find_bin("ffmpeg")
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .ok_or_else(|| "ffmpeg не найден".to_string())?;

    fs::create_dir_all(target_dir).map_err(|e| e.to_string())?;

    let fmt = match format {
        "mp3" | "opus" | "m4a" | "flac" => format,
        _ => "mp3",
    };

    let template = target_dir
        .join("%(artist,uploader,channel|Music)s - %(title)s.%(ext)s")
        .to_string_lossy()
        .to_string();

    let mut cmd = Command::new(yt_dlp);
    cmd.env("PATH", augmented_path());
    cmd.args([
        "--newline",
        "--ignore-errors",
        "--no-warnings",
        "--concurrent-fragments",
        "4",
        "--extract-audio",
        "--audio-format",
        fmt,
        "--audio-quality",
        "0",
        "--embed-thumbnail",
        "--convert-thumbnails",
        "jpg",
        "--embed-metadata",
        if force_overwrite {
            "--force-overwrites"
        } else {
            "--no-overwrites"
        },
        "--ffmpeg-location",
        &ffmpeg_dir.to_string_lossy(),
        "--print",
        "after_move:filepath",
        "-o",
        &template,
    ]);

    if is_single {
        cmd.arg("--no-playlist");
    } else {
        cmd.arg("--yes-playlist");
    }

    apply_js_runtime_arg(&mut cmd);
    apply_cookie_arg(&mut cmd, cookie_spec);

    cmd.arg(source);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Ошибка запуска yt-dlp: {e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let err_handle = std::thread::spawn(move || -> String {
        let Some(err) = stderr else {
            return String::new();
        };
        let mut collected = Vec::new();
        for line in BufReader::new(err).lines().map_while(Result::ok) {
            let trimmed = line.trim().to_string();
            if !trimmed.is_empty() {
                collected.push(trimmed);
                if collected.len() > 8 {
                    collected.remove(0);
                }
            }
        }
        collected.join("\n")
    });

    let app_clone = app.clone();
    let job_clone = job_id.to_string();
    let hint = label_hint.unwrap_or("Загрузка…").to_string();
    let stats_clone = stats.clone();
    let out_handle = std::thread::spawn(move || -> Vec<PathBuf> {
        let mut files = Vec::new();
        let Some(out) = stdout else {
            return files;
        };
        let mut item_done = base_done;
        let mut item_total = base_total.max(1);
        let mut cur_title = hint;

        for line in BufReader::new(out).lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some((idx, total)) = parse_item_progress(trimmed) {
                item_done = idx.saturating_sub(1);
                item_total = total.max(1);
                emit_progress(
                    &app_clone,
                    &job_clone,
                    true,
                    "Скачивание",
                    &cur_title,
                    item_done,
                    item_total,
                    0.0,
                    &stats_clone,
                    None,
                );
                continue;
            }
            if let Some(pct) = parse_percent(trimmed) {
                emit_progress(
                    &app_clone,
                    &job_clone,
                    true,
                    "Скачивание",
                    &cur_title,
                    item_done,
                    item_total,
                    pct,
                    &stats_clone,
                    None,
                );
                continue;
            }
            if let Some(dest) = trimmed
                .strip_prefix("[ExtractAudio] Destination: ")
                .or_else(|| trimmed.strip_prefix("[download] Destination: "))
            {
                if let Some(stem) = Path::new(dest).file_stem().and_then(|s| s.to_str()) {
                    cur_title = stem.to_string();
                }
                emit_progress(
                    &app_clone,
                    &job_clone,
                    true,
                    "Конвертация",
                    &cur_title,
                    item_done,
                    item_total,
                    100.0,
                    &stats_clone,
                    None,
                );
                continue;
            }
            if !trimmed.starts_with('[')
                && !trimmed.starts_with("WARNING:")
                && !trimmed.starts_with("ERROR:")
            {
                let path = PathBuf::from(trimmed);
                if path.is_file() && library::is_audio(&path) {
                    files.push(path);
                }
            }
        }
        files
    });

    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = out_handle.join();
            let _ = err_handle.join();
            return Err("Загрузка отменена".to_string());
        }
        match child.try_wait() {
            Ok(Some(_status)) => break,
            Ok(None) => std::thread::sleep(Duration::from_millis(80)),
            Err(e) => return Err(format!("Ошибка ожидания yt-dlp: {e}")),
        }
    }

    let files = out_handle.join().unwrap_or_default();
    let err_tail = err_handle.join().unwrap_or_default();

    if files.is_empty() && !err_tail.is_empty() {
        return Err(err_tail);
    }
    Ok(files)
}

pub fn apply_clean_tags(path: &Path, meta: &RemoteTrackItem) {
    let args = TagUpdate {
        path: path.to_string_lossy().to_string(),
        title: meta.title.clone(),
        artist: meta.artist.clone(),
        album: meta.album.clone(),
        album_artist: meta
            .artist
            .split(',')
            .next()
            .unwrap_or(&meta.artist)
            .trim()
            .to_string(),
        genre: None,
        year: None,
        track_no: None,
    };
    let _ = library::write_tags(&args);

    if let Some(ref cover_url) = meta.cover_url
        && let Ok(out) = Command::new(curl_bin())
            .args(["-fsL", "--max-time", "10", cover_url])
            .output()
        && out.status.success()
        && out.stdout.len() >= 1024
    {
        let _ = library::write_cover(path, &out.stdout);
    }
}

fn norm_strict(s: &str) -> String {
    s.trim()
        .replace(['\u{00a0}', '\t'], " ")
        .replace(['’', '‘'], "'")
        .replace(['«', '»', '“', '”'], "\"")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn is_placeholder_artist(s: &str) -> bool {
    matches!(
        norm_strict(s).as_str(),
        "" | "youtube" | "unknown" | "unknown artist" | "various artists" | "na"
    )
}

fn fmt_mmss(ms: u64) -> String {
    let total_secs = ms / 1000;
    format!("{:02}:{:02}", total_secs / 60, total_secs % 60)
}

fn parse_image_dimensions(data: &[u8]) -> Option<(u32, u32)> {
    // PNG: 8-byte signature + IHDR width/height at offsets 16..24
    if data.len() >= 24 && &data[0..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
        let h = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);
        return (w > 0 && h > 0).then_some((w, h));
    }

    // WebP (RIFF....WEBP)
    if data.len() >= 30 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        match &data[12..16] {
            b"VP8 " if data.len() >= 30 => {
                let w = (u16::from_le_bytes([data[26], data[27]]) as u32) & 0x3FFF;
                let h = (u16::from_le_bytes([data[28], data[29]]) as u32) & 0x3FFF;
                return (w > 0 && h > 0).then_some((w, h));
            }
            b"VP8L" if data.len() >= 25 => {
                let bits = u32::from_le_bytes([data[21], data[22], data[23], data[24]]);
                let w = (bits & 0x3FFF) + 1;
                let h = ((bits >> 14) & 0x3FFF) + 1;
                return Some((w, h));
            }
            b"VP8X" if data.len() >= 30 => {
                let w = 1 + u32::from_le_bytes([data[24], data[25], data[26], 0]);
                let h = 1 + u32::from_le_bytes([data[27], data[28], data[29], 0]);
                return Some((w, h));
            }
            _ => {}
        }
    }

    // JPEG: walk markers until SOF0..SOF15 (excluding DHT/DAC/JPG extensions)
    if data.len() >= 4 && data[0] == 0xFF && data[1] == 0xD8 {
        let mut i = 2usize;
        while i + 1 < data.len() {
            while i < data.len() && data[i] != 0xFF {
                i += 1;
            }
            while i < data.len() && data[i] == 0xFF {
                i += 1;
            }
            if i >= data.len() {
                break;
            }
            let marker = data[i];
            i += 1;
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if matches!(marker, 0x00 | 0x01 | 0xD0..=0xD8) {
                continue;
            }
            if i + 2 > data.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([data[i], data[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > data.len() {
                break;
            }
            if matches!(
                marker,
                0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
            ) && seg_len >= 7
            {
                let h = u16::from_be_bytes([data[i + 3], data[i + 4]]) as u32;
                let w = u16::from_be_bytes([data[i + 5], data[i + 6]]) as u32;
                return (w > 0 && h > 0).then_some((w, h));
            }
            i += seg_len;
        }
    }

    None
}

fn read_image_dimensions(path: &Path) -> Option<(u32, u32)> {
    let f = fs::File::open(path).ok()?;
    let mut buf = Vec::with_capacity(8192);
    f.take(65536).read_to_end(&mut buf).ok()?;
    parse_image_dimensions(&buf)
}

/// Compare an existing local library track against incoming remote metadata and
/// return a short Russian summary of mismatches, or `None` when they align.
pub fn detect_track_mismatch(
    existing: &crate::model::Track,
    item: &RemoteTrackItem,
) -> Option<String> {
    let mut reasons = Vec::new();

    if !is_placeholder_artist(&item.artist)
        && (is_placeholder_artist(&existing.artist)
            || norm_strict(&existing.artist) != norm_strict(&item.artist))
    {
        reasons.push("артист".to_string());
    }

    if !item.title.trim().is_empty() && norm_strict(&existing.title) != norm_strict(&item.title) {
        reasons.push("название".to_string());
    }

    if item.album_from_meta
        && !item.album.trim().is_empty()
        && norm_strict(&existing.album) != norm_strict(&item.album)
    {
        reasons.push("альбом".to_string());
    }

    if let Some(rem_ms) = item.duration_ms.filter(|&d| d > 0)
        && existing.duration_ms > 0
        && existing.duration_ms.abs_diff(rem_ms) > 4000
    {
        reasons.push(format!(
            "длит. {}≠{}",
            fmt_mmss(existing.duration_ms),
            fmt_mmss(rem_ms)
        ));
    }

    match existing.cover.as_deref().filter(|p| Path::new(p).is_file()) {
        None => reasons.push("нет обложки".to_string()),
        Some(cover_path) => {
            if let Some((w, h)) = read_image_dimensions(Path::new(cover_path)) {
                if w < 100 || h < 100 {
                    reasons.push(format!("мелкая обложка {w}×{h}"));
                } else if item.expect_square_cover {
                    let ratio = (w.max(h) as f32) / (w.min(h).max(1) as f32);
                    if ratio > 1.22 {
                        reasons.push(format!("обложка {w}×{h}≠1:1"));
                    }
                }
            }
        }
    }

    (!reasons.is_empty()).then(|| reasons.join(", "))
}

fn parse_item_progress(line: &str) -> Option<(usize, usize)> {
    let rest = line.strip_prefix("[download] Downloading item ")?;
    let (a, b) = rest.split_once(" of ")?;
    Some((a.trim().parse().ok()?, b.trim().parse().ok()?))
}

fn parse_percent(line: &str) -> Option<f32> {
    let rest = line.strip_prefix("[download]")?.trim_start();
    let pct_end = rest.find('%')?;
    rest[..pct_end].trim().parse::<f32>().ok()
}

pub fn sanitize_folder_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => ' ',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "Imported".to_string()
    } else {
        trimmed.to_string()
    }
}

fn clean_lyric_term(raw: &str) -> String {
    raw.replace(['?', '!', '"', '«', '»', '(', ')', '[', ']'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn curl_lrclib(params: &[(&str, &str)]) -> Result<Vec<LrclibCandidate>, String> {
    let mut cmd = Command::new(curl_bin());
    cmd.args([
        "-sG",
        "--max-time",
        "12",
        "-H",
        "User-Agent: Phonon/0.1.0",
        "https://lrclib.net/api/search",
    ]);
    for (k, v) in params {
        if !v.trim().is_empty() {
            cmd.args(["--data-urlencode", &format!("{k}={v}")]);
        }
    }
    let out = cmd.output().map_err(|e| format!("curl failed: {e}"))?;
    if !out.status.success() {
        return Err(format!("LRCLIB HTTP error ({})", out.status));
    }
    let parsed: Vec<LrclibCandidate> = serde_json::from_slice(&out.stdout).unwrap_or_default();
    Ok(parsed
        .into_iter()
        .filter(|c| {
            c.synced_lyrics
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                || c.plain_lyrics
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
        })
        .collect())
}

pub fn search_lrclib(artist: &str, title: &str) -> Result<Vec<LrclibCandidate>, String> {
    let artist = artist.trim();
    let title = title.trim();
    let mut all: Vec<LrclibCandidate> = Vec::new();

    if !artist.is_empty()
        && !title.is_empty()
        && let Ok(mut hits) = curl_lrclib(&[("artist_name", artist), ("track_name", title)])
    {
        all.append(&mut hits);
    }

    let clean_a = clean_lyric_term(artist);
    let clean_t = clean_lyric_term(title);
    let has_synced = |items: &[LrclibCandidate]| {
        items.iter().any(|c| {
            c.synced_lyrics
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
        })
    };

    // Also query broader `q` if exact tag search had no synced results yet.
    if all.is_empty() || !has_synced(&all) {
        let q = format!("{clean_a} {clean_t}").trim().to_string();
        if !q.is_empty()
            && let Ok(mut hits) = curl_lrclib(&[("q", &q)])
        {
            all.append(&mut hits);
        }
    }

    if (all.is_empty() || !has_synced(&all))
        && clean_t.chars().count() >= 2
        && let Ok(mut hits) = curl_lrclib(&[("q", &clean_t)])
    {
        all.append(&mut hits);
    }

    // Drop empty entries, deduplicate and strictly put synced LRC hits first.
    let mut seen = std::collections::BTreeSet::new();
    all.retain(|c| {
        let has_sync = c
            .synced_lyrics
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        let has_plain = c
            .plain_lyrics
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty());
        if !has_sync && !has_plain {
            return false;
        }
        let key = format!(
            "{}:{}:{}",
            c.id.unwrap_or(0),
            c.artist_name.to_lowercase(),
            c.track_name.to_lowercase()
        );
        seen.insert(key)
    });
    all.sort_by_key(|c| {
        if c.synced_lyrics
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        {
            0u8
        } else {
            1u8
        }
    });
    Ok(all)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum AssetKind {
    DirectBinary { target: &'static str },
    Zip { targets: Vec<&'static str> },
    TarXz { targets: Vec<&'static str> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DepAsset {
    tool: &'static str,
    label: &'static str,
    url: &'static str,
    kind: AssetKind,
}

fn assets_for_platform(
    os: &str,
    arch: &str,
    need_yt_dlp: bool,
    need_ffmpeg: bool,
    need_deno: bool,
) -> Result<Vec<DepAsset>, String> {
    let mut out = Vec::new();
    let is_arm = matches!(arch, "aarch64" | "arm64");

    if need_yt_dlp {
        let (url, target) = match (os, is_arm) {
            ("macos", _) => (
                "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos",
                "yt-dlp",
            ),
            ("windows", true) => (
                "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_arm64.exe",
                "yt-dlp.exe",
            ),
            ("windows", false) => (
                "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
                "yt-dlp.exe",
            ),
            ("linux", true) => (
                "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux_aarch64",
                "yt-dlp",
            ),
            ("linux", false) => (
                "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux",
                "yt-dlp",
            ),
            _ => {
                return Err(format!(
                    "Неподдерживаемая ОС для автоустановки: {os}/{arch}"
                ));
            }
        };
        out.push(DepAsset {
            tool: "yt-dlp",
            label: "yt-dlp",
            url,
            kind: AssetKind::DirectBinary { target },
        });
    }

    if need_ffmpeg {
        match (os, is_arm) {
            ("macos", true) => {
                out.push(DepAsset {
                    tool: "ffmpeg",
                    label: "FFmpeg",
                    url: "https://ffmpeg.martin-riedl.de/redirect/latest/macos/arm64/snapshot/ffmpeg.zip",
                    kind: AssetKind::Zip { targets: vec!["ffmpeg"] },
                });
                out.push(DepAsset {
                    tool: "ffmpeg",
                    label: "FFprobe",
                    url: "https://ffmpeg.martin-riedl.de/redirect/latest/macos/arm64/snapshot/ffprobe.zip",
                    kind: AssetKind::Zip { targets: vec!["ffprobe"] },
                });
            }
            ("macos", false) => {
                out.push(DepAsset {
                    tool: "ffmpeg",
                    label: "FFmpeg",
                    url: "https://ffmpeg.martin-riedl.de/redirect/latest/macos/amd64/snapshot/ffmpeg.zip",
                    kind: AssetKind::Zip { targets: vec!["ffmpeg"] },
                });
                out.push(DepAsset {
                    tool: "ffmpeg",
                    label: "FFprobe",
                    url: "https://ffmpeg.martin-riedl.de/redirect/latest/macos/amd64/snapshot/ffprobe.zip",
                    kind: AssetKind::Zip { targets: vec!["ffprobe"] },
                });
            }
            ("windows", true) => out.push(DepAsset {
                tool: "ffmpeg",
                label: "FFmpeg + FFprobe",
                url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-winarm64-gpl.zip",
                kind: AssetKind::Zip {
                    targets: vec!["ffmpeg.exe", "ffprobe.exe"],
                },
            }),
            ("windows", false) => out.push(DepAsset {
                tool: "ffmpeg",
                label: "FFmpeg + FFprobe",
                url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
                kind: AssetKind::Zip {
                    targets: vec!["ffmpeg.exe", "ffprobe.exe"],
                },
            }),
            ("linux", true) => out.push(DepAsset {
                tool: "ffmpeg",
                label: "FFmpeg + FFprobe",
                url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-gpl.tar.xz",
                kind: AssetKind::TarXz {
                    targets: vec!["ffmpeg", "ffprobe"],
                },
            }),
            ("linux", false) => out.push(DepAsset {
                tool: "ffmpeg",
                label: "FFmpeg + FFprobe",
                url: "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz",
                kind: AssetKind::TarXz {
                    targets: vec!["ffmpeg", "ffprobe"],
                },
            }),
            _ => return Err(format!("Неподдерживаемая ОС для FFmpeg: {os}/{arch}")),
        }
    }

    if need_deno {
        let url = match (os, is_arm) {
            ("macos", true) => {
                "https://github.com/denoland/deno/releases/latest/download/deno-aarch64-apple-darwin.zip"
            }
            ("macos", false) => {
                "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-apple-darwin.zip"
            }
            ("windows", true) => {
                "https://github.com/denoland/deno/releases/latest/download/deno-aarch64-pc-windows-msvc.zip"
            }
            ("windows", false) => {
                "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip"
            }
            ("linux", true) => {
                "https://github.com/denoland/deno/releases/latest/download/deno-aarch64-unknown-linux-gnu.zip"
            }
            ("linux", false) => {
                "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip"
            }
            _ => return Err(format!("Неподдерживаемая ОС для Deno: {os}/{arch}")),
        };
        let target = if os == "windows" { "deno.exe" } else { "deno" };
        out.push(DepAsset {
            tool: "deno",
            label: "Deno JS",
            url,
            kind: AssetKind::Zip {
                targets: vec![target],
            },
        });
    }

    Ok(out)
}

fn parse_last_content_length(raw_headers: &str) -> Option<u64> {
    let mut current: Option<u64> = None;
    let mut last: Option<u64> = None;
    let mut seen_header = false;
    for raw_line in raw_headers.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            if seen_header {
                last = current;
                current = None;
                seen_header = false;
            }
            continue;
        }
        if line.to_ascii_uppercase().starts_with("HTTP/") {
            current = None;
            seen_header = true;
            continue;
        }
        seen_header = true;
        if let Some((k, v)) = line.split_once(':')
            && k.trim().eq_ignore_ascii_case("content-length")
            && let Ok(len) = v.trim().parse::<u64>()
            && len > 0
        {
            current = Some(len);
        }
    }
    if seen_header { current } else { last }
}

fn probe_content_length(url: &str) -> Option<u64> {
    let out = Command::new(curl_bin())
        .args(["-sIL", "--max-time", "12", url])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    parse_last_content_length(&text)
}

struct DepsInstallGuard;
impl Drop for DepsInstallGuard {
    fn drop(&mut self) {
        DEPS_INSTALLING.store(false, Ordering::SeqCst);
    }
}

struct TempWorkDir(PathBuf);
impl Drop for TempWorkDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_dep_progress(
    app: &AppHandle,
    running: bool,
    tool: &str,
    label: &str,
    step: &str,
    percent: f32,
    done: usize,
    total: usize,
    bytes_done: u64,
    bytes_total: Option<u64>,
    log_line: Option<String>,
    error: Option<String>,
) {
    let _ = app.emit(
        "deps:progress",
        DepProgress {
            running,
            tool: tool.to_string(),
            label: label.to_string(),
            step: step.to_string(),
            percent,
            done,
            total,
            bytes_done,
            bytes_total,
            log_line,
            error,
        },
    );
}

fn install_binary_file(src: &Path, dest: &Path, verify_flag: &str) -> Result<(), String> {
    let part = dest.with_extension("part");
    fs::copy(src, &part).map_err(|e| format!("Не удалось записать {}: {e}", dest.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o755);
        fs::set_permissions(&part, perms)
            .map_err(|e| format!("chmod failed для {}: {e}", part.display()))?;
    }
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    fs::rename(&part, dest).map_err(|e| format!("Не удалось сохранить {}: {e}", dest.display()))?;

    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("/usr/bin/xattr")
            .args(["-d", "com.apple.quarantine"])
            .arg(dest)
            .output();
    }

    let check = Command::new(dest)
        .arg(verify_flag)
        .output()
        .map_err(|e| format!("Не удалось запустить {}: {e}", dest.display()))?;
    if !check.status.success() {
        return Err(format!(
            "Установленный файл {} вернул ошибку при проверке",
            dest.file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("binary")
        ));
    }
    Ok(())
}

fn unpack_zip(archive: &Path, dest_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    {
        if let Ok(out) = Command::new("tar.exe")
            .arg("-xf")
            .arg(archive)
            .arg("-C")
            .arg(dest_dir)
            .output()
        {
            if out.status.success() {
                return Ok(());
            }
        }
        let ps = format!(
            "Expand-Archive -Force -LiteralPath '{}' -DestinationPath '{}'",
            archive.to_string_lossy().replace('\'', "''"),
            dest_dir.to_string_lossy().replace('\'', "''")
        );
        let out = Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", &ps])
            .output()
            .map_err(|e| format!("Не удалось распаковать zip: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    #[cfg(not(target_os = "windows"))]
    {
        let unzip_cmd = if Path::new("/usr/bin/unzip").is_file() {
            "/usr/bin/unzip"
        } else {
            "unzip"
        };
        if let Ok(out) = Command::new(unzip_cmd)
            .arg("-oq")
            .arg(archive)
            .arg("-d")
            .arg(dest_dir)
            .output()
            && out.status.success()
        {
            return Ok(());
        }
        if let Ok(out) = Command::new("tar")
            .arg("-xf")
            .arg(archive)
            .arg("-C")
            .arg(dest_dir)
            .output()
            && out.status.success()
        {
            return Ok(());
        }
        let out = Command::new("python3")
            .args(["-m", "zipfile", "-e"])
            .arg(archive)
            .arg(dest_dir)
            .output()
            .map_err(|e| format!("Нечем распаковать .zip ({e})"))?;
        if out.status.success() {
            return Ok(());
        }
        Err("Ошибка распаковки .zip архива".to_string())
    }
}

fn unpack_tar_xz(archive: &Path, dest_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;
    let out = Command::new("tar")
        .arg("-xJf")
        .arg(archive)
        .arg("-C")
        .arg(dest_dir)
        .output()
        .map_err(|e| format!("Не удалось запустить tar: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "Ошибка распаковки .tar.xz".to_string()
        } else {
            err
        });
    }
    Ok(())
}

pub fn install_dependencies(app: &AppHandle, reinstall: bool) -> Result<DownloaderStatus, String> {
    if DEPS_INSTALLING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("Установка зависимостей уже выполняется".to_string());
    }
    let _guard = DepsInstallGuard;

    let bin_dir = app_bin_dir()
        .cloned()
        .ok_or_else(|| "Папка bin приложения не инициализирована".to_string())?;
    fs::create_dir_all(&bin_dir)
        .map_err(|e| format!("Не удалось создать папку {}: {e}", bin_dir.display()))?;

    let need_yt_dlp = reinstall || find_yt_dlp().is_none();
    let need_ffmpeg = reinstall || find_bin("ffmpeg").is_none() || find_bin("ffprobe").is_none();
    let need_deno = reinstall || find_js_runtime().is_none();

    let assets = assets_for_platform(
        std::env::consts::OS,
        std::env::consts::ARCH,
        need_yt_dlp,
        need_ffmpeg,
        need_deno,
    )?;

    if assets.is_empty() {
        let st = status();
        emit_dep_progress(
            app,
            false,
            "done",
            "Все зависимости установлены",
            "Готово",
            100.0,
            0,
            0,
            0,
            None,
            Some("Все компоненты уже найдены в системе".to_string()),
            None,
        );
        return Ok(st);
    }

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let work = TempWorkDir(
        std::env::temp_dir().join(format!("phonon_deps_{}_{nonce}", std::process::id())),
    );
    fs::create_dir_all(&work.0).map_err(|e| e.to_string())?;

    let total = assets.len();
    for (idx, asset) in assets.iter().enumerate() {
        let base_frac = idx as f32 / total as f32;
        let span_frac = 1.0 / total as f32;

        emit_dep_progress(
            app,
            true,
            asset.tool,
            asset.label,
            "Подключение…",
            base_frac * 100.0,
            idx,
            total,
            0,
            None,
            Some(format!("Загружаю {}…", asset.label)),
            None,
        );

        let bytes_total = probe_content_length(asset.url);
        let download_path = work.0.join(format!("asset_{idx}"));
        let err_path = work.0.join(format!("curl_{idx}.err"));

        let mut cmd = Command::new(curl_bin());
        cmd.args([
            "-fsSL",
            "--retry",
            "2",
            "--connect-timeout",
            "15",
            "--max-time",
            "600",
            "--stderr",
        ])
        .arg(&err_path)
        .arg("-o")
        .arg(&download_path)
        .arg(asset.url);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("Не удалось запустить curl для {}: {e}", asset.label);
                emit_dep_progress(
                    app,
                    false,
                    asset.tool,
                    asset.label,
                    "Ошибка",
                    base_frac * 100.0,
                    idx,
                    total,
                    0,
                    bytes_total,
                    None,
                    Some(msg.clone()),
                );
                return Err(msg);
            }
        };

        loop {
            let bytes_done = download_path.metadata().map(|m| m.len()).unwrap_or(0);
            let sub_frac = match bytes_total {
                Some(tot) if tot > 0 => (bytes_done as f32 / tot as f32).clamp(0.0, 0.96),
                _ => 0.35,
            };
            let pct = ((base_frac + span_frac * sub_frac * 0.85) * 100.0).clamp(1.0, 99.0);
            emit_dep_progress(
                app,
                true,
                asset.tool,
                asset.label,
                "Загрузка",
                pct,
                idx,
                total,
                bytes_done,
                bytes_total,
                None,
                None,
            );
            match child.try_wait() {
                Ok(Some(st)) => {
                    if !st.success() {
                        let curl_err = fs::read_to_string(&err_path).unwrap_or_default();
                        let short = curl_err
                            .lines()
                            .rev()
                            .map(str::trim)
                            .find(|l| !l.is_empty())
                            .unwrap_or("ошибка сети при скачивании");
                        let msg = format!("{}: {short}", asset.label);
                        emit_dep_progress(
                            app,
                            false,
                            asset.tool,
                            asset.label,
                            "Ошибка",
                            base_frac * 100.0,
                            idx,
                            total,
                            bytes_done,
                            bytes_total,
                            None,
                            Some(msg.clone()),
                        );
                        return Err(msg);
                    }
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(200)),
                Err(e) => {
                    let msg = format!("Ошибка ожидания {}: {e}", asset.label);
                    emit_dep_progress(
                        app,
                        false,
                        asset.tool,
                        asset.label,
                        "Ошибка",
                        base_frac * 100.0,
                        idx,
                        total,
                        bytes_done,
                        bytes_total,
                        None,
                        Some(msg.clone()),
                    );
                    return Err(msg);
                }
            }
        }

        let dl_size = download_path.metadata().map(|m| m.len()).unwrap_or(0);
        if dl_size < 64 * 1024 {
            let msg = format!("{}: скачанный файл слишком мал ({dl_size} Б)", asset.label);
            emit_dep_progress(
                app,
                false,
                asset.tool,
                asset.label,
                "Ошибка",
                base_frac * 100.0,
                idx,
                total,
                dl_size,
                bytes_total,
                None,
                Some(msg.clone()),
            );
            return Err(msg);
        }

        emit_dep_progress(
            app,
            true,
            asset.tool,
            asset.label,
            "Установка…",
            ((base_frac + span_frac * 0.90) * 100.0).clamp(1.0, 99.0),
            idx,
            total,
            dl_size,
            bytes_total.or(Some(dl_size)),
            Some(format!("Устанавливаю {}…", asset.label)),
            None,
        );

        let verify_flag = if asset.tool == "ffmpeg" {
            "-version"
        } else {
            "--version"
        };

        let install_res: Result<(), String> = match &asset.kind {
            AssetKind::DirectBinary { target } => {
                install_binary_file(&download_path, &bin_dir.join(target), verify_flag)
            }
            AssetKind::Zip { targets } | AssetKind::TarXz { targets } => {
                let unpack_dir = work.0.join(format!("unpack_{idx}"));
                let unpack_res = match &asset.kind {
                    AssetKind::TarXz { .. } => unpack_tar_xz(&download_path, &unpack_dir),
                    _ => unpack_zip(&download_path, &unpack_dir),
                };
                if let Err(e) = unpack_res {
                    Err(format!("{}: {e}", asset.label))
                } else {
                    let mut installed = 0usize;
                    for target in targets {
                        let found = walkdir::WalkDir::new(&unpack_dir)
                            .into_iter()
                            .filter_map(Result::ok)
                            .find(|e| {
                                e.file_type().is_file()
                                    && e.file_name()
                                        .to_str()
                                        .is_some_and(|n| n.eq_ignore_ascii_case(target))
                            })
                            .map(|e| e.into_path());
                        let Some(src_bin) = found else {
                            return Err(format!("В архиве {} не найден {target}", asset.label));
                        };
                        let flag = if target.starts_with("ff") {
                            "-version"
                        } else {
                            "--version"
                        };
                        install_binary_file(&src_bin, &bin_dir.join(target), flag)?;
                        installed += 1;
                    }
                    if installed == 0 {
                        Err(format!("Пустой архив {}", asset.label))
                    } else {
                        Ok(())
                    }
                }
            }
        };

        if let Err(msg) = install_res {
            emit_dep_progress(
                app,
                false,
                asset.tool,
                asset.label,
                "Ошибка",
                base_frac * 100.0,
                idx,
                total,
                dl_size,
                bytes_total,
                None,
                Some(msg.clone()),
            );
            return Err(msg);
        }

        emit_dep_progress(
            app,
            true,
            asset.tool,
            asset.label,
            "Установлено",
            ((idx + 1) as f32 / total as f32) * 100.0,
            idx + 1,
            total,
            dl_size,
            bytes_total.or(Some(dl_size)),
            Some(format!("✔ {} готов", asset.label)),
            None,
        );
    }

    let final_status = status();
    emit_dep_progress(
        app,
        false,
        "done",
        "Готово",
        "Готово",
        100.0,
        total,
        total,
        0,
        None,
        Some("✔ Все зависимости готовы к работе".to_string()),
        None,
    );
    Ok(final_status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Track;

    fn sample_track(cover: Option<String>) -> Track {
        Track {
            id: "/tmp/t.mp3".into(),
            path: "/tmp/t.mp3".into(),
            title: "Кошка".into(),
            artist: "Кишлак".into(),
            album: "Сборник".into(),
            album_artist: "Кишлак".into(),
            genre: None,
            year: None,
            track_no: None,
            duration_ms: 180_000,
            cover,
            codec: Some("mp3".into()),
            bitrate: Some(320),
            sample_rate: Some(44100),
            bit_depth: None,
            play_count: 0,
            favorite: false,
            added_at: 0,
        }
    }

    fn sample_remote() -> RemoteTrackItem {
        RemoteTrackItem {
            title: "Кошка".into(),
            artist: "Кишлак".into(),
            album: "Сборник".into(),
            direct_url: None,
            cover_url: None,
            duration_ms: Some(181_500),
            album_from_meta: true,
            expect_square_cover: false,
        }
    }

    fn png_header(w: u32, h: u32) -> Vec<u8> {
        let mut buf = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        buf.extend_from_slice(&w.to_be_bytes());
        buf.extend_from_slice(&h.to_be_bytes());
        buf
    }

    #[test]
    fn image_dims_parse_png_and_jpeg() {
        assert_eq!(
            parse_image_dimensions(&png_header(600, 600)),
            Some((600, 600))
        );
        let jpg = [
            0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x02,
            0xD0, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00,
        ];
        assert_eq!(parse_image_dimensions(&jpg), Some((1280, 720)));
    }

    #[test]
    fn mismatch_detects_missing_cover_duration_and_ratio() {
        let dir = std::env::temp_dir();
        let rect_cov = dir.join("phonon_test_rect.png");
        fs::write(&rect_cov, png_header(1280, 720)).unwrap();

        let sq_cov = dir.join("phonon_test_sq.png");
        fs::write(&sq_cov, png_header(500, 500)).unwrap();

        // Missing cover + duration drift -> mismatch
        let mut local = sample_track(None);
        local.duration_ms = 120_000;
        let mut remote = sample_remote();
        let reason = detect_track_mismatch(&local, &remote).unwrap();
        assert!(reason.contains("длит."));
        assert!(reason.contains("нет обложки"));

        // 16:9 cover when square expected -> mismatch
        local = sample_track(Some(rect_cov.to_string_lossy().into()));
        remote.expect_square_cover = true;
        let reason_cov = detect_track_mismatch(&local, &remote).unwrap();
        assert!(reason_cov.contains("1280×720"));

        // Clean match -> None
        local = sample_track(Some(sq_cov.to_string_lossy().into()));
        assert_eq!(detect_track_mismatch(&local, &remote), None);

        let _ = fs::remove_file(&rect_cov);
        let _ = fs::remove_file(&sq_cov);
    }

    #[test]
    fn platform_asset_matrix_covers_macos_windows_linux() {
        let mac_arm = assets_for_platform("macos", "aarch64", true, true, true).unwrap();
        assert_eq!(mac_arm.len(), 4);
        assert!(mac_arm[0].url.ends_with("/yt-dlp_macos"));
        assert!(mac_arm[1].url.contains("/macos/arm64/snapshot/ffmpeg.zip"));
        assert!(mac_arm[2].url.contains("/macos/arm64/snapshot/ffprobe.zip"));
        assert!(mac_arm[3].url.ends_with("/deno-aarch64-apple-darwin.zip"));

        let win_x64 = assets_for_platform("windows", "x86_64", true, true, true).unwrap();
        assert_eq!(win_x64.len(), 3);
        assert!(win_x64[0].url.ends_with("/yt-dlp.exe"));
        assert!(
            win_x64[1]
                .url
                .ends_with("/ffmpeg-master-latest-win64-gpl.zip")
        );
        assert!(win_x64[2].url.ends_with("/deno-x86_64-pc-windows-msvc.zip"));

        let lin_arm = assets_for_platform("linux", "aarch64", true, true, true).unwrap();
        assert_eq!(lin_arm.len(), 3);
        assert!(lin_arm[0].url.ends_with("/yt-dlp_linux_aarch64"));
        assert!(
            lin_arm[1]
                .url
                .ends_with("/ffmpeg-master-latest-linuxarm64-gpl.tar.xz")
        );
        assert!(
            lin_arm[2]
                .url
                .ends_with("/deno-aarch64-unknown-linux-gnu.zip")
        );
    }

    #[test]
    fn parses_last_redirect_content_length() {
        let hdr = "HTTP/2 302\r\nlocation: https://cdn.example/f.zip\r\ncontent-length: 19\r\n\r\nHTTP/2 200\r\ncontent-type: application/zip\r\ncontent-length: 38770795\r\n\r\n";
        assert_eq!(parse_last_content_length(hdr), Some(38_770_795));

        let no_len_final = "HTTP/2 302\r\ncontent-length: 19\r\n\r\nHTTP/2 200\r\ncontent-type: application/zip\r\n\r\n";
        assert_eq!(parse_last_content_length(no_len_final), None);
    }
}
