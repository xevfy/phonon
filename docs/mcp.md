# Resonance MCP server (`resonance-mcp`)

Resonance ships a small **stdio [MCP](https://modelcontextprotocol.io) server**
so AI agents (Antigravity, Claude, etc.) can read and manage your local music
library. It's a second binary in the same crate — no extra dependencies, no
network.

```text
src-tauri/src/bin/resonance-mcp.rs
```

## Build

```bash
cargo build --release --bin resonance-mcp --manifest-path src-tauri/Cargo.toml
# -> src-tauri/target/release/resonance-mcp
```

(or `npm run tauri` builds the app; `cargo build` inside `src-tauri` builds both
binaries).

## Register in Antigravity

Antigravity reads `mcp_config.json` — global `~/.gemini/config/mcp_config.json`
or inside a plugin. Workspace template: `.agents/mcp_config.example.json`.

```json
{
  "mcpServers": {
    "resonance": {
      "command": "/absolute/path/to/resonance/src-tauri/target/release/resonance-mcp",
      "args": [],
      "env": {}
    }
  }
}
```

CLI equivalent:

```bash
agy mcp add resonance /absolute/path/to/resonance/src-tauri/target/release/resonance-mcp
agy mcp list
```

Restart Antigravity (or reload MCP servers) after editing config. Then ask the
agent to call `library_status`. A ready-made agent skill ships in
`.agents/skills/resonance-mcp/SKILL.md`.

## Data it reads / writes

- **Reads** `resonance.json` in the app data dir
  (`com.resonance.player`: macOS `~/Library/Application Support/...`, Windows
  `%APPDATA%\...`, Linux `~/.local/share/...`) and scans the configured
  `settings.folders`.
- **Scans** audio with the same `library.rs` (WalkDir + lofty) the app uses;
  covers go to the app cache `covers/`, lyrics cache `lyrics/`.
- **Mutations** write `resonance.json` atomically (same store the app uses).
- **`update_tags` rewrites tags inside your audio files.**

Override locations: `RESONANCE_DATA_DIR`, `RESONANCE_CACHE_DIR`,
`RESONANCE_COVERS_DIR`, `RESONANCE_LYRICS_DIR`.

### Single-writer caution

The app keeps an in-memory store and rewrites `resonance.json`. Close the app
(or stick to read-only tools) when an agent makes changes; otherwise the app
may overwrite MCP changes and vice versa.

## Protocol

MCP over stdio: newline-delimited JSON-RPC 2.0. `initialize`, `ping`,
`tools/list`, `tools/call`, `notifications/*`, empty `resources/list`,
`prompts/list`. Tool errors are returned as `{ "isError": true }`, not
transport errors. `structuredContent` mirrors the JSON text payload.

## Tools

**Read-only:** `library_status`, `list_tracks`, `search_tracks`, `get_track`,
`get_lyrics`, `list_playlists`, `get_playlist`, `list_favorites`,
`library_stats`, `rescan`.

**Mutations:** `update_tags`, `toggle_favorite`, `create_playlist`,
`rename_playlist`, `delete_playlist`, `add_to_playlist`, `remove_from_playlist`,
`export_playlist_m3u`.

See `.agents/skills/resonance-mcp/SKILL.md` for argument shapes.

**Not exposed:** playback control. The webview owns Web Audio; the MCP server
has no play/pause/seek. `record_play`, importers (`import_media`, yt-dlp),
settings editing, cover writing, and LRCLIB search are app-only for now.

## Smoke test

```bash
{ printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}'; \
  printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}'; \
  printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"library_status","arguments":{}}}'; \
} | src-tauri/target/release/resonance-mcp
```
