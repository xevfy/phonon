//! Local LAN HTTP + WebSocket companion server for iPhone / Safari PWA.
//!
//! Security model:
//! - Disabled until explicitly started (or opted into auto-start).
//! - Requires a CSPRNG token via `?t=`, `?token=`, `Authorization: Bearer`,
//!   or the `HttpOnly` session cookie set when opening `/?t=<token>`.
//! - Never serves raw filesystem paths: tracks/covers/lyrics are addressed by
//!   short FNV-1a hashes resolved strictly against the in-memory library list.

use std::collections::HashMap;
use std::fs;
use std::io::SeekFrom;
use std::net::{IpAddr, Ipv4Addr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::header::{
    ACCEPT_RANGES, AUTHORIZATION, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_TYPE, COOKIE, RANGE, SET_COOKIE,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use qrcode::QrCode;
use qrcode::render::svg;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, oneshot};
use tokio_util::io::ReaderStream;

use crate::downloader::ImportArgs;
use crate::model::{LyricsPayload, Track};
use crate::{AppState, library, read_lyrics_for_path, run_import_job};

const CONFIG_FILE: &str = "companion.json";
const DEFAULT_PORT: u16 = 47831;
const COOKIE_NAME: &str = "phonon_tok";
const COMPANION_HTML: &str = include_str!("companion.html");
const COMPANION_ICON: &[u8] = include_bytes!("../icons/128x128@2x.png");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CompanionConfig {
    pub token: String,
    pub port: u16,
    pub auto_start: bool,
    pub preferred_ip: Option<String>,
}

impl Default for CompanionConfig {
    fn default() -> Self {
        Self {
            token: generate_token(),
            port: DEFAULT_PORT,
            auto_start: false,
            preferred_ip: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastImportInfo {
    pub input: String,
    pub status: String, // "running" | "done" | "error"
    pub message: String,
    pub at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionStatus {
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub ip: String,
    pub ips: Vec<String>,
    pub url: String,
    pub mdns_host: Option<String>,
    pub mdns_url: Option<String>,
    pub shortcut_url: String,
    pub qr_svg: String,
    pub clients: usize,
    pub auto_start: bool,
    pub last_import: Option<LastImportInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CompanionImportedEvent {
    snapshot: crate::model::Snapshot,
    imported_tracks: Vec<Track>,
    playlist_id: Option<String>,
    play_now: bool,
    source: String,
}

struct RunningServer {
    port: u16,
    shutdown: oneshot::Sender<()>,
    kick_tx: broadcast::Sender<()>,
    #[cfg(target_os = "macos")]
    bonjour: Option<std::process::Child>,
}

pub struct CompanionState {
    config_path: PathBuf,
    config: Mutex<CompanionConfig>,
    server: Mutex<Option<RunningServer>>,
    latest_state: Mutex<Value>,
    last_import: Mutex<Option<LastImportInfo>>,
    state_tx: broadcast::Sender<String>,
    clients: AtomicUsize,
}

#[derive(Clone)]
struct HttpCtx {
    app: AppHandle,
    state: Arc<AppState>,
}

impl CompanionState {
    pub fn load(data_dir: &Path) -> Arc<Self> {
        let config_path = data_dir.join(CONFIG_FILE);
        let mut config: CompanionConfig = fs::read_to_string(&config_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        if config.token.len() < 16 {
            config.token = generate_token();
        }
        if config.port == 0 {
            config.port = DEFAULT_PORT;
        }
        let state = Arc::new(Self {
            config_path,
            config: Mutex::new(config),
            server: Mutex::new(None),
            latest_state: Mutex::new(json!({ "playing": false, "track": null, "queue": [] })),
            last_import: Mutex::new(None),
            state_tx: broadcast::channel(32).0,
            clients: AtomicUsize::new(0),
        });
        state.save_config();
        state
    }

    fn save_config(&self) {
        let cfg = self.config.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(parent) = self.config_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let Ok(raw) = serde_json::to_string_pretty(&cfg) else {
            return;
        };
        let tmp = self.config_path.with_extension("json.tmp");
        if fs::write(&tmp, raw).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
            }
            let _ = fs::rename(&tmp, &self.config_path);
        }
    }

    pub fn auto_start_enabled(&self) -> bool {
        self.config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .auto_start
    }

    pub fn token(&self) -> String {
        self.config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .token
            .clone()
    }

    pub fn status(&self, preferred_ip: Option<String>) -> CompanionStatus {
        let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref ip) = preferred_ip
            && !ip.trim().is_empty()
        {
            cfg.preferred_ip = Some(ip.trim().to_string());
        }
        let cfg_clone = cfg.clone();
        drop(cfg);
        if preferred_ip.is_some() {
            self.save_config();
        }

        let running_port = self
            .server
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|s| s.port);
        let running = running_port.is_some();
        let port = running_port.unwrap_or(cfg_clone.port);
        let ips = list_lan_ips();
        let mdns_host = local_mdns_host();
        let ip = cfg_clone
            .preferred_ip
            .as_deref()
            .filter(|want| {
                ips.iter().any(|candidate| candidate == want)
                    || mdns_host.as_deref() == Some(*want)
            })
            .map(str::to_string)
            .or_else(|| mdns_host.clone())
            .or_else(|| ips.first().cloned())
            .unwrap_or_else(|| "127.0.0.1".to_string());

        let url = format!("http://{ip}:{port}/?t={}", cfg_clone.token);
        let mdns_url = mdns_host
            .as_ref()
            .map(|h| format!("http://{h}:{port}/?t={}", cfg_clone.token));
        let shortcut_url = format!("http://{ip}:{port}/api/import?t={}", cfg_clone.token);
        let qr_svg = render_qr_svg(&url);
        let last_import = self
            .last_import
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        CompanionStatus {
            running,
            port,
            token: cfg_clone.token,
            ip,
            ips,
            url,
            mdns_host,
            mdns_url,
            shortcut_url,
            qr_svg,
            clients: self.clients.load(Ordering::Relaxed),
            auto_start: cfg_clone.auto_start,
            last_import,
        }
    }

    pub fn set_auto_start(&self, enabled: bool) -> CompanionStatus {
        {
            let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
            cfg.auto_start = enabled;
        }
        self.save_config();
        self.status(None)
    }

    pub fn rotate_token(&self) -> CompanionStatus {
        {
            let mut cfg = self.config.lock().unwrap_or_else(|e| e.into_inner());
            cfg.token = generate_token();
        }
        self.save_config();
        if let Some(srv) = self
            .server
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            let _ = srv.kick_tx.send(());
        }
        self.status(None)
    }

    pub fn sync_state(&self, mut payload: Value) {
        enrich_playback_state(&mut payload);
        let serialized = serde_json::to_string(&json!({ "type": "state", "data": payload }));
        {
            let mut latest = self.latest_state.lock().unwrap_or_else(|e| e.into_inner());
            *latest = payload;
        }
        if let Ok(msg) = serialized
            && self.clients.load(Ordering::Relaxed) > 0
        {
            let _ = self.state_tx.send(msg);
        }
    }

    fn set_last_import(&self, app: &AppHandle, info: LastImportInfo) {
        {
            let mut slot = self.last_import.lock().unwrap_or_else(|e| e.into_inner());
            *slot = Some(info.clone());
        }
        let _ = app.emit("companion:import", &info);
        if self.clients.load(Ordering::Relaxed) > 0
            && let Ok(msg) = serde_json::to_string(&json!({ "type": "import", "data": info }))
        {
            let _ = self.state_tx.send(msg);
        }
    }

    pub fn sync_pulse(&self, bass: f32, energy: f32, kick: f32) {
        if self.clients.load(Ordering::Relaxed) == 0 {
            return;
        }
        let b = (bass.clamp(0.0, 1.0) * 100.0).round() / 100.0;
        let e = (energy.clamp(0.0, 1.0) * 100.0).round() / 100.0;
        let k = (kick.clamp(0.0, 1.0) * 100.0).round() / 100.0;
        let msg = format!(r#"{{"type":"pulse","b":{b},"e":{e},"k":{k}}}"#);
        let _ = self.state_tx.send(msg);
    }

    pub fn stop(&self) -> CompanionStatus {
        let running = self.server.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(mut srv) = running {
            #[cfg(target_os = "macos")]
            if let Some(mut child) = srv.bonjour.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
            let _ = srv.kick_tx.send(());
            let _ = srv.shutdown.send(());
        }
        self.clients.store(0, Ordering::Relaxed);
        self.status(None)
    }

    pub async fn start(
        app: AppHandle,
        state: Arc<AppState>,
        port_override: Option<u16>,
        preferred_ip: Option<String>,
    ) -> Result<CompanionStatus, String> {
        {
            let comp = &state.companion;
            let already = comp
                .server
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some();
            if already {
                return Ok(comp.status(preferred_ip));
            }
        }

        let desired_port = port_override
            .filter(|p| *p > 0)
            .unwrap_or_else(|| {
                state
                    .companion
                    .config
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .port
            });

        let listener = match TcpListener::bind(("0.0.0.0", desired_port)).await {
            Ok(l) => l,
            Err(_) if port_override.is_none() => TcpListener::bind(("0.0.0.0", 0))
                .await
                .map_err(|e| format!("Не удалось открыть локальный порт: {e}"))?,
            Err(e) => return Err(format!("Порт {desired_port} занят: {e}")),
        };
        let bound_port = listener
            .local_addr()
            .map_err(|e| e.to_string())?
            .port();

        {
            let mut cfg = state
                .companion
                .config
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            cfg.port = bound_port;
            if let Some(ref ip) = preferred_ip
                && !ip.trim().is_empty()
            {
                cfg.preferred_ip = Some(ip.trim().to_string());
            }
        }
        state.companion.save_config();

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let (kick_tx, _) = broadcast::channel::<()>(4);

        let router = build_router(HttpCtx {
            app: app.clone(),
            state: Arc::clone(&state),
        });

        let comp_for_task = Arc::clone(&state.companion);
        tauri::async_runtime::spawn(async move {
            let server = axum::serve(listener, router).with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            });
            if let Err(err) = server.await {
                eprintln!("[companion] server error: {err}");
            }
            comp_for_task.clients.store(0, Ordering::Relaxed);
            let mut slot = comp_for_task.server.lock().unwrap_or_else(|e| e.into_inner());
            if slot.as_ref().is_some_and(|s| s.port == bound_port) {
                *slot = None;
            }
        });

        #[cfg(target_os = "macos")]
        let bonjour = std::process::Command::new("/usr/bin/dns-sd")
            .args([
                "-R",
                "Phonon",
                "_http._tcp",
                "local",
                &bound_port.to_string(),
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .ok();

        {
            let mut slot = state
                .companion
                .server
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *slot = Some(RunningServer {
                port: bound_port,
                shutdown: shutdown_tx,
                kick_tx,
                #[cfg(target_os = "macos")]
                bonjour,
            });
        }

        Ok(state.companion.status(None))
    }
}

fn build_router(ctx: HttpCtx) -> Router {
    Router::new()
        .route("/", get(serve_index))
        .route("/manifest.webmanifest", get(serve_manifest))
        .route("/icon.png", get(serve_icon))
        .route("/ws", get(ws_handler))
        .route("/api/state", get(api_state))
        .route("/api/library", get(api_library))
        .route("/api/lyrics/{sid}", get(api_lyrics))
        .route("/api/cover/{sid}", get(api_cover))
        .route("/api/stream/{sid}", get(api_stream))
        .route("/api/import", post(api_import))
        .route("/api/command", post(api_command))
        .with_state(ctx)
}

fn generate_token() -> String {
    let mut buf = [0u8; 16];
    if getrandom::fill(&mut buf).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seed = (nanos ^ (std::process::id() as u128)).to_le_bytes();
        buf.copy_from_slice(&seed);
    }
    let mut hex = String::with_capacity(buf.len() * 2);
    for b in buf {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn extract_cookie_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        let kv = part.trim();
        if let Some(val) = kv.strip_prefix(&format!("{COOKIE_NAME}="))
            && !val.is_empty()
        {
            return Some(val.to_string());
        }
    }
    None
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let val = raw.strip_prefix("Bearer ").or_else(|| raw.strip_prefix("bearer "))?;
    let trimmed = val.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

#[derive(Deserialize, Default)]
struct TokenQuery {
    #[serde(default)]
    t: Option<String>,
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    download: Option<String>,
}

fn is_authorized(ctx: &HttpCtx, headers: &HeaderMap, q: &TokenQuery) -> bool {
    let expected = ctx.state.companion.token();
    if let Some(tok) = q.t.as_deref().or(q.token.as_deref())
        && constant_time_eq(tok.as_bytes(), expected.as_bytes())
    {
        return true;
    }
    if let Some(tok) = extract_bearer_token(headers)
        && constant_time_eq(tok.as_bytes(), expected.as_bytes())
    {
        return true;
    }
    if let Some(tok) = extract_cookie_token(headers)
        && constant_time_eq(tok.as_bytes(), expected.as_bytes())
    {
        return true;
    }
    false
}

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [(CONTENT_TYPE, "application/json; charset=utf-8")],
        r#"{"error":"unauthorized"}"#,
    )
        .into_response()
}

fn short_track_id(track_id: &str) -> String {
    library::fnv1a_hex(track_id.as_bytes())
}

fn enrich_track_obj(obj: &mut serde_json::Map<String, Value>) {
    let Some(id) = obj.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
        return;
    };
    let sid = short_track_id(id);
    let has_cover = obj
        .get("hasCover")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    obj.insert("sid".into(), Value::String(sid.clone()));
    obj.insert(
        "streamUrl".into(),
        Value::String(format!("/api/stream/{sid}")),
    );
    obj.insert(
        "downloadUrl".into(),
        Value::String(format!("/api/stream/{sid}?download=1")),
    );
    if has_cover {
        obj.insert(
            "coverUrl".into(),
            Value::String(format!("/api/cover/{sid}")),
        );
    } else if !obj.contains_key("coverUrl") {
        obj.insert("coverUrl".into(), Value::Null);
    }
}

fn enrich_playback_state(payload: &mut Value) {
    let Some(root) = payload.as_object_mut() else {
        return;
    };
    if let Some(Value::Object(track)) = root.get_mut("track") {
        enrich_track_obj(track);
    }
    if let Some(Value::Array(queue)) = root.get_mut("queue") {
        for item in queue {
            if let Value::Object(obj) = item {
                enrich_track_obj(obj);
            }
        }
    }
}

fn resolve_track_by_sid(state: &AppState, sid: &str) -> Option<Track> {
    let store = state.store.lock().unwrap_or_else(|e| e.into_inner());
    store
        .tracks
        .iter()
        .find(|t| short_track_id(&t.id) == sid)
        .cloned()
}

async fn serve_index(
    State(ctx): State<HttpCtx>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let expected = ctx.state.companion.token();
    let supplied = q.t.as_deref().or(q.token.as_deref());
    let mut resp = Html(COMPANION_HTML).into_response();
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));

    if let Some(tok) = supplied
        && constant_time_eq(tok.as_bytes(), expected.as_bytes())
    {
        let cookie_val = format!(
            "{COOKIE_NAME}={expected}; Path=/; Max-Age=315360000; SameSite=Lax; HttpOnly"
        );
        if let Ok(hv) = HeaderValue::from_str(&cookie_val) {
            resp.headers_mut().insert(SET_COOKIE, hv);
        }
    } else if extract_cookie_token(&headers)
        .is_some_and(|tok| constant_time_eq(tok.as_bytes(), expected.as_bytes()))
    {
        // Existing valid cookie already set.
    }
    resp
}

async fn serve_manifest(
    State(ctx): State<HttpCtx>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    let start_url = if is_authorized(&ctx, &headers, &q) {
        format!("/?t={}", ctx.state.companion.token())
    } else {
        "/".to_string()
    };
    let manifest = json!({
        "name": "Phonon Companion",
        "short_name": "Phonon",
        "description": "Пульт, стрим и караоке-экран для Phonon на Mac",
        "start_url": start_url,
        "display": "standalone",
        "orientation": "any",
        "background_color": "#141218",
        "theme_color": "#141218",
        "icons": [
            { "src": "/icon.png", "sizes": "256x256", "type": "image/png" }
        ]
    });
    (
        StatusCode::OK,
        [
            (CONTENT_TYPE, "application/manifest+json; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        manifest.to_string(),
    )
        .into_response()
}

async fn serve_icon() -> Response {
    (
        StatusCode::OK,
        [
            (CONTENT_TYPE, "image/png"),
            (CACHE_CONTROL, "public, max-age=86400"),
        ],
        COMPANION_ICON,
    )
        .into_response()
}

async fn api_state(
    State(ctx): State<HttpCtx>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if !is_authorized(&ctx, &headers, &q) {
        return unauthorized();
    }
    let snapshot = ctx
        .state
        .companion
        .latest_state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let last_import = ctx
        .state
        .companion
        .last_import
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    (
        StatusCode::OK,
        [
            (CONTENT_TYPE, "application/json; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        json!({ "state": snapshot, "lastImport": last_import }).to_string(),
    )
        .into_response()
}

async fn api_library(
    State(ctx): State<HttpCtx>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if !is_authorized(&ctx, &headers, &q) {
        return unauthorized();
    }
    let needle = q
        .q
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_lowercase();

    let (tracks, playlists) = {
        let store = ctx.state.store.lock().unwrap_or_else(|e| e.into_inner());
        let tracks: Vec<Value> = store
            .tracks
            .iter()
            .filter(|t| {
                if needle.is_empty() {
                    return true;
                }
                t.title.to_lowercase().contains(&needle)
                    || t.artist.to_lowercase().contains(&needle)
                    || t.album.to_lowercase().contains(&needle)
            })
            .map(|t| {
                let sid = short_track_id(&t.id);
                json!({
                    "id": t.id,
                    "sid": sid,
                    "title": t.title,
                    "artist": t.artist,
                    "album": t.album,
                    "durationMs": t.duration_ms,
                    "codec": t.codec,
                    "bitrate": t.bitrate,
                    "favorite": t.favorite,
                    "coverUrl": t.cover.as_ref().map(|_| format!("/api/cover/{sid}")),
                    "streamUrl": format!("/api/stream/{sid}"),
                    "downloadUrl": format!("/api/stream/{sid}?download=1"),
                })
            })
            .collect();

        let id_to_sid: HashMap<&str, String> = store
            .tracks
            .iter()
            .map(|t| (t.id.as_str(), short_track_id(&t.id)))
            .collect();

        let playlists: Vec<Value> = store
            .data
            .playlists
            .iter()
            .map(|p| {
                let track_sids: Vec<String> = p
                    .tracks
                    .iter()
                    .filter_map(|tid| id_to_sid.get(tid.as_str()).cloned())
                    .collect();
                json!({
                    "id": p.id,
                    "name": p.name,
                    "count": track_sids.len(),
                    "trackSids": track_sids,
                })
            })
            .collect();

        (tracks, playlists)
    };

    (
        StatusCode::OK,
        [
            (CONTENT_TYPE, "application/json; charset=utf-8"),
            (CACHE_CONTROL, "no-store"),
        ],
        json!({ "tracks": tracks, "playlists": playlists }).to_string(),
    )
        .into_response()
}

async fn api_lyrics(
    State(ctx): State<HttpCtx>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    AxumPath(sid): AxumPath<String>,
) -> Response {
    if !is_authorized(&ctx, &headers, &q) {
        return unauthorized();
    }
    let Some(track) = resolve_track_by_sid(&ctx.state, &sid) else {
        return (StatusCode::NOT_FOUND, "track not found").into_response();
    };
    let payload: LyricsPayload = read_lyrics_for_path(&ctx.state.lyrics_dir, &track.path);
    (
        StatusCode::OK,
        [(CONTENT_TYPE, "application/json; charset=utf-8")],
        serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into()),
    )
        .into_response()
}

async fn api_cover(
    State(ctx): State<HttpCtx>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    AxumPath(sid): AxumPath<String>,
) -> Response {
    if !is_authorized(&ctx, &headers, &q) {
        return unauthorized();
    }
    let Some(track) = resolve_track_by_sid(&ctx.state, &sid) else {
        return (StatusCode::NOT_FOUND, "track not found").into_response();
    };
    let Some(cover_path) = track.cover else {
        return (StatusCode::NOT_FOUND, "no cover").into_response();
    };
    let Ok(bytes) = tokio::fs::read(&cover_path).await else {
        return (StatusCode::NOT_FOUND, "cover missing").into_response();
    };
    let mime = match Path::new(&cover_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        _ => "image/jpeg",
    };
    (
        StatusCode::OK,
        [
            (CONTENT_TYPE, mime),
            (CACHE_CONTROL, "private, max-age=86400"),
        ],
        bytes,
    )
        .into_response()
}

fn audio_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("mp3") => "audio/mpeg",
        Some("m4a") | Some("mp4") | Some("alac") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("flac") => "audio/flac",
        Some("wav") => "audio/wav",
        Some("ogg") | Some("oga") => "audio/ogg",
        Some("opus") => "audio/ogg; codecs=opus",
        Some("webm") => "audio/webm",
        Some("aiff") | Some("aif") => "audio/aiff",
        _ => "application/octet-stream",
    }
}

fn parse_byte_range(header: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_s.is_empty() {
        total - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn content_disposition_attachment(track: &Track, path: &Path) -> String {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("mp3");
    let raw_name = if track.artist.trim().is_empty() {
        format!("{}.{}", track.title.trim(), ext)
    } else {
        format!("{} - {}.{}", track.artist.trim(), track.title.trim(), ext)
    };
    let ascii_fallback: String = raw_name
        .chars()
        .map(|c| {
            if c.is_ascii() && !matches!(c, '"' | '\\' | '/' | ':' | ';' | '\r' | '\n') {
                c
            } else if c.is_whitespace() {
                ' '
            } else {
                '_'
            }
        })
        .collect();
    let mut encoded = String::new();
    for b in raw_name.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.') {
            encoded.push(*b as char);
        } else {
            encoded.push_str(&format!("%{b:02X}"));
        }
    }
    format!(r#"attachment; filename="{ascii_fallback}"; filename*=UTF-8''{encoded}"#)
}

async fn api_stream(
    State(ctx): State<HttpCtx>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    AxumPath(sid): AxumPath<String>,
) -> Response {
    if !is_authorized(&ctx, &headers, &q) {
        return unauthorized();
    }
    let Some(track) = resolve_track_by_sid(&ctx.state, &sid) else {
        return (StatusCode::NOT_FOUND, "track not found").into_response();
    };
    let path = PathBuf::from(&track.path);
    let Ok(mut file) = tokio::fs::File::open(&path).await else {
        return (StatusCode::NOT_FOUND, "file missing").into_response();
    };
    let Ok(meta) = file.metadata().await else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "stat failed").into_response();
    };
    let total = meta.len();
    let mime = audio_mime(&path);
    let want_download = matches!(q.download.as_deref(), Some("1") | Some("true"));

    let (status, start, end) = if let Some(range_hdr) = headers.get(RANGE).and_then(|v| v.to_str().ok())
    {
        match parse_byte_range(range_hdr, total) {
            Some((s, e)) => (StatusCode::PARTIAL_CONTENT, s, e),
            None => {
                let mut resp = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                if let Ok(hv) = HeaderValue::from_str(&format!("bytes */{total}")) {
                    resp.headers_mut().insert(CONTENT_RANGE, hv);
                }
                return resp;
            }
        }
    } else {
        (StatusCode::OK, 0, total.saturating_sub(1))
    };

    let len = if total == 0 { 0 } else { end - start + 1 };
    if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return (StatusCode::INTERNAL_SERVER_ERROR, "seek failed").into_response();
    }
    let stream = ReaderStream::with_capacity(file.take(len), 64 * 1024);
    let mut resp = Response::new(Body::from_stream(stream));
    *resp.status_mut() = status;
    let h = resp.headers_mut();
    h.insert(CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Ok(hv) = HeaderValue::from_str(&len.to_string()) {
        h.insert(CONTENT_LENGTH, hv);
    }
    if status == StatusCode::PARTIAL_CONTENT
        && let Ok(hv) = HeaderValue::from_str(&format!("bytes {start}-{end}/{total}"))
    {
        h.insert(CONTENT_RANGE, hv);
    }
    if want_download {
        let disp = content_disposition_attachment(&track, &path);
        if let Ok(hv) = HeaderValue::from_str(&disp) {
            h.insert(CONTENT_DISPOSITION, hv);
        }
    }
    resp
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteImportReq {
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    input: Option<String>,
    #[serde(default)]
    play_now: Option<bool>,
    #[serde(default)]
    format: Option<String>,
}

async fn api_import(
    State(ctx): State<HttpCtx>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    body: axum::body::Bytes,
) -> Response {
    if !is_authorized(&ctx, &headers, &q) {
        return unauthorized();
    }
    let parsed: Result<RemoteImportReq, _> = serde_json::from_slice(&body);
    let req = match parsed {
        Ok(r) => r,
        Err(_) => {
            // Also accept plain text URL bodies from simple Apple Shortcuts.
            let text = String::from_utf8_lossy(&body).trim().to_string();
            RemoteImportReq {
                url: (!text.is_empty()).then_some(text),
                input: None,
                play_now: Some(false),
                format: None,
            }
        }
    };
    let input = req
        .url
        .or(req.input)
        .unwrap_or_default()
        .trim()
        .to_string();
    if input.is_empty() || input.len() > 2048 {
        return (
            StatusCode::BAD_REQUEST,
            [(CONTENT_TYPE, "application/json; charset=utf-8")],
            r#"{"error":"invalid url"}"#,
        )
            .into_response();
    }
    let fmt = match req.format.as_deref() {
        Some("mp3") | Some("m4a") | Some("opus") | Some("flac") => {
            req.format.unwrap_or_else(|| "mp3".into())
        }
        _ => "mp3".to_string(),
    };
    let play_now = req.play_now.unwrap_or(false);

    let app = ctx.app.clone();
    let state = Arc::clone(&ctx.state);
    let input_for_job = input.clone();
    state.companion.set_last_import(
        &app,
        LastImportInfo {
            input: input.clone(),
            status: "running".into(),
            message: "Скачиваю на Mac…".into(),
            at_ms: crate::store::now_ms(),
        },
    );

    tauri::async_runtime::spawn_blocking(move || {
        let args = ImportArgs {
            job_id: None,
            input: input_for_job.clone(),
            target_dir: None,
            format: fmt,
            cookies_browser: Some("auto".into()),
            duplicate_mode: "skip".into(),
            meta: None,
        };
        match run_import_job(&app, &state, args) {
            Ok(res) => {
                let count = res.imported_tracks.len();
                let msg = if count > 0 {
                    format!("Готово: добавлено {count}")
                } else if res.skipped_count > 0 {
                    "Уже в медиатеке".to_string()
                } else {
                    "Ничего не добавлено".to_string()
                };
                state.companion.set_last_import(
                    &app,
                    LastImportInfo {
                        input: input_for_job.clone(),
                        status: "done".into(),
                        message: msg,
                        at_ms: crate::store::now_ms(),
                    },
                );
                let _ = app.emit(
                    "companion:imported",
                    CompanionImportedEvent {
                        snapshot: res.snapshot,
                        imported_tracks: res.imported_tracks,
                        playlist_id: res.playlist_id,
                        play_now,
                        source: input_for_job,
                    },
                );
            }
            Err(err) => {
                state.companion.set_last_import(
                    &app,
                    LastImportInfo {
                        input: input_for_job,
                        status: "error".into(),
                        message: err,
                        at_ms: crate::store::now_ms(),
                    },
                );
            }
        }
    });

    (
        StatusCode::ACCEPTED,
        [(CONTENT_TYPE, "application/json; charset=utf-8")],
        json!({ "ok": true, "status": "queued", "input": input }).to_string(),
    )
        .into_response()
}

async fn api_command(
    State(ctx): State<HttpCtx>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    body: axum::body::Bytes,
) -> Response {
    if !is_authorized(&ctx, &headers, &q) {
        return unauthorized();
    }
    let Ok(cmd) = serde_json::from_slice::<Value>(&body) else {
        return (StatusCode::BAD_REQUEST, "bad json").into_response();
    };
    let _ = ctx.app.emit("companion:command", cmd);
    (
        StatusCode::OK,
        [(CONTENT_TYPE, "application/json; charset=utf-8")],
        r#"{"ok":true}"#,
    )
        .into_response()
}

async fn ws_handler(
    State(ctx): State<HttpCtx>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    if !is_authorized(&ctx, &headers, &q) {
        return unauthorized();
    }
    ws.on_upgrade(move |socket| handle_ws(socket, ctx))
}

async fn handle_ws(mut socket: WebSocket, ctx: HttpCtx) {
    let comp = Arc::clone(&ctx.state.companion);
    let count = comp.clients.fetch_add(1, Ordering::Relaxed) + 1;
    let _ = ctx.app.emit("companion:clients", count);

    let mut state_rx = comp.state_tx.subscribe();
    let mut kick_rx = comp
        .server
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|s| s.kick_tx.subscribe());

    // Push current snapshot immediately on connect.
    let initial = comp
        .latest_state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let last_import = comp
        .last_import
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let hello = json!({
        "type": "state",
        "data": initial,
        "lastImport": last_import,
    });
    let _ = socket.send(Message::Text(hello.to_string().into())).await;

    loop {
        tokio::select! {
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(cmd) = serde_json::from_str::<Value>(&text) {
                            let _ = ctx.app.emit("companion:command", cmd);
                        }
                    }
                    Some(Ok(Message::Ping(bytes))) => {
                        if socket.send(Message::Pong(bytes)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
            update = state_rx.recv() => {
                match update {
                    Ok(msg) => {
                        if socket.send(Message::Text(msg.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = async {
                if let Some(ref mut rx) = kick_rx {
                    let _ = rx.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
        }
    }

    let left = comp
        .clients
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
            Some(n.saturating_sub(1))
        })
        .map(|prev| prev.saturating_sub(1))
        .unwrap_or(0);
    let _ = ctx.app.emit("companion:clients", left);
}

fn render_qr_svg(url: &str) -> String {
    let Ok(code) = QrCode::new(url.as_bytes()) else {
        return String::new();
    };
    code.render::<svg::Color<'_>>()
        .min_dimensions(220, 220)
        .quiet_zone(true)
        .dark_color(svg::Color("#141218"))
        .light_color(svg::Color("#ffffff"))
        .build()
}

fn primary_outbound_ip() -> Option<Ipv4Addr> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("1.1.1.1:80").ok()?;
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if !ip.is_loopback() => Some(ip),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
pub fn local_mdns_host() -> Option<String> {
    use std::sync::OnceLock;
    static HOST: OnceLock<Option<String>> = OnceLock::new();
    HOST.get_or_init(|| {
        let out = std::process::Command::new("/usr/sbin/scutil")
            .args(["--get", "LocalHostName"])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if name.is_empty() {
            None
        } else {
            Some(format!("{name}.local"))
        }
    })
    .clone()
}

#[cfg(not(target_os = "macos"))]
pub fn local_mdns_host() -> Option<String> {
    None
}

fn ip_priority(iface: &str, ip: Ipv4Addr) -> u8 {
    let oct = ip.octets();
    let is_private = oct[0] == 192 && oct[1] == 168
        || oct[0] == 10
        || (oct[0] == 172 && (16..=31).contains(&oct[1]));
    if iface == "en0" && is_private {
        0
    } else if (iface.starts_with("en") || iface.starts_with("wl")) && is_private {
        1
    } else if is_private {
        2
    } else {
        3
    }
}

#[cfg(unix)]
pub fn list_lan_ips() -> Vec<String> {
    use std::ffi::CStr;

    let mut found: Vec<(u8, Ipv4Addr)> = Vec::new();
    if let Some(primary) = primary_outbound_ip() {
        found.push((0, primary));
    }

    unsafe {
        let mut addrs: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut addrs) == 0 && !addrs.is_null() {
            let mut cur = addrs;
            while !cur.is_null() {
                let ifa = &*cur;
                if !ifa.ifa_addr.is_null() && (*ifa.ifa_addr).sa_family as i32 == libc::AF_INET {
                    let iface = if !ifa.ifa_name.is_null() {
                        CStr::from_ptr(ifa.ifa_name).to_string_lossy().into_owned()
                    } else {
                        String::new()
                    };
                    let sa = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                    let ip = Ipv4Addr::from(u32::from_be(sa.sin_addr.s_addr));
                    let skip_iface = iface.starts_with("lo")
                        || iface.starts_with("awdl")
                        || iface.starts_with("llw")
                        || iface.starts_with("anpi")
                        || iface.starts_with("utun");
                    if !ip.is_loopback() && !ip.is_link_local() && !skip_iface {
                        let prio = ip_priority(&iface, ip);
                        if !found.iter().any(|(_, existing)| *existing == ip) {
                            found.push((prio, ip));
                        }
                    }
                }
                cur = ifa.ifa_next;
            }
            libc::freeifaddrs(addrs);
        }
    }

    found.sort_by_key(|(prio, ip)| (*prio, *ip));
    let mut out: Vec<String> = found.into_iter().map(|(_, ip)| ip.to_string()).collect();
    if out.is_empty() {
        out.push("127.0.0.1".to_string());
    }
    out
}

#[cfg(not(unix))]
pub fn list_lan_ips() -> Vec<String> {
    if let Some(ip) = primary_outbound_ip() {
        vec![ip.to_string()]
    } else {
        vec!["127.0.0.1".to_string()]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_http_byte_ranges_correctly() {
        assert_eq!(parse_byte_range("bytes=0-1", 100), Some((0, 1)));
        assert_eq!(parse_byte_range("bytes=10-", 100), Some((10, 99)));
        assert_eq!(parse_byte_range("bytes=-25", 100), Some((75, 99)));
        assert_eq!(parse_byte_range("bytes=50-500", 100), Some((50, 99)));
        assert_eq!(parse_byte_range("bytes=100-", 100), None);
        assert_eq!(parse_byte_range("bytes=50-10", 100), None);
        assert_eq!(parse_byte_range("bytes=0-0", 0), None);
    }

    #[test]
    fn token_and_qr_generation_work() {
        let tok = generate_token();
        assert_eq!(tok.len(), 32);
        assert!(constant_time_eq(tok.as_bytes(), tok.as_bytes()));
        assert!(!constant_time_eq(tok.as_bytes(), b"wrong"));
        let svg = render_qr_svg(&format!("http://192.168.1.5:47831/?t={tok}"));
        assert!(svg.contains("<svg"));
    }

    #[test]
    fn content_disposition_escapes_unicode() {
        let track = Track {
            id: "/music/test.flac".into(),
            path: "/music/test.flac".into(),
            title: "Звезда".into(),
            artist: "Кино".into(),
            album: "".into(),
            album_artist: "".into(),
            genre: None,
            year: None,
            track_no: None,
            duration_ms: 1000,
            cover: None,
            codec: Some("FLAC".into()),
            bitrate: None,
            sample_rate: None,
            bit_depth: None,
            play_count: 0,
            favorite: false,
            added_at: 0,
        };
        let disp = content_disposition_attachment(&track, Path::new("/music/test.flac"));
        assert!(disp.contains("attachment;"));
        assert!(disp.contains("filename*=UTF-8''"));
    }
}
