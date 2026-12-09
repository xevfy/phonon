//! Library scanner.
//!
//! Walks every configured folder, reads tags with `lofty`, extracts embedded
//! cover art into the app cache and returns fully-populated tracks. Tag parsing
//! is CPU and disk bound, so files are spread over a small thread pool.

use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use lofty::config::WriteOptions;
use lofty::file::{AudioFile, FileType, TaggedFileExt};
use lofty::picture::{Picture, PictureType};
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey, Tag};
use walkdir::WalkDir;

use crate::model::{TagUpdate, Track};

/// Extensions we are willing to feed to the decoder.
const AUDIO_EXTENSIONS: &[&str] = &[
    "mp3", "m4a", "m4b", "aac", "flac", "wav", "aiff", "aif", "ogg", "oga", "opus", "wv", "ape",
    "wma", "mpc", "caf",
];

const MAX_THREADS: usize = 8;

pub fn is_audio(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            let ext = ext.to_ascii_lowercase();
            AUDIO_EXTENSIONS.contains(&ext.as_str())
        })
        .unwrap_or(false)
}

fn collect(root: &str) -> Vec<PathBuf> {
    WalkDir::new(root)
        .follow_links(true)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_file())
        .map(|entry| entry.into_path())
        .filter(|path| is_audio(path))
        // Skip macOS resource forks and other hidden noise.
        .filter(|path| {
            !path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.starts_with('.'))
                .unwrap_or(false)
        })
        .collect()
}

/// Scan all folders and return the tracks. `progress` is called with
/// `(done, total)` from worker threads, so it must be thread safe.
pub fn scan<P>(folders: &[String], covers_dir: &Path, progress: P) -> Vec<Track>
where
    P: Fn(usize, usize) + Sync,
{
    let mut files: Vec<PathBuf> = Vec::new();
    for folder in folders {
        files.extend(collect(folder));
    }
    files.sort();
    files.dedup();

    let total = files.len();
    progress(0, total);
    if total == 0 {
        return Vec::new();
    }

    let done = AtomicUsize::new(0);
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, MAX_THREADS);
    let chunk = total.div_ceil(threads);

    let mut tracks: Vec<Track> = std::thread::scope(|scope| {
        let handles: Vec<_> = files
            .chunks(chunk)
            .map(|slice| {
                let done = &done;
                let progress = &progress;
                scope.spawn(move || {
                    let mut out = Vec::with_capacity(slice.len());
                    for path in slice {
                        if let Some(track) = read_track(path, covers_dir) {
                            out.push(track);
                        }
                        let n = done.fetch_add(1, Ordering::Relaxed) + 1;
                        if n.is_multiple_of(8) || n == total {
                            progress(n, total);
                        }
                    }
                    out
                })
            })
            .collect();

        handles
            .into_iter()
            .filter_map(|handle| handle.join().ok())
            .flatten()
            .collect()
    });

    tracks.sort_by(|a, b| {
        (
            a.album_artist.to_lowercase(),
            a.album.to_lowercase(),
            a.track_no.unwrap_or(u32::MAX),
            a.title.to_lowercase(),
        )
            .cmp(&(
                b.album_artist.to_lowercase(),
                b.album.to_lowercase(),
                b.track_no.unwrap_or(u32::MAX),
                b.title.to_lowercase(),
            ))
    });
    progress(total, total);
    tracks
}

pub fn read_track(path: &Path, covers_dir: &Path) -> Option<Track> {
    let tagged = Probe::open(path).ok()?.read().ok()?;

    let props = tagged.properties();
    let duration_ms = props.duration().as_millis().try_into().unwrap_or(0u64);
    let bitrate = props.audio_bitrate().or_else(|| props.overall_bitrate());
    let sample_rate = props.sample_rate().filter(|&v| v > 0);
    let bit_depth = props.bit_depth().filter(|&v| v > 0);
    let codec = codec_name(tagged.file_type(), path, bit_depth);
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag());

    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();

    // "Artist - Title.mp3" is the dominant naming scheme for downloaded music.
    let (mut artist, mut title) = match split_stem(&stem) {
        Some((left, right)) => (left, right),
        None => (String::new(), stem),
    };

    let parent_name = path
        .parent()
        .and_then(|p| p.file_name())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut album = String::new();
    let mut tag_has_album = false;
    let mut album_artist = String::new();
    let mut genre = None;
    let mut year = None;
    let mut track_no = None;
    let mut cover = None;

    if let Some(tag) = tag {
        if let Some(value) = tag.title().filter(|v| !v.trim().is_empty()) {
            title = value.to_string();
        }
        if let Some(value) = tag.artist().filter(|v| !v.trim().is_empty()) {
            artist = value.to_string();
        }
        if let Some(value) = tag.album().filter(|v| !v.trim().is_empty()) {
            album = value.to_string();
            tag_has_album = true;
        }
        album_artist = tag
            .get_string(ItemKey::AlbumArtist)
            .filter(|v| !v.trim().is_empty())
            .unwrap_or(&artist)
            .to_string();
        genre = tag.genre().and_then(|v| {
            let t = v.trim();
            (!t.is_empty() && !is_yt_category_genre(t)).then(|| t.to_string())
        });
        track_no = tag.track();
        year = tag
            .get_string(ItemKey::RecordingDate)
            .and_then(|raw| raw.get(0..4))
            .and_then(|y| y.parse::<u32>().ok())
            .filter(|y| (1000..3000).contains(y));
        cover = extract_cover(tag, &album, &album_artist, covers_dir);
    }

    if !tag_has_album && !parent_name.is_empty() {
        let lower_parent = parent_name.trim().to_lowercase();
        let lower_artist = artist.trim().to_lowercase();
        let is_container_dir = matches!(
            lower_parent.as_str(),
            "music"
                | "downloads"
                | "phonon"
                | "resonance"
                | "liked music"
                | "youtube music liked"
                | "мне нравится (youtube music)"
                | "imported"
        );
        if !is_container_dir && lower_parent != lower_artist {
            album = parent_name;
        }
    }

    if album_artist.is_empty() {
        album_artist = artist.clone();
    }
    if artist.is_empty() {
        artist = "Unknown artist".to_string();
    }
    if title.is_empty() {
        title = path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "Untitled".to_string());
    }

    let added_at = fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    Some(Track {
        id: path.to_string_lossy().to_string(),
        path: path.to_string_lossy().to_string(),
        title,
        artist,
        album,
        album_artist,
        genre,
        year,
        track_no,
        duration_ms,
        cover,
        codec,
        bitrate,
        sample_rate,
        bit_depth,
        play_count: 0,
        favorite: false,
        added_at,
    })
}

pub fn read_embedded_lyrics(path: &Path) -> Option<String> {
    let tagged = Probe::open(path).ok()?.read().ok()?;
    let primary = tagged.primary_tag();
    let candidates = primary.into_iter().chain(tagged.tags().iter());
    for tag in candidates {
        for key in [ItemKey::Lyrics, ItemKey::UnsyncLyrics] {
            if let Some(text) = tag.get_string(key).filter(|v| !v.trim().is_empty()) {
                return Some(text.to_string());
            }
        }
    }
    None
}

pub fn write_tags(args: &TagUpdate) -> Result<(), String> {
    let path = Path::new(&args.path);
    let mut tagged = Probe::open(path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;

    if tagged.primary_tag().is_none() {
        let kind = tagged.primary_tag_type();
        tagged.insert_tag(Tag::new(kind));
    }

    let tag = tagged
        .primary_tag_mut()
        .ok_or_else(|| "cannot create tag for file".to_string())?;

    let title = args.title.trim();
    let artist = args.artist.trim();
    let album = args.album.trim();
    let album_artist = args.album_artist.trim();

    if !title.is_empty() {
        tag.set_title(title.to_string());
    }
    if !artist.is_empty() {
        tag.set_artist(artist.to_string());
    }
    if !album.is_empty() {
        tag.set_album(album.to_string());
    }
    if !album_artist.is_empty() {
        tag.insert_text(ItemKey::AlbumArtist, album_artist.to_string());
    } else {
        tag.remove_key(ItemKey::AlbumArtist);
    }

    match args
        .genre
        .as_deref()
        .map(str::trim)
        .filter(|g| !g.is_empty())
    {
        Some(g) => tag.set_genre(g.to_string()),
        None => tag.remove_genre(),
    }

    match args.year.filter(|y| (1000..3000).contains(y)) {
        Some(y) => {
            tag.insert_text(ItemKey::RecordingDate, y.to_string());
        }
        None => {
            tag.remove_key(ItemKey::RecordingDate);
        }
    }

    match args.track_no.filter(|&n| n > 0) {
        Some(n) => tag.set_track(n),
        None => tag.remove_track(),
    }

    tagged
        .save_to_path(path, WriteOptions::default())
        .map_err(|e| e.to_string())
}

pub fn write_cover(path: &Path, image_bytes: &[u8]) -> Result<(), String> {
    let mut tagged = Probe::open(path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;

    if tagged.primary_tag().is_none() {
        let kind = tagged.primary_tag_type();
        tagged.insert_tag(Tag::new(kind));
    }

    let tag = tagged
        .primary_tag_mut()
        .ok_or_else(|| "cannot create tag for file".to_string())?;

    let mut cursor = Cursor::new(image_bytes);
    let mut pic = Picture::from_reader(&mut cursor).map_err(|e| format!("bad cover image: {e}"))?;
    pic.set_pic_type(PictureType::CoverFront);
    tag.remove_picture_type(PictureType::CoverFront);
    tag.remove_picture_type(PictureType::Other);
    tag.push_picture(pic);

    tagged
        .save_to_path(path, WriteOptions::default())
        .map_err(|e| e.to_string())
}

pub fn write_artist_batch(
    path: &Path,
    artist: &str,
    album_artist: Option<&str>,
) -> Result<(), String> {
    let mut tagged = Probe::open(path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;

    if tagged.primary_tag().is_none() {
        let kind = tagged.primary_tag_type();
        tagged.insert_tag(Tag::new(kind));
    }

    let tag = tagged
        .primary_tag_mut()
        .ok_or_else(|| "cannot create tag for file".to_string())?;

    let artist = artist.trim();
    if !artist.is_empty() {
        tag.set_artist(artist.to_string());
    }
    if let Some(aa) = album_artist.map(str::trim) {
        if aa.is_empty() {
            tag.remove_key(ItemKey::AlbumArtist);
        } else {
            tag.insert_text(ItemKey::AlbumArtist, aa.to_string());
        }
    }

    tagged
        .save_to_path(path, WriteOptions::default())
        .map_err(|e| e.to_string())
}

fn codec_name(file_type: FileType, path: &Path, bit_depth: Option<u8>) -> Option<String> {
    let label = match file_type {
        FileType::Flac => "FLAC",
        FileType::Opus => "OPUS",
        FileType::Vorbis => "OGG",
        FileType::Wav => "WAV",
        FileType::Aiff => "AIFF",
        FileType::Aac => "AAC",
        FileType::Ape => "APE",
        FileType::WavPack => "WV",
        FileType::Mpc => "MPC",
        FileType::Speex => "SPX",
        FileType::Mp4 => {
            if bit_depth.is_some() {
                "ALAC"
            } else {
                "AAC"
            }
        }
        FileType::Mpeg => {
            return Some(
                path.extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.to_ascii_uppercase())
                    .unwrap_or_else(|| "MP3".to_string()),
            );
        }
        _ => {
            return path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_uppercase());
        }
    };
    Some(label.to_string())
}

fn split_stem(stem: &str) -> Option<(String, String)> {
    for sep in [" - ", " — ", " – "] {
        if let Some((left, right)) = stem.split_once(sep) {
            let (left, right) = (left.trim(), right.trim());
            if !left.is_empty() && !right.is_empty() {
                return Some((left.to_string(), right.to_string()));
            }
        }
    }
    if stem.matches('-').count() == 1
        && let Some((left, right)) = stem.split_once('-')
    {
        let (left, right) = (left.trim(), right.trim());
        if left.chars().count() >= 2 && right.chars().count() >= 2 {
            return Some((left.to_string(), right.to_string()));
        }
    }
    None
}

/// Cover art is deduplicated by the picture bytes themselves so compilation/playlist
/// folders where one artist has many distinct covers never collide.
fn extract_cover(
    tag: &lofty::tag::Tag,
    _album: &str,
    _album_artist: &str,
    covers_dir: &Path,
) -> Option<String> {
    let picture = tag
        .pictures()
        .iter()
        .find(|p| p.pic_type() == PictureType::CoverFront)
        .or_else(|| tag.pictures().first())?;

    let ext = match picture.mime_type().map(|m| m.as_str()) {
        Some("image/png") => "png",
        Some("image/webp") => "webp",
        Some("image/gif") => "gif",
        _ => "jpg",
    };

    let bytes = picture.data();
    if bytes.is_empty() {
        return None;
    }
    let key = format!("{}_{:x}", fnv1a_hex(bytes), bytes.len());
    let target = covers_dir.join(format!("{key}.{ext}"));

    if !target.exists() {
        // Write via a unique temp file: two threads can hit the same image at
        // once, and a half-written image would poison the cache.
        let tmp = target.with_extension(format!("{ext}.{}.tmp", std::process::id()));
        fs::write(&tmp, bytes).ok()?;
        fs::rename(&tmp, &target).ok()?;
    }

    Some(target.to_string_lossy().to_string())
}

pub fn invalidate_cover_cache(track: &Track, covers_dir: &Path) {
    if let Some(cover) = &track.cover {
        let p = Path::new(cover);
        // Only purge legacy album-keyed cache entries (without `_<len>`); content-addressed
        // covers naturally switch path whenever the embedded picture bytes change.
        let is_legacy = p
            .file_stem()
            .and_then(|s| s.to_str())
            .is_some_and(|s| !s.contains('_'));
        if p.starts_with(covers_dir) && is_legacy {
            let _ = fs::remove_file(p);
        }
    }
}

pub fn prune_legacy_covers(covers_dir: &Path) {
    let Ok(entries) = fs::read_dir(covers_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let is_legacy = path
                .file_stem()
                .and_then(|s| s.to_str())
                .is_some_and(|s| !s.contains('_'));
            if is_legacy {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn clean_norm_part(raw: &str) -> String {
    let mut s = raw.to_lowercase().replace('ё', "е");
    // Strip common bracketed YouTube/music suffixes like (official audio), [feat. ...], (remix).
    for (open, close) in [('(', ')'), ('[', ']')] {
        while let Some(start) = s.find(open) {
            let Some(rel_end) = s[start + 1..].find(close) else {
                break;
            };
            let end = start + 1 + rel_end;
            let inner = s[start + 1..end].to_string();
            let noise = [
                "official",
                "audio",
                "video",
                "lyric",
                "visualizer",
                "feat",
                "ft.",
                "prod.",
                "slowed",
                "reverb",
                "sped up",
                "remix",
                "лучшая версия",
                "клип",
            ];
            if noise.iter().any(|k| inner.contains(k)) {
                s.replace_range(start..=end, " ");
            } else {
                break;
            }
        }
    }
    if let Some(idx) = s.find(" feat.") {
        s.truncate(idx);
    }
    if let Some(idx) = s.find(" ft.") {
        s.truncate(idx);
    }
    // Strip " - Topic" from YouTube Music auto-generated channels.
    if let Some(stripped) = s.strip_suffix(" - topic") {
        s = stripped.to_string();
    }
    s.chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Returns candidate match keys for duplicate detection `(artist, title)`.
pub fn match_keys(artist: &str, title: &str) -> Vec<String> {
    let na = clean_norm_part(artist);
    let nt = clean_norm_part(title);
    let mut keys = Vec::new();
    if !na.is_empty() && !nt.is_empty() {
        keys.push(format!("{na}\u{1}{nt}"));
        // Also catch reversed or primary-artist matches ("Artist1, Artist2" -> "Artist1").
        if let Some(primary) = artist.split(',').next().map(clean_norm_part)
            && !primary.is_empty()
            && primary != na
        {
            keys.push(format!("{primary}\u{1}{nt}"));
        }
    }
    // Fallback if title itself encodes "Artist - Title" (common on YouTube).
    for sep in [" — ", " – ", " - ", "-"] {
        if let Some((a, t)) = title.split_once(sep) {
            let ka = clean_norm_part(a);
            let kt = clean_norm_part(t);
            if !ka.is_empty() && !kt.is_empty() {
                keys.push(format!("{ka}\u{1}{kt}"));
            }
            break;
        }
    }
    // Combined full signature if length is substantial (>= 8 chars).
    let combined = format!("{na} {nt}").trim().to_string();
    if combined.chars().count() >= 8 {
        keys.push(format!("~{combined}"));
    }
    keys
}

pub fn fnv1a_hex(bytes: &[u8]) -> String {
    format!("{:016x}", fnv1a64(bytes))
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Filter out YouTube video categories written to `TCON`/`genre` by `yt-dlp --embed-metadata`.
fn is_yt_category_genre(raw: &str) -> bool {
    matches!(
        raw.trim().to_lowercase().as_str(),
        "music"
            | "gaming"
            | "people & blogs"
            | "entertainment"
            | "science & technology"
            | "film & animation"
            | "autos & vehicles"
            | "pets & animals"
            | "sports"
            | "travel & events"
            | "videoblogging"
            | "comedy"
            | "news & politics"
            | "howto & style"
            | "education"
            | "nonprofits & activism"
            | "movies"
            | "trailers"
            | "музыка"
            | "игры"
            | "люди и блоги"
            | "развлечения"
            | "наука и техника"
            | "фильмы и анимация"
            | "авто и транспорт"
            | "животные"
            | "спорт"
            | "путешествия"
            | "юмор"
            | "новости и политика"
            | "хобби и стиль"
            | "образование"
    )
}

#[cfg(test)]
mod tests {
    use super::is_yt_category_genre;

    #[test]
    fn filters_youtube_video_categories() {
        assert!(is_yt_category_genre("People & Blogs"));
        assert!(is_yt_category_genre("Gaming"));
        assert!(is_yt_category_genre("Science & Technology"));
        assert!(is_yt_category_genre("Music"));
        assert!(!is_yt_category_genre("Post-Punk"));
        assert!(!is_yt_category_genre("Hip-Hop"));
    }
}
