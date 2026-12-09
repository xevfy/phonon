---
name: resonance-mcp
description: >-
  Use this skill when the user wants to inspect or manage their Resonance music
  library through the `resonance` MCP server: search tracks, read or edit audio
  tags, find lyrics, check favourites, build or edit playlists, export .m3u8,
  rescan the library, or connect the `resonance-mcp` stdio server to Antigravity.
---

# Resonance MCP

Resonance ships a local **stdio MCP server** named `resonance`. It reads the
same library the desktop app uses (folders + `resonance.json` in
`com.resonance.player` app data) and exposes it as MCP tools. No network.

## 1. Build the server

```bash
cargo build --release --bin resonance-mcp --manifest-path src-tauri/Cargo.toml
# binary: src-tauri/target/release/resonance-mcp
```

## 2. Register it in Antigravity

Antigravity reads `mcp_config.json`. Global scope:
`~/.gemini/config/mcp_config.json`; plugin scope:
`plugins/<name>/mcp_config.json`. This repo ships a copy-paste template at
`.agents/mcp_config.example.json` (and `references/mcp_config.json` below);
fill in the absolute binary path and add it to your Antigravity MCP config.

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

Or use the CLI: `agy mcp add resonance /absolute/path/to/resonance-mcp`, then
`agy mcp list`. Restart Antigravity / reload MCP after editing config.

Optional env: `RESONANCE_DATA_DIR`, `RESONANCE_CACHE_DIR`,
`RESONANCE_COVERS_DIR`, `RESONANCE_LYRICS_DIR`. Point `RESONANCE_DATA_DIR` at
the app data dir only if auto-detection fails (macOS:
`~/Library/Application Support/com.resonance.player`, Windows:
`%APPDATA%\com.resonance.player`, Linux: `~/.local/share/com.resonance.player`).

Verify: call `library_status`. If `trackCount` is 0, call `rescan`; if
`folders` is empty, the user hasn't added music folders in the app yet.

## 3. Tool reference

**Read-only**
- `library_status` — data dir, folders, counts. Always call first.
- `list_tracks` — filter `query`/`artist`/`album`/`genre`/`favorite`; sort
  `artist|title|album|addedAt|recent|playCount|duration|path`; `order`;
  `limit` (<=500); `offset`. Returns `total` + `tracks`.
- `search_tracks` — `{query, limit?, offset?}` substring search.
- `get_track` — `{path}` full metadata. **Track id == absolute file path.**
- `get_lyrics` — `{path}` -> `{synced, text, source}`; source:
  `lrc` (sidecar `.lrc`) -> `cache` (app-saved) -> `tag` (embedded) -> `none`.
- `list_playlists`, `get_playlist` `{id}` (resolved tracks + `missingTrackIds`).
- `list_favorites`, `library_stats`.
- `rescan` — rescan folders for added/removed/changed files. Call it after
  changing files on disk; the server scans once at startup.

**Mutations** (operate on the same store/files as the app)
- `update_tags` `{path, title?, artist?, album?, albumArtist?, genre?, year?,
  trackNo?}` — **rewrites tags inside the user's audio file**. Omitted fields
  keep current values; `genre`/`year`/`trackNo` `null` clears. Confirm with the
  user before bulk tag edits; never edit without an explicit ask.
- `toggle_favorite` `{path}` — flips favourite in Resonance's store, not file.
- `create_playlist` `{name, tracks?}`, `rename_playlist` `{id,name}`,
  `add_to_playlist` `{id,tracks}`, `remove_from_playlist` `{id,track}`,
  `delete_playlist` `{id}` — `delete_playlist` removes only the playlist entry,
  never audio files.
- `export_playlist_m3u` `{id, dest}`.

## 4. Rules for the agent

- **Playback is not exposed.** This server cannot play/pause/seek/skip; it
  covers library data, tags, lyrics, favourites, playlists. Say so instead of
  inventing a `play` tool.
- Pass track **absolute paths** as ids. Unknown track -> error result; don't
  guess. Run `rescan` before concluding a track is missing.
- Tool errors come back as `isError: true`, not transport failures. Read the
  message, fix arguments, retry once.
- **Single-writer caution.** The desktop app keeps its own in-memory store and
  rewrites `resonance.json`. Mutations from MCP are safe when the app is
  closed; if the app is open, prefer read-only calls, or warn the user that app
  changes may overwrite MCP changes (and vice versa). Never run two mutating
  MCP calls concurrently.
- `update_tags` touches user media — treat it as destructive; `delete_playlist`
  does not delete files but is still irreversible in-app.
- `export_playlist_m3u` writes a file; choose a non-existing `dest` or confirm
  overwriting.
- The store file `resonance.json` is rewritten atomically; don't hand-edit it
  while the app or this server runs.
