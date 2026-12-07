#![cfg_attr(not(test), windows_subsystem = "windows")]

use std::collections::BTreeSet;
use std::env;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::windows::process::CommandExt;
use std::os::windows::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::Duration;

mod windows;

const MAGIC: &[u8; 16] = b"COREADER_SFX_V1\0";

fn programs_dir() -> PathBuf {
    env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir)
        .join("Programs")
}

fn default_install_dir() -> PathBuf {
    windows::installed_dir().unwrap_or_else(|| {
        let legacy_rust = programs_dir().join("CoReader Rust Test");
        if legacy_rust.join("CoReader-Rust-Test.exe").is_file() { legacy_rust }
        else { programs_dir().join("CoReader") }
    })
}

fn validate_target(target: &Path) -> Result<(), String> {
    if !target.is_absolute() || target.parent().is_none() {
        return Err("请选择非根目录的完整安装路径。".into());
    }
    if let Some(appdata) = env::var_os("APPDATA") {
        let location = normalize_windows_path(target)?;
        for name in ["CoReader", "English Lit Reader", "CoReader Rust Test"] {
            let protected = normalize_windows_path(&PathBuf::from(&appdata).join(name))?;
            if location.starts_with(&protected) || protected.starts_with(&location) {
                return Err("安装目录不能与 CoReader 用户数据目录重叠。".into());
            }
        }
    }
    Ok(())
}

fn normalize_windows_path(path: &Path) -> Result<PathBuf, String> {
    let normalized = std::path::absolute(path).map_err(|error| error.to_string())?;
    let mut clean = PathBuf::new();
    for component in normalized.components() {
        if component == Component::ParentDir { clean.pop(); } else { clean.push(component); }
    }
    Ok(PathBuf::from(clean.to_string_lossy().to_lowercase()))
}

fn read_u32_le(r: &mut impl Read) -> Result<u32, String> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b)
        .map_err(|e| format!("读取安装包头失败: {e}"))?;
    Ok(u32::from_le_bytes(b))
}

fn read_u64_le(r: &mut impl Read) -> Result<u64, String> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b)
        .map_err(|e| format!("读取安装包头失败: {e}"))?;
    Ok(u64::from_le_bytes(b))
}

fn read_payload_info(exe: &Path) -> Result<(File, u64, String), String> {
    let mut file = File::open(exe).map_err(|e| format!("无法打开安装包: {e}"))?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    if len < 24 {
        return Err("安装包格式无效（缺少尾标）。".into());
    }
    file.seek(SeekFrom::Start(len - 24))
        .map_err(|e| e.to_string())?;
    let payload_offset = read_u64_le(&mut file)?;
    let mut magic = [0u8; 16];
    file.read_exact(&mut magic).map_err(|e| e.to_string())?;
    if &magic != MAGIC || payload_offset >= len - 24 {
        return Err("安装包校验尾标无效。".into());
    }
    file.seek(SeekFrom::Start(payload_offset))
        .map_err(|e| e.to_string())?;
    let ver_len = read_u32_le(&mut file)? as usize;
    if !(1..=64).contains(&ver_len) || payload_offset + 4 + ver_len as u64 > len - 24 {
        return Err("安装包版本字段无效。".into());
    }
    let mut ver_bytes = vec![0u8; ver_len];
    file.read_exact(&mut ver_bytes)
        .map_err(|e| e.to_string())?;
    let version = String::from_utf8(ver_bytes).map_err(|_| "版本号编码无效。")?;
    Ok((file, payload_offset, version))
}

fn replace_file_from_stage(staged: &Path, dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建目录: {e}"))?;
    }
    // Try opening dest for write first to fail fast on locked files without losing existing file
    if dest.exists() {
        fs::OpenOptions::new()
            .write(true)
            .open(dest)
            .map_err(|e| format!("目标文件被占用或拒绝访问 {}: {e}", dest.display()))?;
        fs::remove_file(dest)
            .map_err(|e| format!("无法替换目标文件 {}: {e}", dest.display()))?;
    }
    fs::rename(staged, dest)
        .or_else(|_| {
            fs::copy(staged, dest)?;
            let _ = fs::remove_file(staged);
            Ok::<(), std::io::Error>(())
        })
        .map_err(|e| format!("替换文件 {} 失败: {e}", dest.display()))
}

fn safe_install_entry(root: &Path, name: &str) -> Result<(), String> {
    let mut resolved = root.to_path_buf();
    if name.is_empty() || name.contains(':') || name.split(['/', '\\']).any(|part| part.is_empty() || part.ends_with(['.', ' '])) {
        return Err(format!("非法安装路径: {name}"));
    }
    for component in Path::new(name).components() {
        let Component::Normal(part) = component else { return Err(format!("非法安装路径: {name}")) };
        resolved.push(part);
        match resolved.symlink_metadata() {
            Ok(metadata) if metadata.file_attributes() & 0x400 != 0 => return Err(format!("安装路径包含重解析点: {name}")),
            Ok(_) => {},
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
            Err(error) => return Err(format!("无法检查安装路径 {name}: {error}")),
        }
    }
    Ok(())
}

fn obsolete_files(target: &Path, next: &[String]) -> Result<Vec<String>, String> {
    let previous = match fs::read_to_string(target.join("install-manifest.txt")) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("无法读取旧安装清单: {error}")),
    };
    let next: BTreeSet<_> = next.iter().map(|entry| entry.replace('\\', "/").to_lowercase()).collect();
    let mut old = BTreeSet::new();
    for entry in previous.lines().filter(|entry| !entry.is_empty()) {
        safe_install_entry(target, entry)?;
        let key = entry.replace('\\', "/");
        if !next.contains(&key.to_lowercase()) && target.join(entry).is_file() { old.insert(key); }
    }
    Ok(old.into_iter().collect())
}

fn install(exe: &Path, target_dir: &Path, silent: bool, relaunch: bool, wait_pid: Option<u32>, progress: impl Fn(usize), verify: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    validate_target(target_dir)?;
    if let Some(pid) = wait_pid {
        if !windows::wait_process(pid, Duration::from_secs(30)).map_err(|error| error.to_string())? {
            return Err("旧 CoReader 仍在运行，无法覆盖安装。".into());
        }
    }

    let (mut file, payload_offset, version) = read_payload_info(exe)?;
    let payload_len = file.metadata().map_err(|error| error.to_string())?.len() - 24 - payload_offset;
    let mut last_progress = 0;
    let count = read_u32_le(&mut file)?;
    if !(1..=50_000).contains(&count) { return Err("安装包文件数量无效。".into()); }
    fs::create_dir_all(target_dir)
        .map_err(|e| format!("无法创建安装目录 {}: {e}", target_dir.display()))?;

    let pid = std::process::id();
    let stage_dir = target_dir.join(format!(".coreader-stage-{pid}"));
    let rollback_dir = target_dir.join(format!(".coreader-rollback-{pid}"));
    fs::create_dir(&stage_dir).map_err(|e| format!("无法创建暂存目录: {e}"))?;

    // Phase 1: Extract all files to staging directory first
    let mut staged_files: Vec<String> = Vec::with_capacity(count as usize);
    let mut buf = vec![0u8; 256 * 1024];
    let extract_res = (|| -> Result<(), String> {
        let mut entries = BTreeSet::new();
        for _ in 0..count {
            let path_len = read_u32_le(&mut file)? as usize;
            if !(1..=32768).contains(&path_len) { return Err("安装包文件路径无效。".into()); }
            let mut path_bytes = vec![0u8; path_len];
            file.read_exact(&mut path_bytes)
                .map_err(|e| e.to_string())?;
            let rel = String::from_utf8(path_bytes).map_err(|_| "归档路径编码无效。")?;
            safe_install_entry(target_dir, &rel)?;
            let key = rel.replace('\\', "/").to_lowercase();
            if matches!(key.as_str(), "uninstall.exe" | "install-manifest.txt") || !entries.insert(key) {
                return Err(format!("安装包包含重复或保留文件：{rel}"));
            }
            let file_size = read_u64_le(&mut file)?;
            let offset = file.stream_position().map_err(|error| error.to_string())?;
            if file_size > payload_offset.saturating_add(payload_len).saturating_sub(offset) {
                return Err(format!("安装包文件长度无效：{rel}"));
            }
            let staged_path = stage_dir.join(&rel);
            if let Some(parent) = staged_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("无法创建暂存目录: {e}"))?;
            }
            let mut out = File::create(&staged_path)
                .map_err(|e| format!("无法写入暂存文件 {}: {e}", staged_path.display()))?;
            let mut remaining = file_size;
            while remaining > 0 {
                let to_read = remaining.min(buf.len() as u64) as usize;
                file.read_exact(&mut buf[..to_read])
                    .map_err(|e| format!("读取归档内容失败: {e}"))?;
                out.write_all(&buf[..to_read])
                    .map_err(|e| format!("写入暂存文件失败: {e}"))?;
                remaining -= to_read as u64;
                let current = file.stream_position().map_err(|error| error.to_string())?;
                let percent = ((current - payload_offset) * 85 / payload_len).min(85) as usize;
                if percent > last_progress { last_progress = percent; progress(percent); }
            }
            out.flush().map_err(|e| e.to_string())?;
            staged_files.push(rel);
        }
        safe_install_entry(target_dir, "Uninstall.exe")?;
        let stub = File::open(exe).map_err(|error| error.to_string())?;
        let mut uninstaller = File::create(stage_dir.join("Uninstall.exe")).map_err(|error| error.to_string())?;
        let written = std::io::copy(&mut stub.take(payload_offset), &mut uninstaller)
            .map_err(|error| format!("无法生成卸载程序：{error}"))?;
        if written != payload_offset { return Err("卸载程序写入不完整。".into()); }
        staged_files.push("Uninstall.exe".into());
        progress(90);
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    // Write install-manifest.txt into stage_dir so its commit is governed by the EXACT same
    // atomic backup + rollback transaction as every other installed file!
    let staged_manifest = stage_dir.join("install-manifest.txt");
    {
        let mut mf = File::create(&staged_manifest)
            .map_err(|e| {
                let _ = fs::remove_dir_all(&stage_dir);
                format!("无法生成暂存安装清单: {e}")
            })?;
        for rel in &staged_files {
            if let Err(e) = writeln!(mf, "{rel}") {
                let _ = fs::remove_dir_all(&stage_dir);
                return Err(format!("无法写入暂存安装清单: {e}"));
            }
        }
    }
    let mut commit_files = staged_files.clone();
    commit_files.push("install-manifest.txt".to_string());
    let obsolete = match obsolete_files(target_dir, &commit_files) {
        Ok(files) => files,
        Err(error) => {
            let _ = fs::remove_dir_all(&stage_dir);
            return Err(error);
        }
    };

    // Phase 2: Back up all existing target files (including install-manifest.txt) that will be replaced
    fs::create_dir(&rollback_dir).map_err(|e| {
        let _ = fs::remove_dir_all(&stage_dir);
        format!("无法创建回滚备份目录: {e}")
    })?;
    let mut backed_up: Vec<String> = Vec::new();
    let backup_res = (|| -> Result<(), String> {
        for rel in commit_files.iter().chain(&obsolete) {
            let existing = target_dir.join(rel);
            if existing.is_file() {
                let bak = rollback_dir.join(rel);
                if let Some(parent) = bak.parent() {
                    fs::create_dir_all(parent).map_err(|e| format!("无法创建备份子目录: {e}"))?;
                }
                fs::copy(&existing, &bak)
                    .map_err(|e| format!("备份旧文件 {} 失败: {e}", existing.display()))?;
                backed_up.push(rel.clone());
            }
        }
        Ok(())
    })();

    if let Err(err) = backup_res {
        let _ = fs::remove_dir_all(&stage_dir);
        let _ = fs::remove_dir_all(&rollback_dir);
        return Err(err);
    }

    // Phase 3: Commit staged files (including install-manifest.txt) into target_dir;
    // on ANY failure, roll back ALL changes and clean up stage/rollback directories!
    let mut replaced: Vec<String> = Vec::new();
    let mut added_new: Vec<String> = Vec::new();
    let mut removed_old = Vec::new();
    let backed_up_set: BTreeSet<&str> = backed_up.iter().map(String::as_str).collect();
    let mut commit_err: Option<String> = None;

    for rel in &commit_files {
        let staged_path = stage_dir.join(rel);
        let dest = target_dir.join(rel);
        if backed_up_set.contains(rel.as_str()) {
            replaced.push(rel.clone());
        } else {
            added_new.push(rel.clone());
        }
        match replace_file_from_stage(&staged_path, &dest) {
            Ok(()) => {},
            Err(e) => {
                commit_err = Some(e);
                break;
            }
        }
    }

    if commit_err.is_none() {
        commit_err = (|| {
            for rel in &obsolete {
                let file = target_dir.join(rel);
                fs::OpenOptions::new().write(true).open(&file)
                    .map_err(|e| format!("旧文件被占用或拒绝访问 {}: {e}", file.display()))?;
                fs::remove_file(&file).map_err(|e| format!("无法清理旧安装文件 {}: {e}", file.display()))?;
                removed_old.push(rel);
            }
            verify()
        })().err();
    }
    if let Some(err) = commit_err {
        // Atomic rollback: restore every replaced file and remove every newly added file
        for rel in &added_new {
            let _ = fs::remove_file(target_dir.join(rel));
        }
        for rel in replaced.iter().chain(removed_old.into_iter()) {
            let bak = rollback_dir.join(rel);
            let dest = target_dir.join(rel);
            if bak.is_file() {
                let _ = fs::remove_file(&dest);
                let _ = fs::copy(&bak, &dest);
            }
        }
        let _ = fs::remove_dir_all(&stage_dir);
        let _ = fs::remove_dir_all(&rollback_dir);
        return Err(format!("安装失败并已回滚到原版本：{err}"));
    }

    // Phase 4: Clean temporary directories
    let _ = fs::remove_dir_all(&stage_dir);
    let _ = fs::remove_dir_all(&rollback_dir);
    for rel in &obsolete {
        if let Some(parent) = target_dir.join(rel).parent() { prune_empty_parents(parent, target_dir); }
    }

    if !silent {
        println!(
            "CoReader Rust Test {version} 已成功安装至 {}（共 {} 个文件）。",
            target_dir.display(),
            staged_files.len()
        );
    }

    progress(100);
    if relaunch { launch(target_dir)?; }
    Ok(())
}

fn prune_empty_parents(dir: &Path, stop_at: &Path) {
    let mut cur = dir.to_path_buf();
    while cur != stop_at && cur.starts_with(stop_at) {
        if fs::remove_dir(&cur).is_err() {
            break;
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        cur = parent.to_path_buf();
    }
}

fn launch(target: &Path) -> Result<(), String> {
    let app = target.join("CoReader-Rust-Test.exe");
    if app.is_file() {
        Command::new(app).current_dir(target).spawn().map_err(|error| format!("无法打开 CoReader：{error}"))?;
    }
    Ok(())
}

fn uninstall(target: &Path, own_exe: Option<&Path>) -> Result<(), String> {
    validate_target(target)?;
    let manifest = target.join("install-manifest.txt");
    safe_install_entry(target, "install-manifest.txt")?;
    let content = fs::read_to_string(&manifest).map_err(|_| "找不到可靠的安装清单，已中止卸载。")?;
    let mut files = Vec::new();
    for entry in content.lines().filter(|entry| !entry.is_empty()) {
        safe_install_entry(target, entry)?;
        let path = target.join(entry);
        if own_exe.is_some() && entry.eq_ignore_ascii_case("Uninstall.exe") { continue; }
        if path.is_file() {
            fs::OpenOptions::new().write(true).open(&path)
                .map_err(|error| format!("请关闭 CoReader 后重试：{error}"))?;
            files.push(path);
        }
    }
    for path in files {
        fs::remove_file(&path).map_err(|error| format!("无法移除 {}：{error}", path.display()))?;
        if let Some(parent) = path.parent() { prune_empty_parents(parent, target); }
    }
    fs::remove_file(manifest).map_err(|error| error.to_string())?;
    if let Some(exe) = own_exe { windows::remove_uninstaller_after_exit(exe)?; }
    else { let _ = fs::remove_dir(target); }
    Ok(())
}

fn migrate_legacy_installation(target: &Path, source: &Path) -> Result<(), String> {
    let app = target.join("CoReader-Rust-Test.exe");
    let result = Command::new(&app).arg("--migrate-electron").arg(source)
        .current_dir(target).output().map_err(|e| format!("无法启动旧库迁移：{e}"))?;
    if !result.status.success() {
        let detail = String::from_utf8_lossy(&result.stderr);
        let detail = detail.trim();
        return Err(if detail.is_empty() { format!("旧库迁移失败（{}）。", result.status) } else { detail.to_owned() });
    }
    let ready = target.join(format!(".coreader-transition-{}.ready", std::process::id()));
    let mut child = Command::new(&app).current_dir(target).env("COREADER_TRANSITION_READY", &ready)
        .spawn().map_err(|e| format!("无法启动 Rust 版：{e}"))?;
    for _ in 0..450 {
        if ready.is_file() { let _ = fs::remove_file(&ready); return Ok(()); }
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            return Err("Rust 版窗口启动前退出。".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
    let _ = fs::remove_file(ready);
    Err("等待 Rust 版窗口启动超时。".into())
}

fn legacy_data_dir() -> Option<PathBuf> {
    if let Some(dir) = env::var_os("COREADER_DATA").or_else(|| env::var_os("ENGLISH_LIT_READER_DATA")) {
        return Some(PathBuf::from(dir));
    }
    let base = PathBuf::from(env::var_os("APPDATA")?);
    ["CoReader", "English Lit Reader"].iter().map(|name| base.join(name))
        .find(|path| path.join("library.sqlite").is_file())
}

fn is_electron_installation(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.eq_ignore_ascii_case("CoReader.exe"))
        && path.is_file() && path.with_file_name("resources").join("app.asar").is_file()
}

fn electron_installation(parent: Option<&windows::ParentProcess>) -> Option<PathBuf> {
    if let Some(parent) = parent.filter(|parent| is_electron_installation(&parent.exe)) {
        return Some(parent.exe.clone());
    }
    if let Some(exe) = env::var_os("COREADER_TRANSITION_ELECTRON_EXE").map(PathBuf::from) {
        return is_electron_installation(&exe).then_some(exe);
    }
    let default = (|| {
        let local = PathBuf::from(env::var_os("LOCALAPPDATA")?);
        Some(local.join("Programs").join("CoReader").join("CoReader.exe"))
    })();
    // An isolated test install uses its own LOCALAPPDATA and must never relaunch
    // a registered instance outside the fixture when its parent has exited.
    if env::var_os("COREADER_TRANSITION_INSTALL_DIR").is_some() {
        return default.filter(|path| is_electron_installation(path));
    }
    windows::inno_installations().chain(default).find(|path| is_electron_installation(path))
}

fn resume_electron(exe: &Path) -> Result<(), String> {
    let mut command = Command::new(exe);
    if let Some(parent) = exe.parent() { command.current_dir(parent); }
    let mut child = command.spawn().map_err(|error| format!("无法重新打开旧 CoReader：{error}"))?;
    std::thread::sleep(Duration::from_millis(900));
    if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
        return Err(format!("旧 CoReader 重新启动后退出（{status}）。"));
    }
    Ok(())
}

fn switch_electron_shortcuts(old: &Path, target: &Path) -> Result<(), String> {
    let powershell = PathBuf::from(env::var_os("SystemRoot").ok_or("无法定位 Windows 系统目录。")?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let result = Command::new(powershell)
        .args(["-NoProfile", "-NonInteractive", "-Command", include_str!("switch-shortcuts.ps1")])
        .env("COREADER_SHORTCUT_OLD", old)
        .env("COREADER_SHORTCUT_NEW", target.join("CoReader-Rust-Test.exe"))
        .creation_flags(0x0800_0000)
        .output()
        .map_err(|error| format!("无法更新 CoReader 快捷方式：{error}"))?;
    if !result.status.success() {
        return Err(format!("无法更新 CoReader 快捷方式：{}", String::from_utf8_lossy(&result.stderr).trim()));
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let from_electron = args.iter().any(|arg| arg.eq_ignore_ascii_case("/CLOSEAPPLICATIONS"))
        && args.iter().any(|arg| arg.eq_ignore_ascii_case("/RESTARTAPPLICATIONS"));
    let exe = env::current_exe().expect("cannot resolve installer exe path");
    let mut target_dir = default_install_dir();
    let mut silent = false;
    let self_uninstall = exe.file_name().is_some_and(|name| name.eq_ignore_ascii_case("Uninstall.exe"))
        && read_payload_info(&exe).is_err();
    let mut do_uninstall = self_uninstall;
    let mut show_version = false;
    let mut relaunch = false;
    let mut wait_pid: Option<u32> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--dir" if i + 1 < args.len() => {
                target_dir = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--wait-pid" if i + 1 < args.len() => {
                wait_pid = args[i + 1].parse::<u32>().ok();
                i += 2;
            }
            "--silent" | "/S" | "/SILENT" | "/VERYSILENT" => {
                silent = true;
                i += 1;
            }
            "--relaunch" => {
                relaunch = true;
                i += 1;
            }
            "--uninstall" => {
                do_uninstall = true;
                i += 1;
            }
            "--version" => {
                show_version = true;
                i += 1;
            }
            _ => i += 1,
        }
    }

    if show_version {
        match read_payload_info(&exe) {
            Ok((_, _, ver)) => {
                println!("{ver}");
                std::process::exit(0);
            }
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
    }

    if self_uninstall {
        target_dir = exe.parent().expect("uninstaller should be in the install directory").to_path_buf();
    } else if from_electron {
        target_dir = env::var_os("COREADER_TRANSITION_INSTALL_DIR").map(PathBuf::from)
            .or_else(windows::installed_dir).unwrap_or_else(|| programs_dir().join("CoReader Rust Test"));
    }
    let res = if do_uninstall {
        if !silent && !windows::confirm_uninstall() { return; }
        uninstall(&target_dir, self_uninstall.then_some(exe.as_path())).and_then(|()| {
            windows::shortcuts(&target_dir, false, false, true)?;
            windows::remove_registration(&target_dir)
        })
    } else if from_electron {
        let parent = windows::ParentProcess::current();
        let legacy = electron_installation(parent.as_ref());
        let parent = parent.filter(|parent| is_electron_installation(&parent.exe));
        let result = (|| {
                if let Some(parent) = &parent {
                    if !parent.wait(Duration::from_secs(30)).map_err(|error| error.to_string())? {
                        return Err("旧 CoReader 仍在运行。关闭旧窗口后可重新尝试更新。".into());
                    }
                }
                let source = legacy_data_dir().ok_or("未找到旧 Electron 论文库。")?;
                if !source.join("library.sqlite").is_file() { return Err("旧 Electron 论文库缺少数据库。".into()); }
                let previous_registration = windows::registration();
                install(&exe, &target_dir, silent, false, wait_pid, |_| {}, || {
                    let (_, _, version) = read_payload_info(&exe)?;
                    windows::register_uninstall(&target_dir, &version)?;
                    if let Err(mut error) = migrate_legacy_installation(&target_dir, &source) {
                        let restored = match previous_registration {
                            Some((path, version)) => windows::register_uninstall(&path, &version),
                            None => windows::remove_registration(&target_dir),
                        };
                        if let Err(restore_error) = restored {
                            error.push_str(&format!("\n恢复卸载登记失败：{restore_error}"));
                        }
                        return Err(error);
                    }
                    Ok(())
                })
            })();
        let receipt = target_dir.join("electron-transition-error.txt");
        match result {
            Ok(()) => {
                let _ = fs::remove_file(&receipt);
                if let Some(old) = legacy.as_deref() {
                    if let Err(error) = switch_electron_shortcuts(old, &target_dir) {
                        let _ = fs::write(receipt, error);
                    }
                }
                Ok(())
            }
            Err(mut error) => {
                let stopped = parent.as_ref().is_none_or(|parent| parent.wait(Duration::ZERO).unwrap_or(false));
                if stopped {
                    let restart = legacy.as_deref().ok_or_else(|| "找不到可重新打开的旧 CoReader。".to_owned())
                        .and_then(resume_electron);
                    if let Err(restart_error) = restart { error.push_str(&format!("\n{restart_error}")); }
                }
                let _ = fs::create_dir_all(&target_dir);
                let _ = fs::write(receipt, &error);
                Err(error)
            }
        }
    } else if silent {
        install(&exe, &target_dir, true, relaunch, wait_pid, |_| {}, || {
            let (_, _, version) = read_payload_info(&exe)?;
            windows::register_uninstall(&target_dir, &version)
        })
    } else {
        read_payload_info(&exe).and_then(|(_, _, version)| {
            let shown_version = version.clone();
            windows::interactive_install(target_dir, &shown_version, Box::new(move |target, desktop, menu, progress| {
                install(&exe, &target, true, false, wait_pid, progress, || windows::register_uninstall(&target, &version))?;
                windows::shortcuts(&target, desktop, menu, false)?;
                launch(&target)
            }))
        })
    };
    if let Err(e) = res {
        if silent { eprintln!("错误: {e}"); } else { windows::show_error(&e); }
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (PathBuf, PathBuf, PathBuf) {
        let id = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root = env::temp_dir().join(format!("coreader-installer-test-{}-{id}", std::process::id()));
        let target = root.join("install");
        fs::create_dir_all(target.join("runtime/haidass")).unwrap();
        fs::write(target.join("runtime/haidass/engine.bin"), b"old").unwrap();
        fs::write(target.join("install-manifest.txt"), "runtime/haidass/engine.bin\n").unwrap();
        fs::write(target.join("keep.txt"), b"user file").unwrap();
        let payload = root.join("archive.dat");
        let rel = b"runtime/translation/engine.bin";
        let mut archive = File::create(&payload).unwrap();
        archive.write_all(b"test executable").unwrap();
        archive.write_all(&5u32.to_le_bytes()).unwrap();
        archive.write_all(b"0.2.5").unwrap();
        archive.write_all(&1u32.to_le_bytes()).unwrap();
        archive.write_all(&(rel.len() as u32).to_le_bytes()).unwrap();
        archive.write_all(rel).unwrap();
        archive.write_all(&3u64.to_le_bytes()).unwrap();
        archive.write_all(b"new").unwrap();
        archive.write_all(&(b"test executable".len() as u64).to_le_bytes()).unwrap();
        archive.write_all(MAGIC).unwrap();
        (root, target, payload)
    }

    #[test]
    fn upgrade_cleans_obsolete_files_and_preserves_unlisted_files() {
        let (root, target, payload) = fixture();
        install(&payload, &target, true, false, None, |_| {}, || Ok(())).unwrap();
        assert!(!target.join("runtime/haidass").exists());
        assert_eq!(fs::read(target.join("runtime/translation/engine.bin")).unwrap(), b"new");
        assert!(target.join("keep.txt").is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_verification_restores_obsolete_files_and_manifest() {
        let (root, target, payload) = fixture();
        assert!(install(&payload, &target, true, false, None, |_| {}, || Err("test failure".into())).is_err());
        assert_eq!(fs::read(target.join("runtime/haidass/engine.bin")).unwrap(), b"old");
        assert_eq!(fs::read_to_string(target.join("install-manifest.txt")).unwrap(), "runtime/haidass/engine.bin\n");
        assert!(!target.join("runtime/translation/engine.bin").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn locked_obsolete_file_aborts_and_restores_previous_install() {
        use std::os::windows::fs::OpenOptionsExt;
        let (root, target, payload) = fixture();
        let obsolete = target.join("runtime/haidass/engine.bin");
        let locked = fs::OpenOptions::new().read(true).share_mode(1).open(&obsolete).unwrap();
        let error = install(&payload, &target, true, false, None, |_| {}, || panic!("must not verify a partial installation")).unwrap_err();
        assert!(error.contains("旧文件被占用"));
        drop(locked);
        assert_eq!(fs::read(obsolete).unwrap(), b"old");
        assert_eq!(fs::read_to_string(target.join("install-manifest.txt")).unwrap(), "runtime/haidass/engine.bin\n");
        assert!(!target.join("runtime/translation/engine.bin").exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn uninstall_uses_payload_free_stub_and_keeps_unlisted_files() {
        let (root, target, payload) = fixture();
        install(&payload, &target, true, false, None, |_| {}, || Ok(())).unwrap();
        assert_eq!(fs::read(target.join("Uninstall.exe")).unwrap(), b"test executable");
        assert!(fs::read_to_string(target.join("install-manifest.txt")).unwrap().contains("Uninstall.exe"));
        uninstall(&target, None).unwrap();
        assert!(!target.join("Uninstall.exe").exists());
        assert!(!target.join("runtime/translation/engine.bin").exists());
        assert!(target.join("keep.txt").is_file());
        fs::remove_dir_all(root).unwrap();
    }

}
