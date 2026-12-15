use crate::crypto::hex_encode;
use crate::http_client::{self, HttpRequest};
use dom_query::Document;
use semver::Version;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const DEFAULT_RELEASES_API: &str = "https://api.github.com/repos/YuboCoco/CoReader/releases/latest";
const DEFAULT_RELEASES_WEB: &str = "https://github.com/YuboCoco/CoReader/releases/latest";

fn release_notes_from_page(page: &str) -> Option<String> {
    let document = Document::from(page);
    let notes = document.select_single("[data-test-selector='body-content'].markdown-body");
    let body = notes.nodes().first()?.md(Some(&["script", "style", "meta", "head", "template", "iframe", "svg", "img"]));
    (!body.trim().is_empty()).then(|| body.trim().to_owned())
}

fn fetch_release_notes(url: &url::Url, current_version: &str) -> Option<String> {
    let mut req = HttpRequest::get(url.as_str());
    req.timeout = Duration::from_secs(5);
    req.follow_redirects = false;
    req.headers.push(("Accept".into(), "text/html".into()));
    req.headers.push(("User-Agent".into(), format!("CoReader/{current_version}")));
    let mut page = Vec::new();
    let response = http_client::send_stream(&req, |chunk| {
        if page.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err("发布页内容超出大小限制。".into());
        }
        page.extend_from_slice(chunk);
        Ok(())
    }).ok()?;
    if !(200..300).contains(&response.status) {
        return None;
    }
    release_notes_from_page(std::str::from_utf8(&page).ok()?)
}

#[cfg(debug_assertions)]
fn local_release_page_fixture(api_endpoint: &str) -> Option<String> {
    let api = url::Url::parse(api_endpoint).ok()?;
    let web = url::Url::parse(&std::env::var("COREADER_UPDATE_WEB_URL").ok()?).ok()?;
    if !matches!(api.host_str(), Some("127.0.0.1" | "localhost")) || api.origin() != web.origin() {
        return None;
    }
    Some(web.into())
}

/// Coalesces high-frequency download chunk callbacks into smooth UI progress events,
/// always preserving the initial download-start event and the final 100% completion event.
pub struct ProgressThrottle {
    min_interval: Duration,
    last_emit: Option<Instant>,
    last_percent: Option<u64>,
    emitted_done: bool,
}

impl ProgressThrottle {
    pub fn new(min_interval: Duration) -> Self {
        Self {
            min_interval,
            last_emit: None,
            last_percent: None,
            emitted_done: false,
        }
    }

    /// Returns `Some(percent)` if a progress event should be emitted at `now`.
    pub fn should_emit(&mut self, received: u64, total: u64, now: Instant) -> Option<u64> {
        let percent = if total > 0 {
            ((received as f64 / total as f64) * 100.0).round().min(100.0) as u64
        } else {
            0
        };
        let is_done = total > 0 && received >= total;
        if is_done {
            if self.emitted_done {
                return None;
            }
            self.emitted_done = true;
            self.last_emit = Some(now);
            self.last_percent = Some(100);
            return Some(100);
        }
        let Some(prev) = self.last_emit else {
            // Always emit download start immediately
            self.last_emit = Some(now);
            self.last_percent = Some(percent);
            return Some(percent);
        };
        if now.duration_since(prev) >= self.min_interval
            && (total == 0 || self.last_percent != Some(percent))
        {
            self.last_emit = Some(now);
            self.last_percent = Some(percent);
            return Some(percent);
        }
        None
    }
}

/// Single unified version source baked into the Rust binary at compile time.
/// `package-rust-test-win.mjs` sets `COREADER_APP_VERSION` when compiling A vs B.
pub fn app_version() -> &'static str {
    option_env!("COREADER_APP_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

pub fn is_valid_sha256_hex(s: &str) -> bool {
    let t = s.trim();
    t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_rust_win_x64_installer_name(name: &str, version: &Version) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    let has_platform = lower.contains("win") && lower.contains("x64") && lower.ends_with(".exe");
    if !has_platform {
        return false;
    }
    let has_rust_tag = lower.contains("coreader-rust")
        || (lower.contains("rust") && lower.contains("coreader"))
        || lower.contains("tauri");
    if has_rust_tag {
        return true;
    }
    let is_stable_rust_release = version.pre.is_empty() && *version >= Version::new(0, 2, 5);
    is_stable_rust_release && lower.starts_with("coreader-") && lower.contains("-setup-")
}

fn extract_asset_sha256(asset: &Value, sums: &[(String, String)]) -> Option<String> {
    let direct = asset.get("sha256").and_then(Value::as_str).unwrap_or("");
    if is_valid_sha256_hex(direct) {
        return Some(direct.trim().to_ascii_lowercase());
    }
    let digest = asset.get("digest").and_then(Value::as_str).unwrap_or("");
    let digest_hex = digest.strip_prefix("sha256:").unwrap_or(digest);
    if is_valid_sha256_hex(digest_hex) {
        return Some(digest_hex.trim().to_ascii_lowercase());
    }
    let name = asset.get("name").and_then(Value::as_str).unwrap_or("").trim();
    sums.iter()
        .find(|(file, _)| file.eq_ignore_ascii_case(name))
        .map(|(_, hash)| hash.clone())
}

fn parse_sha256sums(body: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let hash = parts.next().unwrap_or("").trim();
        let file = parts.next().unwrap_or("").trim().trim_start_matches('*');
        if is_valid_sha256_hex(hash) && !file.is_empty() {
            let base = Path::new(file)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| file.to_string());
            out.push((base, hash.to_ascii_lowercase()));
        }
    }
    out
}

fn is_trusted_download_url(url: &str) -> bool {
    url.starts_with("https://")
        || url.starts_with("http://127.0.0.1")
        || url.starts_with("http://localhost")
}

fn fetch_sha256sums_url(url: &str, current_version: &str) -> Result<Vec<(String, String)>, String> {
    if !is_trusted_download_url(url) {
        return Err("校验清单地址不受信任。".into());
    }
    let mut req = HttpRequest::get(url);
    req.timeout = Duration::from_secs(10);
    req.headers
        .push(("User-Agent".into(), format!("CoReader/{current_version}")));
    let resp = http_client::send(&req)?;
    if !(200..300).contains(&resp.status) {
        return Err(format!("HTTP {}。", resp.status));
    }
    Ok(parse_sha256sums(&resp.text()))
}

fn is_matching_rust_win_x64_asset(
    asset: &Value,
    version: &Version,
    sums: &[(String, String)],
) -> bool {
    let name = asset.get("name").and_then(Value::as_str).unwrap_or("");
    if !is_rust_win_x64_installer_name(name, version) {
        return false;
    }
    let url = asset
        .get("browser_download_url")
        .or_else(|| asset.get("url"))
        .and_then(Value::as_str)
        .unwrap_or("");
    extract_asset_sha256(asset, sums).is_some() && is_trusted_download_url(url)
}

#[derive(Clone, Default)]
pub struct UpdateManager {
    cancel: Arc<Mutex<Option<Arc<AtomicBool>>>>,
}

impl UpdateManager {
    pub fn check(&self, current_version: &str, _manual: bool) -> Result<Value, String> {
        let custom_endpoint = std::env::var("COREADER_UPDATE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty());
        #[cfg(debug_assertions)]
        let local_web = custom_endpoint.as_deref().and_then(local_release_page_fixture);
        #[cfg(not(debug_assertions))]
        let local_web: Option<String> = None;
        self.check_at(
            current_version,
            custom_endpoint.as_deref().unwrap_or(DEFAULT_RELEASES_API),
            custom_endpoint.is_none().then_some(DEFAULT_RELEASES_WEB).or(local_web.as_deref()),
        )
    }

    fn check_at(
        &self,
        current_version: &str,
        api_endpoint: &str,
        web_latest_url: Option<&str>,
    ) -> Result<Value, String> {
        let mut req = HttpRequest::get(api_endpoint);
        req.timeout = Duration::from_secs(12);
        req.headers
            .push(("Accept".into(), "application/vnd.github+json".into()));
        req.headers
            .push(("User-Agent".into(), format!("CoReader/{current_version}")));
        let mut release = match http_client::send(&req) {
            Ok(resp) if (200..300).contains(&resp.status) => {
                self.parse_api_release(current_version, &resp.body)?
            }
            result => {
                let failure = match result {
                    Ok(resp) if matches!(resp.status, 403 | 429) || resp.status >= 500 => format!("HTTP {}", resp.status),
                    Ok(resp) => return Err(format!("检查更新失败（HTTP {}）。", resp.status)),
                    Err(err) => err,
                };
                let web_latest_url = web_latest_url.ok_or_else(|| format!("检查更新失败（{failure}）。"))?;
                self.check_via_web_redirect(current_version, web_latest_url).map_err(|err| {
                    format!("更新 API 不可用（{failure}），GitHub 发布页回退失败。{err}")
                })?
            }
        };
        if release["available"].as_bool() == Some(true) && release["notes"].as_str().unwrap_or("").trim().is_empty() {
            let notes = web_latest_url.and_then(|base| {
                let version = release["version"].as_str()?;
                let url = url::Url::parse(base).ok()?.join(&format!("tag/v{version}")).ok()?;
                fetch_release_notes(&url, current_version)
            });
            if let Some(notes) = notes {
                release["notes"] = Value::String(notes);
            }
        }
        Ok(release)
    }

    fn parse_api_release(&self, current_version: &str, body: &[u8]) -> Result<Value, String> {
        let payload: Value =
            serde_json::from_slice(body).map_err(|_| "更新信息格式无效。")?;
        let tag = payload
            .get("tag_name")
            .or_else(|| payload.get("version"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .trim_start_matches('v');
        let latest = Version::parse(tag).map_err(|_| "更新版本号无效。")?;
        let current = Version::parse(current_version.trim_start_matches('v'))
            .unwrap_or_else(|_| Version::new(0, 1, 0));
        if latest <= current {
            return Ok(json!({
                "available": false,
                "current": current.to_string(),
                "latest": latest.to_string(),
            }));
        }

        let assets = payload
            .get("assets")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let needs_sums = assets.iter().any(|a| {
            let name = a.get("name").and_then(Value::as_str).unwrap_or("");
            is_rust_win_x64_installer_name(name, &latest)
                && extract_asset_sha256(a, &[]).is_none()
        });
        let sums = if needs_sums {
            assets
                .iter()
                .find(|a| {
                    a.get("name")
                        .and_then(Value::as_str)
                        .is_some_and(|n| n.eq_ignore_ascii_case("SHA256SUMS.txt"))
                })
                .and_then(|a| {
                    a.get("browser_download_url")
                        .or_else(|| a.get("url"))
                        .and_then(Value::as_str)
                })
                .and_then(|u| fetch_sha256sums_url(u, current_version).ok())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let Some(chosen) = assets
            .iter()
            .find(|a| is_matching_rust_win_x64_asset(a, &latest, &sums))
        else {
            return Ok(json!({
                "available": false,
                "current": current.to_string(),
                "latest": latest.to_string(),
                "reason": "no-compatible-verified-asset",
            }));
        };
        let sha256 = extract_asset_sha256(chosen, &sums).unwrap_or_default();

        let release_url = payload.get("html_url").and_then(Value::as_str)
            .filter(|url| !url.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("https://github.com/YuboCoco/CoReader/releases/tag/v{latest}"));
        Ok(json!({
            "available": true,
            "current": current.to_string(),
            "version": latest.to_string(),
            "latest": latest.to_string(),
            "notes": payload.get("body").and_then(Value::as_str).unwrap_or(""),
            "url": release_url,
            "downloadUrl": chosen.get("browser_download_url").or_else(|| chosen.get("url")).and_then(Value::as_str).unwrap_or(""),
            "assetName": chosen.get("name").and_then(Value::as_str).unwrap_or(""),
            "sha256": sha256,
            "channel": "rust-win-x64",
        }))
    }

    fn check_via_web_redirect(
        &self,
        current_version: &str,
        web_latest_url: &str,
    ) -> Result<Value, String> {
        let web_latest = url::Url::parse(web_latest_url).map_err(|_| "发布页地址无效。")?;
        let tag_prefix = web_latest.join("tag/v").map_err(|_| "发布页地址无效。")?;
        let mut req = HttpRequest::get(web_latest_url);
        req.timeout = Duration::from_secs(12);
        req.follow_redirects = false;
        req.headers
            .push(("User-Agent".into(), format!("CoReader/{current_version}")));
        let resp = http_client::send(&req).map_err(|err| format!("读取最新发布页失败。{err}"))?;
        if !matches!(resp.status, 301 | 302 | 303 | 307 | 308) {
            return Err(format!("读取最新发布页失败（HTTP {}）。", resp.status));
        }
        let location = resp.header("location")
            .and_then(|value| web_latest.join(value.trim()).ok())
            .ok_or("最新发布页缺少版本跳转地址。")?;
        let tag_suffix = location
            .as_str()
            .strip_prefix(tag_prefix.as_str())
            .ok_or("最新发布页跳转到了非预期地址。")?;
        let latest = Version::parse(tag_suffix).map_err(|_| "发布页版本号无效。")?;
        let current = Version::parse(current_version.trim_start_matches('v'))
            .unwrap_or_else(|_| Version::new(0, 1, 0));
        if latest <= current {
            return Ok(json!({
                "available": false,
                "current": current.to_string(),
                "latest": latest.to_string(),
            }));
        }

        let base = web_latest.join(&format!("download/v{latest}/")).map_err(|_| "下载地址无效。")?;
        let sums = fetch_sha256sums_url(&format!("{base}SHA256SUMS.txt"), current_version)
            .map_err(|err| format!("读取 v{latest} 的 SHA-256 校验清单失败。{err}"))?;
        let Some((asset_name, sha256)) = sums
            .into_iter()
            .find(|(name, _)| {
                name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                    && is_rust_win_x64_installer_name(name, &latest)
            })
        else {
            return Err(format!("v{latest} 的校验清单缺少可验证的 Windows x64 安装包。"));
        };
        Ok(json!({
            "available": true,
            "current": current.to_string(),
            "version": latest.to_string(),
            "latest": latest.to_string(),
            "notes": "",
            "url": location.as_str(),
            "downloadUrl": format!("{base}{asset_name}"),
            "assetName": asset_name,
            "sha256": sha256,
            "channel": "rust-win-x64",
        }))
    }

    pub fn download_and_verify_with_progress<F>(
        &self,
        url: &str,
        dest_dir: &Path,
        file_name: &str,
        expected_sha256: &str,
        mut on_progress: F,
    ) -> Result<PathBuf, String>
    where
        F: FnMut(u64, u64),
    {
        if !is_valid_sha256_hex(expected_sha256) {
            return Err("更新清单缺少有效的 SHA-256 校验值，已拒绝下载。".into());
        }
        if !(url.starts_with("https://")
            || url.starts_with("http://127.0.0.1")
            || url.starts_with("http://localhost"))
        {
            return Err("更新下载地址不受信任。".into());
        }
        fs::create_dir_all(dest_dir).map_err(|_| "无法创建更新下载目录。")?;
        let safe_name = Path::new(file_name)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "CoReader-Rust-Update.exe".into());
        let final_path = dest_dir.join(&safe_name);
        let part_path = dest_dir.join(format!("{safe_name}.part"));

        let cancel = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.cancel.lock() {
            if let Some(prev) = guard.take() {
                prev.store(true, Ordering::Release);
            }
            *guard = Some(cancel.clone());
        }

        let mut file = File::create(&part_path).map_err(|_| "无法创建更新临时文件。")?;
        let mut hasher = Sha256::new();
        let mut received: u64 = 0;
        let content_total = std::sync::atomic::AtomicU64::new(0);
        let mut req = HttpRequest::get(url);
        req.timeout = Duration::from_secs(300);
        req.cancel = Some(&cancel);
        let resp = http_client::send_stream_with_headers(
            &req,
            |_status, headers| {
                if let Some(len) = headers.get("content-length").and_then(|v| v.parse::<u64>().ok()) {
                    content_total.store(len, Ordering::Release);
                }
            },
            |chunk| {
                hasher.update(chunk);
                file.write_all(chunk)
                    .map_err(|_| "写入更新安装包失败。".to_string())?;
                received += chunk.len() as u64;
                on_progress(received, content_total.load(Ordering::Acquire));
                Ok(())
            },
        );
        drop(file);

        let resp = match resp {
            Ok(r) if r.status >= 200 && r.status < 300 => r,
            Ok(r) => {
                let _ = fs::remove_file(&part_path);
                return Err(format!("下载更新失败（HTTP {}）。", r.status));
            }
            Err(e) => {
                let _ = fs::remove_file(&part_path);
                if cancel.load(Ordering::Acquire) {
                    return Err("CANCELED".into());
                }
                return Err(e);
            }
        };
        let known_total = content_total.load(Ordering::Acquire);
        let total = if known_total > 0 {
            known_total
        } else {
            resp.header("content-length")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(received)
        };
        on_progress(received, total);

        let actual_hash = hex_encode(&hasher.finalize());
        if !actual_hash.eq_ignore_ascii_case(expected_sha256.trim()) {
            let _ = fs::remove_file(&part_path);
            return Err("更新包 SHA-256 校验失败，已中止安装。".into());
        }
        let _ = fs::remove_file(&final_path);
        fs::rename(&part_path, &final_path).map_err(|_| "保存更新包失败。")?;
        Ok(final_path)
    }

    pub fn download_and_verify(
        &self,
        url: &str,
        dest_dir: &Path,
        file_name: &str,
        expected_sha256: Option<&str>,
    ) -> Result<PathBuf, String> {
        let sha = expected_sha256.unwrap_or("");
        self.download_and_verify_with_progress(url, dest_dir, file_name, sha, |_, _| {})
    }

    pub fn launch_installer(&self, installer_path: &Path, target_dir: &Path) -> Result<(), String> {
        let mut cmd = Command::new(installer_path);
        cmd.arg("--silent")
            .arg("--dir")
            .arg(target_dir)
            .arg("--wait-pid")
            .arg(std::process::id().to_string());
        if std::env::var("COREADER_UPDATE_NO_RELAUNCH").as_deref() != Ok("1") {
            cmd.arg("--relaunch");
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        cmd.spawn()
            .map_err(|e| format!("无法启动更新安装程序：{e}"))?;
        Ok(())
    }

    pub fn cancel(&self) -> bool {
        if let Ok(mut guard) = self.cancel.lock() {
            if let Some(flag) = guard.take() {
                flag.store(true, Ordering::Release);
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{Ipv4Addr, SocketAddr, TcpListener};

    #[test]
    fn rejects_electron_only_and_missing_sha256_update_manifests() {
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        let port = listener.local_addr().unwrap().port();
        let manifests = vec![
            // 1. Electron-only asset must NOT be selected
            json!({
                "tag_name": "v0.2.5-test.2",
                "assets": [{
                    "name": "CoReader-0.2.5-Setup-win-x64.exe",
                    "browser_download_url": format!("http://127.0.0.1:{port}/e.exe"),
                    "sha256": "a".repeat(64)
                }]
            })
            .to_string(),
            // 2. Rust asset missing sha256 must NOT be selected
            json!({
                "tag_name": "v0.2.5-test.2",
                "assets": [{
                    "name": "CoReader-Rust-Test-0.2.5-test.2-Setup-win-x64.exe",
                    "browser_download_url": format!("http://127.0.0.1:{port}/r.exe")
                }]
            })
            .to_string(),
            // 3. Valid Rust asset with sha256 IS selected
            json!({
                "tag_name": "v0.2.5-test.2",
                "assets": [{
                    "name": "CoReader-Rust-Test-0.2.5-test.2-Setup-win-x64.exe",
                    "browser_download_url": format!("http://127.0.0.1:{port}/r.exe"),
                    "sha256": "b".repeat(64)
                }]
            })
            .to_string(),
        ];
        std::thread::spawn(move || {
            for (stream, body) in listener.incoming().flatten().zip(manifests.into_iter()) {
                let mut s = stream;
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });

        let endpoint = format!("http://127.0.0.1:{port}/latest");
        let mgr = UpdateManager::default();
        let r1 = mgr.check_at("0.2.5-test.1", &endpoint, None).unwrap();
        assert_eq!(r1["available"], false);
        let r2 = mgr.check_at("0.2.5-test.1", &endpoint, None).unwrap();
        assert_eq!(r2["available"], false);
        let r3 = mgr.check_at("0.2.5-test.1", &endpoint, None).unwrap();
        assert_eq!(r3["available"], true);
        assert_eq!(r3["version"], "0.2.5-test.2");
    }

    #[test]
    fn update_download_requires_sha256_and_rejects_corrupt_payload() {
        let payload = b"CoReader-Test-Installer-Payload-B";
        let expected_hash = hex_encode(&Sha256::digest(payload));
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        let port = listener.local_addr().unwrap().port();
        let payload_copy = payload.to_vec();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten().take(2) {
                let mut s = stream;
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf);
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload_copy.len()
                );
                let _ = s.write_all(head.as_bytes());
                let _ = s.write_all(&payload_copy);
            }
        });

        let dir = std::env::temp_dir().join(format!("coreader-upd-{}", uuid::Uuid::new_v4()));
        let mgr = UpdateManager::default();
        let url = format!("http://127.0.0.1:{port}/CoReader-Rust-B.exe");

        // Empty SHA-256 MUST fail before even downloading
        assert!(mgr.download_and_verify(&url, &dir, "CoReader-B.exe", None).is_err());

        // Wrong SHA-256 must fail and leave no final file
        assert!(mgr
            .download_and_verify(&url, &dir, "CoReader-B.exe", Some(&"0".repeat(64)))
            .is_err());
        assert!(!dir.join("CoReader-B.exe").exists());

        // Matching SHA-256 succeeds
        let saved = mgr
            .download_and_verify(&url, &dir, "CoReader-B.exe", Some(&expected_hash))
            .unwrap();
        assert_eq!(fs::read(saved).unwrap(), payload);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn progress_throttle_coalesces_612mb_chunks_preserving_start_and_completion() {
        let total: u64 = 612_777_233;
        let chunk: u64 = 16_384;
        let mut throttle = ProgressThrottle::new(Duration::from_millis(100));
        let start = Instant::now();
        let mut raw_events: u64 = 0;
        let mut emitted: Vec<u64> = Vec::new();
        let mut received: u64 = 0;
        while received < total {
            received = (received + chunk).min(total);
            raw_events += 1;
            // Simulate a ~2-second local loopback download (53 microseconds per 16KB chunk)
            let now = start + Duration::from_micros(raw_events * 53);
            if let Some(pct) = throttle.should_emit(received, total, now) {
                emitted.push(pct);
            }
        }
        // Final post-loop completion callback (as emitted by download_and_verify_with_progress)
        if let Some(pct) = throttle.should_emit(total, total, start + Duration::from_secs(2)) {
            emitted.push(pct);
        }
        assert_eq!(raw_events, 37_401);
        assert!(!emitted.is_empty());
        assert_eq!(*emitted.first().unwrap(), 0);
        assert_eq!(*emitted.last().unwrap(), 100);
        assert!(emitted.windows(2).all(|w| w[0] <= w[1]));
        assert!(
            emitted.len() <= 30,
            "expected throttled events <= 30, got {}",
            emitted.len()
        );
    }

    #[test]
    fn api_403_falls_back_to_release_redirect_and_requires_sha256() {
        let hash = "c".repeat(64);
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        let port = listener.local_addr().unwrap().port();
        let sums_body = format!("{hash}  CoReader-0.2.6-Setup-win-x64.exe\n");
        let server = std::thread::spawn(move || {
            for (idx, stream) in listener.incoming().flatten().take(13).enumerate() {
                let mut s = stream;
                let mut buf = [0u8; 2048];
                let len = s.read(&mut buf).unwrap();
                let request = String::from_utf8_lossy(&buf[..len]);
                let (path, status, headers, body) = match idx {
                    0 | 4 | 6 | 9 => ("/api/latest", "403 Forbidden", "", ""),
                    1 | 5 | 7 | 10 => ("/releases/latest", "302 Found", "Location: /releases/tag/v0.2.6\r\n", ""),
                    2 | 11 => ("/releases/download/v0.2.6/SHA256SUMS.txt", "200 OK", "", sums_body.as_str()),
                    3 => ("/releases/tag/v0.2.6", "200 OK", "", r#"<main>
                      <nav>站点导航</nav>
                      <div data-pjax="true" data-test-selector="body-content" class="markdown-body tmp-my-3">
                        <h2>更新内容</h2><ul><li><strong>阅读器</strong>支持新版说明 &amp; 跳转。</li></ul>
                      </div><details>Assets</details></main>"#),
                    8 => ("/releases/download/v0.2.6/SHA256SUMS.txt", "404 Not Found", "", ""),
                    _ => ("/releases/tag/v0.2.6", "404 Not Found", "", ""),
                };
                assert!(request.starts_with(&format!("GET {path} ")), "{request}");
                write!(s, "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });

        let mgr = UpdateManager::default();
        let origin = format!("http://127.0.0.1:{port}");
        let api = format!("{origin}/api/latest");
        let web = format!("{origin}/releases/latest");
        let res = mgr.check_at("0.2.5", &api, Some(&web)).unwrap();
        assert_eq!(res["available"], true);
        assert_eq!(res["version"], "0.2.6");
        assert_eq!(res["assetName"], "CoReader-0.2.6-Setup-win-x64.exe");
        assert_eq!(res["sha256"], hash);
        let notes = res["notes"].as_str().unwrap();
        assert!(notes.contains("## 更新内容") && notes.contains("**阅读器**") && notes.contains("& 跳转"));
        assert!(!notes.contains("站点导航") && !notes.contains("Assets"));
        assert_eq!(
            res["downloadUrl"],
            format!("{origin}/releases/download/v0.2.6/CoReader-0.2.6-Setup-win-x64.exe")
        );
        assert_eq!(mgr.check_at("0.2.6", &api, Some(&web)).unwrap()["available"], false);
        let err = mgr.check_at("0.2.5", &api, Some(&web)).unwrap_err();
        assert!(err.contains("HTTP 403") && err.contains("校验清单") && err.contains("HTTP 404"), "{err}");
        let missing_notes = mgr.check_at("0.2.5", &api, Some(&web)).unwrap();
        assert_eq!(missing_notes["available"], true);
        assert_eq!(missing_notes["notes"], "");
        assert_eq!(missing_notes["sha256"], hash);
        server.join().unwrap();
    }
}
