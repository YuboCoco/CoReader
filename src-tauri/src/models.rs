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
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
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

#[derive(Default)]
struct OAuthState {
    pending_cancel: Option<Arc<AtomicBool>>,
    pending_status: Option<String>,
}

#[derive(Clone)]
pub struct ModelCenter {
    library: Library,
    directories: Arc<Mutex<HashMap<String, CachedDirectory>>>,
    oauth: Arc<Mutex<OAuthState>>,
    legacy_preview_key: Arc<Mutex<String>>,
}

impl ModelCenter {
    pub fn new(library: Library) -> Self {
        let env_key = std::env::var("COREADER_TAURI_API_KEY").unwrap_or_default();
        Self {
            library,
            directories: Arc::new(Mutex::new(HashMap::new())),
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
            let effort = q
                .get("effort")
                .and_then(Value::as_str)
                .unwrap_or("default")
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
            self.library.set_settings(&updates)?;
            if let Ok(mut dirs) = self.directories.lock() {
                dirs.remove(provider);
            }
            return Ok(json!({ "provider": provider, "connected": false, "models": [] }));
        }

        if provider == "workbuddy" {
            self.discover_workbuddy_models(true)?;
            self.library.set_setting("workbuddy-connected", &json!(true))?;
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
        if connected && provider == "workbuddy" {
            match self.discover_workbuddy_models(refresh) {
                Ok(directory) => {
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

    fn discover_workbuddy_models(&self, refresh: bool) -> Result<codebuddy::Directory, String> {
        if let Ok(mut cache) = self.directories.lock() {
            if refresh {
                cache.remove("workbuddy");
            } else if let Some(hit) = cache.get("workbuddy").filter(|hit| hit.fetched.elapsed() < Duration::from_secs(300)) {
                return Ok(codebuddy::Directory { models: hit.models.clone(), account_name: hit.account_name.clone() });
            }
        }
        let directory = codebuddy::discover(&self.library.root().join("codebuddy-work"))?;
        if let Ok(mut cache) = self.directories.lock() {
            cache.insert("workbuddy".into(), CachedDirectory {
                fetched: Instant::now(), models: directory.models.clone(), account_name: directory.account_name.clone(),
            });
        }
        Ok(directory)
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
            models.push(json!({
                "id": id,
                "label": label,
                "contextWindow": item.get("context_length").or_else(|| item.get("inputTokenLimit")).and_then(Value::as_u64).unwrap_or(128000),
            }));
        }
        if let Ok(mut cache) = self.directories.lock() {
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
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if same_model {
                    stored
                        .get("effort")
                        .and_then(Value::as_str)
                        .unwrap_or("default")
                } else {
                    "default"
                }
            });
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
                provider: provider.to_string(),
                endpoint,
                model: chosen_model.to_string(),
                label: chosen_model.to_string(),
                effort: effort.to_string(),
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
            return codebuddy::complete(&self.library.root().join("codebuddy-work"), sel, system, user_content, image_data_url, cancel);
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
        if sel.effort != "default" && !sel.effort.is_empty() {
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
        let payload = json!({
            "model": sel.model,
            "max_tokens": max_tokens.unwrap_or(8192),
            "system": system,
            "messages": [{ "role": "user", "content": content }]
        });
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
        let text: String = parsed
            .pointer("/candidates/0/content/parts")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|p| p.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default();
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
        let payload = json!({
            "model": sel.model,
            "instructions": system,
            "input": [{ "role": "user", "content": content }],
            "store": false,
            "stream": true
        });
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
