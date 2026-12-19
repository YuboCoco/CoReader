use crate::crypto::{protect_secret, random_hex, unprotect_secret};
use crate::http_client::{self, HttpRequest};
use crate::library::Library;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

mod codebuddy;

pub const DEFAULT_LOCAL_TRANSLATION_MODEL: &str = "hy-mt2-1.8b";

pub fn local_translation_models() -> &'static [(&'static str, &'static str)] {
    &[
        ("hy-mt2-1.8b", "Hy-MT2-1.8B"),
        ("haidass-translate-143m", "Haidass-Translate-143M"),
    ]
}

pub fn normalize_local_model_id(id: &str) -> Option<&'static str> {
    match id.trim() {
        "hy-mt2-1.8b" => Some("hy-mt2-1.8b"),
        "haidass-translate-143m" | "haidass-143m" => Some("haidass-translate-143m"),
        _ => None,
    }
}

pub fn local_model_label(id: &str) -> Option<&'static str> {
    let norm = normalize_local_model_id(id)?;
    local_translation_models()
        .iter()
        .find(|(k, _)| *k == norm)
        .map(|(_, v)| *v)
}

pub fn connection_providers() -> &'static [(&'static str, &'static str)] {
    &[
        ("deepseek", "DeepSeek"),
        ("openai", "OpenAI"),
        ("claude", "Claude"),
        ("gemini", "Gemini"),
        ("glm", "智谱 GLM"),
        ("doubao", "火山方舟 Doubao"),
        ("ark", "火山方舟 Doubao"),
        ("kimi", "Kimi"),
        ("compatible", "OpenAI 兼容接口"),
        ("chatgpt", "ChatGPT 订阅"),
        ("kimi-code", "Kimi Code"),
        ("workbuddy", "WorkBuddy / CodeBuddy"),
    ]
}

pub fn default_endpoint(provider: &str) -> &'static str {
    match provider {
        "deepseek" => "https://api.deepseek.com",
        "openai" => "https://api.openai.com/v1",
        "claude" => "https://api.anthropic.com",
        "gemini" => "https://generativelanguage.googleapis.com",
        "glm" => "https://open.bigmodel.cn/api/paas/v4",
        "doubao" | "ark" => "https://ark.cn-beijing.volces.com/api/v3",
        "kimi" => "https://api.moonshot.cn/v1",
        "chatgpt" => "https://api.openai.com/v1",
        _ => "",
    }
}

pub fn is_api_provider(provider: &str) -> bool {
    matches!(
        provider,
        "deepseek" | "openai" | "claude" | "gemini" | "glm" | "doubao" | "ark" | "kimi" | "compatible"
    )
}

fn effort_ids(provider: &str) -> &'static [&'static str] {
    match provider {
        "compatible" | "kimi-code" => &["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
        "openai" | "chatgpt" => &["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        "workbuddy" => &["minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
        "deepseek" => &["none", "low", "high", "max"],
        "kimi" | "glm" => &["low", "high", "max"],
        "claude" => &["low", "medium", "high", "xhigh", "max"],
        _ => &[],
    }
}

fn attach_effort_capabilities(provider: &str, item: &Value, model: &mut Value) {
    let allowed = effort_ids(provider);
    let no_reasoning = item["supportsReasoning"] == false || item["supports_reasoning"] == false;
    let advertised = ["supportedReasoningEfforts", "supported_reasoning_efforts", "reasoning_efforts", "efforts"]
        .iter().find_map(|key| item[*key].as_array());
    let claude = (provider == "claude").then(|| item.pointer("/capabilities/effort").and_then(Value::as_object)).flatten();
    let efforts: Vec<_> = allowed.iter().copied().filter(|level| !no_reasoning && (
        advertised.is_some_and(|entries| entries.iter().any(|entry| {
            entry["hidden"] != true && entry["disabled"] != true && entry["supported"] != false
                && entry.as_str().or_else(|| ["reasoningEffort", "effort", "id"].iter().find_map(|key| entry[*key].as_str())) == Some(*level)
        })) || claude.is_some_and(|entries| entries.get(*level).is_some_and(|entry| entry["supported"] == true))
    )).collect();
    if no_reasoning || advertised.is_some() || claude.is_some() {
        model["efforts"] = json!(efforts);
        if !no_reasoning && efforts.is_empty() && advertised.is_some_and(|entries| !entries.is_empty()) {
            model["unrecognizedEfforts"] = json!(true);
        }
    }
    let default = ["defaultReasoningEffort", "default_reasoning_effort", "defaultEffort"]
        .iter().find_map(|key| item[*key].as_str());
    if let Some(default) = default.filter(|level| !no_reasoning && if model["efforts"].is_array() {
        efforts.contains(level)
    } else {
        allowed.contains(level)
    }) {
        model["defaultEffort"] = json!(default);
    }
}

pub fn check_key(value: &str) -> Result<String, String> {
    let key = value.trim();
    if key.len() > 4096 || key.contains('\r') || key.contains('\n') {
        return Err("API Key 格式无效。".into());
    }
    Ok(key.to_string())
}

pub fn normalize_endpoint(provider: &str, endpoint: &str) -> Result<String, String> {
    let raw = endpoint.trim();
    let candidate = if raw.is_empty() {
        default_endpoint(provider)
    } else {
        raw
    };
    if candidate.is_empty() {
        return Ok(String::new());
    }
    let parsed = url::Url::parse(candidate).map_err(|_| "请填写有效的 http 或 https 接口地址。")?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("接口地址仅支持 http 或 https。".into());
    }
    Ok(candidate.trim_end_matches('/').to_string())
}

#[derive(Debug, Clone)]
pub struct ModelSelection {
    effort_generation: Option<u64>,
    pub provider: String,
    pub endpoint: String,
    pub model: String,
    pub label: String,
    pub effort: String,
    pub context_window: usize,
    pub images: String,
}

#[derive(Debug, Clone)]
pub struct CompletionResult {
    pub text: String,
    pub actual_model: String,
}

struct CachedDirectory {
    fetched: Instant,
    models: Vec<Value>,
    account_name: Option<String>,
}

fn directory_expiry(directory: &CachedDirectory) -> u64 {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    (now + DIRECTORY_TTL.saturating_sub(directory.fetched.elapsed())).as_millis() as u64
}

#[derive(Clone)]
struct EffortResult {
    model: String,
    status: String,
    efforts: Vec<String>,
    default_effort: Option<String>,
    toggle_only: bool,
    error: String,
}

impl EffortResult {
    fn to_json(&self, provider: &str) -> Value {
        let mut out = json!({
            "provider": provider,
            "model": self.model,
            "status": self.status,
            "efforts": self.efforts,
            "defaultEffort": self.default_effort,
            "toggleOnly": self.toggle_only,
        });
        if !self.error.is_empty() { out["error"] = json!(self.error); }
        out
    }
}

struct CachedEffort {
    fetched: Instant,
    result: EffortResult,
}

struct EffortProbeSlot {
    result: Mutex<Option<Result<EffortResult, String>>>,
    ready: Condvar,
}

impl EffortProbeSlot {
    fn new() -> Self {
        Self { result: Mutex::new(None), ready: Condvar::new() }
    }
}

const STALE_EFFORT: &str = "CodeBuddy 连接已失效，请重新选择模型并重试。";
const DIRECTORY_TTL: Duration = Duration::from_secs(300);

type EffortProbeFn = dyn Fn(&str) -> Result<codebuddy::EffortProbe, String> + Send + Sync;

#[derive(Default)]
struct OAuthState {
    pending_cancel: Option<Arc<AtomicBool>>,
    pending_status: Option<String>,
}

#[derive(Clone)]
pub struct ModelCenter {
    library: Library,
    directories: Arc<Mutex<HashMap<String, CachedDirectory>>>,
    workbuddy_generation: Arc<AtomicU64>,
    workbuddy_discovery: Arc<Mutex<()>>,
    effort_cache: Arc<Mutex<HashMap<(u64, String), CachedEffort>>>,
    effort_probes: Arc<Mutex<HashMap<(u64, String), Arc<EffortProbeSlot>>>>,
    oauth: Arc<Mutex<OAuthState>>,
    legacy_preview_key: Arc<Mutex<String>>,
}

fn gemini_summary_model(model: &str) -> bool {
    // The current API documents thinking for these text families. Leave other
    // routes on GenerateContent because unsupported thinkingConfig is an error.
    let families = [
        "gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite",
        "gemini-3-pro", "gemini-3-flash", "gemini-3.1-pro", "gemini-3.1-flash-lite",
        "gemini-3.5-flash", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-argon",
    ];
    families.contains(&model) || model.strip_suffix("-preview").is_some_and(|name| families.contains(&name))
}

fn gemini_text_parts(frame: &Value) -> impl Iterator<Item = (bool, &str)> {
    frame.pointer("/candidates/0/content/parts").and_then(Value::as_array).into_iter().flatten()
        .filter_map(|part| {
            let summary = match part.get("thought") {
                None | Some(Value::Bool(false)) => false,
                Some(Value::Bool(true)) => true,
                _ => return None,
            };
            Some((summary, part.get("text")?.as_str()?))
        })
}

pub(crate) enum AgentModelEvent<'a> {
    AnswerPreview(&'a str),
    SummaryDelta { seq: u64, text: &'a str },
    SummarySnapshot(&'a str),
}

impl ModelCenter {
    fn model_entry<'a>(cache: &'a HashMap<String, CachedDirectory>, provider: &str, model: &str) -> Option<&'a Value> {
        cache.get(provider).and_then(|directory| directory.models.iter().find(|entry| {
            entry["id"] == model || (provider == "workbuddy" && model == "default" && entry["isDefault"] == true)
        }))
    }

    fn supported_effort<'a>(&self, provider: &str, model: &str, effort: &'a str) -> &'a str {
        if provider == "workbuddy" {
            return effort;
        }
        if !effort_ids(provider).contains(&effort) {
            return "";
        }
        if let Ok(cache) = self.directories.lock() {
            if Self::model_entry(&cache, provider, model)
                .and_then(|entry| entry["efforts"].as_array())
                .is_some_and(|levels| !levels.iter().any(|level| level == effort))
            {
                return "";
            }
        }
        effort
    }

    fn validated_effort(&self, provider: &str, model: &str, effort: &str) -> Result<String, String> {
        if provider == "workbuddy" {
            return self.validate_workbuddy_with(model, effort, None, |model| self.model_efforts(provider, model))
                .map(|(_, effort, _)| effort);
        }
        Ok(self.supported_effort(provider, model, effort).to_string())
    }

    fn validate_workbuddy_with(
        &self, model: &str, effort: &str, expected: Option<u64>,
        lookup: impl FnOnce(&str) -> Result<Value, String>,
    ) -> Result<(String, String, Option<u64>), String> {
        if !self.has_connection("workbuddy") {
            return Err("请先连接 WorkBuddy / CodeBuddy。".into());
        }
        if effort.is_empty() || effort == "default" {
            return Ok((model.into(), String::new(), None));
        }
        if !effort_ids("workbuddy").contains(&effort) {
            return Err("无效的 CodeBuddy 推理强度，请重新选择或清除已保存档位。".into());
        }
        if expected.is_some_and(|generation| generation != self.workbuddy_generation.load(Ordering::SeqCst)) {
            return Err(STALE_EFFORT.into());
        }
        let capabilities = lookup(model)?;
        let generation = capabilities["generation"].as_u64().ok_or(STALE_EFFORT)?;
        let cache = self.directories.lock().map_err(|_| STALE_EFFORT)?;
        self.check_workbuddy_directory(&cache, generation)?;
        if expected.is_some_and(|expected| expected != generation) {
            return Err(STALE_EFFORT.into());
        }
        if capabilities["status"] == "failed" {
            return Err(format!("无法确认 CodeBuddy 推理档位，请重试。{}", capabilities["error"].as_str().unwrap_or("")));
        }
        let actual = capabilities["model"].as_str().ok_or(STALE_EFFORT)?;
        if (model != "default" && actual != model)
            || capabilities["status"] != "ok"
            || !capabilities["efforts"].as_array().is_some_and(|levels| levels.iter().any(|level| level == effort))
        {
            return Err("所选模型不支持该推理强度，请重新选择或清除已保存档位。".into());
        }
        Ok((actual.into(), effort.into(), Some(generation)))
    }

    fn bump_workbuddy_generation(&self) -> u64 {
        self.workbuddy_generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    // Called with the directory lock held, including when a refresh starts.
    fn clear_effort_cache(&self) {
        if let Ok(mut efforts) = self.effort_cache.lock() {
            efforts.clear();
        }
        if let Ok(mut probes) = self.effort_probes.lock() {
            for (_, slot) in probes.drain() {
                if let Ok(mut state) = slot.result.lock() {
                    *state = Some(Err(STALE_EFFORT.into()));
                    slot.ready.notify_all();
                }
            }
        }
    }

    fn cached_entry_efforts(entry: &Value, model: &str) -> Option<EffortResult> {
        let levels = entry.get("efforts").and_then(Value::as_array)?;
        let efforts: Vec<String> = levels.iter().filter_map(Value::as_str).map(str::to_string).collect();
        let unrecognized = entry.get("unrecognizedEfforts").and_then(Value::as_bool).unwrap_or(false);
        let status = if unrecognized { "unrecognized" } else if efforts.is_empty() { "none" } else { "ok" };
        let default_effort = entry.get("defaultEffort").and_then(Value::as_str)
            .filter(|level| efforts.iter().any(|item| item == level)).map(str::to_string);
        Some(EffortResult {
            model: model.to_string(),
            status: status.to_string(),
            efforts,
            default_effort,
            toggle_only: entry.get("toggleOnly").and_then(Value::as_bool).unwrap_or(false),
            error: String::new(),
        })
    }

    fn patch_directory_entry(directory: &mut CachedDirectory, result: &EffortResult) {
        let Some(entry) = directory.models.iter_mut().find(|item| item["id"].as_str() == Some(result.model.as_str())) else {
            return;
        };
        let Some(object) = entry.as_object_mut() else { return; };
        match result.status.as_str() {
            "ok" => {
                object.insert("efforts".into(), json!(result.efforts));
                if let Some(default) = &result.default_effort {
                    object.insert("defaultEffort".into(), json!(default));
                } else {
                    object.remove("defaultEffort");
                }
                object.remove("unrecognizedEfforts");
                if result.toggle_only { object.insert("toggleOnly".into(), json!(true)); } else { object.remove("toggleOnly"); }
            }
            "none" => {
                object.insert("efforts".into(), json!([]));
                object.remove("defaultEffort");
                object.remove("unrecognizedEfforts");
                object.insert("toggleOnly".into(), json!(result.toggle_only));
            }
            "unrecognized" => {
                object.remove("efforts");
                object.remove("defaultEffort");
                object.insert("unrecognizedEfforts".into(), json!(true));
            }
            _ => {},
        }
    }

    pub fn model_efforts(&self, provider: &str, model: &str) -> Result<Value, String> {
        if provider != "workbuddy" {
            return Err("仅 WorkBuddy / CodeBuddy 支持按模型查询推理档位。".into());
        }
        let work = self.library.root().join("codebuddy-work");
        let probe: Arc<EffortProbeFn> = Arc::new(move |actual: &str| codebuddy::probe_efforts(&work, actual));
        self.model_efforts_with(provider, model, probe)
    }

    fn model_efforts_with(&self, provider: &str, model: &str, probe: Arc<EffortProbeFn>) -> Result<Value, String> {
        if provider != "workbuddy" {
            return Err("仅 WorkBuddy / CodeBuddy 支持按模型查询推理档位。".into());
        }
        if !self.has_connection("workbuddy") {
            return Err("请先连接 WorkBuddy / CodeBuddy。".into());
        }
        let (_, generation, _) = self.discover_workbuddy_models(false)?;
        let cache = self.directories.lock().map_err(|_| STALE_EFFORT)?;
        let directory = cache.get("workbuddy")
            .filter(|hit| hit.fetched.elapsed() < DIRECTORY_TTL)
            .filter(|_| self.workbuddy_generation.load(Ordering::SeqCst) == generation)
            .ok_or(STALE_EFFORT)?;
        let expires_at = directory_expiry(directory);
        let response = |result: EffortResult| {
            let mut value = result.to_json(provider);
            value["generation"] = json!(generation);
            value["expiresAt"] = json!(expires_at);
            value
        };
        let requested = model.trim();
        let actual = if requested.is_empty() || requested == "default" {
            directory.models.iter().find(|item| item["isDefault"] == true)
                .and_then(|item| item["id"].as_str()).map(str::to_string)
                .ok_or("无法确定 CodeBuddy CLI 默认模型。")?
        } else {
            requested.to_string()
        };
        let Some(entry) = directory.models.iter().find(|item| item["id"].as_str() == Some(actual.as_str())) else {
            return Err(format!("当前 CodeBuddy 目录中不存在模型 {}。", actual));
        };
        // The latest directory is authoritative for the default model and for
        // entries filled by an earlier confirmed probe; no CLI call is needed.
        if let Some(result) = Self::cached_entry_efforts(entry, &actual) {
            return Ok(response(result));
        }
        let key = (generation, actual.clone());
        if let Ok(cache) = self.effort_cache.lock() {
            if let Some(hit) = cache.get(&key).filter(|hit| hit.fetched.elapsed() < Duration::from_secs(300)) {
                return Ok(response(hit.result.clone()));
            }
        }
        // Coalesce identical concurrent requests: the first caller runs the
        // probe without any cache lock held and shares its result with waiters.
        let (slot, leader) = {
            let mut probes = self.effort_probes.lock().map_err(|_| "无法读取推理档位状态。")?;
            if let Some(slot) = probes.get(&key) {
                (slot.clone(), false)
            } else {
                let slot = Arc::new(EffortProbeSlot::new());
                probes.insert(key.clone(), slot.clone());
                (slot, true)
            }
        };
        drop(cache);
        if leader {
            let center = self.clone();
            let worker_slot = slot.clone();
            let worker_key = key.clone();
            let launched = std::thread::Builder::new().name("codebuddy-efforts".into())
                .spawn(move || {
                    let result = probe(&actual);
                    center.finish_effort_probe(worker_key, worker_slot, result);
                });
            if let Err(error) = launched {
                self.finish_effort_probe(key, slot.clone(), Err(error.to_string()));
            }
        }
        let mut state = slot.result.lock().map_err(|_| STALE_EFFORT)?;
        while state.is_none() {
            state = slot.ready.wait(state).map_err(|_| STALE_EFFORT)?;
        }
        let result = state.clone().unwrap();
        drop(state);
        let cache = self.directories.lock().map_err(|_| STALE_EFFORT)?;
        self.check_workbuddy_directory(&cache, generation)?;
        result.map(response)
    }

    fn finish_effort_probe(&self, key: (u64, String), slot: Arc<EffortProbeSlot>, parsed: Result<codebuddy::EffortProbe, String>) {
        let (generation, model) = &key;
        let mut cache = match self.directories.lock() {
            Ok(cache) => cache,
            Err(_) => {
                if let Ok(mut state) = slot.result.lock() {
                    *state = Some(Err(STALE_EFFORT.into()));
                    slot.ready.notify_all();
                }
                return;
            }
        };
        if self.check_workbuddy_directory(&cache, *generation).is_err() {
            if let Ok(mut state) = slot.result.lock() {
                *state = Some(Err(STALE_EFFORT.into()));
                slot.ready.notify_all();
            }
        } else {
            let result = match parsed {
                Ok(parsed) => EffortResult {
                    model: model.clone(),
                    status: parsed.status.to_string(),
                    efforts: parsed.efforts,
                    default_effort: parsed.default_effort,
                    toggle_only: parsed.toggle_only,
                    error: String::new(),
                },
                Err(error) => EffortResult {
                    model: model.clone(),
                    status: "failed".into(),
                    efforts: Vec::new(),
                    default_effort: None,
                    toggle_only: false,
                    error,
                },
            };
            if let Some(directory) = cache.get_mut("workbuddy") {
                Self::patch_directory_entry(directory, &result);
            }
            if matches!(result.status.as_str(), "ok" | "none") {
                if let Ok(mut efforts) = self.effort_cache.lock() {
                    efforts.insert(key.clone(), CachedEffort { fetched: Instant::now(), result: result.clone() });
                }
            }
            if let Ok(mut state) = slot.result.lock() {
                *state = Some(Ok(result));
                slot.ready.notify_all();
            }
        }
        if let Ok(mut probes) = self.effort_probes.lock() {
            probes.remove(&key);
        }
    }

    fn check_workbuddy_directory(&self, cache: &HashMap<String, CachedDirectory>, generation: u64) -> Result<(), String> {
        if self.workbuddy_generation.load(Ordering::SeqCst) == generation
            && cache.get("workbuddy").is_some_and(|hit| hit.fetched.elapsed() < DIRECTORY_TTL)
        {
            Ok(())
        } else {
            Err(STALE_EFFORT.into())
        }
    }

    pub fn new(library: Library) -> Self {
        let env_key = std::env::var("COREADER_TAURI_API_KEY").unwrap_or_default();
        Self {
            library,
            directories: Arc::new(Mutex::new(HashMap::new())),
            workbuddy_generation: Arc::new(AtomicU64::new(0)),
            workbuddy_discovery: Arc::new(Mutex::new(())),
            effort_cache: Arc::new(Mutex::new(HashMap::new())),
            effort_probes: Arc::new(Mutex::new(HashMap::new())),
            oauth: Arc::new(Mutex::new(OAuthState::default())),
            legacy_preview_key: Arc::new(Mutex::new(env_key)),
        }
    }

    pub fn current_config(&self) -> Value {
        let fallback = json!({
            "provider": "deepseek",
            "endpoint": "https://api.deepseek.com",
            "model": "",
            "effort": "default"
        });
        let saved = self
            .library
            .get_setting("model")
            .ok()
            .flatten()
            .unwrap_or(fallback.clone());
        let provider = saved.get("provider").and_then(Value::as_str).unwrap_or("");
        if connection_providers().iter().any(|(k, _)| *k == provider) {
            saved
        } else {
            fallback
        }
    }

    pub fn provider_config(&self, provider: &str) -> Value {
        let current = self.current_config();
        if provider.is_empty() {
            return current;
        }
        if let Ok(Some(saved)) = self.library.get_setting(&format!("model-{provider}")) {
            return saved;
        }
        if current.get("provider").and_then(Value::as_str) == Some(provider) {
            return current;
        }
        json!({
            "provider": provider,
            "endpoint": default_endpoint(provider),
            "model": "",
            "effort": "default",
            "images": "auto"
        })
    }

    pub fn has_connection(&self, provider: &str) -> bool {
        if provider == "chatgpt" {
            return self
                .chatgpt_status()
                .get("connected")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        }
        let profile = self.provider_config(provider);
        if provider == "workbuddy" {
            let default_conn = profile
                .get("model")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty());
            return self
                .library
                .get_setting("workbuddy-connected")
                .ok()
                .flatten()
                .and_then(|v| v.as_bool())
                .unwrap_or(default_conn);
        }
        if provider == "kimi-code" {
            return self
                .library
                .get_setting("kimi-code-connected")
                .ok()
                .flatten()
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
        }
        if provider == "compatible" {
            return profile
                .get("endpoint")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty());
        }
        is_api_provider(provider)
            && profile
                .get("secret")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
    }

    pub fn translation_preference(&self) -> Value {
        let saved = self
            .library
            .get_setting("translation-routing")
            .ok()
            .flatten()
            .unwrap_or_else(|| {
                let legacy = self
                    .library
                    .get_setting("translation-mode")
                    .ok()
                    .flatten()
                    .and_then(|v| v.as_str().map(str::to_string))
                    .unwrap_or_else(|| "local".into());
                json!({ "mode": if legacy == "configured" { "configured" } else { "local" } })
            });
        let mode = saved.get("mode").and_then(Value::as_str).unwrap_or("local");
        if mode == "separate" {
            let p = saved.get("provider").and_then(Value::as_str).unwrap_or("");
            if connection_providers().iter().any(|(k, _)| *k == p) && self.has_connection(p) {
                return saved;
            }
        }
        if mode == "configured" {
            let cur = self.current_config();
            let p = cur.get("provider").and_then(Value::as_str).unwrap_or("");
            let m = cur.get("model").and_then(Value::as_str).unwrap_or("");
            if !m.is_empty() && self.has_connection(p) {
                return saved;
            }
        }
        let model = saved
            .get("model")
            .and_then(Value::as_str)
            .filter(|m| local_model_label(m).is_some())
            .unwrap_or(DEFAULT_LOCAL_TRANSLATION_MODEL);
        json!({ "mode": "local", "model": model })
    }

    pub fn parallel_translation_preference(&self) -> Option<Value> {
        let saved = self
            .library
            .get_setting("parallel-translation-routing")
            .ok()
            .flatten()?;
        let mode = saved.get("mode").and_then(Value::as_str).unwrap_or("");
        if mode == "local" {
            let m = saved.get("model").and_then(Value::as_str).unwrap_or("");
            if local_model_label(m).is_some() {
                return Some(saved);
            }
        }
        if mode == "separate" {
            let p = saved.get("provider").and_then(Value::as_str).unwrap_or("");
            if connection_providers().iter().any(|(k, _)| *k == p) && self.has_connection(p) {
                return Some(saved);
            }
        }
        None
    }

    pub fn public_config(&self) -> Value {
        let mut cur = self.current_config();
        if let Some(obj) = cur.as_object_mut() {
            obj.remove("secret");
            obj.insert("translation".into(), self.translation_preference());
            obj.insert(
                "parallelTranslation".into(),
                self.parallel_translation_preference().unwrap_or(Value::Null),
            );
            let has_oa = self
                .library
                .get_setting("openalex")
                .ok()
                .flatten()
                .and_then(|v| v.as_str().map(|s| !s.is_empty()))
                .unwrap_or(false);
            obj.insert("hasOpenAlexKey".into(), json!(has_oa));
        }
        cur
    }

    pub fn saved_key(&self, profile: &Value) -> Result<String, String> {
        let Some(secret) = profile.get("secret").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            return Ok(String::new());
        };
        unprotect_secret(secret).map_err(|_| "本机无法解密已保存的 API Key，请重新填写。".into())
    }

    pub fn openalex_key(&self) -> String {
        self.library
            .get_setting("openalex")
            .ok()
            .flatten()
            .and_then(|v| v.as_str().map(str::to_string))
            .filter(|s| !s.is_empty())
            .and_then(|enc| unprotect_secret(&enc).ok())
            .unwrap_or_default()
    }

    pub fn save_model(&self, draft: &Value) -> Result<Value, String> {
        // Support official ModelCenter nested `{ question, translation, parallelTranslation, openAlexKey, clearOpenAlex }`
        // as well as flat legacy `{ provider, endpoint, model, ... }`.
        let has_nested_question = draft.get("question").is_some();
        let q = draft.get("question").filter(|v| v.is_object()).unwrap_or(draft);

        let mut updates: Vec<(String, Value)> = Vec::new();
        if has_nested_question && draft.get("question").is_some_and(Value::is_null) {
            updates.push((
                "model".into(),
                json!({ "provider": "deepseek", "endpoint": "https://api.deepseek.com", "model": "", "effort": "default" }),
            ));
        } else if !has_nested_question || draft.get("question").is_some_and(Value::is_object) {
            let provider = q
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or("deepseek");
            if !connection_providers().iter().any(|(k, _)| *k == provider) {
                return Err("请选择有效的模型服务商。".into());
            }
            let mut stored = self.provider_config(provider);
            let endpoint = normalize_endpoint(
                provider,
                q.get("endpoint")
                    .and_then(Value::as_str)
                    .or_else(|| stored.get("endpoint").and_then(Value::as_str))
                    .unwrap_or(""),
            )?;
            let model = q
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let effort = self.supported_effort(provider, &model, q
                .get("effort")
                .and_then(Value::as_str)
                .unwrap_or(""))
                .to_string();
            let label = q
                .get("label")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&model)
                .to_string();
            let context_window = q
                .get("contextWindow")
                .and_then(Value::as_u64)
                .or_else(|| stored.get("contextWindow").and_then(Value::as_u64))
                .unwrap_or(128_000);

            if let Some(key_raw) = q.get("key").or_else(|| draft.get("key")).and_then(Value::as_str) {
                let key = check_key(key_raw)?;
                if !key.is_empty() {
                    let enc = protect_secret(&key)?;
                    stored["secret"] = json!(enc);
                }
            }
            let mut next = stored.as_object().cloned().unwrap_or_default();
            next.insert("provider".into(), json!(provider));
            next.insert("endpoint".into(), json!(endpoint));
            next.insert("model".into(), json!(model));
            next.insert("label".into(), json!(label));
            next.insert("effort".into(), json!(effort));
            next.insert("contextWindow".into(), json!(context_window));
            if let Some(imgs) = q.get("images") {
                next.insert("images".into(), imgs.clone());
            }
            let next_val = Value::Object(next);
            updates.push((format!("model-{provider}"), next_val.clone()));
            updates.push(("model".into(), next_val));
        }

        if let Some(oa_raw) = draft.get("openAlexKey").and_then(Value::as_str) {
            let key = check_key(oa_raw)?;
            if key.is_empty() {
                if draft.get("clearOpenAlex").and_then(Value::as_bool).unwrap_or(false) {
                    updates.push(("openalex".into(), json!("")));
                }
            } else {
                updates.push(("openalex".into(), json!(protect_secret(&key)?)));
            }
        } else if draft.get("clearOpenAlex").and_then(Value::as_bool).unwrap_or(false) {
            updates.push(("openalex".into(), json!("")));
        }

        if let Some(tr) = draft.get("translation").filter(|v| v.is_object()) {
            updates.push(("translation-routing".into(), tr.clone()));
        }
        if draft.as_object().is_some_and(|o| o.contains_key("parallelTranslation")) {
            let ptr = draft.get("parallelTranslation").cloned().unwrap_or(Value::Null);
            updates.push(("parallel-translation-routing".into(), ptr));
        }
        self.library.set_settings(&updates)?;
        Ok(self.public_config())
    }

    pub fn save_parallel_model(&self, draft: &Value) -> Result<Value, String> {
        let mode = draft.get("mode").and_then(Value::as_str).unwrap_or("");
        if draft.is_null() || mode.is_empty() || mode == "follow" {
            self.library
                .set_setting("parallel-translation-routing", &Value::Null)?;
        } else {
            self.library
                .set_setting("parallel-translation-routing", draft)?;
        }
        Ok(self.public_config())
    }

    pub fn update_connection(&self, provider: &str, input: &Value) -> Result<Value, String> {
        if !connection_providers().iter().any(|(k, _)| *k == provider) {
            return Err("未知服务商。".into());
        }
        if input.get("disconnect").and_then(Value::as_bool).unwrap_or(false) {
            let mut stored = self.provider_config(provider);
            if let Some(obj) = stored.as_object_mut() {
                obj.insert("secret".into(), json!(""));
                obj.insert("verifiedModel".into(), json!(""));
                if provider == "compatible" {
                    obj.insert("endpoint".into(), json!(""));
                }
            }
            let mut updates = vec![(format!("model-{provider}"), stored)];
            if provider == "workbuddy" {
                updates.push(("workbuddy-connected".into(), json!(false)));
            }
            if provider == "kimi-code" {
                updates.push(("kimi-code-connected".into(), json!(false)));
            }
            if self.current_config().get("provider").and_then(Value::as_str) == Some(provider) {
                updates.push((
                    "model".into(),
                    json!({ "provider": "deepseek", "endpoint": "https://api.deepseek.com", "model": "", "effort": "default" }),
                ));
            }
            let mut dirs = self.directories.lock().map_err(|_| STALE_EFFORT)?;
            dirs.remove(provider);
            let mut out = json!({ "provider": provider, "connected": false, "models": [] });
            if provider == "workbuddy" {
                out["generation"] = json!(self.bump_workbuddy_generation());
                self.clear_effort_cache();
            }
            self.library.set_settings(&updates)?;
            return Ok(out);
        }

        if provider == "workbuddy" {
            let (_, generation, _) = self.discover_workbuddy_models(true)?;
            {
                let cache = self.directories.lock().map_err(|_| STALE_EFFORT)?;
                self.check_workbuddy_directory(&cache, generation)?;
                self.library.set_setting("workbuddy-connected", &json!(true))?;
            }
            return self.model_connection(provider, false);
        }

        let mut stored = self.provider_config(provider);
        let obj = stored.as_object_mut().ok_or("服务商配置无效。")?;
        if let Some(ep) = input.get("endpoint").and_then(Value::as_str) {
            obj.insert("endpoint".into(), json!(normalize_endpoint(provider, ep)?));
        }
        if input.get("clearKey").and_then(Value::as_bool).unwrap_or(false) {
            obj.remove("secret");
        }
        if let Some(key_raw) = input.get("key").and_then(Value::as_str) {
            let key = check_key(key_raw)?;
            if !key.is_empty() {
                obj.insert("secret".into(), json!(protect_secret(&key)?));
            }
        }
        if let Some(m) = input.get("model").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("verifiedModel".into(), json!(m));
            if obj.get("model").and_then(Value::as_str).unwrap_or("").is_empty() {
                obj.insert("model".into(), json!(m));
            }
        }
        let saved_val = Value::Object(obj.clone());
        self.library
            .set_setting(&format!("model-{provider}"), &saved_val)?;
        if self.current_config().get("provider").and_then(Value::as_str) == Some(provider) {
            self.library.set_setting("model", &saved_val)?;
        }
        if let Ok(mut dirs) = self.directories.lock() {
            dirs.remove(provider);
        }
        self.model_connection(provider, true)
    }

    pub fn model_connection(&self, provider: &str, refresh: bool) -> Result<Value, String> {
        let name = connection_providers()
            .iter()
            .find(|(k, _)| *k == provider)
            .map(|(_, v)| *v)
            .ok_or("未知服务商。")?;
        let profile = self.provider_config(provider);
        let connected = self.has_connection(provider);
        let verified_model = profile
            .get("verifiedModel")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let mut models = Vec::new();
        let mut problem = String::new();
        let mut account_name = None;
        let mut directory_stamp = None;
        if connected && provider == "workbuddy" {
            match self.discover_workbuddy_models(refresh) {
                Ok((directory, generation, expires_at)) => {
                    directory_stamp = Some((generation, expires_at));
                    models = directory.models;
                    account_name = directory.account_name;
                }
                Err(error) => problem = error,
            }
        }
        if connected && is_api_provider(provider) {
            match self.discover_api_models(provider, &profile, refresh) {
                Ok(list) => models = list,
                Err(e) => problem = e,
            }
            if !verified_model.is_empty()
                && !models.iter().any(|m| m.get("id").and_then(Value::as_str) == Some(verified_model.as_str()))
            {
                models.insert(
                    0,
                    json!({
                        "id": verified_model,
                        "label": verified_model,
                        "contextWindow": profile.get("contextWindow").and_then(Value::as_u64).unwrap_or(128000),
                    }),
                );
                problem.clear();
            }
        }
        let mut out = json!({
            "provider": provider,
            "name": name,
            "connected": connected,
            "endpoint": profile.get("endpoint").and_then(Value::as_str).unwrap_or(default_endpoint(provider)),
            "hasKey": profile.get("secret").and_then(Value::as_str).is_some_and(|s| !s.is_empty()),
            "model": profile.get("model").and_then(Value::as_str).unwrap_or(""),
            "models": models,
        });
        if !verified_model.is_empty() {
            out["verifiedModel"] = json!(verified_model);
        }
        if let Some((generation, expires_at)) = directory_stamp {
            out["generation"] = json!(generation);
            out["expiresAt"] = json!(expires_at);
        }
        if let Some(name) = account_name { out["accountName"] = json!(name); }
        if !problem.is_empty() {
            out["problem"] = json!(problem);
            out["error"] = json!(problem);
        }
        Ok(out)
    }

    pub fn all_connections(&self) -> Value {
        let items: Vec<Value> = connection_providers()
            .iter()
            .filter_map(|(p, _)| self.model_connection(p, false).ok())
            .collect();
        Value::Array(items)
    }

    fn discover_workbuddy_models(&self, refresh: bool) -> Result<(codebuddy::Directory, u64, u64), String> {
        let start_generation = {
            let mut cache = self.directories.lock().map_err(|_| STALE_EFFORT)?;
            if refresh || cache.get("workbuddy").is_some_and(|hit| hit.fetched.elapsed() >= DIRECTORY_TTL) {
                cache.remove("workbuddy");
                self.bump_workbuddy_generation();
                self.clear_effort_cache();
            }
            self.workbuddy_generation.load(Ordering::SeqCst)
        };
        let _discovery = self.workbuddy_discovery.lock().map_err(|_| STALE_EFFORT)?;
        {
            let cache = self.directories.lock().map_err(|_| STALE_EFFORT)?;
            if self.workbuddy_generation.load(Ordering::SeqCst) != start_generation
                || (!refresh && !self.has_connection("workbuddy"))
            {
                return Err(STALE_EFFORT.into());
            }
            if let Some(hit) = cache.get("workbuddy").filter(|hit| hit.fetched.elapsed() < DIRECTORY_TTL) {
                return Ok((codebuddy::Directory {
                    models: hit.models.clone(), account_name: hit.account_name.clone(),
                }, start_generation, directory_expiry(hit)));
            }
        }
        let directory = codebuddy::discover(&self.library.root().join("codebuddy-work"))?;
        let mut cache = self.directories.lock().map_err(|_| STALE_EFFORT)?;
        if self.workbuddy_generation.load(Ordering::SeqCst) != start_generation {
            return Err(STALE_EFFORT.into());
        }
        let hit = CachedDirectory {
            fetched: Instant::now(), models: directory.models.clone(), account_name: directory.account_name.clone(),
        };
        let expires_at = directory_expiry(&hit);
        cache.insert("workbuddy".into(), hit);
        Ok((directory, start_generation, expires_at))
    }

    fn discover_api_models(
        &self,
        provider: &str,
        profile: &Value,
        refresh: bool,
    ) -> Result<Vec<Value>, String> {
        if !refresh {
            if let Ok(cache) = self.directories.lock() {
                if let Some(hit) = cache.get(provider) {
                    if hit.fetched.elapsed() < Duration::from_secs(300) {
                        return Ok(hit.models.clone());
                    }
                }
            }
        }
        let began = Instant::now();
        let endpoint = profile
            .get("endpoint")
            .and_then(Value::as_str)
            .unwrap_or(default_endpoint(provider))
            .trim_end_matches('/');
        if endpoint.is_empty() {
            return Ok(Vec::new());
        }
        let key = self.saved_key(profile)?;
        let url = if provider == "gemini" {
            format!("{endpoint}/v1beta/models?key={key}")
        } else if provider == "claude" {
            format!("{endpoint}/v1/models")
        } else if endpoint.ends_with("/v1") || endpoint.ends_with("/v3") || endpoint.ends_with("/v4") {
            format!("{endpoint}/models")
        } else {
            format!("{endpoint}/v1/models")
        };
        let mut req = HttpRequest::get(&url);
        req.timeout = Duration::from_secs(12);
        if provider == "claude" {
            req.headers.push(("x-api-key".into(), key));
            req.headers
                .push(("anthropic-version".into(), "2023-06-01".into()));
        } else if provider != "gemini" && !key.is_empty() {
            req.headers
                .push(("Authorization".into(), format!("Bearer {key}")));
        }
        let resp = http_client::send(&req)?;
        if resp.status < 200 || resp.status >= 300 {
            return Err(format!("检测模型列表失败（HTTP {}）。", resp.status));
        }
        let parsed: Value =
            serde_json::from_slice(&resp.body).map_err(|_| "模型列表响应格式无效。")?;
        let raw_list = parsed
            .get("data")
            .or_else(|| parsed.get("models"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut models = Vec::new();
        for item in raw_list {
            let id = item
                .get("id")
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim_start_matches("models/")
                .to_string();
            if id.is_empty() {
                continue;
            }
            let lower = id.to_ascii_lowercase();
            if lower.contains("embedding")
                || lower.contains("whisper")
                || lower.contains("tts")
                || lower.contains("dall-e")
                || lower.contains("moderation")
                || lower.contains("rerank")
            {
                continue;
            }
            let label = item
                .get("display_name")
                .or_else(|| item.get("displayName"))
                .and_then(Value::as_str)
                .unwrap_or(&id)
                .to_string();
            let mut model = json!({
                "id": id,
                "label": label,
                "contextWindow": item.get("context_length").or_else(|| item.get("inputTokenLimit")).and_then(Value::as_u64).unwrap_or(128000),
            });
            attach_effort_capabilities(provider, &item, &mut model);
            models.push(model);
        }
        if let Ok(mut cache) = self.directories.lock() {
            let current = self.provider_config(provider);
            if current["endpoint"] != profile["endpoint"] || current["secret"] != profile["secret"] {
                return Err("模型连接已变更，请重新读取目录。".into());
            }
            if let Some(newer) = cache.get(provider).filter(|entry| entry.fetched > began) {
                return Ok(newer.models.clone());
            }
            cache.insert(
                provider.to_string(),
                CachedDirectory {
                    fetched: Instant::now(),
                    models: models.clone(),
                    account_name: None,
                },
            );
        }
        Ok(models)
    }

    pub fn connection_usage(&self, provider: &str, _refresh: bool) -> Result<Value, String> {
        let profile = self.provider_config(provider);
        let key = self.saved_key(&profile)?;
        if key.is_empty() {
            return Ok(json!({ "supported": false }));
        }
        if provider == "deepseek" {
            let mut req = HttpRequest::get("https://api.deepseek.com/user/balance");
            req.timeout = Duration::from_secs(10);
            req.headers
                .push(("Authorization".into(), format!("Bearer {key}")));
            let resp = http_client::send(&req)?;
            if resp.status != 200 {
                return Err(format!("查询 DeepSeek 余额失败（HTTP {}）。", resp.status));
            }
            let data: Value = serde_json::from_slice(&resp.body).unwrap_or(Value::Null);
            return Ok(json!({ "supported": true, "provider": "deepseek", "balance": data }));
        }
        if provider == "kimi" {
            let mut req = HttpRequest::get("https://api.moonshot.cn/v1/users/me/balance");
            req.timeout = Duration::from_secs(10);
            req.headers
                .push(("Authorization".into(), format!("Bearer {key}")));
            let resp = http_client::send(&req)?;
            if resp.status != 200 {
                return Err(format!("查询 Kimi 余额失败（HTTP {}）。", resp.status));
            }
            let data: Value = serde_json::from_slice(&resp.body).unwrap_or(Value::Null);
            return Ok(json!({ "supported": true, "provider": "kimi", "balance": data }));
        }
        Ok(json!({ "supported": false }))
    }

    pub fn test_model(&self, draft: &Value) -> Result<Value, String> {
        let provider = draft
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("deepseek");
        let stored = self.provider_config(provider);
        let endpoint = normalize_endpoint(
            provider,
            draft
                .get("endpoint")
                .and_then(Value::as_str)
                .or_else(|| stored.get("endpoint").and_then(Value::as_str))
                .unwrap_or(""),
        )?;
        let model = draft
            .get("model")
            .and_then(Value::as_str)
            .or_else(|| stored.get("model").and_then(Value::as_str))
            .unwrap_or("")
            .trim()
            .to_string();
        if model.is_empty() {
            return Err("请先选择或填写模型名称。".into());
        }
        let key = match draft.get("key").and_then(Value::as_str) {
            Some(k) if !k.trim().is_empty() => check_key(k)?,
            _ => self.saved_key(&stored)?,
        };
        let sel = ModelSelection {
            effort_generation: draft["effortGeneration"].as_u64(),
            provider: provider.to_string(),
            endpoint,
            model: model.clone(),
            label: model,
            effort: draft
                .get("effort")
                .and_then(Value::as_str)
                .unwrap_or("default")
                .to_string(),
            context_window: 128_000,
            images: "auto".into(),
        };
        let res = self.complete_model(
            &sel,
            &key,
            "You are a concise assistant.",
            &json!("Reply with OK."),
            None,
            None,
            Some(32),
        )?;
        Ok(json!({ "ok": true, "model": res.actual_model, "reply": res.text }))
    }

    pub fn resolve_selection(
        &self,
        requested: &Value,
        override_sel: Option<&Value>,
        preference: Option<&Value>,
    ) -> Result<(ModelSelection, String), String> {
        let center_current = self.current_config();
        let req = override_sel
            .or_else(|| preference.filter(|p| p.get("mode").and_then(Value::as_str) == Some("separate")))
            .unwrap_or(requested);
        let explicit = override_sel.is_some()
            || preference.is_some_and(|p| p.get("mode").and_then(Value::as_str) == Some("separate"))
            || req.get("provider").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
        let cur_provider = center_current
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("deepseek");
        let cur_model = center_current
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("");
        let use_center = explicit || (!cur_model.is_empty() && self.has_connection(cur_provider));

        if !use_center {
            // Check legacy preview model setting (`tauri-preview-models`)
            if let Ok(Some(preview_cfg)) = self.library.get_setting("tauri-preview-models") {
                if let Some(online) = preview_cfg.get("online").filter(|v| v.is_object()) {
                    let ep = online
                        .get("endpoint")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let m = online
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if !ep.is_empty() && !m.is_empty() {
                        let key = self
                            .legacy_preview_key
                            .lock()
                            .map(|k| k.clone())
                            .unwrap_or_default();
                        return Ok((
                            ModelSelection {
                                effort_generation: None,
                                provider: "compatible".into(),
                                endpoint: ep.trim_end_matches('/').to_string(),
                                model: m.clone(),
                                label: m,
                                effort: requested
                                    .get("reasoningEffort")
                                    .and_then(Value::as_str)
                                    .unwrap_or("default")
                                    .to_string(),
                                context_window: online
                                    .get("contextWindow")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(128_000) as usize,
                                images: "auto".into(),
                            },
                            key,
                        ));
                    }
                }
            }
            return Err("请先在模型设置中配置在线模型。".into());
        }

        let provider = req
            .get("provider")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(cur_provider);
        let stored = self.provider_config(provider);
        let stored_model = stored.get("model").and_then(Value::as_str).unwrap_or("");
        let req_model = req.get("model").and_then(Value::as_str).unwrap_or("");
        let chosen_model = if req_model.is_empty() || req_model == "online" {
            stored_model
        } else {
            req_model
        };
        if chosen_model.is_empty() {
            return Err("请先在模型设置中选择在线模型。".into());
        }
        let same_model = chosen_model == stored_model;
        let effort = req
            .get("reasoningEffort")
            .or_else(|| req.get("effort"))
            .and_then(Value::as_str)
            .unwrap_or_else(|| {
                if same_model && override_sel.is_none() && !preference.is_some_and(|p| p["mode"] == "separate") {
                    stored
                        .get("effort")
                        .and_then(Value::as_str)
                        .unwrap_or("default")
                } else {
                    "default"
                }
            });
        let (chosen_model, effort, effort_generation) = if provider == "workbuddy" {
            self.validate_workbuddy_with(chosen_model, effort, req["effortGeneration"].as_u64(),
                |model| self.model_efforts(provider, model))?
        } else {
            (chosen_model.to_string(), self.validated_effort(provider, chosen_model, effort)?, None)
        };
        let endpoint = stored
            .get("endpoint")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(default_endpoint(provider))
            .trim_end_matches('/')
            .to_string();
        let context_window = req
            .get("contextWindow")
            .and_then(Value::as_u64)
            .or_else(|| {
                if same_model {
                    stored.get("contextWindow").and_then(Value::as_u64)
                } else {
                    None
                }
            })
            .unwrap_or(128_000) as usize;
        let key = if provider == "chatgpt" {
            self.chatgpt_access_token()?
        } else {
            self.saved_key(&stored)?
        };
        Ok((
            ModelSelection {
                effort_generation,
                provider: provider.to_string(),
                endpoint,
                model: chosen_model.to_string(),
                label: chosen_model.to_string(),
                effort,
                context_window,
                images: stored
                    .get("images")
                    .and_then(Value::as_str)
                    .unwrap_or("auto")
                    .to_string(),
            },
            key,
        ))
    }

    pub fn complete_model(
        &self,
        sel: &ModelSelection,
        key: &str,
        system: &str,
        user_content: &Value,
        image_data_url: Option<&str>,
        cancel: Option<&AtomicBool>,
        max_tokens: Option<u32>,
    ) -> Result<CompletionResult, String> {
        self.complete_with_progress(sel, key, system, user_content, image_data_url, cancel, max_tokens, |_| {})
    }

    pub(crate) fn complete_with_progress(
        &self,
        sel: &ModelSelection,
        key: &str,
        system: &str,
        user_content: &Value,
        image_data_url: Option<&str>,
        cancel: Option<&AtomicBool>,
        max_tokens: Option<u32>,
        progress: impl FnMut(&str),
    ) -> Result<CompletionResult, String> {
        if sel.provider == "workbuddy" {
            let (model, effort, generation) = self.validate_workbuddy_with(&sel.model, &sel.effort, sel.effort_generation,
                |model| self.model_efforts("workbuddy", model))?;
            let selected = ModelSelection { model, effort, ..sel.clone() };
            return codebuddy::complete(&self.library.root().join("codebuddy-work"), &selected, system, user_content, image_data_url, cancel,
                |cmd| {
                    let cache = self.directories.lock().map_err(|_| STALE_EFFORT)?;
                    if !self.has_connection("workbuddy") { return Err(STALE_EFFORT.into()); }
                    if let Some(generation) = generation { self.check_workbuddy_directory(&cache, generation)?; }
                    codebuddy::spawn(cmd)
                });
        }
        if sel.provider == "claude" {
            return self.complete_claude(sel, key, system, user_content, image_data_url, cancel, max_tokens);
        }
        if sel.provider == "gemini" {
            return self.complete_gemini(sel, key, system, user_content, image_data_url, cancel, max_tokens);
        }
        if sel.provider == "chatgpt" {
            return self.complete_chatgpt(sel, key, system, user_content, image_data_url, cancel);
        }
        self.complete_openai_compatible(sel, key, system, user_content, image_data_url, cancel, max_tokens, progress)
    }

    pub(crate) fn complete_agent(
        &self, sel: &ModelSelection, key: &str, system: &str, user: &Value, cancel: &AtomicBool,
        mut event: impl FnMut(AgentModelEvent<'_>),
    ) -> Result<CompletionResult, String> {
        // Only Google's documented GenerateContent summary protocol is enabled here.
        let official_gemini = sel.provider == "gemini"
            && sel.endpoint.trim_end_matches('/') == "https://generativelanguage.googleapis.com";
        if official_gemini && sel.effort != "none" && gemini_summary_model(&sel.model) {
            return self.complete_gemini_agent(sel, key, system, user, cancel, event);
        }
        self.complete_with_progress(sel, key, system, user, None, Some(cancel), Some(4096),
            |text| event(AgentModelEvent::AnswerPreview(text)))
    }

    fn complete_gemini_agent(
        &self, sel: &ModelSelection, key: &str, system: &str, user: &Value, cancel: &AtomicBool,
        mut event: impl FnMut(AgentModelEvent<'_>),
    ) -> Result<CompletionResult, String> {
        let url = format!("{}/v1beta/models/{}:streamGenerateContent?alt=sse",
            sel.endpoint.trim_end_matches('/'), sel.model);
        let bytes = serde_json::to_vec(&json!({
            "system_instruction": { "parts": [{ "text": system }] },
            "contents": [{ "role": "user", "parts": [{ "text": user }] }],
            "generationConfig": { "maxOutputTokens": 4096, "thinkingConfig": { "includeThoughts": true } }
        })).map_err(|_| "无法编码 Gemini 请求。")?;
        let mut req = HttpRequest::post_json(&url, &bytes);
        req.headers.push(("x-goog-api-key".into(), key.into()));
        req.timeout = Duration::from_secs(180);
        req.cancel = Some(cancel);
        let mut bytes_pending = Vec::new();
        let mut answer = String::new();
        let mut seq = 0;
        let mut finished = false;
        let sse = std::cell::Cell::new(false);
        let successful = std::cell::Cell::new(false);
        let resp = http_client::send_stream_with_headers(&req, |status, headers| {
            successful.set((200..300).contains(&status));
            sse.set(headers.get("content-type").is_some_and(|value| value.contains("text/event-stream")));
        }, |chunk| {
            if !successful.get() { return Ok(()); }
            if bytes_pending.len() + chunk.len() > 8 * 1024 * 1024 {
                return Err("Gemini 响应体积超出限制。".into());
            }
            bytes_pending.extend_from_slice(chunk);
            if !sse.get() { return Ok(()); }
            let mut consumed = 0;
            for line in bytes_pending.split_inclusive(|byte| *byte == b'\n') {
                if !line.ends_with(b"\n") { break; }
                consumed += line.len();
                let Some(data) = line.strip_prefix(b"data:") else { continue; };
                let Ok(frame) = serde_json::from_slice::<Value>(data) else { continue; };
                finished |= frame.pointer("/candidates/0/finishReason").and_then(Value::as_str)
                    .is_some_and(|reason| matches!(reason, "STOP" | "MAX_TOKENS"));
                for (summary, text) in gemini_text_parts(&frame) {
                    if summary {
                        seq += 1;
                        event(AgentModelEvent::SummaryDelta { seq, text });
                    } else {
                        answer.push_str(text);
                        event(AgentModelEvent::AnswerPreview(&answer));
                    }
                }
            }
            bytes_pending.drain(..consumed);
            Ok(())
        })?;
        if !(200..300).contains(&resp.status) {
            return Err(format!("Gemini 接口返回 HTTP {}。", resp.status));
        }
        // Some transports return a complete GenerateContent response in one body.
        if !sse.get() {
            if let Ok(frame) = serde_json::from_slice::<Value>(&bytes_pending) {
                let mut summary = String::new();
                for (is_summary, text) in gemini_text_parts(&frame) {
                    if is_summary { summary.push_str(text); } else { answer.push_str(text); }
                }
                event(AgentModelEvent::SummarySnapshot(&summary));
                finished = true;
            }
        }
        if !finished || answer.trim().is_empty() {
            return Err("Gemini 未返回完整有效的回答。".into());
        }
        Ok(CompletionResult { text: answer, actual_model: sel.model.clone() })
    }

    fn complete_openai_compatible(
        &self,
        sel: &ModelSelection,
        key: &str,
        system: &str,
        user_content: &Value,
        image_data_url: Option<&str>,
        cancel: Option<&AtomicBool>,
        max_tokens: Option<u32>,
        mut progress: impl FnMut(&str),
    ) -> Result<CompletionResult, String> {
        let ep = sel.endpoint.trim_end_matches('/');
        let url = if ep.ends_with("/chat/completions") {
            ep.to_string()
        } else if ep.ends_with("/v1") || ep.ends_with("/v3") || ep.ends_with("/v4") {
            format!("{ep}/chat/completions")
        } else {
            format!("{ep}/v1/chat/completions")
        };

        let user_msg = if let Some(img) = image_data_url.filter(|s| !s.is_empty()) {
            let text_part = user_content.as_str().unwrap_or("");
            json!([
                { "type": "text", "text": text_part },
                { "type": "image_url", "image_url": { "url": img } }
            ])
        } else {
            user_content.clone()
        };

        let mut payload = json!({
            "model": sel.model,
            "messages": [
                { "role": "system", "content": system },
                { "role": "user", "content": user_msg }
            ],
            "stream": true
        });
        if let Some(mt) = max_tokens {
            payload["max_tokens"] = json!(mt);
        }
        if sel.provider == "deepseek" && sel.effort == "none" {
            payload["thinking"] = json!({ "type": "disabled" });
        } else if !sel.effort.is_empty() && sel.effort != "default" {
            payload["reasoning_effort"] = json!(sel.effort);
        }

        let body_bytes = serde_json::to_vec(&payload).map_err(|_| "无法编码模型请求。")?;
        let mut req = HttpRequest::post_json(&url, &body_bytes);
        req.timeout = Duration::from_secs(180);
        req.cancel = cancel;
        if !key.is_empty() {
            req.headers
                .push(("Authorization".into(), format!("Bearer {key}")));
        }

        let mut raw_buf = Vec::new();
        let mut text_out = String::new();
        let mut actual_model = sel.model.clone();
        let mut sse_line_buf = Vec::new();
        let mut is_sse = false;

        let resp = http_client::send_stream(&req, |chunk| {
            raw_buf.extend_from_slice(chunk);
            sse_line_buf.extend_from_slice(chunk);
            let end = sse_line_buf.iter().rposition(|byte| *byte == b'\n');
            if let Some(end) = end {
                for line in sse_line_buf[..end].split(|byte| *byte == b'\n') {
                    if let Some(data) = line.strip_prefix(b"data:") {
                        is_sse = true;
                        if let Ok(ev) = serde_json::from_slice::<Value>(data) {
                            if let Some(m) = ev.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                actual_model = m.to_string();
                            }
                            if let Some(delta) = ev
                                .pointer("/choices/0/delta/content")
                                .and_then(Value::as_str)
                            {
                                text_out.push_str(delta);
                                progress(&text_out);
                            }
                        }
                    }
                }
                sse_line_buf.drain(..=end);
            }
            Ok(())
        })?;

        if resp.status < 200 || resp.status >= 300 {
            let snippet = String::from_utf8_lossy(&raw_buf);
            let msg = serde_json::from_str::<Value>(&snippet)
                .ok()
                .and_then(|v| {
                    v.pointer("/error/message")
                        .or_else(|| v.get("message"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| format!("模型接口返回 HTTP {}。", resp.status));
            if matches!(resp.status, 408 | 429 | 504) && !msg.contains(&resp.status.to_string()) {
                return Err(format!("HTTP {} · {msg}", resp.status));
            }
            return Err(msg);
        }

        if !is_sse {
            let parsed: Value =
                serde_json::from_slice(&raw_buf).map_err(|_| "模型响应格式无效。")?;
            if let Some(m) = parsed.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                actual_model = m.to_string();
            }
            text_out = parsed
                .pointer("/choices/0/message/content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
        }

        if text_out.trim().is_empty() {
            return Err("模型未返回有效文本。".into());
        }
        Ok(CompletionResult {
            text: text_out,
            actual_model,
        })
    }

    fn complete_claude(
        &self,
        sel: &ModelSelection,
        key: &str,
        system: &str,
        user_content: &Value,
        image_data_url: Option<&str>,
        cancel: Option<&AtomicBool>,
        max_tokens: Option<u32>,
    ) -> Result<CompletionResult, String> {
        let ep = sel.endpoint.trim_end_matches('/');
        let url = format!("{ep}/v1/messages");
        let content = if let Some(img) = image_data_url.filter(|s| s.starts_with("data:")) {
            let (meta, b64) = img.split_once(',').unwrap_or(("", ""));
            let media_type = meta
                .strip_prefix("data:")
                .and_then(|s| s.split(';').next())
                .unwrap_or("image/png");
            json!([
                { "type": "image", "source": { "type": "base64", "media_type": media_type, "data": b64 } },
                { "type": "text", "text": user_content.as_str().unwrap_or("") }
            ])
        } else {
            json!(user_content.as_str().unwrap_or(""))
        };
        let mut payload = json!({
            "model": sel.model,
            "max_tokens": max_tokens.unwrap_or(8192),
            "system": system,
            "messages": [{ "role": "user", "content": content }]
        });
        if effort_ids("claude").contains(&sel.effort.as_str()) {
            payload["output_config"] = json!({ "effort": sel.effort });
        }
        let bytes = serde_json::to_vec(&payload).map_err(|_| "无法编码 Claude 请求。")?;
        let mut req = HttpRequest::post_json(&url, &bytes);
        req.timeout = Duration::from_secs(180);
        req.cancel = cancel;
        req.headers.push(("x-api-key".into(), key.to_string()));
        req.headers
            .push(("anthropic-version".into(), "2023-06-01".into()));
        let resp = http_client::send(&req)?;
        if resp.status < 200 || resp.status >= 300 {
            return Err(format!("Claude 接口返回 HTTP {}。", resp.status));
        }
        let parsed: Value = serde_json::from_slice(&resp.body).map_err(|_| "Claude 响应无效。")?;
        let actual = parsed
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or(&sel.model)
            .to_string();
        let text: String = parsed
            .get("content")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|b| b.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default();
        if text.trim().is_empty() {
            return Err("Claude 未返回有效文本。".into());
        }
        Ok(CompletionResult {
            text,
            actual_model: actual,
        })
    }

    fn complete_gemini(
        &self,
        sel: &ModelSelection,
        key: &str,
        system: &str,
        user_content: &Value,
        image_data_url: Option<&str>,
        cancel: Option<&AtomicBool>,
        max_tokens: Option<u32>,
    ) -> Result<CompletionResult, String> {
        let ep = sel.endpoint.trim_end_matches('/');
        let url = format!("{ep}/v1beta/models/{}:generateContent?key={key}", sel.model);
        let mut parts = vec![json!({ "text": user_content.as_str().unwrap_or("") })];
        if let Some(img) = image_data_url.filter(|s| s.starts_with("data:")) {
            let (meta, b64) = img.split_once(',').unwrap_or(("", ""));
            let mime = meta
                .strip_prefix("data:")
                .and_then(|s| s.split(';').next())
                .unwrap_or("image/png");
            parts.push(json!({ "inline_data": { "mime_type": mime, "data": b64 } }));
        }
        let payload = json!({
            "system_instruction": { "parts": [{ "text": system }] },
            "contents": [{ "role": "user", "parts": parts }],
            "generationConfig": { "maxOutputTokens": max_tokens.unwrap_or(8192) }
        });
        let bytes = serde_json::to_vec(&payload).map_err(|_| "无法编码 Gemini 请求。")?;
        let mut req = HttpRequest::post_json(&url, &bytes);
        req.timeout = Duration::from_secs(180);
        req.cancel = cancel;
        let resp = http_client::send(&req)?;
        if resp.status < 200 || resp.status >= 300 {
            return Err(format!("Gemini 接口返回 HTTP {}。", resp.status));
        }
        let parsed: Value = serde_json::from_slice(&resp.body).map_err(|_| "Gemini 响应无效。")?;
        let text: String = gemini_text_parts(&parsed).filter_map(|(summary, text)| (!summary).then_some(text)).collect();
        if text.trim().is_empty() {
            return Err("Gemini 未返回有效文本。".into());
        }
        Ok(CompletionResult {
            text,
            actual_model: sel.model.clone(),
        })
    }

    fn complete_chatgpt(
        &self,
        sel: &ModelSelection,
        token: &str,
        system: &str,
        user_content: &Value,
        image_data_url: Option<&str>,
        cancel: Option<&AtomicBool>,
    ) -> Result<CompletionResult, String> {
        let url = "https://chatgpt.com/backend-api/codex/responses";
        let mut content = vec![json!({ "type": "input_text", "text": user_content.as_str().unwrap_or("") })];
        if let Some(img) = image_data_url.filter(|s| !s.is_empty()) {
            content.push(json!({ "type": "input_image", "image_url": img }));
        }
        let mut payload = json!({
            "model": sel.model,
            "instructions": system,
            "input": [{ "role": "user", "content": content }],
            "store": false,
            "stream": true
        });
        if effort_ids("chatgpt").contains(&sel.effort.as_str()) {
            payload["reasoning"] = json!({ "effort": sel.effort });
        }
        let bytes = serde_json::to_vec(&payload).map_err(|_| "无法编码 ChatGPT 请求。")?;
        let mut req = HttpRequest::post_json(url, &bytes);
        req.timeout = Duration::from_secs(180);
        req.cancel = cancel;
        req.headers
            .push(("Authorization".into(), format!("Bearer {token}")));
        let mut text = String::new();
        let mut actual = sel.model.clone();
        let mut buf = String::new();
        let resp = http_client::send_stream(&req, |chunk| {
            if let Ok(s) = std::str::from_utf8(chunk) {
                buf.push_str(s);
                while let Some(pos) = buf.find('\n') {
                    let line = buf[..pos].trim_end_matches('\r').to_string();
                    buf.drain(..=pos);
                    if let Some(data) = line.strip_prefix("data:") {
                        if let Ok(ev) = serde_json::from_str::<Value>(data.trim()) {
                            if ev.get("type").and_then(Value::as_str) == Some("response.output_text.delta") {
                                if let Some(d) = ev.get("delta").and_then(Value::as_str) {
                                    text.push_str(d);
                                }
                            }
                            if let Some(m) = ev.pointer("/response/model").and_then(Value::as_str) {
                                actual = m.to_string();
                            }
                        }
                    }
                }
            }
            Ok(())
        })?;
        if resp.status < 200 || resp.status >= 300 {
            return Err(format!("ChatGPT 订阅接口返回 HTTP {}。", resp.status));
        }
        if text.trim().is_empty() {
            return Err("ChatGPT 未返回有效文本。".into());
        }
        Ok(CompletionResult {
            text,
            actual_model: actual,
        })
    }

    // --- ChatGPT & Kimi Code OAuth ---

    pub fn chatgpt_status(&self) -> Value {
        let raw = self
            .library
            .get_setting("chatgpt")
            .ok()
            .flatten()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        if raw.is_empty() {
            return json!({ "connected": false, "accounts": [], "active": null });
        }
        let Ok(dec) = unprotect_secret(&raw) else {
            return json!({ "connected": false, "accounts": [], "active": null, "error": "凭据无法解密，请重新登录。" });
        };
        let parsed: Value = serde_json::from_str(&dec).unwrap_or(Value::Null);
        let accounts = parsed
            .get("accounts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let active = parsed.get("active").cloned().unwrap_or(Value::Null);
        let connected = !accounts.is_empty() || parsed.get("access_token").is_some();
        json!({ "connected": connected, "accounts": accounts, "active": active })
    }

    fn chatgpt_access_token(&self) -> Result<String, String> {
        let raw = self
            .library
            .get_setting("chatgpt")
            .ok()
            .flatten()
            .and_then(|v| v.as_str().map(str::to_string))
            .filter(|s| !s.is_empty())
            .ok_or("请先登录 ChatGPT 订阅账号。")?;
        let dec = unprotect_secret(&raw)?;
        let parsed: Value = serde_json::from_str(&dec).map_err(|_| "ChatGPT 登录状态无效。")?;
        parsed
            .get("access_token")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "ChatGPT 访问令牌缺失，请重新登录。".into())
    }

    pub fn chatgpt_cancel(&self) -> Value {
        if let Ok(mut st) = self.oauth.lock() {
            if let Some(flag) = st.pending_cancel.take() {
                flag.store(true, Ordering::Release);
            }
            st.pending_status = None;
        }
        self.chatgpt_status()
    }

    pub fn chatgpt_logout(&self) -> Result<Value, String> {
        self.library.set_setting("chatgpt", &json!(""))?;
        Ok(self.chatgpt_status())
    }

    pub fn chatgpt_select(&self, account: &str) -> Result<Value, String> {
        let raw = self
            .library
            .get_setting("chatgpt")
            .ok()
            .flatten()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        if !raw.is_empty() {
            if let Ok(dec) = unprotect_secret(&raw) {
                if let Ok(mut parsed) = serde_json::from_str::<Map<String, Value>>(&dec) {
                    parsed.insert("active".into(), json!(account));
                    let enc = protect_secret(&serde_json::to_string(&parsed).unwrap_or_default())?;
                    self.library.set_setting("chatgpt", &json!(enc))?;
                }
            }
        }
        Ok(self.chatgpt_status())
    }

    pub fn chatgpt_login(&self) -> Result<Value, String> {
        let verifier = random_hex(32)?;
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let state = random_hex(16)?;
        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 1455)))
            .or_else(|_| TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))))
            .map_err(|_| "无法启动本地 OAuth 回调监听。")?;
        let port = listener.local_addr().map_err(|_| "无法读取回调端口。")?.port();
        let redirect = format!("http://localhost:{port}/auth/callback");
        let auth_url = format!(
            "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri={}&scope=openid%20profile%20email%20offline_access&code_challenge={challenge}&code_challenge_method=S256&state={state}",
            url::form_urlencoded::byte_serialize(redirect.as_bytes()).collect::<String>()
        );
        let cancel = Arc::new(AtomicBool::new(false));
        if let Ok(mut st) = self.oauth.lock() {
            if let Some(prev) = st.pending_cancel.take() {
                prev.store(true, Ordering::Release);
            }
            st.pending_cancel = Some(cancel.clone());
            st.pending_status = Some("authorizing".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let _ = Command::new("cmd")
                .args(["/c", "start", "", &auth_url])
                .creation_flags(0x08000000)
                .spawn();
        }
        let _ = listener.set_nonblocking(true);
        let deadline = Instant::now() + Duration::from_secs(180);
        let code = loop {
            if cancel.load(Ordering::Acquire) {
                return Err("已取消 ChatGPT 登录。".into());
            }
            if Instant::now() > deadline {
                return Err("ChatGPT 登录超时，请重试。".into());
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut line = String::new();
                    let _ = reader.read_line(&mut line);
                    let path = line.split_whitespace().nth(1).unwrap_or("");
                    let parsed = url::Url::parse(&format!("http://localhost{path}")).ok();
                    let got_state = parsed
                        .as_ref()
                        .and_then(|u| u.query_pairs().find(|(k, _)| k == "state").map(|(_, v)| v.into_owned()))
                        .unwrap_or_default();
                    let got_code = parsed
                        .as_ref()
                        .and_then(|u| u.query_pairs().find(|(k, _)| k == "code").map(|(_, v)| v.into_owned()))
                        .unwrap_or_default();
                    let html = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\n\r\n<html><body><h3>登录成功，请返回 CoReader。</h3></body></html>";
                    let _ = stream.write_all(html.as_bytes());
                    if got_state == state && !got_code.is_empty() {
                        break got_code;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(120));
                }
                Err(_) => return Err("OAuth 回调监听异常。".into()),
            }
        };
        let form = format!(
            "grant_type=authorization_code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&code={}&code_verifier={}&redirect_uri={}",
            url::form_urlencoded::byte_serialize(code.as_bytes()).collect::<String>(),
            verifier,
            url::form_urlencoded::byte_serialize(redirect.as_bytes()).collect::<String>()
        );
        let mut req = HttpRequest::post_json("https://auth.openai.com/oauth/token", form.as_bytes());
        req.headers = vec![(
            "Content-Type".into(),
            "application/x-www-form-urlencoded".into(),
        )];
        let resp = http_client::send(&req)?;
        if resp.status != 200 {
            return Err(format!("换取 ChatGPT 令牌失败（HTTP {}）。", resp.status));
        }
        let enc = protect_secret(&resp.text())?;
        self.library.set_setting("chatgpt", &json!(enc))?;
        Ok(self.chatgpt_status())
    }

    pub fn kimi_code_login(&self, action: &str) -> Result<Value, String> {
        if action == "logout" {
            self.library
                .set_setting("kimi-code-connected", &json!(false))?;
            return Ok(json!({ "connected": false }));
        }
        let connected = self.has_connection("kimi-code");
        Ok(json!({ "connected": connected }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::random_hex;
    use crate::library::Library;
    use std::sync::atomic::AtomicUsize;

    fn test_center() -> (ModelCenter, std::path::PathBuf) {
        let root = std::env::temp_dir().join(format!("coreader-effort-test-{}", random_hex(8).unwrap()));
        let library = Library::open_standalone(&root).unwrap();
        library.set_setting("workbuddy-connected", &json!(true)).unwrap();
        let center = ModelCenter::new(library);
        center.directories.lock().unwrap().insert("workbuddy".into(), CachedDirectory {
            fetched: Instant::now(),
            models: vec![
                json!({"id":"deepseek-v4.1-flash","label":"Flash","isDefault":true,"efforts":["low","high","max"],"defaultEffort":"high"}),
                json!({"id":"glm-5.4","label":"GLM","isDefault":false}),
                json!({"id":"kimi-k3.1-pro","label":"Kimi","isDefault":false}),
            ],
            account_name: Some("fixture".into()),
        });
        (center, root)
    }

    fn probe_ok(levels: &[&str], current: Option<&str>) -> Arc<EffortProbeFn> {
        let levels: Vec<String> = levels.iter().map(|s| s.to_string()).collect();
        let current = current.map(str::to_string);
        Arc::new(move |_model: &str| Ok(codebuddy::EffortProbe {
            status: if levels.is_empty() { "none" } else { "ok" },
            efforts: levels.clone(),
            default_effort: current.clone(),
            toggle_only: false,
        }))
    }

    #[test]
    fn gemini_agent_adapter_reads_split_sse_and_complete_json_without_exposing_unknown_events() {
        use std::io::Read;
        let (center, root) = test_center();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let frame = |parts: Value, finish: Value| json!({
            "candidates":[{"content":{"parts":parts},"finishReason":finish}]
        });
        let summary = frame(json!([{"thought":true,"text":"中文"},{"thought":true,"text":"中文"}]), Value::Null);
        let last = frame(json!([{"text":"canned answer"}]), json!("STOP"));
        let final_only = frame(json!([{"thought":true,"text":"全量"},{"text":"canned answer"}]), json!("STOP"));
        let replies = [
            ("text/event-stream", format!("data: {{\"type\":\"internal\",\"text\":\"secret\"}}\n\ndata: {summary}\n\ndata: {last}\n\n")),
            ("application/json", serde_json::to_string_pretty(&final_only).unwrap()),
        ];
        let server = std::thread::spawn(move || {
            for (mime, body) in replies {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0; 8192];
                let mut request: Vec<u8> = Vec::new();
                while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                    let count = stream.read(&mut buf).unwrap();
                    assert!(count > 0);
                    request.extend(&buf[..count]);
                }
                let header_end = request.windows(4).position(|part| part == b"\r\n\r\n").unwrap() + 4;
                let headers = String::from_utf8_lossy(&request[..header_end]);
                let length = headers.lines().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
                }).unwrap();
                while request.len() < header_end + length {
                    let count = stream.read(&mut buf).unwrap();
                    assert!(count > 0);
                    request.extend_from_slice(&buf[..count]);
                }
                assert!(String::from_utf8_lossy(&request[header_end..]).contains("includeThoughts"));
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).unwrap();
                for part in body.as_bytes().chunks(7) { stream.write_all(part).unwrap(); }
            }
        });
        let selection = ModelSelection { effort_generation: None, provider: "gemini".into(), endpoint,
            model: "gemini-2.5-flash".into(), label: String::new(), effort: String::new(),
            context_window: 4096, images: "auto".into() };
        for expected in ["中文中文", "全量"] {
            let mut summary = String::new();
            let mut received = Vec::new();
            let result = center.complete_gemini_agent(&selection, "mock", "synthetic", &json!("synthetic"),
                &AtomicBool::new(false), |event| match event {
                    AgentModelEvent::SummaryDelta { seq, text } => { received.push(seq); summary.push_str(text); }
                    AgentModelEvent::SummarySnapshot(text) => summary = text.into(),
                    AgentModelEvent::AnswerPreview(text) => assert_eq!(text, "canned answer"),
                }).unwrap();
            assert_eq!(result.text, "canned answer");
            assert_eq!(summary, expected);
            if expected == "中文中文" { assert_eq!(received, [1, 2]); }
        }
        server.join().unwrap();
        drop(center);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn gemini_protocol_only_reads_typed_summary_and_answer_text() {
        let frame = json!({"candidates":[{"content":{"parts":[
            {"thought":true,"text":"summary","thoughtSignature":"private signature"},
            {"thought":false,"text":"answer"},
            {"thought":"unknown","text":"discard"},
            {"thoughtSignature":"discard"},
            {"functionCall":{"args":{"text":"discard"}}}
        ]}}]});
        assert_eq!(gemini_text_parts(&frame).collect::<Vec<_>>(), vec![(true, "summary"), (false, "answer")]);
        assert!(gemini_summary_model("gemini-2.5-flash"));
        assert!(!gemini_summary_model("gemini-2.5-flash-native-audio"));
    }

    #[test]
    fn probes_target_model_only_and_patches_just_that_entry() {
        let (center, root) = test_center();
        let calls = Arc::new(AtomicUsize::new(0));
        let calls2 = calls.clone();
        let inner = probe_ok(&["low", "high", "max"], Some("high"));
        let probe: Arc<EffortProbeFn> = Arc::new(move |model: &str| {
            calls2.fetch_add(1, Ordering::SeqCst);
            assert_eq!(model, "glm-5.4");
            inner(model)
        });
        let result = center.model_efforts_with("workbuddy", "glm-5.4", probe.clone()).unwrap();
        assert_eq!(result["status"], "ok");
        assert_eq!(result["efforts"], json!(["low", "high", "max"]));
        assert_eq!(result["defaultEffort"], "high");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let again = center.model_efforts_with("workbuddy", "glm-5.4", probe).unwrap();
        assert_eq!(again, result);
        assert_eq!(calls.load(Ordering::SeqCst), 1, "second read comes from cache");
        {
            let cache = center.directories.lock().unwrap();
            let directory = cache.get("workbuddy").unwrap();
            assert_eq!(directory.models[0]["isDefault"], true);
            assert_eq!(directory.models[0]["efforts"], json!(["low", "high", "max"]));
            assert_eq!(directory.models[1]["isDefault"], false);
            assert_eq!(directory.models[1]["efforts"], json!(["low", "high", "max"]));
            assert_eq!(directory.models[2].get("efforts"), None);
            assert_eq!(directory.account_name.as_deref(), Some("fixture"));
        }
        drop(center);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn default_alias_resolves_to_actual_default_id_without_probe() {
        let (center, root) = test_center();
        let calls = Arc::new(AtomicUsize::new(0));
        let calls2 = calls.clone();
        let probe: Arc<EffortProbeFn> = Arc::new(move |_model: &str| {
            calls2.fetch_add(1, Ordering::SeqCst);
            Ok(codebuddy::EffortProbe { status: "none", efforts: vec![], default_effort: None, toggle_only: false })
        });
        let result = center.model_efforts_with("workbuddy", "default", probe).unwrap();
        assert_eq!(result["model"], "deepseek-v4.1-flash");
        assert_eq!(result["status"], "ok");
        assert_eq!(result["efforts"], json!(["low", "high", "max"]));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        drop(center);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn concurrent_probes_for_same_model_coalesce_and_release_lock() {
        let (center, root) = test_center();
        let calls = Arc::new(AtomicUsize::new(0));
        let started = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let calls2 = calls.clone();
        let started2 = started.clone();
        let release2 = release.clone();
        let probe: Arc<EffortProbeFn> = Arc::new(move |_model: &str| {
            calls2.fetch_add(1, Ordering::SeqCst);
            {
                let mut state = started2.0.lock().unwrap();
                *state = true;
                started2.1.notify_all();
            }
            let mut state = release2.0.lock().unwrap();
            while !*state { state = release2.1.wait(state).unwrap(); }
            Ok(codebuddy::EffortProbe {
                status: "ok",
                efforts: vec!["minimal", "low", "medium", "high", "xhigh", "max"].iter().map(|s| s.to_string()).collect(),
                default_effort: Some("high".into()),
                toggle_only: false,
            })
        });
        let leader = {
            let center = center.clone();
            let probe = probe.clone();
            std::thread::spawn(move || center.model_efforts_with("workbuddy", "kimi-k3.1-pro", probe))
        };
        {
            let mut state = started.0.lock().unwrap();
            while !*state { state = started.1.wait(state).unwrap(); }
        }
        assert!(center.directories.try_lock().is_ok(), "directory lock is released while probing");
        let waiter1 = {
            let center = center.clone();
            let probe = probe.clone();
            std::thread::spawn(move || center.model_efforts_with("workbuddy", "kimi-k3.1-pro", probe))
        };
        let waiter2 = {
            let center = center.clone();
            let probe = probe.clone();
            std::thread::spawn(move || center.model_efforts_with("workbuddy", "kimi-k3.1-pro", probe))
        };
        for _ in 0..20 {
            if center.effort_probes.lock().unwrap().is_empty() { std::thread::sleep(Duration::from_millis(5)); }
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1, "identical requests share one probe");
        {
            let mut state = release.0.lock().unwrap();
            *state = true;
            release.1.notify_all();
        }
        let first = leader.join().unwrap().unwrap();
        let second = waiter1.join().unwrap().unwrap();
        let third = waiter2.join().unwrap().unwrap();
        assert_eq!(first["efforts"], json!(["minimal", "low", "medium", "high", "xhigh", "max"]));
        assert_eq!(first, second);
        assert_eq!(first, third);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        drop(center);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn failed_or_mismatched_probe_is_not_cached_and_can_retry() {
        let (center, root) = test_center();
        let calls = Arc::new(AtomicUsize::new(0));
        let calls2 = calls.clone();
        let probe: Arc<EffortProbeFn> = Arc::new(move |_model: &str| {
            calls2.fetch_add(1, Ordering::SeqCst);
            Err("CodeBuddy CLI 未选中目标模型。".into())
        });
        let first = center.model_efforts_with("workbuddy", "kimi-k3.1-pro", probe.clone()).unwrap();
        assert_eq!(first["status"], "failed");
        assert!(first["error"].as_str().unwrap().contains("未选中"));
        let second = center.model_efforts_with("workbuddy", "kimi-k3.1-pro", probe).unwrap();
        assert_eq!(second["status"], "failed");
        assert_eq!(calls.load(Ordering::SeqCst), 2, "failure is never cached");
        assert_eq!(center.directories.lock().unwrap().get("workbuddy").unwrap().models[2].get("efforts"), None);
        let third = center.model_efforts_with("workbuddy", "kimi-k3.1-pro", probe_ok(&["low", "high", "max"], Some("high"))).unwrap();
        assert_eq!(third["status"], "ok");
        assert_eq!(third["efforts"], json!(["low", "high", "max"]));
        drop(center);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn confirmed_empty_and_unrecognized_entries_do_not_invent_levels() {
        let (center, root) = test_center();
        let toggle: Arc<EffortProbeFn> = Arc::new(move |_model: &str| Ok(codebuddy::EffortProbe {
            status: "none", efforts: vec![], default_effort: None, toggle_only: true,
        }));
        let result = center.model_efforts_with("workbuddy", "glm-5.4", toggle).unwrap();
        assert_eq!(result["status"], "none");
        assert_eq!(result["efforts"], json!([]));
        assert_eq!(result["toggleOnly"], true);
        let entry = center.directories.lock().unwrap().get("workbuddy").unwrap().models[1].clone();
        assert_eq!(entry["efforts"], json!([]));
        assert_eq!(entry["toggleOnly"], true);
        assert_eq!(entry.get("defaultEffort"), None);

        let unknown: Arc<EffortProbeFn> = Arc::new(move |_model: &str| Ok(codebuddy::EffortProbe {
            status: "unrecognized", efforts: vec![], default_effort: None, toggle_only: false,
        }));
        let result = center.model_efforts_with("workbuddy", "kimi-k3.1-pro", unknown).unwrap();
        assert_eq!(result["status"], "unrecognized");
        assert_eq!(result["efforts"], json!([]));
        let entry = center.directories.lock().unwrap().get("workbuddy").unwrap().models[2].clone();
        assert!(entry.get("efforts").is_none(), "unknown is not confirmed empty");
        assert_eq!(entry["unrecognizedEfforts"], true);
        assert_eq!(entry.get("defaultEffort"), None);
        drop(center);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn stale_probe_after_reconnect_does_not_patch_new_directory() {
        let (center, root) = test_center();
        let started = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let started2 = started.clone();
        let release2 = release.clone();
        let probe: Arc<EffortProbeFn> = Arc::new(move |_model: &str| {
            {
                let mut state = started2.0.lock().unwrap();
                *state = true;
                started2.1.notify_all();
            }
            {
                let mut state = release2.0.lock().unwrap();
                while !*state { state = release2.1.wait(state).unwrap(); }
            }
            Ok(codebuddy::EffortProbe {
                status: "ok",
                efforts: vec!["low", "high", "max"].iter().map(|s| s.to_string()).collect(),
                default_effort: Some("high".into()),
                toggle_only: false,
            })
        });
        let thread = {
            let center = center.clone();
            let probe = probe.clone();
            std::thread::spawn(move || center.model_efforts_with("workbuddy", "glm-5.4", probe))
        };
        {
            let mut state = started.0.lock().unwrap();
            while !*state { state = started.1.wait(state).unwrap(); }
        }
        {
            let mut cache = center.directories.lock().unwrap();
            let before = cache.get("workbuddy").unwrap();
            let identical = CachedDirectory {
                fetched: Instant::now(), models: before.models.clone(), account_name: before.account_name.clone(),
            };
            cache.insert("workbuddy".into(), identical);
            center.bump_workbuddy_generation();
            center.clear_effort_cache();
        }
        let old = thread.join().unwrap();
        assert!(old.unwrap_err().contains("已失效"));
        {
            let mut state = release.0.lock().unwrap();
            *state = true;
            release.1.notify_all();
        }
        {
            let cache = center.directories.lock().unwrap();
            let directory = cache.get("workbuddy").unwrap();
            assert_eq!(directory.account_name.as_deref(), Some("fixture"));
            assert_eq!(directory.models[0]["isDefault"], true);
            assert_eq!(directory.models[1].get("efforts"), None, "late result must not patch the new connection");
            assert_eq!(directory.models[2].get("efforts"), None);
        }
        assert!(center.effort_cache.lock().unwrap().is_empty(), "late result must not be cached");
        // A later probe runs against the new generation and succeeds.
        let fresh = center.model_efforts_with("workbuddy", "glm-5.4", probe_ok(&["minimal", "low", "high"], Some("low"))).unwrap();
        assert_eq!(fresh["status"], "ok");
        assert_eq!(fresh["defaultEffort"], "low");
        drop(center);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn disconnect_invalidates_generation_and_clears_effort_cache() {
        let (center, root) = test_center();
        center.model_efforts_with("workbuddy", "glm-5.4", probe_ok(&["low", "high", "max"], Some("high"))).unwrap();
        assert!(!center.effort_cache.lock().unwrap().is_empty());
        let before = center.workbuddy_generation.load(Ordering::SeqCst);
        center.update_connection("workbuddy", &json!({"disconnect": true})).unwrap();
        assert!(center.workbuddy_generation.load(Ordering::SeqCst) > before);
        assert!(center.effort_cache.lock().unwrap().is_empty());
        assert!(center.directories.lock().unwrap().get("workbuddy").is_none());
        drop(center);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn explicit_effort_must_belong_to_the_probed_model() {
        let (center, root) = test_center();
        center.model_efforts_with("workbuddy", "glm-5.4", probe_ok(&["low", "high", "max"], Some("high"))).unwrap();
        assert!(center.validated_effort("workbuddy", "glm-5.4", "xhigh").unwrap_err().contains("不支持"));
        assert_eq!(center.validated_effort("workbuddy", "glm-5.4", "high").unwrap(), "high");
        assert_eq!(center.validated_effort("workbuddy", "glm-5.4", "default").unwrap(), "");
        let validate = |probe| center.validate_workbuddy_with("kimi-k3.1-pro", "xhigh", None,
            |model| center.model_efforts_with("workbuddy", model, probe));
        assert!(validate(probe_ok(&["low", "high", "max"], Some("high"))).unwrap_err().contains("不支持"));
        center.directories.lock().unwrap().get_mut("workbuddy").unwrap().models[2]
            .as_object_mut().unwrap().remove("efforts");
        center.clear_effort_cache();
        let selected = validate(probe_ok(&["high", "xhigh"], Some("high"))).unwrap();
        assert_eq!((selected.0.as_str(), selected.1.as_str()), ("kimi-k3.1-pro", "xhigh"));
        center.update_connection("workbuddy", &json!({"disconnect": true})).unwrap();
        assert!(validate(Arc::new(|_| panic!("disconnected selection must not probe"))).is_err());
        assert!(center.validated_effort("workbuddy", "glm-5.4", "enabled").is_err());
        assert_eq!(center.validated_effort("deepseek", "deepseek-v4-pro", "low").unwrap(), "low",
            "other providers keep their existing behaviour");
        assert!(center.model_efforts("deepseek", "deepseek-v4-pro").is_err());
        drop(center);
        let _ = std::fs::remove_dir_all(root);
    }
}
