//! Native macOS AirDrop sharing with optional ffmpeg compatibility transcoding.
//!
//! Formats that iOS Files/Music cannot open natively (FLAC/OPUS/OGG/WMA) are
//! converted to AAC `.m4a` with embedded cover art in a temporary folder before
//! handing the file URLs to `NSSharingServiceNameSendViaAirDrop`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AirdropResult {
    pub sent_count: usize,
    pub transcoded_count: usize,
}

static AIRDROP_SEQ: AtomicU64 = AtomicU64::new(1);

#[cfg(target_os = "macos")]
const TRANSCODE_EXTS: &[&str] = &["flac", "opus", "ogg", "oga", "wma", "webm", "wv", "ape"];

#[cfg(target_os = "macos")]
fn needs_compat_transcode(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| TRANSCODE_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn cleanup_stale_dirs(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let cutoff = std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(30 * 60))
        .unwrap_or(std::time::UNIX_EPOCH);
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::now());
        if modified < cutoff {
            let _ = std::fs::remove_dir_all(p);
        }
    }
}

#[cfg(target_os = "macos")]
fn sanitize_filename_stem(path: &Path) -> String {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("track")
        .trim();
    let mut out = String::with_capacity(stem.len());
    for ch in stem.chars() {
        if matches!(ch, '/' | '\\' | ':' | '\0') {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    let clean = out.trim().trim_matches('.');
    if clean.is_empty() {
        "track".to_string()
    } else {
        clean.to_string()
    }
}

#[cfg(target_os = "macos")]
fn transcode_to_m4a(src: &Path, out_dir: &Path) -> Result<PathBuf, String> {
    use std::process::Command;

    let ffmpeg = crate::downloader::find_bin("ffmpeg")
        .ok_or_else(|| "FFmpeg не найден для конвертации в M4A".to_string())?;
    let stem = sanitize_filename_stem(src);
    let mut dest = out_dir.join(format!("{stem}.m4a"));
    let mut n = 2usize;
    while dest.exists() {
        dest = out_dir.join(format!("{stem} ({n}).m4a"));
        n += 1;
    }

    let run = |keep_cover: bool| -> std::io::Result<std::process::Output> {
        let mut cmd = Command::new(&ffmpeg);
        cmd.arg("-y").arg("-v").arg("error").arg("-i").arg(src);
        if keep_cover {
            cmd.args(["-map", "0:a:0", "-map", "0:v:0?", "-c:v", "copy"]);
        } else {
            cmd.args(["-map", "0:a:0", "-vn"]);
        }
        cmd.args([
            "-c:a",
            "aac",
            "-b:a",
            "256k",
            "-map_metadata",
            "0",
            "-movflags",
            "+faststart",
        ])
        .arg(&dest)
        .output()
    };

    let output = run(true).map_err(|e| format!("Не удалось запустить ffmpeg: {e}"))?;
    if !output.status.success() {
        let _ = std::fs::remove_file(&dest);
        let retry = run(false).map_err(|e| format!("Не удалось запустить ffmpeg: {e}"))?;
        if !retry.status.success() {
            let _ = std::fs::remove_file(&dest);
            let err = String::from_utf8_lossy(&retry.stderr).trim().to_string();
            return Err(if err.is_empty() {
                "Ошибка конвертации в M4A".to_string()
            } else {
                format!("Ошибка ffmpeg: {err}")
            });
        }
    }
    Ok(dest)
}

#[cfg(target_os = "macos")]
pub fn send_via_airdrop(
    app: &AppHandle,
    paths: Vec<String>,
    convert_compat: bool,
    cache_dir: &Path,
) -> Result<AirdropResult, String> {
    let mut prepared: Vec<PathBuf> = Vec::new();
    let mut transcoded_count = 0usize;
    let temp_root = cache_dir.join("airdrop");
    let _ = std::fs::create_dir_all(&temp_root);
    cleanup_stale_dirs(&temp_root);

    let seq = AIRDROP_SEQ.fetch_add(1, Ordering::Relaxed);
    let batch_dir = temp_root.join(format!("batch-{}-{}", std::process::id(), seq));

    for raw in paths {
        let path = PathBuf::from(&raw);
        if !path.is_file() {
            continue;
        }
        if convert_compat && needs_compat_transcode(&path) {
            std::fs::create_dir_all(&batch_dir)
                .map_err(|e| format!("Не удалось создать папку для AirDrop: {e}"))?;
            let m4a = transcode_to_m4a(&path, &batch_dir)?;
            prepared.push(m4a);
            transcoded_count += 1;
        } else {
            prepared.push(path);
        }
    }

    if prepared.is_empty() {
        return Err("Файлы не найдены на диске".to_string());
    }

    let sent_count = prepared.len();
    let (tx, rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);

    app.run_on_main_thread(move || {
        let res = (|| -> Result<(), String> {
            use objc2::rc::Retained;
            use objc2::runtime::AnyObject;
            use objc2_app_kit::{NSSharingService, NSSharingServiceNameSendViaAirDrop};
            use objc2_foundation::{NSArray, NSString, NSURL};

            let service = unsafe {
                NSSharingService::sharingServiceNamed(NSSharingServiceNameSendViaAirDrop)
            }
            .ok_or_else(|| "AirDrop недоступен на этом Mac".to_string())?;

            let mut objs: Vec<Retained<AnyObject>> = Vec::with_capacity(prepared.len());
            for p in &prepared {
                let s = p.to_string_lossy();
                let ns_path = NSString::from_str(&s);
                let url = NSURL::fileURLWithPath(&ns_path);
                let obj: Retained<AnyObject> = Retained::into_super(url).into();
                objs.push(obj);
            }
            let items: Retained<NSArray<AnyObject>> = NSArray::from_retained_slice(&objs);
            unsafe {
                if !service.canPerformWithItems(Some(&items)) {
                    return Err(
                        "AirDrop сейчас недоступен (проверь Wi-Fi и Bluetooth)".to_string(),
                    );
                }
                service.performWithItems(&items);
            }
            Ok(())
        })();
        let _ = tx.send(res);
    })
    .map_err(|e| format!("Не удалось открыть AirDrop: {e}"))?;

    rx.recv()
        .map_err(|_| "AirDrop не ответил".to_string())??;

    Ok(AirdropResult {
        sent_count,
        transcoded_count,
    })
}

#[cfg(not(target_os = "macos"))]
pub fn send_via_airdrop(
    _app: &AppHandle,
    _paths: Vec<String>,
    _convert_compat: bool,
    _cache_dir: &Path,
) -> Result<AirdropResult, String> {
    Err("AirDrop доступен только на macOS".to_string())
}

#[cfg(target_os = "macos")]
pub fn read_clipboard_text() -> Result<String, String> {
    let output = std::process::Command::new("/usr/bin/pbpaste")
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Ok(String::new());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(not(target_os = "macos"))]
pub fn read_clipboard_text() -> Result<String, String> {
    Ok(String::new())
}
