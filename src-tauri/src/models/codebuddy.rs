use super::{CompletionResult, ModelSelection};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, mpsc},
    thread,
    time::{Duration, Instant},
};

const LOGIN: &str = "请先在官方 CodeBuddy CLI 登录国内站或国际站，然后刷新模型。";
const NO_DIRECTORY: &str = "当前 CodeBuddy CLI 未返回模型目录。请确认已登录并使用新版 CLI。";
const SAFE_OPTIONS: &[&str] = &[
    "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--permission-mode", "dontAsk",
    "--settings", r#"{"disableAllHooks":true,"allowUntrustedFrontmatterHooks":false}"#,
];

#[derive(Clone)]
pub(super) struct Directory {
    pub(super) models: Vec<Value>,
    pub(super) account_name: Option<String>,
}

fn locate_codebuddy() -> Option<(PathBuf, Option<PathBuf>)> {
    let mut paths: Vec<_> = env::var_os("PATH").into_iter()
        .flat_map(|value| env::split_paths(&value).collect::<Vec<_>>())
        .filter(|path| path.is_absolute()).collect();
    if cfg!(target_os = "macos") {
        paths.extend(env::var_os("HOME").map(PathBuf::from).filter(|path| path.is_absolute())
            .map(|path| path.join(".local/bin")));
        paths.extend([PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")]);
    }
    let local = env::var_os("LOCALAPPDATA").filter(|_| cfg!(windows)).map(PathBuf::from)
        .filter(|path| path.is_absolute()).map(|path| path.join("codebuddy/bin"));
    let name = if cfg!(windows) { "codebuddy.exe" } else { "codebuddy" };
    if let Some(file) = local.iter().chain(&paths).map(|path| path.join(name)).find(|file| file.is_file()) {
        return Some((file, None));
    }
    if !cfg!(windows) { return None; }
    let node = paths.iter().map(|path| path.join("node.exe")).find(|file| file.is_file())?;
    let npm = env::var_os("APPDATA").map(PathBuf::from).filter(|path| path.is_absolute()).map(|path| path.join("npm"));
    npm.iter().chain(&paths).find_map(|prefix| {
        let root = prefix.join("node_modules/@tencent-ai/codebuddy-code").canonicalize().ok()?;
        let manifest: Value = serde_json::from_slice(&fs::read(root.join("package.json")).ok()?).ok()?;
        if manifest["name"].as_str()? != "@tencent-ai/codebuddy-code" { return None; }
        let entry = Path::new(manifest["bin"]["codebuddy"].as_str()?);
        if entry.is_absolute() { return None; }
        let script = root.join(entry).canonicalize().ok()?;
        (script.starts_with(&root) && script.is_file()).then(|| (node.clone(), Some(script)))
    })
}

fn command(work: &Path) -> Result<Command, String> {
    let (exe, script) = locate_codebuddy().ok_or("未检测到 CodeBuddy CLI。请安装官方 CLI，并登录你的 WorkBuddy 账号。")?;
    fs::create_dir_all(work).map_err(|_| "无法创建 CodeBuddy 工作目录。")?;
    let mut cmd = Command::new(exe);
    cmd.args(script).current_dir(work).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for (key, value) in env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name == "CODEBUDDY_CONFIG_DIR" && Path::new(&value).is_absolute() { continue; }
        if name.starts_with("CODEBUDDY_") || name.starts_with("ANTHROPIC_")
            || matches!(name.as_str(), "NODE_OPTIONS" | "ELECTRON_RUN_AS_NODE") {
            cmd.env_remove(key);
        }
    }
    cmd.envs([
        ("DISABLE_AUTOUPDATER", "1"), ("DISABLE_TELEMETRY", "1"), ("DISABLE_ERROR_REPORTING", "1"),
        ("CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS", "1"), ("CODEBUDDY_DISABLE_BACKGROUND_TASKS", "1"),
    ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    Ok(cmd)
}

struct Cli(Child);
impl Drop for Cli {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn spawn(cmd: &mut Command) -> Result<Cli, String> {
    cmd.spawn().map(Cli).map_err(|_| "无法启动 CodeBuddy CLI。请检查官方 CLI 的安装。".into())
}

fn frames(stdout: impl Read + Send + 'static, limit: u64) -> mpsc::Receiver<Result<Option<Value>, String>> {
    let (send, recv) = mpsc::sync_channel(16);
    thread::spawn(move || {
        let mut input = BufReader::new(stdout.take(limit + 1));
        let mut bytes = 0;
        let mut line = Vec::new();
        loop {
            line.clear();
            let frame = match input.read_until(b'\n', &mut line) {
                Ok(0) => { let _ = send.send(Ok(None)); break; }
                Ok(count) if { bytes += count as u64; bytes <= limit } => {
                    let Ok(frame) = serde_json::from_slice(&line) else { continue };
                    Ok(Some(frame))
                }
                Ok(_) => Err("CodeBuddy CLI 输出超过大小限制。".into()),
                Err(_) => Err("无法读取 CodeBuddy CLI 输出。".into()),
            };
            let failed = frame.is_err();
            if send.send(frame).is_err() || failed { break; }
        }
    });
    recv
}

fn check(deadline: Instant, cancel: Option<&AtomicBool>, timeout: &str) -> Result<(), String> {
    if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) { return Err("已取消生成。".into()); }
    if Instant::now() >= deadline { return Err(timeout.into()); }
    Ok(())
}

fn frame(rx: &mpsc::Receiver<Result<Option<Value>, String>>, deadline: Instant, cancel: Option<&AtomicBool>, timeout: &str) -> Result<Option<Value>, String> {
    loop {
        check(deadline, cancel, timeout)?;
        match rx.recv_timeout(Duration::from_millis(40)) {
            Ok(value) => return value,
            Err(mpsc::RecvTimeoutError::Timeout) => {},
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(None),
        }
    }
}

fn str_at(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().filter_map(|key| value[*key].as_str()).map(str::trim)
        .find(|value| !value.is_empty()).map(str::to_string)
}

fn options(value: &Value) -> impl Iterator<Item = &Value> {
    value["options"].as_array().into_iter().flatten().flat_map(|option| {
        option["options"].as_array().map(Vec::as_slice).unwrap_or(std::slice::from_ref(option))
    })
}

fn parse_directory(result: &Value) -> Directory {
    let configs = || result["configOptions"].as_array().into_iter().flatten();
    let picker = configs().find(|item| item["category"] == "model" || item["id"] == "model");
    let effort = configs().find(|item| item["category"] == "thought_level" || item["id"] == "effort");
    let current = picker.and_then(|item| item["currentValue"].as_str())
        .or_else(|| result["models"]["currentModelId"].as_str());
    let configured: Vec<_> = picker.into_iter().flat_map(options).collect();
    let available = if configured.is_empty() {
        result["models"]["availableModels"].as_array().into_iter().flatten().collect()
    } else { configured };
    let clean = |text: &str, length| text.chars().filter(|ch| !ch.is_control()).take(length).collect::<String>();
    let mut seen = HashSet::new();
    let models = available.into_iter().filter_map(|item| {
        if item["disabled"] == true || item["hidden"] == true { return None; }
        let id = str_at(item, &["value", "id", "modelId"])?;
        let word = |ch: char| ch.is_ascii_alphanumeric() || ch == '_';
        if id.len() > 200 || !id.starts_with(word) || !id.chars().all(|ch| word(ch) || "./:@+-".contains(ch)) || !seen.insert(id.clone()) {
            return None;
        }
        let label = str_at(item, &["displayName", "display_name", "label", "name"])
            .map(|label| clean(&label, 120)).filter(|label| !label.is_empty()).unwrap_or_else(|| id.clone());
        let is_default = Some(id.as_str()) == current;
        let mut model = json!({"id": id, "label": label, "isDefault": is_default});
        if let Some(effort) = effort.filter(|_| is_default) {
            let levels: Vec<_> = options(effort).filter(|option| option["disabled"] != true)
                .filter_map(|option| option["value"].as_str()).collect();
            model["efforts"] = json!(levels);
            if let Some(default) = effort["currentValue"].as_str().filter(|level| levels.contains(level)) {
                model["defaultEffort"] = json!(default);
            }
        }
        Some(model)
    }).take(1000).collect();
    let account_name = str_at(&result["_meta"]["codebuddy.ai/userinfo"], &["userNickname", "userName"])
        .map(|name| clean(&name, 80)).filter(|name| !name.is_empty());
    Directory { models, account_name }
}

fn auth_required(detail: &str) -> bool {
    let detail = detail.to_ascii_lowercase();
    ["auth_required", "auth required", "not logged in", "please login", "please log in", "please sign in", "authentication required", "unauthorized", "unauthorised", "登录", "401"]
        .iter().any(|marker| detail.contains(marker))
}

pub(super) fn discover(work: &Path) -> Result<Directory, String> {
    let mut cmd = command(work)?;
    let mut cli = spawn(cmd.args(["--acp", "--no-session-persistence"]).args(SAFE_OPTIONS).stderr(Stdio::null()))?;
    let output = frames(cli.0.stdout.take().unwrap(), 2 * 1024 * 1024);
    let mut input = cli.0.stdin.take().unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    for (id, method, params) in [
        (1, "initialize", json!({"protocolVersion": 1, "clientCapabilities": {}, "clientInfo": {"name": "english-lit-reader", "title": "CoReader"}})),
        (2, "session/new", json!({"cwd": work, "mcpServers": []})),
    ] {
        writeln!(input, "{}", json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})).map_err(|_| NO_DIRECTORY)?;
        loop {
            let response = frame(&output, deadline, None, "读取 CodeBuddy 模型目录超时。")?.ok_or(NO_DIRECTORY)?;
            if response["jsonrpc"] != "2.0" { continue; }
            if response["method"].is_string() && !response["id"].is_null() { return Err(NO_DIRECTORY.into()); }
            if response["id"] != id { continue; }
            let error = &response["error"];
            if !error.is_null() {
                return Err(if error["code"] == -32000 || auth_required(error["message"].as_str().unwrap_or_default()) { LOGIN } else { NO_DIRECTORY }.into());
            }
            let result = &response["result"];
            if id == 1 && result["protocolVersion"] == 1 { break; }
            if id == 2 && result["sessionId"].is_string() {
                let directory = parse_directory(result);
                if !directory.models.is_empty() { return Ok(directory); }
            }
            return Err(NO_DIRECTORY.into());
        }
    }
    Err(NO_DIRECTORY.into())
}

fn input_message(user: &Value, image: Option<&str>) -> Result<Value, String> {
    let mut content = vec![json!({"type": "text", "text": user.as_str().unwrap_or("")})];
    if let Some(url) = image {
        let (mime, data) = url.strip_prefix("data:").and_then(|value| value.split_once(";base64,"))
            .filter(|(mime, data)| matches!(*mime, "image/jpeg" | "image/png") && !data.is_empty()
                && data.bytes().all(|ch| ch.is_ascii_alphanumeric() || b"+/=".contains(&ch)))
            .ok_or("CodeBuddy 无法读取所选插图。")?;
        content.push(json!({"type": "image", "source": {"type": "base64", "media_type": mime, "data": data}}));
    }
    Ok(json!({"type": "user", "message": {"role": "user", "content": content}}))
}

pub(super) fn complete(work: &Path, sel: &ModelSelection, system: &str, user: &Value, image: Option<&str>, cancel: Option<&AtomicBool>) -> Result<CompletionResult, String> {
    let deadline = Instant::now() + Duration::from_secs(300);
    let timeout = "CodeBuddy 生成超时。";
    check(deadline, cancel, timeout)?;
    let payload = input_message(user, image)?;
    let mut cmd = command(work)?;
    cmd.args(["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
        "--no-session-persistence", "--max-turns", "1"]).args(SAFE_OPTIONS).args(["--system-prompt", system]);
    if sel.model != "default" { cmd.arg(format!("--model={}", sel.model)); }
    if !sel.effort.is_empty() && sel.effort != "default" { cmd.arg(format!("--effort={}", sel.effort)); }
    let mut cli = spawn(&mut cmd)?;
    let output = frames(cli.0.stdout.take().unwrap(), 12 * 1024 * 1024);
    let mut stdin = cli.0.stdin.take().unwrap();
    thread::spawn(move || { let _ = writeln!(stdin, "{payload}"); });
    let mut stderr = cli.0.stderr.take().unwrap();
    let (send, errors) = mpsc::channel();
    thread::spawn(move || {
        let mut limited = Vec::new();
        let _ = (&mut stderr).take(8000).read_to_end(&mut limited);
        let _ = send.send(limited);
        let _ = std::io::copy(&mut stderr, &mut std::io::sink());
    });
    let mut model = sel.model.clone();
    let mut result = Value::Null;
    while let Some(event) = frame(&output, deadline, cancel, timeout)? {
        match event["type"].as_str() {
            Some("system") if event["subtype"] == "init" => {
                if let Some(name) = event["model"].as_str() { model = name.to_string(); }
            }
            Some("assistant") => {
                if let Some(name) = event["message"]["model"].as_str() { model = name.to_string(); }
            }
            Some("result") => result = event,
            _ => {},
        }
    }
    let status = loop {
        check(deadline, cancel, timeout)?;
        if let Some(status) = cli.0.try_wait().map_err(|_| "CodeBuddy CLI 调用失败。")? { break status; }
        thread::sleep(Duration::from_millis(25));
    };
    let text = result["result"].as_str().unwrap_or_default().trim();
    if status.success() && result["is_error"] != true && !text.is_empty() {
        return Ok(CompletionResult { text: text.into(), actual_model: model });
    }
    let stderr = errors.recv_timeout(Duration::from_millis(100)).unwrap_or_default();
    let detail = format!("{text}\n{}\n{}", result["errors"], String::from_utf8_lossy(&stderr));
    if auth_required(&detail) { return Err(LOGIN.into()); }
    let detail = detail.to_ascii_lowercase();
    if ["insufficient credits", "insufficient quota", "credit exhausted", "429", "积分不足", "限流"].iter().any(|token| detail.contains(token)) {
        return Err("CodeBuddy 账号积分不足或请求被限流。".into());
    }
    if detail.contains("unknown option") || detail.contains("unrecognized argument") || detail.contains("unrecognized option") {
        return Err("当前 CodeBuddy CLI 版本过旧，请更新后重试。".into());
    }
    Err("CodeBuddy CLI 未返回可用结果。请检查 CLI 登录状态和该账号是否可用所选模型。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_acp_models_with_grouped_effort_options_and_account() {
        let directory = parse_directory(&json!({
            "configOptions": [
                {"category": "model", "currentValue": "hy", "options": [{"label": "Group", "options": [
                    {"value": "hy", "name": "Hy 4"}, {"value": "removed", "disabled": true}, {"value": "glm-5"}]}]},
                {"id": "effort", "currentValue": "high", "options": [{"value": "low"}, {"value": "high"}]}
            ],
            "_meta": {"codebuddy.ai/userinfo": {"userNickname": "  隔离用户\n "}}
        }));
        assert_eq!(directory.account_name.as_deref(), Some("隔离用户"));
        assert_eq!(directory.models, vec![
            json!({"id":"hy","label":"Hy 4","isDefault":true,"efforts":["low","high"],"defaultEffort":"high"}),
            json!({"id":"glm-5","label":"glm-5","isDefault":false}),
        ]);
        let legacy = parse_directory(&json!({"models": {"currentModelId":"abc", "availableModels":[{"modelId":"abc", "name":"ABC"}]}}));
        assert_eq!(legacy.models[0]["isDefault"], true);
    }

    #[test]
    fn connected_workbuddy_returns_cached_models_and_account() {
        use crate::crypto::random_hex;
        use crate::library::Library;
        use crate::models::{CachedDirectory, ModelCenter};

        let root = env::temp_dir().join(format!("coreader-acp-test-{}", random_hex(8).unwrap()));
        let library = Library::open_standalone(&root).unwrap();
        library.set_setting("workbuddy-connected", &json!(true)).unwrap();
        let center = ModelCenter::new(library);
        center.directories.lock().unwrap().insert("workbuddy".into(), CachedDirectory {
            fetched: Instant::now(), models: vec![json!({"id":"hy", "label":"Hy"})], account_name: Some("fixture".into()),
        });
        let connection = center.model_connection("workbuddy", false).unwrap();
        assert_eq!(connection["connected"], true);
        assert_eq!(connection["accountName"], "fixture");
        assert_eq!(connection["models"][0]["id"], "hy");
        drop(center);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn builds_stream_json_message_with_image_attachment() {
        let input = input_message(&json!("paper"), Some("data:image/png;base64,AAAA")).unwrap();
        assert_eq!(input["message"]["content"][1]["source"]["data"], "AAAA");
        assert!(input_message(&json!("paper"), Some("https://example.invalid/image.png")).is_err());
    }
}
