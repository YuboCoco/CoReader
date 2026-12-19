use crate::crypto::{constant_time_eq, random_hex};
use crate::http_client::{self, HttpRequest};
use crate::library::Library;
use image::codecs::{
    jpeg::JpegEncoder,
    png::{PngDecoder, PngEncoder},
    webp::WebPDecoder,
};
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageReader, Limits};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

pub fn resolve_assets_dir() -> PathBuf {
    if let Some(env_dir) = std::env::var_os("COREADER_ASSETS_DIR") {
        let p = PathBuf::from(env_dir);
        if p.is_dir() {
            return p;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let bundled = parent.join("assets");
            if bundled.is_dir() {
                return bundled;
            }
            let res_bundled = parent.join("resources").join("assets");
            if res_bundled.is_dir() {
                return res_bundled;
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let local = cwd.join("assets");
        if local.is_dir() {
            return local;
        }
    }
    PathBuf::from("assets")
}

pub fn album_mime_type(name: &str) -> Option<&'static str> {
    let ext = Path::new(name).extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

pub fn is_album_image_name(name: &str) -> bool {
    if name.is_empty() || name.starts_with('.') || name.contains('/') || name.contains('\\') {
        return false;
    }
    album_mime_type(name).is_some()
}

const ALBUM_THUMBNAIL_MAX_EDGE: u32 = 2048;
const ALBUM_THUMBNAIL_CACHE_BYTES: usize = 32 * 1024 * 1024;

#[derive(PartialEq, Eq)]
struct AlbumThumbnailKey {
    path: PathBuf,
    modified: SystemTime,
    bytes: u64,
    width: u32,
    height: Option<u32>,
}

struct AlbumThumbnail {
    mime: &'static str,
    bytes: Vec<u8>,
}

#[derive(Default)]
struct AlbumThumbnails {
    entries: VecDeque<(AlbumThumbnailKey, Arc<AlbumThumbnail>)>,
    bytes: usize,
}

impl AlbumThumbnails {
    fn get(
        &mut self, path: &Path, mime: &str, width: u32, height: Option<u32>,
    ) -> Option<Arc<AlbumThumbnail>> {
        let metadata = path.metadata().ok()?;
        let modified = metadata.modified().ok()?;
        let key = AlbumThumbnailKey {
            path: path.to_owned(), modified, bytes: metadata.len(), width, height,
        };
        if let Some(i) = self.entries.iter().position(|(entry, _)| *entry == key) {
            let entry = self.entries.remove(i)?;
            let thumbnail = Arc::clone(&entry.1);
            self.entries.push_back(entry);
            return Some(thumbnail);
        }
        let thumbnail = Arc::new(make_album_thumbnail(path, mime, width, height)?);
        let size = thumbnail.bytes.len();
        while self.bytes + size > ALBUM_THUMBNAIL_CACHE_BYTES || self.entries.len() >= 96 {
            let Some((_, removed)) = self.entries.pop_front() else { break };
            self.bytes -= removed.bytes.len();
        }
        if size <= ALBUM_THUMBNAIL_CACHE_BYTES {
            self.bytes += size;
            self.entries.push_back((key, Arc::clone(&thumbnail)));
        }
        Some(thumbnail)
    }
}

fn make_album_thumbnail(path: &Path, mime: &str, width: u32, height: Option<u32>) -> Option<AlbumThumbnail> {
    let file = BufReader::new(File::open(path).ok()?);
    let mut limits = Limits::default();
    limits.max_image_width = Some(12_000);
    limits.max_image_height = Some(12_000);
    limits.max_alloc = Some(160 * 1024 * 1024);
    let mut decoder: Box<dyn ImageDecoder> = match mime {
        "image/png" => {
            let decoder = PngDecoder::with_limits(file, limits.clone()).ok()?;
            if decoder.is_apng().ok()? { return None; }
            Box::new(decoder)
        }
        "image/webp" => {
            let decoder = WebPDecoder::new(file).ok()?;
            if decoder.has_animation() { return None; }
            Box::new(decoder)
        }
        "image/jpeg" | "image/bmp" => {
            let mut reader = ImageReader::new(file).with_guessed_format().ok()?;
            reader.limits(limits.clone());
            Box::new(reader.into_decoder().ok()?)
        }
        _ => return None,
    };
    decoder.set_limits(limits).ok()?;
    let orientation = decoder.orientation().ok()?;
    let (mut source_width, mut source_height) = decoder.dimensions();
    if matches!(orientation, Orientation::Rotate90 | Orientation::Rotate270
        | Orientation::Rotate90FlipH | Orientation::Rotate270FlipH)
    {
        std::mem::swap(&mut source_width, &mut source_height);
    }
    let x_scale = f64::from(width) / f64::from(source_width);
    // Match object-fit: cover while preserving the source aspect ratio.
    let scale = height.map_or(x_scale, |h| x_scale.max(f64::from(h) / f64::from(source_height)))
        .min(f64::from(ALBUM_THUMBNAIL_MAX_EDGE) / f64::from(source_width.max(source_height)));
    if scale >= 1.0 { return None; }
    let profile = decoder.icc_profile().ok().flatten();
    let mut photo = DynamicImage::from_decoder(decoder).ok()?;
    photo.apply_orientation(orientation);
    let scaled = |side: u32| (f64::from(side) * scale).round().max(1.0) as u32;
    let (thumb_width, thumb_height) = (scaled(photo.width()), scaled(photo.height()));
    let preview = if scale <= 0.5 {
        photo.thumbnail_exact(thumb_width, thumb_height)
    } else {
        photo.resize_exact(thumb_width, thumb_height, image::imageops::FilterType::Triangle)
    };
    let mut bytes = Vec::new();
    let mime = if preview.color().has_alpha() {
        let mut encoder = PngEncoder::new(&mut bytes);
        if let Some(profile) = profile { let _ = encoder.set_icc_profile(profile); }
        let pixels = preview.into_rgba8();
        encoder.write_image(&pixels, pixels.width(), pixels.height(), image::ExtendedColorType::Rgba8).ok()?;
        "image/png"
    } else {
        let mut encoder = JpegEncoder::new_with_quality(&mut bytes, 86);
        if let Some(profile) = profile { let _ = encoder.set_icc_profile(profile); }
        encoder.encode_image(&preview.into_rgb8()).ok()?;
        "image/jpeg"
    };
    Some(AlbumThumbnail { mime, bytes })
}

pub fn ambient_mime_type(name: &str) -> Option<&'static str> {
    let ext = Path::new(name).extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "wav" => Some("audio/wav"),
        "mp3" => Some("audio/mpeg"),
        "ogg" => Some("audio/ogg"),
        "m4a" => Some("audio/mp4"),
        "aac" => Some("audio/aac"),
        "flac" => Some("audio/flac"),
        "webm" => Some("audio/webm"),
        "opus" => Some("audio/opus"),
        _ => None,
    }
}

pub fn is_ambient_audio_path(rel_path: &str) -> bool {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let normalized = trimmed.replace('\\', "/");
    if normalized.starts_with('/')
        || normalized.contains("..")
        || normalized
            .as_bytes()
            .get(1)
            .is_some_and(|&b| b == b':')
    {
        return false;
    }
    let parts: Vec<&str> = normalized.split('/').collect();
    if parts.is_empty() || parts.iter().any(|p| p.is_empty() || *p == "." || p.starts_with('.')) {
        return false;
    }
    ambient_mime_type(parts[parts.len() - 1]).is_some()
}

fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let mut ia = a.chars().peekable();
    let mut ib = b.chars().peekable();
    loop {
        match (ia.peek(), ib.peek()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (Some(ca), Some(cb)) if ca.is_ascii_digit() && cb.is_ascii_digit() => {
                let mut na = String::new();
                while let Some(&c) = ia.peek() {
                    if c.is_ascii_digit() {
                        na.push(c);
                        ia.next();
                    } else {
                        break;
                    }
                }
                let mut nb = String::new();
                while let Some(&c) = ib.peek() {
                    if c.is_ascii_digit() {
                        nb.push(c);
                        ib.next();
                    } else {
                        break;
                    }
                }
                let va = na.trim_start_matches('0');
                let vb = nb.trim_start_matches('0');
                let ord = va.len().cmp(&vb.len()).then_with(|| va.cmp(vb));
                if ord != std::cmp::Ordering::Equal {
                    return ord;
                }
            }
            (Some(_), Some(_)) => {
                let ca = ia.next().unwrap().to_lowercase().next().unwrap_or('\0');
                let cb = ib.next().unwrap().to_lowercase().next().unwrap_or('\0');
                if ca != cb {
                    return ca.cmp(&cb);
                }
            }
        }
    }
}

pub fn list_album_images(folder: &Path) -> Value {
    let path_str = folder.to_string_lossy().into_owned();
    if path_str.trim().is_empty() {
        return json!({ "path": "", "images": [] });
    }
    let Ok(meta) = fs::metadata(folder) else {
        return json!({ "path": path_str, "images": [], "missing": true });
    };
    if !meta.is_dir() {
        return json!({ "path": path_str, "images": [], "missing": true });
    }
    let mut images = Vec::new();
    if let Ok(entries) = fs::read_dir(folder) {
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|t| t.is_file()) {
                let name = entry.file_name().to_string_lossy().into_owned();
                if is_album_image_name(&name) {
                    images.push(name);
                }
            }
        }
    }
    images.sort_by(|a, b| natural_cmp(a, b));
    json!({ "path": path_str, "images": images, "missing": false })
}

const AMBIENT_CATEGORY_ORDER: &[&str] = &[
    "nature",
    "rain",
    "animals",
    "places",
    "things",
    "transport",
    "urban",
    "noise",
];

fn ambient_category_label(cat: &str) -> &'static str {
    match cat {
        "nature" => "自然",
        "rain" => "雨声",
        "animals" => "动物",
        "places" => "场所",
        "things" => "器物",
        "transport" => "交通",
        "urban" => "城市",
        "noise" => "噪音",
        _ => "自定义",
    }
}

fn builtin_ambient_label(id: &str) -> Option<&'static str> {
    Some(match id {
        "river" => "河流",
        "waves" => "海浪",
        "campfire" => "烤火",
        "wind" => "微风",
        "howling-wind" => "呼啸寒风",
        "wind-in-trees" => "林间风声",
        "waterfall" => "瀑布",
        "walk-in-snow" => "雪地脚步",
        "walk-on-leaves" => "踩落叶",
        "walk-on-gravel" => "踩碎石",
        "droplets" => "水滴",
        "jungle" => "丛林",
        "light-rain" => "下雨 · 细雨",
        "heavy-rain" => "倾盆大雨",
        "thunder" => "雷声",
        "rain-on-window" => "窗外雨声",
        "rain-on-car-roof" => "车顶雨声",
        "rain-on-umbrella" => "雨伞雨声",
        "rain-on-tent" => "帐篷雨声",
        "rain-on-leaves" => "叶间雨声",
        "birds" => "鸟鸣",
        "seagulls" => "海鸥",
        "crickets" => "蟋蟀",
        "wolf" => "狼嚎",
        "owl" => "猫头鹰",
        "frog" => "蛙鸣",
        "dog-barking" => "犬吠",
        "horse-galopp" => "马蹄奔跑",
        "cat-purring" => "猫咪呼噜",
        "crows" => "乌鸦",
        "whale" => "鲸鸣",
        "beehive" => "蜂嗡",
        "woodpecker" => "啄木鸟",
        "chickens" => "鸡鸣",
        "cows" => "牛叫",
        "sheep" => "羊咩",
        "highway" => "高速公路",
        "road" => "马路车流",
        "ambulance-siren" => "救护车笛",
        "busy-street" => "繁华街道",
        "crowd" => "人群熙攘",
        "traffic" => "城市交通",
        "fireworks" => "烟花",
        "cafe" => "咖啡馆",
        "airport" => "机场大厅",
        "church" => "教堂",
        "temple" => "古寺禅意",
        "construction-site" => "施工工地",
        "underwater" => "水下世界",
        "crowded-bar" => "热闹酒馆",
        "night-village" => "夜幕乡村",
        "subway-station" => "地铁站",
        "office" => "办公室",
        "supermarket" => "超市",
        "carousel" => "旋转木马",
        "laboratory" => "实验室",
        "laundry-room" => "洗衣房",
        "restaurant" => "餐厅",
        "library" => "图书馆",
        "train" => "行驶火车",
        "inside-a-train" => "火车车厢",
        "airplane" => "飞机客舱",
        "submarine" => "潜水艇",
        "sailboat" => "帆船",
        "rowing-boat" => "划船",
        "keyboard" => "机械键盘",
        "typewriter" => "老式打字机",
        "paper" => "翻阅纸张",
        "clock" => "时钟滴答",
        "wind-chimes" => "风铃",
        "singing-bowl" => "颂钵",
        "ceiling-fan" => "吊扇转动",
        "dryer" => "烘干机",
        "slide-projector" => "幻灯机",
        "boiling-water" => "煮沸开水",
        "bubbles" => "水中气泡",
        "tuning-radio" => "调频收音机",
        "morse-code" => "摩尔斯电码",
        "washing-machine" => "洗衣机",
        "vinyl-effect" => "黑胶底噪",
        "windshield-wipers" => "雨刮器",
        "white-noise" => "白噪音",
        "pink-noise" => "粉红噪音",
        "brown-noise" => "布朗噪音",
        _ => return None,
    })
}

const PRIORITY_BUILTIN_IDS: &[&str] = &[
    "campfire",
    "light-rain",
    "waves",
    "rain-on-window",
    "thunder",
    "cafe",
    "library",
    "keyboard",
    "white-noise",
    "pink-noise",
    "brown-noise",
];

fn scan_audio_tree(root: &Path, prefix: &str, depth: usize, out: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() || name.starts_with('.') {
            continue;
        }
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if let Ok(ft) = entry.file_type() {
            if ft.is_file() && is_ambient_audio_path(&rel) {
                out.push(rel);
            } else if ft.is_dir() && depth < 1 {
                scan_audio_tree(&entry.path(), &rel, depth + 1, out);
            }
        }
    }
}

pub fn list_ambient_audio(folder: &Path, builtin: bool) -> Value {
    let path_str = folder.to_string_lossy().into_owned();
    if path_str.trim().is_empty() {
        return json!({ "path": "", "tracks": [], "missing": false });
    }
    let Ok(meta) = fs::metadata(folder) else {
        return json!({ "path": path_str, "tracks": [], "missing": true });
    };
    if !meta.is_dir() {
        return json!({ "path": path_str, "tracks": [], "missing": true });
    }
    let mut rels = Vec::new();
    scan_audio_tree(folder, "", 0, &mut rels);

    let mut tracks: Vec<(String, String, String, String, String)> = rels
        .into_iter()
        .map(|rel| {
            let parts: Vec<&str> = rel.split('/').collect();
            let category = if builtin && parts.len() > 1 && AMBIENT_CATEGORY_ORDER.contains(&parts[0]) {
                parts[0].to_string()
            } else {
                "custom".to_string()
            };
            let file_name = parts[parts.len() - 1];
            let id = Path::new(file_name)
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| file_name.to_string());
            let title = if builtin {
                builtin_ambient_label(&id)
                    .map(str::to_string)
                    .unwrap_or_else(|| id.clone())
            } else {
                id.clone()
            };
            let cat_label = ambient_category_label(&category).to_string();
            (rel, id, category, cat_label, title)
        })
        .collect();

    tracks.sort_by(|a, b| {
        if builtin {
            let ca = AMBIENT_CATEGORY_ORDER
                .iter()
                .position(|&c| c == a.2)
                .unwrap_or(usize::MAX);
            let cb = AMBIENT_CATEGORY_ORDER
                .iter()
                .position(|&c| c == b.2)
                .unwrap_or(usize::MAX);
            if ca != cb {
                return ca.cmp(&cb);
            }
            let pa = PRIORITY_BUILTIN_IDS
                .iter()
                .position(|&p| p == a.1)
                .unwrap_or(usize::MAX);
            let pb = PRIORITY_BUILTIN_IDS
                .iter()
                .position(|&p| p == b.1)
                .unwrap_or(usize::MAX);
            if pa != pb {
                return pa.cmp(&pb);
            }
        }
        natural_cmp(&a.4, &b.4)
    });

    let items: Vec<Value> = tracks
        .into_iter()
        .map(|(name, id, category, category_label, title)| {
            json!({
                "name": name,
                "id": id,
                "category": category,
                "categoryLabel": category_label,
                "title": title,
                "builtin": builtin,
            })
        })
        .collect();

    json!({ "path": path_str, "tracks": items, "missing": false })
}

fn contained_media_file(folder: &Path, candidate: &Path) -> Option<PathBuf> {
    let root = fs::canonicalize(folder).ok()?;
    let target = fs::canonicalize(candidate).ok()?;
    if target.starts_with(&root) && target != root && target.is_file() {
        Some(target)
    } else {
        None
    }
}

// --- Bing Wallpaper ---

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BingItem {
    pub date: String,
    pub title: String,
    pub copyright: String,
    pub urlbase: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BingFavorite {
    pub market: String,
    pub date: String,
    pub title: String,
    pub copyright: String,
    pub urlbase: String,
    #[serde(rename = "savedPath", default)]
    pub saved_path: String,
    #[serde(rename = "savedAt", default)]
    pub saved_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct BingCatalog {
    #[serde(rename = "updatedDay", default)]
    updated_day: String,
    #[serde(default)]
    items: Vec<BingItem>,
}

fn normalize_market(market: Option<&str>) -> &'static str {
    if market == Some("en-US") {
        "en-US"
    } else {
        "zh-CN"
    }
}

fn is_valid_date(date: &str) -> bool {
    date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit())
}

fn bing_cache_day() -> i64 {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    // Approximate local UTC+8 if TZ unavailable; accurate enough for daily cache key
    (secs + 8 * 3600) / 86400
}

fn bing_date(days: i64) -> String {
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}{m:02}{d:02}")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

#[derive(Clone)]
pub struct BingStore {
    cache_dir: PathBuf,
}

impl BingStore {
    pub fn new(cache_dir: PathBuf) -> Self {
        let store = Self { cache_dir };
        let day = bing_cache_day();
        let cutoff = bing_date(day - 29);
        store.prune_images(&cutoff);
        for market in ["zh-CN", "en-US"] {
            store.prune_catalog(market, &cutoff);
        }
        store
    }

    fn prune_images(&self, cutoff: &str) {
        for sub in ["thumbs", "full"] {
            if let Ok(entries) = fs::read_dir(self.cache_dir.join(sub)) {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    let date = name.strip_prefix("zh-CN-").or_else(|| name.strip_prefix("en-US-"))
                        .and_then(|suffix| suffix.strip_suffix(".jpg"));
                    if date.is_some_and(|date| is_valid_date(date) && date < cutoff) {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
        }
    }

    fn catalog_path(&self, market: &str) -> PathBuf {
        self.cache_dir.join(format!("catalog-{market}.json"))
    }

    fn favorites_path(&self) -> PathBuf {
        self.cache_dir.join("favorites.json")
    }

    fn read_catalog(&self, market: &str) -> BingCatalog {
        fs::read_to_string(self.catalog_path(market))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn prune_catalog(&self, market: &str, cutoff: &str) -> BingCatalog {
        let mut catalog = self.read_catalog(market);
        let old_len = catalog.items.len();
        catalog.items.retain(|item| is_valid_date(&item.date) && item.date.as_str() >= cutoff);
        if catalog.items.len() != old_len {
            self.write_catalog(market, &catalog);
        }
        catalog
    }

    fn write_catalog(&self, market: &str, cat: &BingCatalog) {
        let _ = fs::create_dir_all(&self.cache_dir);
        let path = self.catalog_path(market);
        let tmp = path.with_extension("json.tmp");
        if let Ok(raw) = serde_json::to_string_pretty(cat) {
            if fs::write(&tmp, raw).is_ok() {
                let _ = fs::rename(&tmp, &path);
            }
        }
    }

    fn read_favorites(&self) -> Vec<BingFavorite> {
        fs::read_to_string(self.favorites_path())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn write_favorites(&self, list: &[BingFavorite]) {
        let _ = fs::create_dir_all(&self.cache_dir);
        let path = self.favorites_path();
        let tmp = path.with_extension("json.tmp");
        if let Ok(raw) = serde_json::to_string_pretty(list) {
            if fs::write(&tmp, raw).is_ok() {
                let _ = fs::rename(&tmp, &path);
            }
        }
    }

    pub fn list(&self, market: Option<&str>, force: bool) -> Value {
        let mkt = normalize_market(market);
        let origin = if mkt == "en-US" {
            "https://www.bing.com"
        } else {
            "https://cn.bing.com"
        };
        let cache_day = bing_cache_day();
        let today = bing_date(cache_day);
        let cutoff = bing_date(cache_day - 29);
        self.prune_images(&cutoff);
        let cached = self.prune_catalog(mkt, &cutoff);
        let favorites = self.read_favorites();
        if !force && cached.updated_day == today && !cached.items.is_empty() {
            return json!({
                "market": mkt,
                "today": today,
                "items": cached.items,
                "favorites": favorites,
                "offline": false,
                "cached": true,
            });
        }
        let mut merged: HashMap<String, BingItem> = cached
            .items
            .iter()
            .cloned()
            .map(|i| (i.date.clone(), i))
            .collect();
        let mut ok_any = false;
        for idx in [0, 7] {
            let url = format!("{origin}/HPImageArchive.aspx?format=js&idx={idx}&n=8&mkt={mkt}");
            let mut req = HttpRequest::get(&url);
            req.timeout = Duration::from_secs(10);
            if let Ok(resp) = http_client::send(&req) {
                if resp.status == 200 {
                    if let Ok(v) = serde_json::from_slice::<Value>(&resp.body) {
                        ok_any = true;
                        if let Some(arr) = v.get("images").and_then(Value::as_array) {
                            for img in arr {
                                let date = img.get("startdate").and_then(Value::as_str).unwrap_or("");
                                let urlbase = img.get("urlbase").and_then(Value::as_str).unwrap_or("");
                                if is_valid_date(date) && date >= cutoff.as_str() && date <= today.as_str() && urlbase.starts_with('/') {
                                    merged.insert(
                                        date.to_string(),
                                        BingItem {
                                            date: date.to_string(),
                                            title: img
                                                .get("title")
                                                .and_then(Value::as_str)
                                                .unwrap_or("")
                                                .to_string(),
                                            copyright: img
                                                .get("copyright")
                                                .and_then(Value::as_str)
                                                .unwrap_or("")
                                                .to_string(),
                                            urlbase: urlbase.to_string(),
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        if ok_any {
            let mut items: Vec<BingItem> = merged.into_values().collect();
            items.sort_by(|a, b| b.date.cmp(&a.date));
            items.truncate(30);
            self.write_catalog(
                mkt,
                &BingCatalog {
                    updated_day: today.clone(),
                    items: items.clone(),
                },
            );
            json!({
                "market": mkt,
                "today": today,
                "items": items,
                "favorites": favorites,
                "offline": false,
                "cached": false,
            })
        } else {
            json!({
                "market": mkt,
                "today": today,
                "items": cached.items,
                "favorites": favorites,
                "offline": true,
                "cached": true,
            })
        }
    }

    pub fn get_image_file(&self, date: &str, market: Option<&str>, kind: &str) -> Result<PathBuf, String> {
        if !is_valid_date(date) {
            return Err("无效的壁纸日期。".into());
        }
        let mkt = normalize_market(market);
        if date < bing_date(bing_cache_day() - 29).as_str() {
            return self.read_favorites().into_iter()
                .find(|item| item.date == date && item.market == mkt)
                .map(|item| PathBuf::from(item.saved_path))
                .filter(|path| path.is_file())
                .ok_or_else(|| "该日期的壁纸已超过缓存期限。".into());
        }
        let is_thumb = kind == "thumb";
        let sub = if is_thumb { "thumbs" } else { "full" };
        let folder = self.cache_dir.join(sub);
        let _ = fs::create_dir_all(&folder);
        let target = folder.join(format!("{mkt}-{date}.jpg"));
        if target.is_file() {
            return Ok(target);
        }
        // Look up urlbase in catalog or favorites
        let cat = self.read_catalog(mkt);
        let urlbase = cat
            .items
            .iter()
            .find(|i| i.date == date)
            .map(|i| i.urlbase.clone())
            .or_else(|| {
                self.read_favorites()
                    .into_iter()
                    .find(|f| f.date == date && f.market == mkt)
                    .map(|f| f.urlbase)
            })
            .ok_or("找不到该日期的壁纸记录。")?;
        let origin = if mkt == "en-US" {
            "https://www.bing.com"
        } else {
            "https://cn.bing.com"
        };
        let suffix = if is_thumb {
            "_400x240.jpg"
        } else {
            "_UHD.jpg"
        };
        let url = format!("{origin}{urlbase}{suffix}");
        let mut req = HttpRequest::get(&url);
        req.timeout = Duration::from_secs(20);
        let resp = http_client::send(&req)?;
        if resp.status != 200 || resp.body.is_empty() {
            return Err("下载 Bing 壁纸失败。".into());
        }
        let tmp = target.with_extension("jpg.tmp");
        fs::write(&tmp, &resp.body).map_err(|_| "写入壁纸缓存失败。")?;
        let _ = fs::rename(&tmp, &target);
        Ok(target)
    }

    pub fn save_favorite(
        &self,
        market: Option<&str>,
        date: &str,
        save_dir: &Path,
    ) -> Result<Value, String> {
        let mkt = normalize_market(market);
        let cat = self.read_catalog(mkt);
        let item = cat
            .items
            .into_iter()
            .find(|i| i.date == date)
            .ok_or("找不到要收藏的壁纸。")?;
        let img = self.get_image_file(date, Some(mkt), "full")?;
        fs::create_dir_all(save_dir).map_err(|_| "无法创建壁纸保存目录。")?;
        let safe_title: String = item
            .title
            .chars()
            .map(|c| {
                if "<>:\"/\\|?*".contains(c) || c.is_control() {
                    ' '
                } else {
                    c
                }
            })
            .collect::<String>()
            .trim()
            .chars()
            .take(48)
            .collect();
        let file_name = if safe_title.is_empty() {
            format!("Bing-{mkt}-{date}.jpg")
        } else {
            format!("Bing-{date}-{safe_title}.jpg")
        };
        let dst = save_dir.join(file_name);
        fs::copy(&img, &dst).map_err(|_| "保存壁纸文件失败。")?;
        let mut favs = self.read_favorites();
        favs.retain(|f| !(f.date == date && f.market == mkt));
        let fav = BingFavorite {
            market: mkt.to_string(),
            date: date.to_string(),
            title: item.title,
            copyright: item.copyright,
            urlbase: item.urlbase,
            saved_path: dst.to_string_lossy().into_owned(),
            saved_at: crate::library_ext::now_ms().to_string(),
        };
        favs.insert(0, fav.clone());
        self.write_favorites(&favs);
        serde_json::to_value(fav).map_err(|_| "无法编码收藏记录。".into())
    }

    pub fn remove_favorite(&self, market: Option<&str>, date: &str) -> Result<bool, String> {
        let mkt = normalize_market(market);
        let mut favs = self.read_favorites();
        let before = favs.len();
        favs.retain(|f| !(f.date == date && f.market == mkt));
        if favs.len() != before {
            self.write_favorites(&favs);
            return Ok(true);
        }
        Ok(false)
    }
}

// --- Loopback Media Server ---

#[derive(Clone)]
pub struct MediaServer {
    pub port: u16,
    pub access_token: String,
    pub library: Library,
    pub assets_dir: PathBuf,
    pub bing: BingStore,
    pub allowed_origins: Arc<Mutex<HashSet<String>>>,
    album_thumbnails: Arc<Mutex<AlbumThumbnails>>,
}

impl MediaServer {
    pub fn start(library: Library) -> Result<Self, String> {
        let access_token = random_hex(24)?;
        let assets_dir = resolve_assets_dir();
        let bing = BingStore::new(library.root().join("bing-wallpapers"));
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .map_err(|_| "无法启动本地媒体服务。")?;
        let port = listener
            .local_addr()
            .map_err(|_| "无法读取媒体服务端口。")?
            .port();
        let mut origins = HashSet::new();
        origins.insert("http://tauri.localhost".to_string());
        origins.insert("https://tauri.localhost".to_string());
        origins.insert("tauri://localhost".to_string());
        if let Ok(extra) = std::env::var("COREADER_ALLOW_TEST_ORIGIN") {
            if !extra.is_empty() {
                origins.insert(extra);
            }
        }
        let server = Self {
            port,
            access_token,
            library,
            assets_dir,
            bing,
            allowed_origins: Arc::new(Mutex::new(origins)),
            album_thumbnails: Arc::default(),
        };
        let state = server.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let s = state.clone();
                std::thread::spawn(move || {
                    let _ = handle_connection(stream, &s);
                });
            }
        });
        Ok(server)
    }

    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn make_url(&self, path: &str, params: &[(&str, &str)]) -> String {
        let mut url = Url::parse(&format!("{}{}", self.origin(), path)).unwrap();
        {
            let mut q = url.query_pairs_mut();
            for (k, v) in params {
                q.append_pair(k, v);
            }
            q.append_pair("access", &self.access_token);
        }
        url.into()
    }

    pub fn default_album_dir(&self) -> PathBuf {
        self.assets_dir.join("photo")
    }

    pub fn default_ambient_dir(&self) -> PathBuf {
        self.assets_dir.join("sounds")
    }

    pub fn resolve_media_folder(&self, kind: &str, folder: Option<&str>) -> Result<PathBuf, String> {
        let builtin = if kind == "album" {
            self.default_album_dir()
        } else {
            self.default_ambient_dir()
        };
        let Some(f) = folder.filter(|s| !s.trim().is_empty()) else {
            return Ok(builtin);
        };
        let requested = PathBuf::from(f);
        if fs::canonicalize(&requested).ok() == fs::canonicalize(&builtin).ok() && builtin.exists() {
            return Ok(builtin);
        }
        let key = format!("tauri-media-folder-{kind}");
        let authorized = self
            .library
            .get_setting(&key)?
            .and_then(|v| v.as_str().map(PathBuf::from));
        if let Some(auth) = authorized {
            if fs::canonicalize(&requested).ok() == fs::canonicalize(&auth).ok() {
                return Ok(auth);
            }
        }
        Err("请通过文件夹选择器授权此目录。".into())
    }

    pub fn authorize_folder(&self, kind: &str, folder: &str) -> Result<Value, String> {
        if kind != "album" && kind != "ambient" {
            return Err("无效的媒体目录。".into());
        }
        let canonical = fs::canonicalize(folder).map_err(|_| "请选择媒体文件夹。")?;
        if !canonical.is_dir() {
            return Err("请选择媒体文件夹。".into());
        }
        let key = format!("tauri-media-folder-{kind}");
        self.library
            .set_setting(&key, &json!(canonical.to_string_lossy()))?;
        if kind == "album" {
            Ok(list_album_images(&canonical))
        } else {
            Ok(list_ambient_audio(&canonical, false))
        }
    }
}

fn write_cors_headers(out: &mut String, origin: Option<&str>) {
    if let Some(o) = origin {
        out.push_str(&format!("Access-Control-Allow-Origin: {o}\r\n"));
    }
    out.push_str("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n");
    out.push_str("Access-Control-Allow-Headers: Range\r\n");
    out.push_str("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n");
    out.push_str("Cache-Control: private, no-store\r\n");
    out.push_str("Referrer-Policy: no-referrer\r\n");
    out.push_str("Vary: Origin\r\n");
    out.push_str("Connection: close\r\n");
}

fn send_empty(stream: &mut TcpStream, status: &str, extra_headers: &str) -> std::io::Result<()> {
    let resp = format!("HTTP/1.1 {status}\r\n{extra_headers}Content-Length: 0\r\n\r\n");
    stream.write_all(resp.as_bytes())
}

fn handle_connection(mut stream: TcpStream, server: &MediaServer) -> std::io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line)? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return send_empty(&mut stream, "400 Bad Request", "Connection: close\r\n");
    }
    let method = parts[0];
    let raw_target = parts[1];

    let mut headers = HashMap::new();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line)?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let Ok(url) = Url::parse(&format!("http://127.0.0.1{raw_target}")) else {
        return send_empty(&mut stream, "400 Bad Request", "Connection: close\r\n");
    };
    let origin = headers.get("origin").map(String::as_str);
    let access = url
        .query_pairs()
        .find(|(k, _)| k == "access")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();

    let origin_ok = match origin {
        None => true,
        Some(o) => server
            .allowed_origins
            .lock()
            .map(|set| set.contains(o))
            .unwrap_or(false),
    };
    let token_ok = access.len() == 48
        && constant_time_eq(access.as_bytes(), server.access_token.as_bytes());
    if !origin_ok || !token_ok {
        return send_empty(
            &mut stream,
            "403 Forbidden",
            "Cache-Control: no-store\r\nConnection: close\r\n",
        );
    }

    let mut cors = String::new();
    write_cors_headers(&mut cors, origin);

    if method == "OPTIONS" {
        return send_empty(&mut stream, "204 No Content", &cors);
    }
    if method != "GET" && method != "HEAD" {
        return send_empty(&mut stream, "405 Method Not Allowed", &cors);
    }

    let path = url.path();
    if let Some(id) = path.strip_prefix("/documents/") {
        if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return send_empty(&mut stream, "404 Not Found", &cors);
        }
        let Ok(file_path) = server.library.document_path(id) else {
            return send_empty(&mut stream, "404 Not Found", &cors);
        };
        let Ok(mut file) = File::open(&file_path) else {
            return send_empty(&mut stream, "404 Not Found", &cors);
        };
        let size = file.metadata()?.len();
        if let Some(range_hdr) = headers.get("range") {
            if let Some(spec) = range_hdr.strip_prefix("bytes=") {
                if let Some((s_str, e_str)) = spec.split_once('-') {
                    let parsed = match (s_str.is_empty(), e_str.is_empty()) {
                        (false, false) => s_str
                            .parse::<u64>()
                            .ok()
                            .zip(e_str.parse::<u64>().ok())
                            .map(|(s, e)| (s, e.min(size.saturating_sub(1)))),
                        (false, true) => s_str
                            .parse::<u64>()
                            .ok()
                            .map(|s| (s, size.saturating_sub(1))),
                        (true, false) => e_str
                            .parse::<u64>()
                            .ok()
                            .map(|suffix| (size.saturating_sub(suffix), size.saturating_sub(1))),
                        (true, true) => None,
                    };
                    if let Some((start, end)) = parsed.filter(|&(s, e)| s <= e && s < size) {
                        let len = end - start + 1;
                        let head = format!(
                            "HTTP/1.1 206 Partial Content\r\n{cors}Content-Type: application/pdf\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{size}\r\nContent-Length: {len}\r\n\r\n"
                        );
                        stream.write_all(head.as_bytes())?;
                        if method != "HEAD" {
                            file.seek(SeekFrom::Start(start))?;
                            let mut limited = file.take(len);
                            let _ = std::io::copy(&mut limited, &mut stream);
                        }
                        return Ok(());
                    }
                }
            }
            let extra = format!("{cors}Content-Range: bytes */{size}\r\n");
            return send_empty(&mut stream, "416 Range Not Satisfiable", &extra);
        }
        let head = format!(
            "HTTP/1.1 200 OK\r\n{cors}Content-Type: application/pdf\r\nAccept-Ranges: bytes\r\nContent-Length: {size}\r\n\r\n"
        );
        stream.write_all(head.as_bytes())?;
        if method != "HEAD" {
            let _ = std::io::copy(&mut file, &mut stream);
        }
        return Ok(());
    }

    if path == "/album-file" {
        let folder_q = url.query_pairs().find(|(k, _)| k == "folder").map(|(_, v)| v.into_owned());
        let name = url.query_pairs().find(|(k, _)| k == "name").map(|(_, v)| v.into_owned()).unwrap_or_default();
        if !is_album_image_name(&name) {
            return send_empty(&mut stream, "404 Not Found", &cors);
        }
        let Ok(folder) = server.resolve_media_folder("album", folder_q.as_deref()) else {
            return send_empty(
                &mut stream,
                "403 Forbidden",
                "Cache-Control: no-store\r\nConnection: close\r\n",
            );
        };
        let Some(target) = contained_media_file(&folder, &folder.join(&name)) else {
            return send_empty(&mut stream, "404 Not Found", &cors);
        };
        let mime = album_mime_type(&name).unwrap_or("application/octet-stream");
        let dimension = |param: &str| url.query_pairs().find(|(key, _)| key == param)
            .and_then(|(_, value)| value.parse::<u32>().ok()).filter(|&value| value > 0)
            .map(|value| value.clamp(32, ALBUM_THUMBNAIL_MAX_EDGE));
        if let Some(width) = dimension("w") {
            let thumbnail = server.album_thumbnails.lock().ok()
                .and_then(|mut cache| cache.get(&target, mime, width, dimension("h")));
            if let Some(thumbnail) = thumbnail {
                let head = format!(
                    "HTTP/1.1 200 OK\r\n{cors}Content-Type: {}\r\nContent-Length: {}\r\n\r\n",
                    thumbnail.mime, thumbnail.bytes.len(),
                );
                stream.write_all(head.as_bytes())?;
                if method != "HEAD" { stream.write_all(&thumbnail.bytes)?; }
                return Ok(());
            }
        }
        return stream_file(&mut stream, &target, mime, &cors, method == "HEAD");
    }

    if path == "/ambient-file" {
        let source = url.query_pairs().find(|(k, _)| k == "source").map(|(_, v)| v.into_owned());
        let folder_q = url.query_pairs().find(|(k, _)| k == "folder").map(|(_, v)| v.into_owned());
        let name = url.query_pairs().find(|(k, _)| k == "name").map(|(_, v)| v.into_owned()).unwrap_or_default();
        if !is_ambient_audio_path(&name) {
            return send_empty(&mut stream, "404 Not Found", &cors);
        }
        let folder = if source.as_deref() == Some("custom") {
            match server.resolve_media_folder("ambient", folder_q.as_deref()) {
                Ok(f) => f,
                Err(_) => {
                    return send_empty(
                        &mut stream,
                        "403 Forbidden",
                        "Cache-Control: no-store\r\nConnection: close\r\n",
                    );
                }
            }
        } else {
            server.default_ambient_dir()
        };
        let Some(target) = contained_media_file(&folder, &folder.join(&name)) else {
            return send_empty(&mut stream, "404 Not Found", &cors);
        };
        let mime = ambient_mime_type(&name).unwrap_or("application/octet-stream");
        return stream_file(&mut stream, &target, mime, &cors, method == "HEAD");
    }

    if path == "/bing-wallpaper-file" {
        let date = url.query_pairs().find(|(k, _)| k == "date").map(|(_, v)| v.into_owned()).unwrap_or_default();
        let market = url.query_pairs().find(|(k, _)| k == "market").map(|(_, v)| v.into_owned());
        let kind = url.query_pairs().find(|(k, _)| k == "kind").map(|(_, v)| v.into_owned()).unwrap_or_else(|| "full".into());
        let Ok(target) = server.bing.get_image_file(&date, market.as_deref(), &kind) else {
            return send_empty(&mut stream, "404 Not Found", &cors);
        };
        return stream_file(&mut stream, &target, "image/jpeg", &cors, method == "HEAD");
    }

    send_empty(&mut stream, "404 Not Found", &cors)
}

fn stream_file(
    stream: &mut TcpStream,
    path: &Path,
    mime: &str,
    cors: &str,
    head_only: bool,
) -> std::io::Result<()> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    let head = format!(
        "HTTP/1.1 200 OK\r\n{cors}Content-Type: {mime}\r\nContent-Length: {size}\r\n\r\n"
    );
    stream.write_all(head.as_bytes())?;
    if !head_only {
        let _ = std::io::copy(&mut file, stream);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bing_cache_keeps_thirty_days_and_preserves_saved_favorites() {
        let root = std::env::temp_dir().join(format!("bing-retention-{}", uuid::Uuid::new_v4()));
        let cache = root.join("cache");
        let expired = bing_date(bing_cache_day() - 30);
        let oldest = bing_date(bing_cache_day() - 29);
        let catalog = BingStore { cache_dir: cache.clone() };
        for kind in ["thumbs", "full"] {
            let folder = cache.join(kind);
            fs::create_dir_all(&folder).unwrap();
            for date in [&expired, &oldest] {
                fs::write(folder.join(format!("zh-CN-{date}.jpg")), b"fixture").unwrap();
            }
        }
        let favorite = root.join("favorite.jpg");
        fs::write(&favorite, b"favorite").unwrap();
        catalog.write_favorites(&[BingFavorite {
            market: "zh-CN".into(), date: expired.clone(), title: String::new(), copyright: String::new(),
            urlbase: "/example".into(), saved_path: favorite.to_string_lossy().into_owned(), saved_at: String::new(),
        }]);
        catalog.write_catalog("zh-CN", &BingCatalog {
            updated_day: bing_date(bing_cache_day()),
            items: [&expired, &oldest].into_iter().map(|date| BingItem {
                date: date.clone(), title: String::new(), copyright: String::new(), urlbase: "/example".into(),
            }).collect(),
        });
        let store = BingStore::new(cache.clone());
        let retained = store.read_catalog("zh-CN").items;
        assert_eq!(retained.len(), 1);
        assert_eq!(retained[0].date, oldest);
        for kind in ["thumbs", "full"] {
            assert!(!cache.join(kind).join(format!("zh-CN-{expired}.jpg")).exists());
            assert!(cache.join(kind).join(format!("zh-CN-{oldest}.jpg")).is_file());
        }
        assert_eq!(store.get_image_file(&expired, Some("zh-CN"), "full").unwrap(), favorite);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn validates_media_names_and_paths() {
        assert!(is_album_image_name("photo1.jpg"));
        assert!(!is_album_image_name("../secret.jpg"));
        assert!(!is_album_image_name(".hidden.png"));
        assert!(is_ambient_audio_path("rain/light-rain.mp3"));
        assert!(!is_ambient_audio_path("../rain/light-rain.mp3"));
        assert!(!is_ambient_audio_path("C:/evil.mp3"));
    }

    #[test]
    fn album_preview_covers_the_card_and_reuses_the_cached_result() {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../assets/photo/2.jpg");
        let mut cache = AlbumThumbnails::default();
        let preview = cache.get(&source, "image/jpeg", 512, Some(512)).unwrap();
        let repeat = cache.get(&source, "image/jpeg", 512, Some(512)).unwrap();
        assert!(Arc::ptr_eq(&preview, &repeat));

        let photo = image::load_from_memory(&preview.bytes).unwrap();
        assert_eq!(photo.height(), 512);
        assert!(photo.width() > 512 && photo.width() <= ALBUM_THUMBNAIL_MAX_EDGE);
        let picker = cache.get(&source, "image/jpeg", 360, None).unwrap();
        assert_eq!(image::load_from_memory(&picker.bytes).unwrap().width(), 360);
        assert_eq!(cache.bytes, preview.bytes.len() + picker.bytes.len());
    }
}
