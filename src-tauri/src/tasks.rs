use crate::http_client::{self, HttpRequest};
use crate::library::Library;
use crate::local_inference::LocalInference;
use crate::models::{local_model_label, normalize_local_model_id, ModelCenter};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PAGE_BREAK: &str = "[[COREADER_PAGE_BREAK]]";
const MATH_FORMAT: &str = r"数学符号和公式使用 KaTeX 兼容 LaTeX，行内 $...$，独立公式 $$...$$，多行使用 \begin{aligned}...\end{aligned}，勿用反引号或 Unicode 上下标代替。";
const AGENT_PROMPT: &str = "你是严谨的论文阅读助手，只能依据提供的论文原文作答，不得编造不存在的结论。PDF 文本若丢失上下标或分式，只在上下文能支持时还原，否则说明不确定。";
const VALID_ROUTES: &[&str] = &[
    "translate",
    "agent",
    "summary",
    "references",
    "figure",
    "formula",
    "term",
    "references/segment",
    "references/fields",
    "references/resolve",
];

#[derive(Clone)]
struct ProgressState {
    phase: String,
    text: String,
}

struct JobState {
    route: String,
    paper: Option<String>,
    cancel: Arc<AtomicBool>,
    done: bool,
    progress: Option<ProgressState>,
    result: Option<Value>,
    error: Option<String>,
    finished_at: Option<Instant>,
}

#[derive(Clone)]
pub struct TaskManager {
    library: Library,
    models: ModelCenter,
    local: LocalInference,
    jobs: Arc<Mutex<HashMap<String, Arc<Mutex<JobState>>>>>,
}

impl TaskManager {
    pub fn new(library: Library, models: ModelCenter, local: LocalInference) -> Self {
        Self {
            library,
            models,
            local,
            jobs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn shutdown(&self) {
        if let Ok(map) = self.jobs.lock() {
            for job in map.values() {
                if let Ok(st) = job.lock() {
                    st.cancel.store(true, Ordering::Release);
                }
            }
        }
        self.local.shutdown();
    }

    pub fn start(&self, route: &str, input: Value, request: String) -> Result<Value, String> {
        if !VALID_ROUTES.contains(&route) || !is_uuid_like(&request) || !input.is_object() {
            return Err("无效的文献任务。".into());
        }
        let paper = input
            .get("paper")
            .and_then(Value::as_str)
            .map(str::to_string);
        if route != "translate" || paper.is_some() {
            let Some(ref pid) = paper else {
                return Err("无效的文献任务。".into());
            };
            self.library.paper(pid).map_err(|_| "无效的文献任务。")?;
        }

        let mut map = self.jobs.lock().map_err(|_| "任务调度器不可用。")?;
        // Prune finished jobs older than 120s
        map.retain(|_, j| {
            j.lock()
                .map(|st| st.finished_at.is_none_or(|t| t.elapsed() < Duration::from_secs(120)))
                .unwrap_or(false)
        });
        if map.contains_key(&request) {
            return Ok(json!({ "id": request }));
        }
        if map.len() >= 24 {
            return Err("后台任务过多，请稍后重试。".into());
        }
        for existing in map.values() {
            if let Ok(st) = existing.lock() {
                if !st.done && st.paper == paper && st.route == route {
                    return Err("当前文献已有同类任务在运行。".into());
                }
            }
        }

        let cancel = Arc::new(AtomicBool::new(false));
        let job = Arc::new(Mutex::new(JobState {
            route: route.to_string(),
            paper,
            cancel: cancel.clone(),
            done: false,
            progress: None,
            result: None,
            error: None,
            finished_at: None,
        }));
        map.insert(request.clone(), job.clone());
        drop(map);

        let mgr = self.clone();
        let route_owned = route.to_string();
        let req_id = request.clone();
        std::thread::spawn(move || {
            let res = mgr.run_job(&route_owned, &input, &req_id, &cancel, &job);
            if let Ok(mut st) = job.lock() {
                match res {
                    Ok(val) => st.result = Some(val),
                    Err(err) => {
                        st.error = Some(if cancel.load(Ordering::Acquire) {
                            "任务已取消或超时。".into()
                        } else {
                            err
                        });
                    }
                }
                st.done = true;
                st.finished_at = Some(Instant::now());
            }
        });

        Ok(json!({ "id": request }))
    }

    pub fn poll(&self, id: &str) -> Result<Value, String> {
        let job = {
            let map = self.jobs.lock().map_err(|_| "任务调度器不可用。")?;
            map.get(id).cloned().ok_or("任务已结束。")?
        };
        let (done, progress, result, error) = {
            let st = job.lock().map_err(|_| "任务状态不可用。")?;
            (
                st.done,
                st.progress
                    .as_ref()
                    .map(|p| json!({ "phase": p.phase, "text": p.text })),
                st.result.clone(),
                st.error.clone(),
            )
        };
        if done {
            if let Ok(mut map) = self.jobs.lock() {
                map.remove(id);
            }
        }
        Ok(json!({
            "done": done,
            "progress": progress,
            "result": result,
            "error": error,
        }))
    }

    pub fn cancel(&self, id: &str) -> Result<Value, String> {
        let job = {
            let map = self.jobs.lock().map_err(|_| "任务调度器不可用。")?;
            map.get(id).cloned().ok_or("任务已结束。")?
        };
        if let Ok(st) = job.lock() {
            st.cancel.store(true, Ordering::Release);
        }
        Ok(json!(true))
    }

    fn set_progress(job: &Arc<Mutex<JobState>>, cancel: &AtomicBool, phase: &str, text: &str) {
        if !cancel.load(Ordering::Acquire) {
            if let Ok(mut st) = job.lock() {
                st.progress = Some(ProgressState {
                    phase: phase.to_string(),
                    text: text.to_string(),
                });
            }
        }
    }

    fn run_job(
        &self,
        route: &str,
        input: &Value,
        job_id: &str,
        cancel: &AtomicBool,
        job: &Arc<Mutex<JobState>>,
    ) -> Result<Value, String> {
        if route == "translate" {
            return self.run_translate(input, cancel);
        }

        let (sel, key) = self.models.resolve_selection(input, None, None)?;
        let make_meta = |actual: &str| {
            let now = iso_now();
            json!({
                "provider": sel.provider,
                "model": sel.model,
                "modelId": sel.model,
                "modelName": if actual.is_empty() { &sel.label } else { actual },
                "actualModel": actual,
                "effort": sel.effort,
                "reasoningEffort": if sel.effort == "default" { "" } else { &sel.effort },
                "generatedAt": now,
                "finishedAt": now,
            })
        };

        match route {
            "term" => {
                let paper = input.get("paper").and_then(Value::as_str).unwrap_or("");
                let term = input
                    .get("term")
                    .or_else(|| input.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let surrounding = input
                    .get("surrounding")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if term.is_empty() {
                    return Err("请选择需要解释的术语。".into());
                }
                self.library.begin_term(
                    paper,
                    term,
                    job_id,
                    &surrounding.chars().take(3600).collect::<String>(),
                )?;
                let prompt = format!(
                    "术语：{term}\n上下文：{surrounding}\n\n请用简洁准确的简体中文解释该学术术语在本文语境下的含义与作用。"
                );
                let term_system = format!(
                    "你是严谨的英文学术论文阅读助手，请用简体中文解释术语。{MATH_FORMAT}"
                );
                let res = self.models.complete_model(
                    &sel,
                    &key,
                    &term_system,
                    &json!(prompt),
                    None,
                    Some(cancel),
                    Some(2048),
                );
                match res {
                    Ok(out) => {
                        self.library.finish_term(paper, term, job_id, &out.text, "")?;
                        let mut reply = make_meta(&out.actual_model);
                        reply["ok"] = json!(true);
                        reply["term"] = json!(term);
                        reply["text"] = json!(out.text);
                        Ok(reply)
                    }
                    Err(err) => {
                        let _ = self.library.finish_term(paper, term, job_id, "", &err);
                        Err(err)
                    }
                }
            }
            "figure" | "formula" => {
                let paper = input.get("paper").and_then(Value::as_str).unwrap_or("");
                let page = input.get("page").and_then(Value::as_u64).unwrap_or(1);
                let kind = visual_kind(route, input);
                let formula = input["formula"].as_str().unwrap_or_default();
                let caption = input["caption"].as_str().unwrap_or_default();
                let context = input
                    .get("context")
                    .or_else(|| input.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let image = input.get("image").and_then(Value::as_str);
                if route == "figure" && image.is_none_or(|value| !valid_visual_image(value, 4_000_000)) {
                    return Ok(json!({"ok": false, "code": "figure-image"}));
                }
                if image.is_some() && (sel.images == "no" || (sel.images == "auto" && sel.provider == "deepseek"
                    && !sel.model.starts_with("deepseek-flash") && !sel.model.starts_with("deepseek-v4-flash")
                    && !sel.model.starts_with("deepseek-v4.1-flash"))) {
                    return Ok(json!({"ok": false, "code": "figure-model"}));
                }
                let sys = visual_prompt(kind);
                let context: String = context.chars().take(2600).collect();
                let formula_hint: String = formula.chars().take(4000).collect();
                let title: String = caption.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(300).collect();
                let user = format!("页码：第 {page} 页\n图注：{title}\n提取文字（仅供参考）：{formula_hint}\n页面上下文：{context}");
                let out = self.models.complete_model(
                    &sel,
                    &key,
                    &sys,
                    &json!(user),
                    image,
                    Some(cancel),
                    Some(4096),
                );
                let out = match out {
                    Err(error) if image.is_some() && visual_capability_error(&error) =>
                        return Ok(json!({"ok": false, "code": "figure-model"})),
                    result => result?,
                };
                let meta = make_meta(&out.actual_model);
                let latex = (kind == "formula").then(|| leading_latex(&out.text)).flatten();
                let preview = input["preview"].as_str().filter(|value| valid_visual_image(value, 140_000));
                let record = json!({
                    "id": job_id,
                    "page": page,
                    "kind": kind,
                    "text": out.text,
                    "title": title,
                    "caption": title,
                    "formula": formula_hint,
                    "latex": latex,
                    "position": input.get("position").cloned().unwrap_or(Value::Null),
                    "preview": preview,
                    "metadata": meta,
                });
                self.library.save_research(paper, "figure", job_id, &record)?;
                let mut reply = meta;
                reply["ok"] = json!(true);
                reply["text"] = json!(out.text);
                reply["latex"] = json!(latex);
                Ok(reply)
            }
            "summary" => {
                let paper = input.get("paper").and_then(Value::as_str).unwrap_or("");
                let raw_text = input.get("text").and_then(Value::as_str).unwrap_or("");
                if raw_text.is_empty() || raw_text.len() > 12_000_000 {
                    return Err("论文文字超出可处理的范围。".into());
                }
                let body = body_only_paper(raw_text);
                Self::set_progress(job, cancel, "analyzing", "正在分析论文正文…");
                let max_direct_chars = (sel.context_window * 2).clamp(24_000, 180_000);
                let (summary_text, actual_model, mode, chunks_total, failed_chunks) =
                    if body.chars().count() <= max_direct_chars {
                        let direct_system = format!(
                            "你是资深学术论文精读专家。请用结构化简体中文 Markdown 输出论文深度分析，涵盖：1) 研究问题与核心贡献；2) 方法架构与关键设计；3) 实验设置、主要结果与消融发现；4) 局限性与启发。{MATH_FORMAT}"
                        );
                        let out = self.models.complete_model(
                            &sel,
                            &key,
                            &direct_system,
                            &json!(format!("以下是论文正文内容：\n\n{body}")),
                            None,
                            Some(cancel),
                            Some(8192),
                        )?;
                        (out.text, out.actual_model, "direct", 1usize, 0usize)
                    } else {
                        let chunks = split_chunks(&body, 32_000);
                        let total = chunks.len();
                        let mut notes = Vec::new();
                        let mut failed = 0usize;
                        for (idx, chunk) in chunks.iter().enumerate() {
                            if cancel.load(Ordering::Acquire) {
                                return Err("已取消分析。".into());
                            }
                            Self::set_progress(
                                job,
                                cancel,
                                "extracting",
                                &format!("正在分段提炼（{}/{total}）…", idx + 1),
                            );
                            let prompt = format!(
                                "这是论文第 {}/{total} 段正文，请提炼关键研究动机、方法细节、公式与实验数据（简体中文要点）：\n\n{chunk}",
                                idx + 1
                            );
                            let chunk_system = format!("你是学术论文分段提炼助手。{MATH_FORMAT}");
                            match self.models.complete_model(
                                &sel,
                                &key,
                                &chunk_system,
                                &json!(prompt),
                                None,
                                Some(cancel),
                                Some(3072),
                            ) {
                                Ok(r) => {
                                    notes.push(format!("### 片段 {}\n{}", idx + 1, r.text));
                                }
                                Err(_) => {
                                    // Retry once before counting as failed
                                    match self.models.complete_model(
                                        &sel,
                                        &key,
                                        &chunk_system,
                                        &json!(prompt),
                                        None,
                                        Some(cancel),
                                        Some(3072),
                                    ) {
                                        Ok(r) => {
                                            notes.push(format!("### 片段 {}\n{}", idx + 1, r.text));
                                        }
                                        Err(_) => failed += 1,
                                    }
                                }
                            }
                        }
                        if notes.is_empty() {
                            return Err("论文分段提炼全部失败，请检查模型配置后重试。".into());
                        }
                        Self::set_progress(job, cancel, "synthesizing", "正在汇总生成完整论文分析…");
                        let combined = notes.join("\n\n");
                        let synth_system = format!(
                            "你是资深学术论文精读专家。请基于分段提炼笔记综合撰写一份完整的简体中文 Markdown 论文分析报告。{MATH_FORMAT}"
                        );
                        let synth = self.models.complete_model(
                            &sel,
                            &key,
                            &synth_system,
                            &json!(combined),
                            None,
                            Some(cancel),
                            Some(8192),
                        )?;
                        (synth.text, synth.actual_model, "chunked", total, failed)
                    };
                let meta = make_meta(&actual_model);
                let record = json!({
                    "format": "detailed-markdown",
                    "text": summary_text,
                    "mode": mode,
                    "coverage": { "total": chunks_total, "completed": chunks_total.saturating_sub(failed_chunks) },
                    "failedChunks": failed_chunks,
                    "metadata": meta,
                });
                self.library.save_research(paper, "summary", "", &record)?;
                let mut reply = record;
                reply["ok"] = json!(true);
                Ok(reply)
            }
            "references" | "references/segment" | "references/fields" | "references/resolve" => {
                self.run_references(route, input, &sel, &key, cancel, job, make_meta)
            }
            "agent" => self.run_agent(input, job_id, &sel, &key, cancel, job, make_meta),
            _ => Err("不支持的任务路由。".into()),
        }
    }

    fn run_translate(&self, input: &Value, cancel: &AtomicBool) -> Result<Value, String> {
        let override_sel = input.get("translationModel").filter(|v| v.is_object());
        let is_parallel = input.get("parallel").and_then(Value::as_bool).unwrap_or(false)
            || input.get("parallelParts").is_some();
        let mut center_pref = if override_sel.is_none() {
            if is_parallel {
                self.models
                    .parallel_translation_preference()
                    .unwrap_or_else(|| self.models.translation_preference())
            } else {
                self.models.translation_preference()
            }
        } else {
            Value::Null
        };
        let missing_local = |preference: &Value| {
            preference.get("mode").and_then(Value::as_str) == Some("local")
                && !preference.get("model").and_then(Value::as_str)
                    .and_then(|id| self.local.model_path(id)).is_some()
        };
        if is_parallel && missing_local(&center_pref) {
            center_pref = self.models.translation_preference();
        }
        if missing_local(&center_pref) {
            let question = self.models.current_config();
            if question.get("model").and_then(Value::as_str).is_some_and(|model| !model.is_empty())
                && question.get("provider").and_then(Value::as_str).is_some_and(|provider| self.models.has_connection(provider)) {
                center_pref = json!({"mode":"configured"});
            } else if let Some(model) = crate::local_inference::OFFLINE_MODELS.iter().find(|model| self.local.model_path(model.id).is_some()) {
                center_pref = json!({"mode":"local", "model":model.id});
            } else {
                return Err("请先下载离线模型或选择在线翻译模型。".into());
            }
        }

        let local_model = if let Some(ov) = override_sel {
            if ov.get("provider").and_then(Value::as_str) == Some("local") {
                ov.get("model").and_then(Value::as_str).map(str::to_string)
            } else {
                None
            }
        } else if center_pref.get("mode").and_then(Value::as_str) == Some("local") {
            center_pref
                .get("model")
                .and_then(Value::as_str)
                .map(str::to_string)
        } else {
            None
        };

        let is_merge = input.get("parallelParts").is_some();
        let source = if is_merge {
            let parts = input
                .get("parallelParts")
                .and_then(Value::as_array)
                .ok_or("请选择合计不超过 6000 字符的两个正文片段。")?;
            if parts.len() != 2 {
                return Err("请选择合计不超过 6000 字符的两个正文片段。".into());
            }
            let p0 = parts[0].as_str().unwrap_or("").trim();
            let p1 = parts[1].as_str().unwrap_or("").trim();
            if p0.is_empty() || p1.is_empty() || p0.len() + p1.len() > 6000 {
                return Err("请选择合计不超过 6000 字符的两个正文片段。".into());
            }
            format!("{p0}\n{PAGE_BREAK}\n{p1}")
        } else {
            input
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string()
        };

        if source.is_empty() || source.chars().count() > 16_000 {
            return Err("翻译文本为空或超出长度限制。".into());
        }

        if let Some(local_id) = local_model {
            let norm_id = normalize_local_model_id(&local_id)
                .ok_or("请选择可用的离线翻译模型。")?;
            let (text, actual_id) = self.local.translate(norm_id, &source, is_merge, Some(cancel))?;
            let actual_label = local_model_label(actual_id).unwrap_or(actual_id);
            if is_merge {
                let parts = split_parallel_result(&text)?;
                return Ok(json!({
                    "ok": true,
                    "parts": parts,
                    "provider": "local",
                    "model": actual_label,
                    "modelId": actual_id,
                    "modelName": actual_label,
                    "actualModel": actual_id,
                }));
            }
            return Ok(json!({
                "ok": true,
                "text": text,
                "provider": "local",
                "model": actual_label,
                "modelId": actual_id,
                "modelName": actual_label,
                "actualModel": actual_id,
            }));
        }

        let (sel, key) = self.models.resolve_selection(
            input,
            override_sel,
            if center_pref.is_object() {
                Some(&center_pref)
            } else {
                None
            },
        )?;
        let sys = if is_merge {
            "将提供的两个英文片段当作同一个连续段落翻译为简体中文。结合前后文统一措辞，保留跨页处未结束的句子。按原片段的位置输出对应的两部分，只用 [[COREADER_PAGE_BREAK]] 分隔两部分。原样保留 [[CR_MATH_数字]] 公式标记，并留在所属片段内。只输出译文和分隔符。"
        } else {
            "你是专业学术论文翻译专家。请将英文准确流畅地翻译为简体中文，原样保留 [[CR_MATH_数字]] 公式标记与专业缩写，仅输出译文。"
        };
        let out = self
            .models
            .complete_model(&sel, &key, sys, &json!(source), None, Some(cancel), Some(4096))?;
        if is_merge {
            let parts = split_parallel_result(&out.text)?;
            return Ok(json!({
                "ok": true,
                "parts": parts,
                "provider": sel.provider,
                "model": out.actual_model,
                "modelId": sel.model,
                "modelName": out.actual_model,
                "actualModel": out.actual_model,
                "effort": sel.effort,
            }));
        }
        Ok(json!({
            "ok": true,
            "text": out.text.trim(),
            "provider": sel.provider,
            "model": out.actual_model,
            "modelId": sel.model,
            "modelName": out.actual_model,
            "actualModel": out.actual_model,
            "effort": sel.effort,
        }))
    }

    fn run_references<F>(
        &self,
        route: &str,
        input: &Value,
        sel: &crate::models::ModelSelection,
        key: &str,
        cancel: &AtomicBool,
        job: &Arc<Mutex<JobState>>,
        make_meta: F,
    ) -> Result<Value, String>
    where
        F: Fn(&str) -> Value,
    {
        if route == "references/resolve" {
            let oa_key = self.models.openalex_key();
            if let Some(entries) = input.get("entries").and_then(Value::as_array) {
                let mut results = Vec::with_capacity(entries.len());
                for entry in entries {
                    let Some(id) = entry.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    let doi = entry.get("doi").and_then(Value::as_str).unwrap_or("").trim();
                    let title = entry.get("title").and_then(Value::as_str).unwrap_or("").trim();
                    let orig_url = entry.get("url").and_then(Value::as_str).unwrap_or("").trim();
                    if doi.is_empty() && title.chars().count() < 4 {
                        results.push(json!({
                            "id": id,
                            "status": "pending",
                        }));
                        continue;
                    }
                    if let Some(v) = verify_reference_online(doi, title, &oa_key, cancel) {
                        let resolved_url = v
                            .get("url")
                            .and_then(Value::as_str)
                            .unwrap_or(orig_url);
                        let mut item = json!({
                            "id": id,
                            "status": "matched",
                            "url": resolved_url,
                        });
                        if let Some(d) = v.get("doi").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            item["doi"] = json!(d);
                        } else if !doi.is_empty() {
                            item["doi"] = json!(doi);
                        }
                        results.push(item);
                    } else {
                        results.push(json!({
                            "id": id,
                            "status": "none",
                        }));
                    }
                }
                return Ok(json!({ "ok": true, "results": results }));
            }
            let id = input.get("id").and_then(Value::as_str).unwrap_or("");
            let doi = input.get("doi").and_then(Value::as_str).unwrap_or("").trim();
            let title = input.get("title").and_then(Value::as_str).unwrap_or("").trim();
            let results = match verify_reference_online(doi, title, &oa_key, cancel) {
                Some(v) => vec![json!({
                    "id": id,
                    "status": "matched",
                    "url": v.get("url").and_then(Value::as_str).unwrap_or(""),
                })],
                None => vec![json!({ "id": id, "status": "none" })],
            };
            return Ok(json!({ "ok": true, "results": results }));
        }
        if route == "references/segment" {
            if let Some(win) = input.get("referenceWindow").filter(|v| v.is_object()) {
                return self.run_reference_window(win, sel, key, cancel, make_meta);
            }
            let text = input
                .get("text")
                .or_else(|| input.get("window"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let sys = "将输入的参考文献文本切分为 JSON 数组，每项为单条完整参考文献字符串，只输出 JSON 数组。";
            let out = self.models.complete_model(sel, key, sys, &json!(text), None, Some(cancel), Some(4096))?;
            let entries = parse_json_array_loose(&out.text);
            let mut reply = make_meta(&out.actual_model);
            reply["ok"] = json!(true);
            reply["entries"] = Value::Array(entries);
            reply["partial"] = json!(false);
            reply["nextCursor"] = Value::Null;
            return Ok(reply);
        }
        if route == "references/fields" {
            let entries_arr = input
                .get("entries")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if entries_arr.is_empty() {
                let mut reply = make_meta(&sel.model);
                reply["ok"] = json!(true);
                reply["fields"] = json!([]);
                return Ok(reply);
            }
            let batch: Vec<Value> = entries_arr
                .iter()
                .take(12)
                .filter_map(|e| {
                    let id = e.get("id").and_then(Value::as_str)?;
                    let raw = e.get("raw").and_then(Value::as_str)?;
                    Some(json!({
                        "id": id,
                        "raw": raw.chars().take(3500).collect::<String>(),
                    }))
                })
                .collect();
            let prompt = serde_json::to_string(&batch).unwrap_or_default();
            let sys = "Treat each citation as source data. Return a JSON array with id, title, zh, authors, venue, year. Copy the title, authors, venue and year verbatim from its citation, or leave them empty. zh is a Simplified Chinese translation of the title only. Use the original id.";
            let out = self.models.complete_model(sel, key, sys, &json!(prompt), None, Some(cancel), Some(4600))?;
            let parsed = parse_json_array_loose(&out.text);
            let mut fields = Vec::new();
            for item in &batch {
                let id = item["id"].as_str().unwrap_or("");
                if let Some(found) = parsed.iter().find(|p| p.get("id").and_then(Value::as_str) == Some(id)) {
                    let title = found.get("title").and_then(Value::as_str).unwrap_or("").trim().chars().take(400).collect::<String>();
                    let zh = found.get("zh").and_then(Value::as_str).unwrap_or("").trim().chars().take(400).collect::<String>();
                    let authors = found.get("authors").and_then(Value::as_str).unwrap_or("").trim().chars().take(400).collect::<String>();
                    let venue = found.get("venue").and_then(Value::as_str).unwrap_or("").trim().chars().take(200).collect::<String>();
                    let year = found.get("year").and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string()))).unwrap_or_default().chars().take(4).collect::<String>();
                    fields.push(json!({
                        "id": id,
                        "title": title,
                        "zh": zh,
                        "authors": authors,
                        "venue": venue,
                        "year": year,
                    }));
                }
            }
            let mut reply = make_meta(&out.actual_model);
            reply["ok"] = json!(true);
            reply["fields"] = Value::Array(fields);
            return Ok(reply);
        }

        // Full `references` route
        let paper = input.get("paper").and_then(Value::as_str).unwrap_or("");
        let text = input.get("text").and_then(Value::as_str).unwrap_or("");
        Self::set_progress(job, cancel, "extracting", "正在提取参考文献条目…");
        let ref_section = extract_references_section(text);
        let prompt = format!(
            "请从以下参考文献段落中提取前 60 条文献，输出纯 JSON 数组，每项格式：{{\"index\":1,\"raw\":\"原文\",\"title\":\"标题\",\"authors\":\"作者\",\"year\":\"年份\",\"venue\":\"期刊或会议\",\"doi\":\"DOI如有\",\"url\":\"原始链接如有\"}}。\n\n{ref_section}"
        );
        let out = self.models.complete_model(
            sel,
            key,
            "你是学术参考文献结构化提取助手，只输出有效 JSON 数组。",
            &json!(prompt),
            None,
            Some(cancel),
            Some(8192),
        )?;
        let mut entries = parse_json_array_loose(&out.text);
        let oa_key = self.models.openalex_key();
        Self::set_progress(job, cancel, "verifying", "正在核对 Crossref / OpenAlex 链接…");
        for entry in entries.iter_mut().take(30) {
            if cancel.load(Ordering::Acquire) {
                break;
            }
            let doi = entry.get("doi").and_then(Value::as_str).unwrap_or("");
            let title = entry.get("title").and_then(Value::as_str).unwrap_or("");
            if let Some(v) = verify_reference_online(doi, title, &oa_key, cancel) {
                if let Some(obj) = entry.as_object_mut() {
                    if let Some(u) = v.get("url").and_then(Value::as_str) {
                        obj.insert("verifiedUrl".into(), json!(u));
                        if obj.get("url").and_then(Value::as_str).unwrap_or("").is_empty() {
                            obj.insert("url".into(), json!(u));
                        }
                    }
                    obj.insert("verified".into(), json!(true));
                }
            }
        }
        let meta = make_meta(&out.actual_model);
        let record = json!({ "entries": entries, "metadata": meta });
        self.library.save_research(paper, "references", "", &record)?;
        let mut reply = record;
        reply["ok"] = json!(true);
        Ok(reply)
    }

    fn run_reference_window<F>(
        &self,
        win: &Value,
        sel: &crate::models::ModelSelection,
        key: &str,
        cancel: &AtomicBool,
        make_meta: F,
    ) -> Result<Value, String>
    where
        F: Fn(&str) -> Value,
    {
        let start = win.get("start").and_then(Value::as_u64).ok_or("参考文献窗口无效，请重新提取论文文字。")? as usize;
        let end = win.get("end").and_then(Value::as_u64).ok_or("参考文献窗口无效，请重新提取论文文字。")? as usize;
        let offset = win.get("offset").and_then(Value::as_u64).ok_or("参考文献窗口无效，请重新提取论文文字。")? as usize;
        let total_lines = win.get("totalLines").and_then(Value::as_u64).ok_or("参考文献窗口无效，请重新提取论文文字。")? as usize;
        let cursor = win.get("cursor").and_then(Value::as_u64).ok_or("参考文献窗口无效，请重新提取论文文字。")? as usize;
        let windows = win.get("windows").and_then(Value::as_u64).ok_or("参考文献窗口无效，请重新提取论文文字。")? as usize;
        let lines = win.get("lines").and_then(Value::as_array).ok_or("参考文献窗口无效，请重新提取论文文字。")?;
        if end <= start || end > total_lines || lines.is_empty() {
            return Err("参考文献窗口无效，请重新提取论文文字。".into());
        }

        let numbered = lines
            .iter()
            .enumerate()
            .map(|(i, l)| format!("{}| {}", offset + i + 1, l.get("t").and_then(Value::as_str).unwrap_or("")))
            .collect::<Vec<_>>()
            .join("\n");
        let sys = "Segment numbered bibliography lines into a JSON object {\"headingLine\":number|null,\"endLine\":number|null,\"incomplete\":boolean,\"entries\":[{\"startLine\":number,\"endLine\":number,\"number\":string,\"title\":string,\"firstAuthor\":string,\"venue\":string,\"year\":string,\"printedAddress\":string}]}. Only include entries starting in the requested line range. Output JSON only.";
        let user = format!("Requested line range: {}–{}\n\n{numbered}", start + 1, end);
        let out = self
            .models
            .complete_model(sel, key, sys, &json!(user), None, Some(cancel), Some(7000))?;

        let cleaned = strip_code_fences(&out.text);
        let parsed: Value = serde_json::from_str(cleaned).unwrap_or(Value::Null);
        let raw_entries = parsed
            .get("entries")
            .and_then(Value::as_array)
            .or_else(|| parsed.as_array())
            .cloned()
            .unwrap_or_default();

        let last_line = offset + lines.len();
        let mut previous = start;
        let mut partial = parsed.get("incomplete").and_then(Value::as_bool).unwrap_or(false);
        let mut entries = Vec::new();
        let doi_re = Regex::new(r"(?i)\b(10\.\d{4,9}/[^\s,;)\]]+)").unwrap();
        let url_re = Regex::new(r"(?i)\b(https?://[^\s,;)\]]+)").unwrap();
        let arxiv_re = Regex::new(r"(?i)\barXiv:(\d{4}\.\d{4,5}(?:v\d+)?)\b").unwrap();

        for item in raw_entries {
            let Some(from) = item.get("startLine").and_then(Value::as_u64).map(|v| v as usize) else {
                partial = true;
                continue;
            };
            let Some(to) = item.get("endLine").and_then(Value::as_u64).map(|v| v as usize) else {
                partial = true;
                continue;
            };
            if from <= previous || from > end || to < from || to > last_line || from < offset + 1 {
                partial = true;
                continue;
            }
            let slice = &lines[(from - 1 - offset)..(to - offset)];
            let raw = slice
                .iter()
                .map(|l| l.get("t").and_then(Value::as_str).unwrap_or(""))
                .collect::<Vec<_>>()
                .join("\n");
            let pages: Vec<u64> = {
                let mut ps: Vec<u64> = slice
                    .iter()
                    .filter_map(|l| l.get("page").and_then(Value::as_u64).filter(|&p| p > 0))
                    .collect();
                ps.sort_unstable();
                ps.dedup();
                if ps.len() > 2 {
                    vec![ps[0], *ps.last().unwrap()]
                } else {
                    ps
                }
            };
            let number = item
                .get("number")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .trim_start_matches('[')
                .trim_end_matches(&[']', '.', ')'][..])
                .chars()
                .take(24)
                .collect::<String>();
            let title = item
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .chars()
                .take(400)
                .collect::<String>();
            let authors = item
                .get("firstAuthor")
                .or_else(|| item.get("authors"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .chars()
                .take(400)
                .collect::<String>();
            let venue = item
                .get("venue")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .chars()
                .take(200)
                .collect::<String>();
            let year = item
                .get("year")
                .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
                .unwrap_or_default()
                .trim()
                .chars()
                .take(4)
                .collect::<String>();

            let addr_hint = item
                .get("printedAddress")
                .and_then(Value::as_str)
                .unwrap_or("");
            let search_hay = if !addr_hint.is_empty() && raw.contains(addr_hint) {
                addr_hint
            } else {
                raw.as_str()
            };
            let (url, doi, identifier) = if let Some(m) = doi_re.captures(search_hay) {
                let d = m[1].trim_end_matches('.').to_string();
                (format!("https://doi.org/{d}"), d, "doi".to_string())
            } else if let Some(m) = arxiv_re.captures(search_hay) {
                let ax = m[1].to_string();
                (format!("https://arxiv.org/abs/{ax}"), String::new(), "arxiv".to_string())
            } else if let Some(m) = url_re.captures(search_hay) {
                (m[1].trim_end_matches('.').to_string(), String::new(), "url".to_string())
            } else {
                (String::new(), String::new(), String::new())
            };
            let found = !url.is_empty();
            previous = to;
            entries.push(json!({
                "id": format!("line-{from}"),
                "index": from - 1,
                "startLine": from,
                "endLine": to,
                "number": number,
                "pages": pages,
                "raw": raw,
                "title": title,
                "zh": "",
                "authors": authors,
                "venue": venue,
                "year": year,
                "status": if found { "provided" } else { "pending" },
                "found": found,
                "url": url,
                "doi": doi,
                "identifier": identifier,
            }));
        }

        let heading_line = parsed
            .get("headingLine")
            .and_then(Value::as_u64)
            .filter(|&h| h >= (offset + 1) as u64 && h <= last_line as u64);
        let end_line = parsed
            .get("endLine")
            .and_then(Value::as_u64)
            .filter(|&e| e >= (offset + 1) as u64 && e <= last_line as u64);
        let next_cursor = if cursor + 1 < windows {
            json!(cursor + 1)
        } else {
            Value::Null
        };

        let mut reply = make_meta(&out.actual_model);
        reply["ok"] = json!(true);
        reply["entries"] = Value::Array(entries);
        reply["partial"] = json!(partial);
        reply["headingLine"] = heading_line.map(|v| json!(v)).unwrap_or(Value::Null);
        reply["endLine"] = end_line.map(|v| json!(v)).unwrap_or(Value::Null);
        reply["cursor"] = json!(cursor);
        reply["from"] = json!(start + 1);
        reply["to"] = json!(end);
        reply["totalLines"] = json!(total_lines);
        reply["nextCursor"] = next_cursor;
        reply["windows"] = json!(windows);
        Ok(reply)
    }

    fn run_agent<F>(
        &self,
        input: &Value,
        job_id: &str,
        sel: &crate::models::ModelSelection,
        key: &str,
        cancel: &AtomicBool,
        job: &Arc<Mutex<JobState>>,
        make_meta: F,
    ) -> Result<Value, String>
    where
        F: Fn(&str) -> Value,
    {
        let paper = input.get("paper").and_then(Value::as_str).unwrap_or("");
        let question = input
            .get("question")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if question.is_empty() {
            return Err("请输入要询问的问题。".into());
        }
        Self::set_progress(job, cancel, "retrieving", "正在检索论文相关段落…");
        let pages = input
            .get("pages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mode = if input["scope"] == "page" || input["mode"] == "page" { "page" } else { "full" };
        let current_page = input.get("page").and_then(Value::as_u64).unwrap_or(1);

        let snippets = select_relevant_pages(&pages, question, mode, current_page);
        let history = self.library.agent_history(paper)?;
        let recent_hist: String = history
            .iter()
            .rev()
            .take(4)
            .rev()
            .map(|t| {
                format!(
                    "问：{}\n答：{}",
                    t.get("question").and_then(Value::as_str).unwrap_or(""),
                    t.get("text").or_else(|| t.get("answer")).and_then(Value::as_str).unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n");

        Self::set_progress(job, cancel, "answering", "正在结合原文生成回答…");
        let prompt = format!(
            "历史对话：\n{recent_hist}\n\n检索到的论文原文：\n{snippets}\n\n用户问题：{question}\n\n请基于上述论文原文用简体中文回答，并在引用处标注页码（如 [p.3]）。"
        );
        let mut last_progress = None;
        let out = self.models.complete_with_progress(
            sel,
            key,
            &format!("{AGENT_PROMPT} {MATH_FORMAT}"),
            &json!(prompt),
            None,
            Some(cancel),
            Some(4096),
            |text| {
                let now = Instant::now();
                if last_progress.is_none_or(|last| now.duration_since(last) >= Duration::from_millis(100)) {
                    Self::set_progress(job, cancel, "answering", text);
                    last_progress = Some(now);
                }
            },
        )?;
        let turn = json!({
            "id": job_id,
            "question": question,
            "answer": out.text.trim(),
            "mode": mode,
            "page": current_page,
            "citations": extract_page_citations(&out.text, input["pageCount"].as_u64().unwrap_or(0) as usize),
            "quotes": input["quotes"].as_array().map(|items| items.iter().take(6).collect::<Vec<_>>()).unwrap_or_default(),
            "followUps": [],
            "metadata": make_meta(&out.actual_model),
        });
        let saved = self.library.append_agent_turn(paper, &turn)?;
        Ok(json!({ "ok": true, "turn": saved }))
    }
}

fn visual_kind<'a>(route: &str, input: &'a Value) -> &'a str {
    if route == "formula" { return "formula"; }
    match input["kind"].as_str() {
        Some(kind @ ("table" | "formula")) => kind,
        _ => "figure",
    }
}

fn visual_prompt(kind: &str) -> String {
    let prompt = match kind {
        "table" => "解释论文表格的目的、行列含义、指标与主要比较。区分可见数值与附近文字的陈述。",
        "formula" => "解释论文公式。提供截图时以图像为准，提取文本仅供参考，可能丢失上下标、分式或矩阵。能可靠辨认时，首先用独立的 $$ ... $$ 完整还原公式，再分步解释各符号、含义和在论文中的作用。无法可靠还原时明确说明。",
        _ => "解释论文插图的子图、图例、坐标轴、主要发现和在论文中的作用。区分图像证据与作者的陈述。",
    };
    format!("{prompt} 用简体中文 Markdown。仅依据图像（如有）和附近上下文。不猜测看不清的数值、标签或符号。{MATH_FORMAT}")
}

fn valid_visual_image(value: &str, max: usize) -> bool {
    value.len() <= max && value.split_once(";base64,").is_some_and(|(mime, bytes)| {
        let content = bytes.trim_end_matches('=');
        matches!(mime, "data:image/png" | "data:image/jpeg") && !content.is_empty() && bytes.len() % 4 == 0
            && bytes.len() - content.len() <= 2
            && content.bytes().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'+' | b'/'))
    })
}

fn visual_capability_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    ["does not support image", "does not support vision", "image inputs are not supported",
        "only supports text", "unsupported image input", "image_url is not supported", "不支持图像输入", "不支持图片输入"]
        .iter().any(|message| lower.contains(message))
}

fn leading_latex(text: &str) -> Option<&str> {
    let value = text.trim();
    let value = value.strip_prefix("```markdown").or_else(|| value.strip_prefix("```md")).unwrap_or(value).trim_start();
    let (body, close) = value.strip_prefix("$$").map(|body| (body, "$$"))
        .or_else(|| value.strip_prefix(r"\[").map(|body| (body, r"\]")))?;
    let latex = body.split_once(close)?.0.trim();
    (!latex.is_empty() && latex.len() <= 8192).then_some(latex)
}

fn is_uuid_like(s: &str) -> bool {
    s.len() == 36
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
}

fn iso_now() -> String {
    crate::library_ext::format_utc_iso_ms(crate::library_ext::now_ms() as u64)
}

fn split_parallel_result(text: &str) -> Result<Vec<String>, String> {
    let parts: Vec<String> = text.split(PAGE_BREAK).map(|p| p.trim().to_string()).collect();
    if parts.len() != 2
        || parts
            .iter()
            .any(|p| p.is_empty() || !p.chars().any(char::is_alphanumeric) || p.len() > 100_000)
    {
        return Err("模型未返回两个可对应的译文片段，已保留原译文。".into());
    }
    Ok(parts)
}

pub fn body_only_paper(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let min_offset = chars.len() * 15 / 100;
    let re = Regex::new(r"(?im)^\s*(?:\d+\.?\s*)?(?:references|bibliography|参考文献)\s*$").unwrap();
    let byte_min = chars[..min_offset].iter().map(|c| c.len_utf8()).sum::<usize>();
    if let Some(m) = re.find(&text[byte_min..]) {
        return text[..byte_min + m.start()].trim().to_string();
    }
    text.to_string()
}

fn extract_references_section(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let min_offset = chars.len() * 15 / 100;
    let byte_min = chars[..min_offset].iter().map(|c| c.len_utf8()).sum::<usize>();
    let re = Regex::new(r"(?im)^\s*(?:\d+\.?\s*)?(?:references|bibliography|参考文献)\s*$").unwrap();
    let slice = if let Some(m) = re.find(&text[byte_min..]) {
        &text[byte_min + m.start()..]
    } else {
        text
    };
    slice.chars().take(40_000).collect()
}

fn split_chunks(text: &str, max_chars: usize) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut current = String::new();
    for para in text.split("\n\n") {
        if current.chars().count() + para.chars().count() > max_chars && !current.is_empty() {
            chunks.push(std::mem::take(&mut current));
        }
        if !current.is_empty() {
            current.push_str("\n\n");
        }
        current.push_str(para);
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn strip_code_fences(text: &str) -> &str {
    let mut s = text.trim();
    if let Some(rest) = s.strip_prefix("```") {
        if let Some(nl) = rest.find('\n') {
            s = &rest[nl + 1..];
        } else {
            s = rest;
        }
    }
    if let Some(rest) = s.strip_suffix("```") {
        s = rest;
    }
    s.trim()
}

fn parse_json_array_loose(text: &str) -> Vec<Value> {
    let trimmed = text.trim();
    if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(trimmed) {
        return arr;
    }
    if let (Some(start), Some(end)) = (trimmed.find('['), trimmed.rfind(']')) {
        if start < end {
            if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&trimmed[start..=end]) {
                return arr;
            }
        }
    }
    Vec::new()
}

fn verify_reference_online(
    doi: &str,
    title: &str,
    openalex_key: &str,
    cancel: &AtomicBool,
) -> Option<Value> {
    if cancel.load(Ordering::Acquire) {
        return None;
    }
    if !doi.is_empty() {
        let encoded = url::form_urlencoded::byte_serialize(doi.as_bytes()).collect::<String>();
        let url = format!("https://api.crossref.org/works/{encoded}");
        let mut req = HttpRequest::get(&url);
        req.timeout = Duration::from_secs(8);
        req.cancel = Some(cancel);
        if let Ok(resp) = http_client::send(&req) {
            if resp.status == 200 {
                return Some(json!({ "url": format!("https://doi.org/{doi}"), "source": "crossref" }));
            }
        }
    }
    if title.len() >= 10 {
        let encoded = url::form_urlencoded::byte_serialize(title.as_bytes()).collect::<String>();
        let mut url = format!("https://api.openalex.org/works?search={encoded}&per-page=1");
        if !openalex_key.is_empty() {
            url.push_str("&api_key=");
            url.push_str(openalex_key);
        }
        let mut req = HttpRequest::get(&url);
        req.timeout = Duration::from_secs(8);
        req.cancel = Some(cancel);
        if let Ok(resp) = http_client::send(&req) {
            if resp.status == 200 {
                if let Ok(v) = serde_json::from_slice::<Value>(&resp.body) {
                    if let Some(first) = v.pointer("/results/0") {
                        let link = first
                            .get("doi")
                            .or_else(|| first.get("id"))
                            .and_then(Value::as_str);
                        if let Some(u) = link {
                            return Some(json!({ "url": u, "source": "openalex" }));
                        }
                    }
                }
            }
        }
    }
    None
}

fn select_relevant_pages(pages: &[Value], question: &str, mode: &str, current_page: u64) -> String {
    if mode == "page" {
        return pages
            .iter()
            .filter(|p| p.get("page").and_then(Value::as_u64) == Some(current_page))
            .map(|p| {
                format!(
                    "[p.{}]\n{}",
                    current_page,
                    p.get("text").and_then(Value::as_str).unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n");
    }
    let terms: Vec<String> = question
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() >= 2)
        .map(str::to_string)
        .collect();
    let mut scored: Vec<(usize, u64, String)> = pages
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let pnum = p.get("page").and_then(Value::as_u64).unwrap_or((i + 1) as u64);
            let txt = p.get("text").and_then(Value::as_str).unwrap_or("");
            let lower = txt.to_lowercase();
            let score = terms.iter().filter(|t| lower.contains(t.as_str())).count()
                + usize::from(pnum == current_page);
            (score, pnum, txt.to_string())
        })
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    scored
        .into_iter()
        .take(6)
        .map(|(_, pnum, txt)| format!("[p.{pnum}]\n{}", txt.chars().take(4000).collect::<String>()))
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn extract_page_citations(answer: &str, max_page: usize) -> Vec<Value> {
    let re = Regex::new(r"\[p\.(\d+)\]").unwrap();
    let mut seen = std::collections::BTreeSet::new();
    for cap in re.captures_iter(answer) {
        if let Ok(p) = cap[1].parse::<usize>() {
            if p >= 1 && (max_page == 0 || p <= max_page) {
                seen.insert(p);
            }
        }
    }
    seen.into_iter().map(|p| json!({ "page": p })).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visual_routes_distinguish_formula_table_and_figure() {
        for (kind, expected) in [("table", "行列"), ("formula", "图像为准"), ("figure", "子图")] {
            let actual = visual_kind("figure", &json!({"kind": kind})).to_string();
            assert_eq!(actual, kind);
            let prompt = visual_prompt(&actual);
            assert!(prompt.contains(expected) && prompt.contains("$$...$$") && prompt.contains(r"\begin{aligned}"));
        }
        assert_eq!(visual_kind("formula", &json!({"kind": "table"})), "formula");
        assert_eq!(leading_latex("$$x_{i}$$\n解释"), Some("x_{i}"));
        assert_eq!(leading_latex("从 $100 到 $200"), None);
        assert!(valid_visual_image("data:image/jpeg;base64,YQ==", 100));
        assert!(!valid_visual_image("data:image/svg+xml;base64,YQ==", 100));
        assert!(visual_capability_error("The model does not support image inputs"));
        assert!(!visual_capability_error("Network request timed out"));
        assert!(AGENT_PROMPT.contains("丢失上下标") && MATH_FORMAT.contains("勿用反引号"));
    }

    #[test]
    fn body_only_paper_truncates_references_after_15_percent() {
        let prefix = "Introduction ".repeat(40);
        let doc = format!("{prefix}\n\nReferences\n[1] Vaswani et al. 2017.\nAppendix A");
        let body = body_only_paper(&doc);
        assert!(body.contains("Introduction"));
        assert!(!body.contains("Vaswani"));
    }

    #[test]
    fn parallel_translation_split_validates_both_parts() {
        let ok = split_parallel_result("第一段译文 [[COREADER_PAGE_BREAK]] 第二段译文").unwrap();
        assert_eq!(ok, vec!["第一段译文", "第二段译文"]);
        assert!(split_parallel_result("只有一段").is_err());
    }

    #[test]
    fn phase2_task_manager_translate_and_summary_via_mock_server() {
        use std::io::{Read, Write};
        use std::net::{Ipv4Addr, SocketAddr, TcpListener};

        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten().take(2) {
                let mut s = stream;
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf);
                let body = r#"{"model":"mock-gpt-actual","choices":[{"message":{"content":"测试译文结果"}}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });

        let dir = std::env::temp_dir().join(format!("coreader-p2-{}", uuid::Uuid::new_v4()));
        let lib = Library::open_standalone(&dir).unwrap();
        let mc = ModelCenter::new(lib.clone());
        mc.save_model(&json!({
            "provider": "compatible",
            "endpoint": format!("http://127.0.0.1:{port}/v1"),
            "model": "mock-gpt",
            "key": "sk-mock",
            "translation": { "mode": "configured" }
        }))
        .unwrap();

        let mgr = TaskManager::new(lib.clone(), mc.clone(), LocalInference::default());
        let req_id = uuid::Uuid::new_v4().to_string();
        mgr.start("translate", json!({ "text": "Hello world" }), req_id.clone())
            .unwrap();
        let mut final_res = Value::Null;
        for _ in 0..80 {
            let st = mgr.poll(&req_id).unwrap();
            if st["done"].as_bool() == Some(true) {
                final_res = st;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(final_res["error"], Value::Null);
        assert_eq!(final_res["result"]["text"], "测试译文结果");
        assert_eq!(final_res["result"]["actualModel"], "mock-gpt-actual");

        // Verify nested ModelCenter saveModel({ question, translation, parallelTranslation }) contract
        mc.update_connection(
            "compatible",
            &json!({
                "endpoint": format!("http://127.0.0.1:{port}/v1"),
                "key": "sk-mock",
                "model": "mock-q-model"
            }),
        )
        .unwrap();
        let conn = mc.model_connection("compatible", false).unwrap();
        assert_eq!(conn["connected"], true);
        assert!(conn["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == "mock-q-model"));

        let saved_pub = mc
            .save_model(&json!({
                "question": {
                    "provider": "compatible",
                    "model": "mock-q-model",
                    "label": "mock-q-model",
                    "effort": "default"
                },
                "translation": { "mode": "configured" },
                "parallelTranslation": { "mode": "local", "model": "haidass-translate-143m" }
            }))
            .unwrap();
        assert_eq!(saved_pub["provider"], "compatible");
        assert_eq!(saved_pub["model"], "mock-q-model");
        assert_eq!(saved_pub["translation"]["mode"], "configured");
        assert_eq!(saved_pub["parallelTranslation"]["model"], "haidass-translate-143m");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bibliography_structured_window_fields_and_resolve_contract() {
        use std::io::{Read, Write};
        use std::net::{Ipv4Addr, SocketAddr, TcpListener};

        let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).unwrap();
        let port = listener.local_addr().unwrap().port();
        let replies = vec![
            // 1. /references/segment reply
            r#"{"model":"mock-bib","choices":[{"message":{"content":"{\"headingLine\":1,\"endLine\":null,\"incomplete\":false,\"entries\":[{\"startLine\":2,\"endLine\":3,\"number\":\"1\",\"title\":\"Attention Is All You Need\",\"firstAuthor\":\"Ashish Vaswani\",\"venue\":\"NeurIPS\",\"year\":\"2017\",\"printedAddress\":\"10.48550/arXiv.1706.03762\"}]}"}}]}"#,
            // 2. /references/fields reply
            r#"{"model":"mock-bib","choices":[{"message":{"content":"[{\"id\":\"line-2\",\"title\":\"Attention Is All You Need\",\"zh\":\"注意力就是你所需要的一切\",\"authors\":\"Ashish Vaswani\",\"venue\":\"NeurIPS\",\"year\":\"2017\"}]"}}]}"#,
        ];
        std::thread::spawn(move || {
            for (stream, body) in listener.incoming().flatten().zip(replies.into_iter()) {
                let mut s = stream;
                let mut buf = [0u8; 8192];
                let _ = s.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });

        let dir = std::env::temp_dir().join(format!("coreader-bib-{}", uuid::Uuid::new_v4()));
        let lib = Library::open_standalone(&dir).unwrap();
        let pdf = dir.join("p.pdf");
        std::fs::write(&pdf, b"%PDF-1.7\nbody\n%%EOF\n").unwrap();
        let pid = lib.import_file(pdf.to_str().unwrap(), None, true).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        let mc = ModelCenter::new(lib.clone());
        mc.save_model(&json!({
            "question": {
                "provider": "compatible",
                "endpoint": format!("http://127.0.0.1:{port}/v1"),
                "model": "mock-bib"
            },
            "translation": { "mode": "local", "model": "haidass-translate-143m" }
        }))
        .unwrap();
        let mgr = TaskManager::new(lib.clone(), mc, LocalInference::default());

        // 1. /references/segment with structured referenceWindow
        let req1 = uuid::Uuid::new_v4().to_string();
        mgr.start(
            "references/segment",
            json!({
                "paper": pid,
                "referenceWindow": {
                    "start": 0,
                    "end": 3,
                    "offset": 0,
                    "totalLines": 3,
                    "cursor": 0,
                    "windows": 1,
                    "headingLine": 1,
                    "lines": [
                        { "t": "References", "page": 10 },
                        { "t": "[1] Ashish Vaswani. Attention Is All You Need. NeurIPS 2017.", "page": 10 },
                        { "t": "doi: 10.48550/arXiv.1706.03762", "page": 10 }
                    ]
                }
            }),
            req1.clone(),
        )
        .unwrap();
        let seg = loop {
            let st = mgr.poll(&req1).unwrap();
            if st["done"].as_bool() == Some(true) {
                break st["result"].clone();
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(seg["ok"], true);
        assert_eq!(seg["entries"][0]["id"], "line-2");
        assert_eq!(seg["entries"][0]["status"], "provided");
        assert_eq!(seg["totalLines"], 3);
        assert_eq!(seg["nextCursor"], Value::Null);

        // 2. /references/fields preserves id + zh
        let req2 = uuid::Uuid::new_v4().to_string();
        mgr.start(
            "references/fields",
            json!({
                "paper": pid,
                "entries": [{ "id": "line-2", "raw": seg["entries"][0]["raw"] }]
            }),
            req2.clone(),
        )
        .unwrap();
        let fld = loop {
            let st = mgr.poll(&req2).unwrap();
            if st["done"].as_bool() == Some(true) {
                break st["result"].clone();
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(fld["ok"], true);
        assert_eq!(fld["fields"][0]["id"], "line-2");
        assert_eq!(fld["fields"][0]["zh"], "注意力就是你所需要的一切");

        // 3. Offline model ID normalization matches React's haidass-translate-143m
        assert_eq!(normalize_local_model_id("haidass-translate-143m"), Some("haidass-translate-143m"));
        assert_eq!(local_model_label("haidass-translate-143m"), Some("Haidass-Translate-143M"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
