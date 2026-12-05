use crate::crypto::random_hex;
use crate::http_client::{self, HttpRequest};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PAGE_BREAK: &str = "[[COREADER_PAGE_BREAK]]";
const PARALLEL_INSTRUCTION: &str = "将提供的两个英文片段当作同一个连续段落翻译为简体中文。结合前后文统一措辞，保留跨页处未结束的句子。按原片段的位置输出对应的两部分，只用 [[COREADER_PAGE_BREAK]] 分隔两部分。原样保留 [[CR_MATH_数字]] 公式标记，并留在所属片段内。只输出译文和分隔符。";
const HAIDASS_PARALLEL_INSTRUCTION: &str = "Translate the following text from English to Simplified Chinese. Read both parts as one continuous paragraph. Preserve [[COREADER_PAGE_BREAK]] exactly once in the corresponding position and copy any [[CR_MATH_0]]-style markers unchanged.";

pub struct OfflineModel {
    pub id: &'static str,
    pub name: &'static str,
    pub file: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
}

pub const OFFLINE_MODELS: &[OfflineModel] = &[
    OfflineModel { id: "haidass-translate-143m", name: "Haidass-Translate-143M",
        file: "haidass-translate-143m-q8_0.gguf", bytes: 188_214_496,
        sha256: "37b8c73c9323fb17687ba286968e92f88387e659f5162526b03bf34b5f3fe990" },
    OfflineModel { id: "hy-mt2-1.8b", name: "Hy-MT2-1.8B",
        file: "Hy-MT2-1.8B-Q4_K_M.gguf", bytes: 1_133_080_448,
        sha256: "dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699" },
];

pub fn resolve_haidass_dir() -> Option<PathBuf> {
    if let Some(env_dir) = std::env::var_os("COREADER_HAIDASS_DIR") {
        let p = PathBuf::from(env_dir);
        if p.is_dir() {
            return Some(p);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            for cand in [
                parent.join("runtime").join("haidass"),
                parent.join("resources").join("runtime").join("haidass"),
            ] {
                if cand.is_dir() {
                    return Some(cand);
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let dev = cwd.join("release").join("runtime").join("haidass");
        if dev.is_dir() {
            return Some(dev);
        }
    }
    None
}

pub fn resolve_layout_dir() -> Option<PathBuf> {
    if let Some(env_dir) = std::env::var_os("COREADER_LAYOUT_DIR") {
        let p = PathBuf::from(env_dir);
        if p.is_dir() {
            return Some(p);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            for cand in [
                parent.join("runtime").join("layout"),
                parent.join("resources").join("runtime").join("layout"),
            ] {
                if cand.is_dir() {
                    return Some(cand);
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let dev = cwd.join("release").join("runtime").join("layout");
        if dev.is_dir() {
            return Some(dev);
        }
    }
    None
}

fn free_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .map_err(|_| "无法分配本地推理端口。".to_string())?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|_| "无法读取本地推理端口。".to_string())
}

struct RunningEngine {
    child: Child,
    port: u16,
    api_key: String,
}

impl Drop for RunningEngine {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Clone, Default)]
pub struct LocalInference {
    engines: Arc<Mutex<HashMap<String, RunningEngine>>>,
    model_dir: Option<PathBuf>,
}

impl LocalInference {
    pub fn new(root: &Path) -> Self {
        Self { model_dir: Some(root.join("translation-models")), ..Self::default() }
    }

    pub fn model_dir(&self) -> Option<&Path> {
        self.model_dir.as_deref()
    }

    pub fn model_path(&self, id: &str) -> Option<PathBuf> {
        let model = OFFLINE_MODELS.iter().find(|model| model.id == id)?;
        if let Some(path) = self.model_dir().map(|dir| dir.join(model.file)) {
            if path.metadata().is_ok_and(|info| info.is_file() && info.len() == model.bytes) {
                return Some(path);
            }
        }
        resolve_haidass_dir().map(|dir| dir.join(model.file)).filter(|path| path.is_file())
    }
    pub fn shutdown(&self) {
        if let Ok(mut map) = self.engines.lock() {
            map.clear();
        }
    }

    fn ensure_engine(&self, model_id: &str, cancel: Option<&AtomicBool>) -> Result<(u16, String), String> {
        let mut map = self
            .engines
            .lock()
            .map_err(|_| "本地翻译引擎锁定失败。".to_string())?;
        if let Some(eng) = map.get_mut(model_id) {
            if eng.child.try_wait().ok().flatten().is_none() {
                return Ok((eng.port, eng.api_key.clone()));
            }
            map.remove(model_id);
        }
        // Only keep one GGUF engine loaded at a time to bound RAM usage
        map.clear();

        let dir = resolve_haidass_dir()
            .ok_or_else(|| "未找到内置离线翻译模型目录（runtime/haidass）。".to_string())?;
        let engine_bin = dir.join("engine").join(if cfg!(windows) {
            "llama-server.exe"
        } else {
            "llama-server"
        });
        let model_path = self.model_path(model_id)
            .ok_or("离线翻译模型尚未安装，请在设置中下载。")?;
        if !engine_bin.is_file() {
            return Err("离线翻译引擎缺失。".into());
        }

        let port = free_loopback_port()?;
        let api_key = random_hex(16)?;
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 8))
            .unwrap_or(4);

        let mut cmd = Command::new(&engine_bin);
        cmd.args([
            "-m",
            &model_path.to_string_lossy(),
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "--api-key",
            &api_key,
            "-t",
            &threads.to_string(),
            "-c",
            "4096",
            "--no-webui",
        ])
        .current_dir(dir.join("engine"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd
            .spawn()
            .map_err(|_| "无法启动内置离线翻译引擎。".to_string())?;

        // Poll /health until ready
        let health_url = format!("http://127.0.0.1:{port}/health");
        let deadline = Instant::now() + Duration::from_secs(45);
        loop {
            if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("已取消离线翻译。".into());
            }
            if child.try_wait().ok().flatten().is_some() {
                return Err("离线翻译引擎提前退出。".into());
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err("离线翻译引擎启动超时。".into());
            }
            let mut req = HttpRequest::get(&health_url);
            req.timeout = Duration::from_secs(2);
            if let Ok(resp) = http_client::send(&req) {
                if resp.status == 200 {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        }

        map.insert(
            model_id.to_string(),
            RunningEngine {
                child,
                port,
                api_key: api_key.clone(),
            },
        );
        Ok((port, api_key))
    }

    pub fn translate(
        &self,
        model_id: &str,
        text: &str,
        parallel: bool,
        cancel: Option<&AtomicBool>,
    ) -> Result<(String, &'static str), String> {
        let source = text.trim();
        if source.is_empty() || (!parallel && source.chars().count() > 6000) {
            return Err("请选中不超过 6000 字符的英文内容。".into());
        }
        let requested = crate::models::normalize_local_model_id(model_id)
            .ok_or_else(|| "不支持的离线翻译模型。".to_string())?;
        // If requested model GGUF is absent (e.g. lightweight package without 1.8B),
        // fall back cleanly to haidass-translate-143m and report the ACTUAL executing engine ID!
        let effective_model: &'static str = if requested == "hy-mt2-1.8b" {
            let has_hymt = self.model_path("hy-mt2-1.8b").is_some();
            let has_143m = self.model_path("haidass-translate-143m").is_some();
            if !has_hymt && has_143m {
                "haidass-translate-143m"
            } else {
                "hy-mt2-1.8b"
            }
        } else {
            requested
        };
        let use_hymt = effective_model == "hy-mt2-1.8b";
        let (port, api_key) = self.ensure_engine(effective_model, cancel)?;

        let safe = source.replace("<|", "＜|").replace("<think>", "＜think>").replace("</think>", "＜/think>");
        let (endpoint, body) = if use_hymt {
            let instruction = if parallel {
                PARALLEL_INSTRUCTION
            } else {
                "Translate the following text into Simplified Chinese. Output only the translation, with no additional explanation:"
            };
            let max_tokens = if parallel {
                1536
            } else {
                (source.chars().count()).clamp(128, 1024)
            };
            (
                format!("http://127.0.0.1:{port}/v1/chat/completions"),
                json!({
                    "model": "hy-mt2-1.8b",
                    "stream": false,
                    "max_tokens": max_tokens,
                    "temperature": if parallel { 0.0 } else { 0.7 },
                    "top_p": 0.6,
                    "top_k": 20,
                    "repeat_penalty": 1.05,
                    "messages": [{ "role": "user", "content": format!("{instruction}\n{safe}") }]
                }),
            )
        } else {
            let instruction = if parallel {
                HAIDASS_PARALLEL_INSTRUCTION
            } else {
                "Translate the following text from English to Simplified Chinese."
            };
            let prompt = format!(
                "<|im_start|>user\n{instruction}\n{safe}<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n\n"
            );
            (
                format!("http://127.0.0.1:{port}/completion"),
                json!({
                    "prompt": prompt,
                    "n_predict": if parallel { 768 } else { source.chars().count().clamp(64, 512) },
                    "temperature": 0.0,
                    "stop": ["<|im_end|>", "<|im_start|>"],
                    "cache_prompt": true,
                    "stream": false
                }),
            )
        };

        let bytes = serde_json::to_vec(&body).map_err(|_| "无法编码离线翻译请求。")?;
        let mut req = HttpRequest::post_json(&endpoint, &bytes);
        req.timeout = Duration::from_secs(120);
        req.cancel = cancel;
        req.headers
            .push(("Authorization".into(), format!("Bearer {api_key}")));
        let resp = http_client::send(&req)?;
        if resp.status != 200 {
            return Err(format!("离线翻译引擎返回 HTTP {}。", resp.status));
        }
        let parsed: Value =
            serde_json::from_slice(&resp.body).map_err(|_| "离线翻译响应无效。")?;
        let raw_output = if use_hymt {
            parsed
                .pointer("/choices/0/message/content")
                .and_then(Value::as_str)
                .unwrap_or("")
        } else {
            parsed.get("content").and_then(Value::as_str).unwrap_or("")
        };
        let cleaned = strip_think_prefix(raw_output).trim().to_string();
        if cleaned.is_empty() {
            return Err("离线翻译未返回有效结果。".into());
        }
        if parallel && !cleaned.contains(PAGE_BREAK) {
            return Err("离线模型未返回完整的合并译文。".into());
        }
        Ok((cleaned, effective_model))
    }

    pub fn detect_layout(&self, rgba_bytes: &[u8]) -> Result<Vec<Value>, String> {
        const INPUT_SIZE: usize = 800;
        const EXPECTED_BYTES: usize = INPUT_SIZE * INPUT_SIZE * 4;
        if rgba_bytes.len() != EXPECTED_BYTES {
            return Ok(Vec::new());
        }
        let Some(dir) = resolve_layout_dir() else {
            return Ok(Vec::new());
        };
        let model_path = dir.join("PP-DocLayoutV3-fp16.onnx");
        if !model_path.is_file() {
            return Ok(Vec::new());
        }
        let Some(dll_path) = resolve_onnxruntime_dll(&dir) else {
            return Ok(Vec::new());
        };
        match run_onnx_layout(&dll_path, &model_path, rgba_bytes) {
            Ok(regions) => Ok(regions),
            Err(_) => Ok(Vec::new()),
        }
    }
}

pub fn resolve_onnxruntime_dll(layout_dir: &PathBuf) -> Option<PathBuf> {
    let local = layout_dir.join("onnxruntime.dll");
    if local.is_file() {
        return Some(local);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            for cand in [
                parent.join("onnxruntime.dll"),
                parent.join("runtime").join("layout").join("onnxruntime.dll"),
            ] {
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let nm = cwd
            .join("node_modules")
            .join("onnxruntime-node")
            .join("bin")
            .join("napi-v6")
            .join("win32")
            .join("x64")
            .join("onnxruntime.dll");
        if nm.is_file() {
            return Some(nm);
        }
    }
    None
}

const LAYOUT_CLASSES: &[&str] = &[
    "abstract",
    "algorithm",
    "aside_text",
    "chart",
    "content",
    "display_formula",
    "doc_title",
    "figure_title",
    "footer",
    "footer_image",
    "footnote",
    "formula_number",
    "header",
    "header_image",
    "image",
    "inline_formula",
    "number",
    "paragraph_title",
    "reference",
    "reference_content",
    "seal",
    "table",
    "text",
    "vertical_text",
    "vision_footnote",
];

fn decode_layout_floats(data: &[f32]) -> Vec<Value> {
    let mut regions: Vec<(f32, Value)> = Vec::new();
    let clamp = |v: f32| (v / 800.0).clamp(0.0, 1.0);
    let mut offset = 0;
    while offset + 6 < data.len() {
        let slice = &data[offset..offset + 7];
        offset += 7;
        if !slice.iter().all(|v| v.is_finite()) {
            continue;
        }
        let idx = slice[0] as usize;
        let score = slice[1];
        if score < 0.5 || idx >= LAYOUT_CLASSES.len() {
            continue;
        }
        let label = LAYOUT_CLASSES[idx];
        let x1 = clamp(slice[2]);
        let y1 = clamp(slice[3]);
        let x2 = clamp(slice[4]);
        let y2 = clamp(slice[5]);
        let order = slice[6];
        let area = (x2 - x1) * (y2 - y1);
        if x2 <= x1 || y2 <= y1 || (label == "image" && area > 0.9) {
            continue;
        }
        regions.push((
            order,
            json!({
                "label": label,
                "score": score,
                "order": order,
                "bounds": [x1, y1, x2, y2],
            }),
        ));
    }
    regions.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    regions.into_iter().map(|(_, v)| v).collect()
}

#[cfg(windows)]
fn run_onnx_layout(
    dll_path: &std::path::Path,
    model_path: &std::path::Path,
    rgba_bytes: &[u8],
) -> Result<Vec<Value>, String> {
    use std::ffi::{c_char, c_int, c_void, CString};
    use std::ptr;

    #[repr(C)]
    struct OrtApiBase {
        get_api: unsafe extern "system" fn(u32) -> *const *const c_void,
        get_version_string: unsafe extern "system" fn() -> *const c_char,
    }

    type OrtStatusPtr = *mut c_void;
    type FnGetApiBase = unsafe extern "system" fn() -> *const OrtApiBase;
    type FnCreateEnv = unsafe extern "system" fn(c_int, *const c_char, *mut *mut c_void) -> OrtStatusPtr;
    type FnCreateSession = unsafe extern "system" fn(*mut c_void, *const u16, *mut c_void, *mut *mut c_void) -> OrtStatusPtr;
    type FnRun = unsafe extern "system" fn(
        *mut c_void,
        *const c_void,
        *const *const c_char,
        *const *const c_void,
        usize,
        *const *const c_char,
        usize,
        *mut *mut c_void,
    ) -> OrtStatusPtr;
    type FnCreateSessionOptions = unsafe extern "system" fn(*mut *mut c_void) -> OrtStatusPtr;
    type FnSetThreads = unsafe extern "system" fn(*mut c_void, c_int) -> OrtStatusPtr;
    type FnCreateTensorWithData = unsafe extern "system" fn(
        *const c_void,
        *mut c_void,
        usize,
        *const i64,
        usize,
        c_int,
        *mut *mut c_void,
    ) -> OrtStatusPtr;
    type FnGetTensorMutableData = unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> OrtStatusPtr;
    type FnGetTensorShapeElementCount = unsafe extern "system" fn(*const c_void, *mut usize) -> OrtStatusPtr;
    type FnGetTensorTypeAndShape = unsafe extern "system" fn(*const c_void, *mut *mut c_void) -> OrtStatusPtr;
    type FnCreateCpuMemoryInfo = unsafe extern "system" fn(c_int, c_int, *mut *mut c_void) -> OrtStatusPtr;
    type FnRelease = unsafe extern "system" fn(*mut c_void);

    unsafe {
        let canonical = std::fs::canonicalize(dll_path).unwrap_or_else(|_| dll_path.to_path_buf());
        let cleaned = canonical
            .to_string_lossy()
            .strip_prefix(r"\\?\")
            .map(PathBuf::from)
            .unwrap_or(canonical);
        // LOAD_WITH_ALTERED_SEARCH_PATH (0x00000008) makes Windows resolve sibling DirectML.dll / dxcompiler.dll
        // from the same directory as onnxruntime.dll.
        let lib = libloading::os::windows::Library::load_with_flags(&cleaned, 0x0000_0008)
            .or_else(|_| libloading::os::windows::Library::load_with_flags(&cleaned, 0x0000_1100))
            .or_else(|_| libloading::os::windows::Library::new(&cleaned))
            .map(libloading::Library::from)
            .map_err(|e| format!("加载 onnxruntime.dll 失败: {e}"))?;
        let get_base: libloading::Symbol<FnGetApiBase> = lib
            .get(b"OrtGetApiBase\0")
            .map_err(|_| "onnxruntime.dll 缺少 OrtGetApiBase")?;
        let base = get_base();
        if base.is_null() {
            return Err("OrtGetApiBase 返回空指针".into());
        }
        let api = ((*base).get_api)(17);
        if api.is_null() {
            return Err("无法获取 ONNX Runtime API v17".into());
        }
        let slot = |i: usize| *api.add(i);

        let create_env: FnCreateEnv = std::mem::transmute(slot(3));
        let create_session: FnCreateSession = std::mem::transmute(slot(7));
        let run: FnRun = std::mem::transmute(slot(9));
        let create_opts: FnCreateSessionOptions = std::mem::transmute(slot(10));
        let set_intra: FnSetThreads = std::mem::transmute(slot(24));
        let set_inter: FnSetThreads = std::mem::transmute(slot(25));
        let create_tensor: FnCreateTensorWithData = std::mem::transmute(slot(49));
        let get_tensor_data: FnGetTensorMutableData = std::mem::transmute(slot(51));
        let get_elem_count: FnGetTensorShapeElementCount = std::mem::transmute(slot(64));
        let get_type_shape: FnGetTensorTypeAndShape = std::mem::transmute(slot(65));
        let create_cpu_mem: FnCreateCpuMemoryInfo = std::mem::transmute(slot(69));
        let release_env: FnRelease = std::mem::transmute(slot(92));
        let release_status: FnRelease = std::mem::transmute(slot(93));
        let release_mem: FnRelease = std::mem::transmute(slot(94));
        let release_session: FnRelease = std::mem::transmute(slot(95));
        let release_value: FnRelease = std::mem::transmute(slot(96));
        let release_shape: FnRelease = std::mem::transmute(slot(99));
        let release_opts: FnRelease = std::mem::transmute(slot(100));

        let check = |st: OrtStatusPtr, msg: &str| -> Result<(), String> {
            if st.is_null() {
                Ok(())
            } else {
                release_status(st);
                Err(msg.to_string())
            }
        };

        let log_id = CString::new("coreader-layout").unwrap();
        let mut env: *mut c_void = ptr::null_mut();
        check(create_env(3, log_id.as_ptr(), &mut env), "CreateEnv 失败")?;

        let mut opts: *mut c_void = ptr::null_mut();
        let _ = check(create_opts(&mut opts), "CreateSessionOptions 失败");
        if !opts.is_null() {
            let _ = check(set_intra(opts, 2), "");
            let _ = check(set_inter(opts, 1), "");
        }

        let model_w: Vec<u16> = model_path
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut session: *mut c_void = ptr::null_mut();
        let sess_res = check(
            create_session(env, model_w.as_ptr(), opts, &mut session),
            "CreateSession 失败",
        );
        if sess_res.is_err() {
            if !opts.is_null() {
                release_opts(opts);
            }
            release_env(env);
            return Err(sess_res.unwrap_err());
        }

        let mut mem_info: *mut c_void = ptr::null_mut();
        check(create_cpu_mem(1, 0, &mut mem_info), "CreateCpuMemoryInfo 失败")?;

        let area = 800usize * 800usize;
        let mut rgb = vec![0.0f32; area * 3];
        for i in 0..area {
            rgb[i] = rgba_bytes[i * 4] as f32 / 255.0;
            rgb[area + i] = rgba_bytes[i * 4 + 1] as f32 / 255.0;
            rgb[2 * area + i] = rgba_bytes[i * 4 + 2] as f32 / 255.0;
        }
        let mut im_shape = [800.0f32, 800.0f32];
        let mut scale_factor = [1.0f32, 1.0f32];

        let img_dims = [1i64, 3, 800, 800];
        let pair_dims = [1i64, 2];
        let mut t_image: *mut c_void = ptr::null_mut();
        let mut t_shape: *mut c_void = ptr::null_mut();
        let mut t_scale: *mut c_void = ptr::null_mut();

        // ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT = 1
        let _ = check(
            create_tensor(
                mem_info,
                rgb.as_mut_ptr() as *mut c_void,
                rgb.len() * 4,
                img_dims.as_ptr(),
                img_dims.len(),
                1,
                &mut t_image,
            ),
            "image tensor",
        );
        let _ = check(
            create_tensor(
                mem_info,
                im_shape.as_mut_ptr() as *mut c_void,
                im_shape.len() * 4,
                pair_dims.as_ptr(),
                pair_dims.len(),
                1,
                &mut t_shape,
            ),
            "im_shape tensor",
        );
        let _ = check(
            create_tensor(
                mem_info,
                scale_factor.as_mut_ptr() as *mut c_void,
                scale_factor.len() * 4,
                pair_dims.as_ptr(),
                pair_dims.len(),
                1,
                &mut t_scale,
            ),
            "scale_factor tensor",
        );

        let n_img = CString::new("image").unwrap();
        let n_shape = CString::new("im_shape").unwrap();
        let n_scale = CString::new("scale_factor").unwrap();
        let n_det = CString::new("det").unwrap();
        let in_names = [n_img.as_ptr(), n_shape.as_ptr(), n_scale.as_ptr()];
        let in_vals = [
            t_image as *const c_void,
            t_shape as *const c_void,
            t_scale as *const c_void,
        ];
        let out_names = [n_det.as_ptr()];
        let mut out_val: *mut c_void = ptr::null_mut();

        let run_res = check(
            run(
                session,
                ptr::null(),
                in_names.as_ptr(),
                in_vals.as_ptr(),
                3,
                out_names.as_ptr(),
                1,
                &mut out_val,
            ),
            "ONNX Run 失败",
        );

        let mut regions = Vec::new();
        if run_res.is_ok() && !out_val.is_null() {
            let mut info: *mut c_void = ptr::null_mut();
            if get_type_shape(out_val, &mut info).is_null() && !info.is_null() {
                let mut elem_count: usize = 0;
                if get_elem_count(info, &mut elem_count).is_null() && elem_count >= 7 {
                    let mut raw_ptr: *mut c_void = ptr::null_mut();
                    if get_tensor_data(out_val, &mut raw_ptr).is_null() && !raw_ptr.is_null() {
                        let floats = std::slice::from_raw_parts(raw_ptr as *const f32, elem_count);
                        regions = decode_layout_floats(floats);
                    }
                }
                release_shape(info);
            }
            release_value(out_val);
        }

        if !t_image.is_null() {
            release_value(t_image);
        }
        if !t_shape.is_null() {
            release_value(t_shape);
        }
        if !t_scale.is_null() {
            release_value(t_scale);
        }
        release_mem(mem_info);
        release_session(session);
        if !opts.is_null() {
            release_opts(opts);
        }
        release_env(env);
        run_res?;
        Ok(regions)
    }
}

#[cfg(not(windows))]
fn run_onnx_layout(
    _dll_path: &std::path::Path,
    _model_path: &std::path::Path,
    _rgba_bytes: &[u8],
) -> Result<Vec<Value>, String> {
    Ok(Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn onnx_layout_inference_runs_against_bundled_model_when_present() {
        let model = std::path::PathBuf::from("..")
            .join("release")
            .join("runtime")
            .join("layout")
            .join("PP-DocLayoutV3-fp16.onnx");
        let dll = std::path::PathBuf::from("..")
            .join("node_modules")
            .join("onnxruntime-node")
            .join("bin")
            .join("napi-v6")
            .join("win32")
            .join("x64")
            .join("onnxruntime.dll");
        if model.is_file() && dll.is_file() {
            let white_page = vec![255u8; 800 * 800 * 4];
            let regions = run_onnx_layout(&dll, &model, &white_page).unwrap();
            // Successful real ONNX session creation + inference execution on 800x800 tensor!
            assert!(regions.len() < 1000);
        }
    }
}

fn strip_think_prefix(s: &str) -> &str {
    if let Some(rest) = s.strip_prefix("<think>") {
        if let Some(pos) = rest.find("</think>") {
            return &rest[pos + "</think>".len()..];
        }
    }
    s
}
