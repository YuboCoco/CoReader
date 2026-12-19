#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use base64::{engine::general_purpose::STANDARD, Engine};
use coreader_tauri_preview::{
    calendar_memos::{CalendarMemo, CalendarMemoRevision, NewCalendarMemo, UpdateCalendarMemo},
    library::{Library, Paper},
    local_inference::{display_directory, LocalInference, OfflineModelSource},
    marks::MarkInput,
    media::{list_album_images, list_ambient_audio, MediaServer},
    migration::migrate_electron_snapshot,
    models::{local_translation_models, ModelCenter, DEFAULT_LOCAL_TRANSLATION_MODEL},
    notes::{export_name, write_markdown, Note, NoteInput, Summary},
    parallel::{Edit, Edits, Translation},
    pdfium::{Bounds, Pdfium},
    reading_activity::{Activity, ActivityDetails, ReadingClock, ReadingTick},
    tasks::TaskManager,
    updates::{app_version, ProgressThrottle, UpdateManager},
};
use serde_json::{json, Value};
use std::{path::{Path, PathBuf}, sync::{Arc, Mutex}};
use tauri::{
    ipc::Response, AppHandle, DragDropEvent, Emitter, Manager, RunEvent, State, WebviewEvent,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;

struct Reader {
    library: Library,
    reading_clock: Mutex<ReadingClock>,
    transition_ready: Option<PathBuf>,
    verify_pdf_startup: bool,
    pdfium: Pdfium,
    pdfium_worker_experiment: bool,
    pdfium_advanced_settings: bool,
    media: MediaServer,
    models: ModelCenter,
    local: LocalInference,
    tasks: TaskManager,
    updates: UpdateManager,
    model_downloads: UpdateManager,
    downloading_model: Mutex<Option<String>>,
    model_download_base: String,
}

async fn background<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| "阅读任务中断".to_string())?
}

#[tauri::command]
async fn reader_offline_models(reader: State<'_, Arc<Reader>>) -> Result<Value, String> {
    let reader = reader.inner().clone();
    background(move || {
        let active = reader.downloading_model.lock().map_err(|_| "无法读取下载状态。")?;
        let dir = reader.local.model_dir();
        Ok(json!({ "active": *active, "dir": dir.as_deref().map(display_directory), "isDefault": reader.local.is_default_model_dir(),
            "models": coreader_tauri_preview::local_inference::OFFLINE_MODELS.iter().map(|model| {
                let source = reader.local.model_installation(model.id).map(|(_, source)| source);
                let label = match source {
                    Some(OfflineModelSource::Downloaded) => Some("downloaded"),
                    Some(OfflineModelSource::Bundled) => Some("bundled"),
                    None => None,
                };
                json!({"id": model.id, "name": model.name, "bytes": model.bytes, "installed": source.is_some(),
                    "source": label, "removable": source == Some(OfflineModelSource::Downloaded)})
            }).collect::<Vec<_>>() }))
    }).await
}

#[tauri::command]
async fn reader_offline_model_download(app: tauri::AppHandle, reader: State<'_, Arc<Reader>>, id: String) -> Result<(), String> {
    let model = coreader_tauri_preview::local_inference::OFFLINE_MODELS.iter()
        .find(|model| model.id == id).ok_or("不支持的离线翻译模型。")?;
    let reader = reader.inner().clone();
    background(move || {
        {
            let mut active = reader.downloading_model.lock().map_err(|_| "无法读取下载状态。")?;
            if active.is_some() { return Err("已有离线模型正在下载。".into()); }
            if reader.local.model_installation(model.id).is_some_and(|(_, source)| source == OfflineModelSource::Downloaded) {
                return Ok(());
            }
            *active = Some(id);
        }
        let result = (|| {
            let directory = reader.local.writable_model_dir(model)?;
            let url = format!("{}/{}", reader.model_download_base, model.file);
            let mut throttle = ProgressThrottle::new(std::time::Duration::from_millis(100));
            reader.model_downloads.download_and_verify_with_progress(&url, &directory, model.file, model.sha256,
                |received, _| {
                    if let Some(percent) = throttle.should_emit(received, model.bytes, std::time::Instant::now()) {
                        let _ = app.emit("coreader-offline-model-progress", json!({ "id": model.id, "percent": percent }));
                    }
                }).map(|_| ()).map_err(|error| error.replace("更新包", "模型").replace("更新", "模型"))
        })();
        if let Ok(mut active) = reader.downloading_model.lock() { *active = None; }
        let _ = app.emit("coreader-offline-model-progress", json!({ "id": model.id, "done": true }));
        result
    }).await
}

#[tauri::command]
fn reader_offline_model_cancel(reader: State<'_, Arc<Reader>>) -> bool {
    reader.model_downloads.cancel()
}

const OFFLINE_MODEL_DIR_SETTING: &str = "offline-model-dir";

fn change_offline_model_dir(reader: &Reader, path: &Path) -> Result<(), String> {
    let active = reader.downloading_model.try_lock().map_err(|_| "离线模型正在操作，请稍候。")?;
    if active.is_some() { return Err("请等待当前模型下载完成或取消下载。".into()); }
    reader.local.set_model_dir_and_migrate(path, |location| {
        let display_dir = display_directory(location);
        if reader.local.default_model_dir().is_some_and(|path| display_directory(path) == display_dir) {
            reader.library.remove_setting(OFFLINE_MODEL_DIR_SETTING)
        } else {
            reader.library.set_setting(OFFLINE_MODEL_DIR_SETTING, &json!(display_dir))
        }
    })
}

#[tauri::command]
async fn reader_offline_model_choose_dir(window: WebviewWindow, reader: State<'_, Arc<Reader>>) -> Result<bool, String> {
    let reader = reader.inner().clone();
    background(move || {
        let selection = window.dialog().file().set_parent(&window).set_title("选择模型保存目录").blocking_pick_folder();
        let Some(selection) = selection else { return Ok(false) };
        let path = selection.into_path().map_err(|_| "无法读取所选文件夹。")?;
        change_offline_model_dir(&reader, &path)?;
        Ok(true)
    }).await
}

#[tauri::command]
async fn reader_offline_model_reset_dir(reader: State<'_, Arc<Reader>>) -> Result<(), String> {
    let reader = reader.inner().clone();
    background(move || {
        let path = reader.local.default_model_dir().ok_or("默认模型目录不可用。")?;
        change_offline_model_dir(&reader, path)
    }).await
}

#[tauri::command]
async fn reader_offline_model_open_dir(reader: State<'_, Arc<Reader>>) -> Result<(), String> {
    let reader = reader.inner().clone();
    background(move || {
        let dir = reader.local.model_dir().ok_or("模型目录不可用。")?;
        std::fs::create_dir_all(&dir).map_err(|error| format!("无法创建模型目录：{error}"))?;
        let shell = if cfg!(windows) { "explorer.exe" } else if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        std::process::Command::new(shell).arg(&dir).spawn().map_err(|error| format!("无法打开模型目录：{error}"))?;
        Ok(())
    }).await
}

#[tauri::command]
async fn reader_offline_model_delete(reader: State<'_, Arc<Reader>>, id: String) -> Result<(), String> {
    let reader = reader.inner().clone();
    background(move || {
        let active = reader.downloading_model.try_lock().map_err(|_| "离线模型正在操作，请稍候。")?;
        if active.is_some() { return Err("请等待当前模型下载完成或取消下载。".into()); }
        reader.local.delete_model(&id)
    }).await
}

#[tauri::command]
async fn reader_calendar_memos(reader: State<'_, Arc<Reader>>, first: String, end: String) -> Result<Vec<CalendarMemo>, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.calendar_memos(&first, &end)).await
}

#[tauri::command]
async fn reader_calendar_memo_create(reader: State<'_, Arc<Reader>>, input: NewCalendarMemo) -> Result<CalendarMemo, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.create_calendar_memo(input)).await
}

#[tauri::command]
async fn reader_calendar_memo_update(reader: State<'_, Arc<Reader>>, input: UpdateCalendarMemo) -> Result<CalendarMemo, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.update_calendar_memo(input)).await
}

#[tauri::command]
async fn reader_calendar_memo_delete(reader: State<'_, Arc<Reader>>, input: CalendarMemoRevision) -> Result<(), String> {
    let reader = reader.inner().clone();
    background(move || reader.library.delete_calendar_memo(input)).await
}

#[tauri::command]
async fn reader_activity_tick(
    window: WebviewWindow, reader: State<'_, Arc<Reader>>, input: ReadingTick,
) -> Result<bool, String> {
    let reader = reader.inner().clone();
    let owner = window.label().to_owned();
    // The initiating webview tracks document focus. A native blur also closes
    // its clock, while the window state prevents a hidden/minimized start.
    let visible = window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false);
    background(move || reader.reading_clock.lock().map_err(|_| "阅读计时不可用。".to_owned())?
        .tick(&reader.library, &owner, visible, input)).await
}

#[tauri::command]
async fn reader_activity_days(
    reader: State<'_, Arc<Reader>>, first: String, last: String,
) -> Result<Activity, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.reading_activity(&first, &last)).await
}

#[tauri::command]
async fn reader_activity_details(
    reader: State<'_, Arc<Reader>>, first: String, last: String,
) -> Result<ActivityDetails, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.reading_activity_details(&first, &last)).await
}

#[tauri::command]
async fn reader_paper_library_page(reader: State<'_, Arc<Reader>>, offset: u32) -> Result<Response, String> {
    let reader = reader.inner().clone();
    background(move || {
        let page = reader.library.paper_library_page(offset)?;
        serde_json::to_vec(&page).map(Response::new).map_err(|_| "无法传输论文列表。".into())
    }).await
}

#[tauri::command]
async fn reader_library(reader: State<'_, Arc<Reader>>) -> Result<Vec<Paper>, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.list()).await
}

#[tauri::command]
async fn reader_window_ready(reader: State<'_, Arc<Reader>>, pdf_rendered: Option<bool>) -> Result<(), String> {
    let Some(path) = reader.transition_ready.clone() else { return Ok(()) };
    if reader.verify_pdf_startup && pdf_rendered != Some(true) { return Ok(()); }
    let library = reader.library.clone();
    let receipt = if reader.verify_pdf_startup { app_version() } else { "ready" };
    background(move || {
        library.paper_library()?;
        std::fs::write(path, receipt).map_err(|error| format!("无法确认升级后的论文库已启动：{error}"))
    }).await
}

#[tauri::command]
async fn reader_open(reader: State<'_, Arc<Reader>>, id: String) -> Result<Paper, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.open_paper(&id)).await
}

#[tauri::command]
async fn reader_position(
    reader: State<'_, Arc<Reader>>,
    id: String,
    page: u32,
    zoom: f64,
    page_count: u32,
) -> Result<(), String> {
    let reader = reader.inner().clone();
    background(move || reader.library.position(&id, page, zoom, page_count)).await
}

#[tauri::command]
async fn reader_note_list(
    reader: State<'_, Arc<Reader>>,
    paper: Option<String>,
) -> Result<Vec<Summary>, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.notes(paper.as_deref())).await
}

#[tauri::command]
async fn reader_marks_list(
    reader: State<'_, Arc<Reader>>,
    paper: String,
) -> Result<Vec<serde_json::Value>, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.marks(&paper)).await
}

#[tauri::command]
async fn reader_marks_add(
    reader: State<'_, Arc<Reader>>,
    paper: String,
    input: MarkInput,
) -> Result<Vec<serde_json::Value>, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.add_mark(&paper, input)).await
}

#[tauri::command]
async fn reader_marks_edit(
    reader: State<'_, Arc<Reader>>,
    paper: String,
    id: String,
    note: String,
) -> Result<Vec<serde_json::Value>, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.edit_mark(&paper, &id, &note)).await
}

#[tauri::command]
async fn reader_marks_remove(
    reader: State<'_, Arc<Reader>>,
    paper: String,
    id: String,
) -> Result<Vec<serde_json::Value>, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.remove_mark(&paper, &id)).await
}

#[tauri::command]
async fn reader_note_get(reader: State<'_, Arc<Reader>>, id: String) -> Result<Note, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.note(&id)).await
}

#[tauri::command]
async fn reader_note_create(
    reader: State<'_, Arc<Reader>>,
    paper: Option<String>,
) -> Result<Note, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.create_note(paper.as_deref())).await
}

#[tauri::command]
async fn reader_note_save(
    reader: State<'_, Arc<Reader>>,
    id: String,
    input: NoteInput,
) -> Result<Note, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.save_note(&id, input)).await
}

#[tauri::command]
async fn reader_note_global(
    reader: State<'_, Arc<Reader>>,
    id: String,
    enabled: bool,
) -> Result<Note, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.set_note_global(&id, enabled)).await
}

#[tauri::command]
async fn reader_note_delete(reader: State<'_, Arc<Reader>>, id: String) -> Result<(), String> {
    let reader = reader.inner().clone();
    background(move || reader.library.delete_note(&id)).await
}

#[tauri::command]
async fn reader_note_image_add(reader: State<'_, Arc<Reader>>, note: String, encoded: String) -> Result<String, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.add_note_image(&note, &encoded)).await
}

#[tauri::command]
async fn reader_note_image_data(reader: State<'_, Arc<Reader>>, note: String, id: String) -> Result<String, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.note_image_data(&note, &id)).await
}

#[tauri::command]
async fn reader_note_export(
    window: WebviewWindow,
    reader: State<'_, Arc<Reader>>,
    title: String,
    markdown: String,
    note: Option<String>,
) -> Result<bool, String> {
    let name = export_name(&title, &markdown)?;
    let reader = reader.inner().clone();
    background(move || {
        let directory = reader.library.markdown_directory()?;
        let selection = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("导出 Markdown")
            .set_directory(directory)
            .set_file_name(name)
            .add_filter("Markdown", &["md"])
            .blocking_save_file();
        let Some(selection) = selection else {
            return Ok(false);
        };
        let path = selection.into_path().map_err(|_| "无法打开所选文件。")?;
        if let Some(note) = note { reader.library.export_note_images(&note, &path)?; }
        write_markdown(&path, &markdown)?;
        Ok(true)
    })
    .await
}

#[tauri::command]
async fn reader_pdf_range(
    reader: State<'_, Arc<Reader>>,
    id: String,
    offset: u64,
    length: u64,
) -> Result<Response, String> {
    let reader = reader.inner().clone();
    background(move || {
        reader
            .library
            .read_range(&id, offset, length)
            .map(Response::new)
    })
    .await
}

#[tauri::command]
async fn reader_pdfium_open(
    reader: State<'_, Arc<Reader>>,
    id: String,
    workers: Option<usize>,
) -> Result<String, String> {
    let reader = reader.inner().clone();
    let workers = match workers.unwrap_or(1) {
        1 => 1,
        2 if reader.pdfium_advanced_settings => 2,
        _ => return Err("当前配置不支持该 PDFium 工作进程数量".into()),
    };
    background(move || reader.pdfium.open(reader.library.document_path(&id)?, workers)).await
}

#[tauri::command]
async fn reader_pdfium_render(
    reader: State<'_, Arc<Reader>>,
    token: String,
    request_id: u64,
    bounds: Bounds,
    slot: Option<usize>,
) -> Result<Response, String> {
    let reader = reader.inner().clone();
    background(move || {
        reader
            .pdfium
            .render(&token, request_id, bounds, slot.unwrap_or(0))
            .map(Response::new)
    })
    .await
}

#[tauri::command]
async fn reader_pdfium_cancel(
    reader: State<'_, Arc<Reader>>,
    token: String,
    request_id: u64,
) -> Result<(), String> {
    let reader = reader.inner().clone();
    background(move || {
        reader.pdfium.cancel(&token, request_id);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn reader_pdfium_close(reader: State<'_, Arc<Reader>>, token: String) -> Result<(), String> {
    let reader = reader.inner().clone();
    background(move || {
        reader.pdfium.close(&token);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn reader_parallel_page(
    reader: State<'_, Arc<Reader>>,
    paper: String,
    page: u32,
) -> Result<Vec<Translation>, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.translations(&paper, page)).await
}

#[tauri::command]
async fn reader_parallel_edits(
    reader: State<'_, Arc<Reader>>,
    paper: String,
) -> Result<Edits, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.parallel_edits(&paper)).await
}

#[tauri::command]
async fn reader_parallel_edit(
    reader: State<'_, Arc<Reader>>,
    paper: String,
    edit: Edit,
) -> Result<Edits, String> {
    let reader = reader.inner().clone();
    background(move || reader.library.edit_parallel(&paper, edit)).await
}

fn dispatch_phase1_rust(reader: &Reader, action: &str, data: &Value) -> Option<Result<Value, String>> {
    match action {
        "runtime-info" => Some(Ok(json!({
            "version": app_version(),
            "platform": if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" },
            "mediaOrigin": reader.media.origin(),
            "mediaAccess": reader.media.access_token,
            "backend": "rust",
            "pdfiumSupported": cfg!(windows),
            "pdfiumWorkerExperiment": reader.pdfium_worker_experiment,
            "pdfiumAdvancedSettings": reader.pdfium_advanced_settings,
        }))),
        "recent" => Some(reader.library.recent().map(Value::Array)),
        "library-list" => Some(reader.library.paper_library()),
        "library-import-files" => {
            let paths: Vec<String> = data
                .get("paths")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let category = data.get("category").and_then(Value::as_str);
            Some(Ok(reader.library.import_files(&paths, category)))
        }
        "library-import-folder" => {
            let folder = data.get("folder").and_then(Value::as_str).unwrap_or("");
            let category = data.get("category").and_then(Value::as_str);
            Some(Ok(reader.library.import_folder(folder, category)))
        }
        "library-category-save" => Some(
            reader
                .library
                .save_paper_category(data)
                .map(Value::String),
        ),
        "library-category-remove" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            Some(reader.library.remove_paper_category(id).map(|_| Value::Null))
        }
        "library-classify" => {
            let ids: Vec<String> = data
                .get("ids")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            let target = data.get("target").and_then(Value::as_str);
            Some(reader.library.classify_papers(&ids, target).map(|_| Value::Null))
        }
        "library-category-exclude" => {
            let ids: Vec<String> = data
                .get("ids")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            let category = data.get("category").and_then(Value::as_str).unwrap_or("");
            Some(
                reader
                    .library
                    .remove_papers_from_category(&ids, category)
                    .map(|_| Value::Null),
            )
        }
        "library-tag-create" => {
            let name = data.get("name").and_then(Value::as_str).unwrap_or("");
            Some(reader.library.create_paper_tag(name).map(Value::String))
        }
        "library-details" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            let details = data.get("details").unwrap_or(&Value::Null);
            Some(
                reader
                    .library
                    .update_paper_details(id, details)
                    .map(|_| Value::Null),
            )
        }
        "library-abstract-translation" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            let source = data.get("source").and_then(Value::as_str).unwrap_or("");
            let translated = data.get("translated").and_then(Value::as_str).unwrap_or("");
            Some(
                reader
                    .library
                    .save_paper_abstract_translation(id, source, translated),
            )
        }
        "library-index" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            let count = data.get("count").and_then(Value::as_u64).unwrap_or(0) as u32;
            let details = data.get("details").unwrap_or(&Value::Null);
            Some(reader.library.index_paper(id, count, details))
        }
        "library-page-count" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            let count = data.get("count").and_then(Value::as_u64).unwrap_or(0) as u32;
            Some(
                reader
                    .library
                    .save_paper_page_count(id, count)
                    .map(|_| Value::Null),
            )
        }
        "library-read-pages" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            let pages: Vec<u32> = match data.get("pages") {
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter_map(|v| v.as_u64().map(|n| n as u32))
                    .collect(),
                Some(Value::Number(n)) => n.as_u64().map(|v| vec![v as u32]).unwrap_or_default(),
                _ => Vec::new(),
            };
            Some(
                reader
                    .library
                    .mark_pages_read(id, &pages)
                    .map(|v| json!(v)),
            )
        }
        "library-records" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            Some(reader.library.records(id))
        }
        "reader-data-get" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            Some(reader.library.reader_snapshot(id))
        }
        "reader-data-save" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            let kind = data.get("kind").and_then(Value::as_str).unwrap_or("");
            let payload = data.get("data").unwrap_or(&Value::Null);
            Some(
                reader
                    .library
                    .save_reader_data(id, kind, payload)
                    .map(|_| Value::Null),
            )
        }
        "term-delete" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            let key = data.get("key").and_then(Value::as_str).unwrap_or("");
            Some(reader.library.delete_term(id, key).map(Value::Array))
        }
        "research-get" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            Some(reader.library.research(id))
        }
        "research-summary-draft" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            Some(reader.library.summary_draft(id))
        }
        "research-delete-figure" => {
            let paper = data.get("paper").and_then(Value::as_str).unwrap_or("");
            let figure = data.get("figure").and_then(Value::as_str).unwrap_or("");
            Some(reader.library.remove_figure(paper, figure))
        }
        "history" => {
            let paper = data.get("paper").and_then(Value::as_str).unwrap_or("");
            Some((|| {
                let mut res = reader.library.research(paper)?;
                let terms = reader.library.terms_list(paper)?;
                let agent = reader.library.agent_history(paper)?;
                if let Some(obj) = res.as_object_mut() {
                    obj.insert("terms".into(), Value::Array(terms));
                    obj.insert("agent".into(), Value::Array(agent));
                }
                Ok(res)
            })())
        }
        "save-translation" => {
            let paper = data.get("paper").and_then(Value::as_str).unwrap_or("");
            let page = data.get("page").and_then(Value::as_u64).unwrap_or(0) as u32;
            let entry = data.get("entry").unwrap_or(&Value::Null);
            Some(reader.library.save_parallel_block(paper, page, entry))
        }
        "merge-translation" => {
            let paper = data.get("paper").and_then(Value::as_str).unwrap_or("");
            let entry = data.get("entry").unwrap_or(&Value::Null);
            Some(reader.library.merge_parallel_with_text(paper, entry))
        }
        "legacy-layout" => Some(reader.library.legacy_layout()),
        "album-folder-list" => {
            let folder = data.get("folder").and_then(Value::as_str);
            Some(
                reader
                    .media
                    .resolve_media_folder("album", folder)
                    .map(|p| list_album_images(&p)),
            )
        }
        "ambient-tracks-list" => {
            let folder = data.get("folder").and_then(Value::as_str);
            let is_builtin = folder.is_none_or(|s| s.trim().is_empty());
            Some(
                reader
                    .media
                    .resolve_media_folder("ambient", folder)
                    .map(|p| list_ambient_audio(&p, is_builtin)),
            )
        }
        "bing-wallpaper-list" => {
            let market = data.get("market").and_then(Value::as_str);
            let force = data.get("force").and_then(Value::as_bool).unwrap_or(false);
            let mut result = reader.media.bing.list(market, force);
            let mkt = result
                .get("market")
                .and_then(Value::as_str)
                .unwrap_or("zh-CN")
                .to_string();
            let decorate = |item: &Value, item_mkt: &str| {
                let date = item.get("date").and_then(Value::as_str).unwrap_or("");
                let mut obj = serde_json::Map::new();
                obj.insert("date".into(), json!(date));
                obj.insert("title".into(), item.get("title").cloned().unwrap_or(json!("")));
                obj.insert("copyright".into(), item.get("copyright").cloned().unwrap_or(json!("")));
                obj.insert("market".into(), json!(item_mkt));
                if let Some(sp) = item.get("savedPath").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    obj.insert("savedPath".into(), json!(sp));
                }
                obj.insert(
                    "fullUrl".into(),
                    json!(reader.media.make_url(
                        "/bing-wallpaper-file",
                        &[("date", date), ("market", item_mkt), ("kind", "full")]
                    )),
                );
                obj.insert(
                    "thumbUrl".into(),
                    json!(reader.media.make_url(
                        "/bing-wallpaper-file",
                        &[("date", date), ("market", item_mkt), ("kind", "thumb")]
                    )),
                );
                Value::Object(obj)
            };
            if let Some(obj) = result.as_object_mut() {
                let items: Vec<Value> = obj
                    .get("items")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().map(|i| decorate(i, &mkt)).collect())
                    .unwrap_or_default();
                let favs: Vec<Value> = obj
                    .get("favorites")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .map(|i| {
                                let fm = i.get("market").and_then(Value::as_str).unwrap_or(&mkt);
                                decorate(i, fm)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                obj.insert("items".into(), Value::Array(items));
                obj.insert("favorites".into(), Value::Array(favs));
            }
            Some(Ok(result))
        }
        "bing-wallpaper-get-save-dir" => {
            let saved = reader
                .library
                .get_setting("bing-wallpaper-save-dir")
                .ok()
                .flatten()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            let default_dir = reader.library.root().join("bing-saved");
            let is_default = saved.is_empty();
            let path = display_directory(if is_default { &default_dir } else { Path::new(&saved) });
            Some(Ok(json!({ "path": path, "isDefault": is_default })))
        }
        "bing-wallpaper-set-save-dir" => {
            let folder = data.get("folder").and_then(Value::as_str).unwrap_or("");
            if folder.is_empty() {
                return Some(Ok(Value::Null));
            }
            Some(
                reader
                    .library
                    .set_setting("bing-wallpaper-save-dir", &json!(folder))
                    .map(|_| json!({ "path": display_directory(Path::new(folder)), "isDefault": false })),
            )
        }
        "bing-wallpaper-open-save-dir" => {
            let saved = reader
                .library
                .get_setting("bing-wallpaper-save-dir")
                .ok()
                .flatten()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            let dir = if saved.is_empty() {
                reader.library.root().join("bing-saved")
            } else {
                PathBuf::from(saved)
            };
            let _ = std::fs::create_dir_all(&dir);
            #[cfg(windows)]
            {
                let _ = std::process::Command::new("explorer.exe").arg(&dir).spawn();
            }
            #[cfg(target_os = "macos")]
            if let Err(error) = std::process::Command::new("open").arg(&dir).spawn() {
                return Some(Err(format!("无法打开壁纸目录：{error}")));
            }
            Some(Ok(json!(true)))
        }
        "bing-wallpaper-save-favorite" => {
            let market = data.get("market").and_then(Value::as_str);
            let date = data.get("date").and_then(Value::as_str).unwrap_or("");
            let saved = reader
                .library
                .get_setting("bing-wallpaper-save-dir")
                .ok()
                .flatten()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            let dir = if saved.is_empty() {
                reader.library.root().join("bing-saved")
            } else {
                PathBuf::from(saved)
            };
            Some(reader.media.bing.save_favorite(market, date, &dir))
        }
        "bing-wallpaper-remove-favorite" => {
            let market = data.get("market").and_then(Value::as_str);
            let date = data.get("date").and_then(Value::as_str).unwrap_or("");
            Some(reader.media.bing.remove_favorite(market, date).map(|b| json!(b)))
        }
        "open-link" => {
            let address = data.get("address").and_then(Value::as_str).unwrap_or("");
            Some(open_external_url(address).map(|_| json!(true)))
        }
        "config" => {
            let saved = reader
                .library
                .get_setting("tauri-preview-models")
                .ok()
                .flatten()
                .unwrap_or_else(|| json!({ "online": null, "selection": DEFAULT_LOCAL_TRANSLATION_MODEL, "parallel": "" }));
            let offline: Vec<Value> = local_translation_models()
                .iter()
                .map(|(id, label)| json!({ "id": id, "label": label }))
                .collect();
            let mut out = saved.as_object().cloned().unwrap_or_default();
            out.insert("offline".into(), Value::Array(offline));
            Some(Ok(Value::Object(out)))
        }
        "configure" => {
            let _ = reader.library.set_setting("tauri-preview-models", data);
            let offline: Vec<Value> = local_translation_models()
                .iter()
                .map(|(id, label)| json!({ "id": id, "label": label }))
                .collect();
            let mut out = data.as_object().cloned().unwrap_or_default();
            out.insert("offline".into(), Value::Array(offline));
            Some(Ok(Value::Object(out)))
        }
        "model-get" => Some(Ok(reader.models.public_config())),
        "model-save" => Some(reader.models.save_model(data)),
        "model-save-parallel" => Some(reader.models.save_parallel_model(data)),
        "model-test" => Some(reader.models.test_model(data)),
        "model-connections" => Some(Ok(reader.models.all_connections())),
        "model-connection" => {
            let provider = data.get("provider").and_then(Value::as_str).unwrap_or("");
            let refresh = data.get("refresh").and_then(Value::as_bool).unwrap_or(false);
            Some(reader.models.model_connection(provider, refresh))
        }
        "model-efforts" => {
            let provider = data.get("provider").and_then(Value::as_str).unwrap_or("");
            let model = data.get("model").and_then(Value::as_str).unwrap_or("");
            Some(reader.models.model_efforts(provider, model))
        }
        "model-connection-update" => {
            let provider = data.get("provider").and_then(Value::as_str).unwrap_or("");
            let input = data.get("input").unwrap_or(&Value::Null);
            Some(reader.models.update_connection(provider, input))
        }
        "model-usage" => {
            let provider = data.get("provider").and_then(Value::as_str).unwrap_or("");
            let refresh = data.get("refresh").and_then(Value::as_bool).unwrap_or(false);
            Some(reader.models.connection_usage(provider, refresh))
        }
        "kimi-code-login" => {
            let act = data.get("action").and_then(Value::as_str).unwrap_or("");
            Some(reader.models.kimi_code_login(act))
        }
        "chatgpt-status" => Some(Ok(reader.models.chatgpt_status())),
        "chatgpt-login" => Some(reader.models.chatgpt_login()),
        "chatgpt-select" => {
            let account = data.get("account").and_then(Value::as_str).unwrap_or("");
            Some(reader.models.chatgpt_select(account))
        }
        "chatgpt-cancel" => Some(Ok(reader.models.chatgpt_cancel())),
        "chatgpt-logout" => Some(reader.models.chatgpt_logout()),
        "start" => {
            let route = data.get("route").and_then(Value::as_str).unwrap_or("");
            let input = data.get("input").cloned().unwrap_or(Value::Null);
            let request = data
                .get("request")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            Some(reader.tasks.start(route, input, request))
        }
        "poll" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            Some(reader.tasks.poll(id))
        }
        "cancel" => {
            let id = data.get("id").and_then(Value::as_str).unwrap_or("");
            Some(reader.tasks.cancel(id))
        }
        "layout" => {
            let b64 = data.get("pixels").and_then(Value::as_str).unwrap_or("");
            let bytes = STANDARD.decode(b64).unwrap_or_default();
            Some(reader.local.detect_layout(&bytes).map(Value::Array))
        }
        "app-update-check" => {
            let manual = data.get("manual").and_then(Value::as_bool).unwrap_or(false);
            Some(reader.updates.check(app_version(), manual))
        }
        "app-update-download" => {
            let url = data.get("url").and_then(Value::as_str).unwrap_or("");
            let name = data
                .get("fileName")
                .and_then(Value::as_str)
                .unwrap_or("CoReader-Update.exe");
            let sha = data.get("sha256").and_then(Value::as_str);
            let dir = reader.library.root().join("updates");
            Some(
                reader
                    .updates
                    .download_and_verify(url, &dir, name, sha)
                    .map(|p| json!({ "path": p.to_string_lossy() })),
            )
        }
        "app-update-cancel" => Some(Ok(json!(reader.updates.cancel()))),
        "migrate-electron-data" => {
            let src = data.get("sourceDir").and_then(Value::as_str).unwrap_or("");
            Some(migrate_electron_snapshot(
                std::path::Path::new(src),
                reader.library.root(),
            ))
        }
        _ => None,
    }
}

fn open_external_url(address: &str) -> Result<(), String> {
    let parsed = url::Url::parse(address).map_err(|_| "无效的外部链接。")?;
    if (parsed.scheme() != "http" && parsed.scheme() != "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("无效的外部链接。".into());
    }
    #[cfg(windows)]
    {
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::UI::Shell::ShellExecuteW;

        let address: Vec<u16> = parsed.as_str().encode_utf16().chain([0]).collect();
        let result = unsafe {
            ShellExecuteW(null_mut(), null(), address.as_ptr(), null(), null(), 1)
        } as isize;
        if result <= 32 {
            return Err(format!("无法打开系统浏览器（Windows 错误 {result}）。"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("open")
            .arg(parsed.as_str())
            .status()
            .map_err(|_| "无法打开系统浏览器。")?;
        if !status.success() {
            return Err("无法打开系统浏览器。".into());
        }
    }
    Ok(())
}

#[tauri::command]
async fn reader_install_update(
    app: AppHandle,
    reader: State<'_, Arc<Reader>>,
    input: serde_json::Value,
) -> Result<serde_json::Value, String> {
    if portable_directory().is_some() {
        return Err("请从发布页下载新版便携 ZIP，解压后保留原来的 data 目录。".into());
    }
    if !cfg!(windows) {
        return Err("请从发布页下载适用于本系统的更新包。".into());
    }
    let reader_arc = reader.inner().clone();
    let app_handle = app.clone();
    background(move || {
        let url = input
            .get("downloadUrl")
            .or_else(|| input.get("url"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let file_name = input
            .get("assetName")
            .or_else(|| input.get("fileName"))
            .and_then(Value::as_str)
            .unwrap_or("CoReader-Rust-Update.exe");
        let sha256 = input
            .get("sha256")
            .and_then(Value::as_str)
            .unwrap_or("");
        let updates_dir = reader_arc.library.root().join("updates");
        let mut throttle = ProgressThrottle::new(std::time::Duration::from_millis(100));
        let download = reader_arc.updates.download_and_verify_with_progress(
            url,
            &updates_dir,
            file_name,
            sha256,
            |received, total| {
                if let Some(percent) = throttle.should_emit(received, total, std::time::Instant::now()) {
                    let _ = app_handle.emit(
                        "coreader-update-progress",
                        json!({
                            "stage": "downloading",
                            "received": received,
                            "total": total,
                            "percent": percent,
                        }),
                    );
                }
            },
        );
        let installer_path = match download {
            Ok(p) => p,
            Err(e) if e == "CANCELED" => {
                return Ok(json!({ "started": false, "reason": "canceled" }));
            }
            Err(e) => return Err(e),
        };

        let _ = app_handle.emit(
            "coreader-update-progress",
            json!({ "stage": "installing", "percent": 100 }),
        );

        let install_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(std::path::Path::to_path_buf))
            .ok_or("无法定位当前安装目录。")?;
        reader_arc
            .updates
            .launch_installer(&installer_path, &install_dir)?;

        // Exit gracefully shortly after returning `{ started: true }` so the installer can replace files
        if std::env::var("COREADER_UPDATE_NO_EXIT").as_deref() != Ok("1") {
            let exit_handle = app_handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(350));
                exit_handle.exit(0);
            });
        }
        Ok(json!({
            "started": true,
            "path": installer_path.to_string_lossy(),
        }))
    })
    .await
}

#[tauri::command]
async fn reader_card_service(
    reader: State<'_, Arc<Reader>>,
    input: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let action = input
        .get("action")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    if action == "media-folder-authorize" {
        return Err("请通过系统文件夹选择器授权目录。".into());
    }
    let reader_arc = reader.inner().clone();
    background(move || {
        let action = input
            .get("action")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        let data = input.get("data").unwrap_or(&Value::Null);
        if let Some(res) = dispatch_phase1_rust(&reader_arc, action, data) {
            return res;
        }
        Err(format!("未知的后端操作：{action}"))
    })
    .await
}

#[tauri::command]
async fn reader_pick_media_folder(
    window: WebviewWindow,
    reader: State<'_, Arc<Reader>>,
    kind: String,
) -> Result<serde_json::Value, String> {
    let title = match kind.as_str() {
        "album" => "选择相册文件夹",
        "ambient" => "选择白噪音文件夹",
        _ => return Err("无效的媒体目录。".into()),
    };
    let reader_arc = reader.inner().clone();
    background(move || {
        let selection = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(title)
            .blocking_pick_folder();
        let Some(selection) = selection else {
            return Ok(serde_json::Value::Null);
        };
        let path = selection.into_path().map_err(|_| "无法读取所选文件夹。")?;
        reader_arc
            .media
            .authorize_folder(&kind, &path.to_string_lossy())
    })
    .await
}

#[tauri::command]
async fn reader_pick_folder(window: WebviewWindow) -> Result<Option<String>, String> {
    background(move || {
        let selection = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("选择论文文件夹")
            .blocking_pick_folder();
        let Some(selection) = selection else {
            return Ok(None);
        };
        let path = selection.into_path().map_err(|_| "无法读取所选文件夹。")?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn reader_pick_pdf(window: WebviewWindow) -> Result<Option<String>, String> {
    background(move || {
        let selection = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("选择 PDF 论文")
            .add_filter("PDF", &["pdf"])
            .blocking_pick_file();
        let Some(selection) = selection else {
            return Ok(None);
        };
        let path = selection.into_path().map_err(|_| "无法读取所选文件。")?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
fn reader_fullscreen_state(window: WebviewWindow) -> Result<bool, String> {
    window
        .is_fullscreen()
        .map_err(|_| "无法读取全屏状态。".to_string())
}

#[tauri::command]
fn reader_set_fullscreen(window: WebviewWindow, active: Option<bool>) -> Result<bool, String> {
    let current = window
        .is_fullscreen()
        .map_err(|_| "无法读取全屏状态。".to_string())?;
    let next = active.unwrap_or(!current);
    window
        .set_fullscreen(next)
        .map_err(|_| "无法切换全屏状态。".to_string())?;
    Ok(next)
}

fn portable_directory() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    let executable = std::env::current_exe().ok()?;
    let folder = executable.parent()?;
    folder.join("portable-mode").is_file().then(|| folder.to_path_buf())
}

fn resolve_data_dir() -> (PathBuf, bool) {
    if let Some(dir) = std::env::var_os("COREADER_TAURI_PREVIEW_DIR") {
        return (PathBuf::from(dir), true);
    }
    if let Some(dir) = std::env::var_os("COREADER_DATA_DIR") {
        return (PathBuf::from(dir), false);
    }
    if let Some(dir) = portable_directory() {
        return (dir.join("data"), false);
    }
    #[cfg(target_os = "macos")]
    if let Some(dir) = std::env::var_os("HOME") {
        return (PathBuf::from(dir).join("Library/Application Support/CoReader Rust"), false);
    }
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    (base.join("CoReader Rust Test"), false)
}

fn main() {
    let (root, is_preview) = resolve_data_dir();
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() == Some(std::ffi::OsStr::new("--migrate-electron")) {
        let result = args.next().ok_or_else(|| "缺少旧论文库目录。".to_string()).and_then(|value| {
            let source = PathBuf::from(value);
            if source.canonicalize().ok().zip(root.canonicalize().ok()).is_some_and(|(source, root)| source == root) {
                return Err("源库与目标库必须分开。".into());
            }
            migrate_electron_snapshot(&source, &root)
        });
        match result {
            Ok(manifest) => println!("{manifest}"),
            Err(error) => { eprintln!("{error}"); std::process::exit(1); }
        }
        return;
    }
    let library = if is_preview {
        Library::open(&root)
    } else {
        Library::open_standalone(&root)
    }
    .unwrap_or_else(|error| panic!("{error}"));
    let media = MediaServer::start(library.clone()).unwrap_or_else(|error| panic!("{error}"));
    let models = ModelCenter::new(library.clone());
    let model_dir = library.get_setting(OFFLINE_MODEL_DIR_SETTING).ok().flatten()
        .and_then(|value| value.as_str().map(PathBuf::from));
    let local = LocalInference::with_model_dir(library.root(), model_dir);
    let tasks = TaskManager::new(library.clone(), models.clone(), local.clone());
    let updates = UpdateManager::default();
    let webview_data = library.root().join("webview");
    let pdfium_worker_experiment = is_preview
        && std::env::var("COREADER_PDFIUM_WORKER_EXPERIMENT").is_ok_and(|value| value == "1");
    let transition_ready = std::env::var_os("COREADER_TRANSITION_READY").map(PathBuf::from);
    let verify_pdf_startup = (is_preview || (portable_directory().is_some() && root.join(".coreader-tauri-preview").is_file()))
        && transition_ready.is_some()
        && std::env::var("COREADER_VERIFY_PDF").as_deref() == Ok("1");
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::new(Reader {
            library,
            reading_clock: Mutex::new(ReadingClock::default()),
            transition_ready,
            verify_pdf_startup,
            pdfium: Pdfium::default(),
            pdfium_worker_experiment,
            pdfium_advanced_settings: cfg!(windows) || pdfium_worker_experiment,
            media,
            models,
            local,
            tasks,
            updates,
            model_downloads: UpdateManager::default(),
            downloading_model: Mutex::new(None),
            model_download_base: if is_preview {
                std::env::var("COREADER_TEST_MODEL_DOWNLOAD_BASE").ok().filter(|address| {
                    url::Url::parse(address).is_ok_and(|url| url.scheme() == "http"
                        && url.host_str() == Some("127.0.0.1") && url.username().is_empty()
                        && url.password().is_none() && url.query().is_none() && url.fragment().is_none())
                })
            } else { None }.unwrap_or_else(|| "https://github.com/YuboCoco/CoReader/releases/download/offline-models-v1".into()).trim_end_matches('/').to_owned(),
        }))
        .setup(move |app| {
            let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("CoReader")
                .inner_size(1280.0, 900.0)
                .min_inner_size(640.0, 560.0)
                .data_directory(webview_data)
                .on_navigation(|url| {
                    matches!(
                        (url.scheme(), url.host_str(), url.port()),
                        ("tauri", Some("localhost"), None)
                            | ("http", Some("tauri.localhost"), None)
                    )
                });
            if verify_pdf_startup {
                builder = builder.initialization_script(include_str!("../../scripts/verify-packaged-pdf.js"));
            }
            let window = builder.build()?;
            let target = window.clone();
            let reader = app.state::<Arc<Reader>>().inner().clone();
            let owner = window.label().to_owned();
            window.on_window_event(move |event| {
                if !matches!(event, WindowEvent::Focused(false) | WindowEvent::Destroyed) {
                    return;
                }
                let reader = reader.clone();
                let owner = owner.clone();
                let boundary = std::time::Instant::now();
                let wall = coreader_tauri_preview::library_ext::now_ms();
                tauri::async_runtime::spawn_blocking(move || {
                    if let Ok(mut clock) = reader.reading_clock.lock() {
                        let _ = clock.suspend(&reader.library, &owner, boundary, wall);
                    }
                });
            });
            window.on_webview_event(move |event| {
                if let WebviewEvent::DragDrop(DragDropEvent::Drop { paths, position }) = event {
                    let scale = target.scale_factor().unwrap_or(1.0);
                    let point = position.to_logical::<f64>(scale);
                    let detail = serde_json::json!({ "paths": paths, "x": point.x, "y": point.y });
                    let _ = target.eval(format!(
                        "window.dispatchEvent(new CustomEvent('coreader-native-drop', {{ detail: {detail} }}));"
                    ));
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            reader_library,
            reader_calendar_memos,
            reader_calendar_memo_create,
            reader_calendar_memo_update,
            reader_calendar_memo_delete,
            reader_activity_tick,
            reader_activity_days,
            reader_activity_details,
            reader_paper_library_page,
            reader_window_ready,
            reader_open,
            reader_position,
            reader_install_update,
            reader_card_service,
            reader_pick_folder,
            reader_pick_media_folder,
            reader_pick_pdf,
            reader_fullscreen_state,
            reader_set_fullscreen,
            reader_marks_list,
            reader_marks_add,
            reader_marks_edit,
            reader_marks_remove,
            reader_parallel_page,
            reader_parallel_edits,
            reader_parallel_edit,
            reader_note_list,
            reader_note_get,
            reader_note_create,
            reader_note_save,
            reader_note_global,
            reader_note_delete,
            reader_note_export,
            reader_note_image_add,
            reader_note_image_data,
            reader_offline_models,
            reader_offline_model_download,
            reader_offline_model_cancel,
            reader_offline_model_choose_dir,
            reader_offline_model_reset_dir,
            reader_offline_model_open_dir,
            reader_offline_model_delete,
            reader_pdf_range,
            reader_pdfium_open,
            reader_pdfium_render,
            reader_pdfium_cancel,
            reader_pdfium_close
        ])
        .build(tauri::generate_context!())
        .expect("could not open the CoReader Rust preview")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                let state = app.state::<Arc<Reader>>();
                state.tasks.shutdown();
                state.pdfium.shutdown();
            }
        });
}
