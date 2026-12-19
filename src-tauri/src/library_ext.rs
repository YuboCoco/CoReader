use crate::crypto::hex_encode;
use crate::library::Library;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use uuid::Uuid;
use walkdir::WalkDir;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn format_utc_iso_ms(ms: u64) -> String {
    // Gregorian civil-from-days, with March as the first month of each year.
    let days = (ms / 86_400_000) as i64 + 719_468;
    let era = days / 146_097;
    let day_of_era = days % 146_097;
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let march_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * march_month + 2) / 5 + 1;
    let month = march_month + if march_month < 10 { 3 } else { -9 };
    let year = era * 400 + year_of_era + i64::from(month <= 2);
    let year = if year <= 9_999 { format!("{year:04}") } else { format!("+{year:06}") };
    let (hours, minutes, seconds) = (ms / 3_600_000 % 24, ms / 60_000 % 60, ms / 1000 % 60);
    let millis = ms % 1000;
    format!("{year}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{millis:03}Z")
}

fn trim_chars(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

fn normalize_tags(value: Option<&Value>) -> Vec<String> {
    let Some(arr) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        if let Some(s) = item.as_str() {
            let t = trim_chars(s, 48).to_lowercase();
            if !t.is_empty() && seen.insert(t.clone()) {
                out.push(t);
                if out.len() >= 64 {
                    break;
                }
            }
        }
    }
    out
}

fn rename_with_retry(src: &Path, dst: &Path) -> Result<(), String> {
    let mut last_err = None;
    for attempt in 0..5 {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(err) => {
                if dst.exists() {
                    let _ = fs::remove_file(dst);
                }
                last_err = Some(err);
                if attempt < 4 {
                    std::thread::sleep(Duration::from_millis(40 * (attempt + 1)));
                }
            }
        }
    }
    Err(format!(
        "无法保存论文文件：{}",
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

const PAPER_FIELDS: &[(&str, usize)] = &[
    ("title", 400),
    ("authors", 600),
    ("year", 12),
    ("venue", 240),
    ("doi", 240),
    ("arxiv", 80),
    ("abstract", 10000),
];

impl Library {
    pub(crate) fn ensure_schema(&self) -> Result<(), String> {
        let db = self.connection()?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, page INTEGER NOT NULL DEFAULT 1, zoom REAL NOT NULL DEFAULT 1.15, touched INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS marks (id TEXT PRIMARY KEY, paper TEXT NOT NULL REFERENCES documents(id), page INTEGER NOT NULL, kind TEXT NOT NULL, quote TEXT NOT NULL, note TEXT NOT NULL, rects TEXT NOT NULL, created INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS marks_paper ON marks(paper, page);
            CREATE TABLE IF NOT EXISTS terms (paper TEXT NOT NULL REFERENCES documents(id), key TEXT NOT NULL, term TEXT NOT NULL, context TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', request TEXT NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY(paper, key));
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS research (paper TEXT NOT NULL REFERENCES documents(id), kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, touched INTEGER NOT NULL, PRIMARY KEY(paper,kind,id));
            CREATE TABLE IF NOT EXISTS reader_data (paper TEXT NOT NULL REFERENCES documents(id), kind TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(paper,kind));
            CREATE TABLE IF NOT EXISTS agent_turns (paper TEXT NOT NULL REFERENCES documents(id), id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(paper,id));
            CREATE TABLE IF NOT EXISTS parallel_translations (paper TEXT NOT NULL REFERENCES documents(id), page INTEGER NOT NULL, paragraph INTEGER NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL, model TEXT NOT NULL, translated INTEGER NOT NULL, PRIMARY KEY(paper,page,paragraph));
            CREATE TABLE IF NOT EXISTS parallel_hidden (paper TEXT NOT NULL REFERENCES documents(id), page INTEGER NOT NULL, paragraph INTEGER NOT NULL, source TEXT NOT NULL, PRIMARY KEY(paper, page, paragraph, source));
            CREATE TABLE IF NOT EXISTS parallel_merges (paper TEXT NOT NULL REFERENCES documents(id), page INTEGER NOT NULL, paragraph INTEGER NOT NULL, source TEXT NOT NULL, batch TEXT NOT NULL, text TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY(paper, page, paragraph, source));
            CREATE INDEX IF NOT EXISTS parallel_merges_batch ON parallel_merges(paper, batch);
            CREATE TABLE IF NOT EXISTS paper_categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, parent TEXT REFERENCES paper_categories(id) ON DELETE CASCADE, tags TEXT NOT NULL DEFAULT '[]');
            CREATE TABLE IF NOT EXISTS paper_catalog (paper TEXT PRIMARY KEY REFERENCES documents(id), category TEXT REFERENCES paper_categories(id) ON DELETE SET NULL, metadata TEXT NOT NULL DEFAULT '{}');
            CREATE TABLE IF NOT EXISTS calendar_memos (
                id TEXT PRIMARY KEY, local_day TEXT NOT NULL, body TEXT NOT NULL,
                done INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
                revision INTEGER NOT NULL DEFAULT 1, CHECK (done IN (0,1) AND revision > 0));
            CREATE INDEX IF NOT EXISTS calendar_memos_day ON calendar_memos(local_day,done,created_ms,id);
            CREATE TABLE IF NOT EXISTS reading_activity (
                event TEXT PRIMARY KEY, paper TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                local_date TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, millis INTEGER NOT NULL,
                CHECK (end_ms > start_ms AND millis > 0 AND millis <= end_ms - start_ms));
            CREATE INDEX IF NOT EXISTS reading_activity_date ON reading_activity(local_date, paper);
            CREATE INDEX IF NOT EXISTS reading_activity_paper ON reading_activity(paper);
            CREATE INDEX IF NOT EXISTS reading_activity_end ON reading_activity(end_ms);
            CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, paper TEXT REFERENCES documents(id), paper_title TEXT NOT NULL, page INTEGER, in_global INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, preview TEXT NOT NULL, format_version INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL, CHECK (in_global IN (0, 1) AND (paper IS NOT NULL OR in_global = 1)));",
        )
        .map_err(|e| format!("无法初始化数据库结构：{e}"))?;

        let _ = db.execute_batch(
            "CREATE INDEX IF NOT EXISTS notes_paper_updated ON notes(paper, updated DESC, id DESC);
             CREATE INDEX IF NOT EXISTS notes_global_updated ON notes(updated DESC, id DESC) WHERE in_global = 1;
             CREATE TABLE IF NOT EXISTS note_images (note TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
               id TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(note, id));",
        );

        let _ = db.execute(
            "UPDATE terms SET status = 'error', error = '上次解释中断，可重新尝试。' WHERE status = 'pending'",
            [],
        );

        let mut cols = HashSet::new();
        {
            let mut stmt = db
                .prepare("PRAGMA table_info(documents)")
                .map_err(|_| "无法读取文档表结构")?;
            let names = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|_| "无法读取文档表列")?;
            for name in names.flatten() {
                cols.insert(name);
            }
        }
        if !cols.contains("opened") {
            let _ = db.execute_batch(
                "BEGIN; ALTER TABLE documents ADD COLUMN opened INTEGER; UPDATE documents SET opened=touched; COMMIT;",
            );
        }
        if !cols.contains("page_count") {
            let _ = db.execute_batch(
                "BEGIN; ALTER TABLE documents ADD COLUMN page_count INTEGER; ALTER TABLE documents ADD COLUMN furthest_page INTEGER NOT NULL DEFAULT 0; UPDATE documents SET furthest_page=page WHERE opened IS NOT NULL; COMMIT;",
            );
        }
        if !cols.contains("read_pages") {
            let _ = db.execute_batch(
                "ALTER TABLE documents ADD COLUMN read_pages TEXT NOT NULL DEFAULT '[]';",
            );
        }

        let has_tags: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='paper_tags')",
                [],
                |row| row.get(0),
            )
            .unwrap_or(false);
        if !has_tags {
            let _ = db.execute_batch(
                "BEGIN;
                CREATE TABLE paper_tags (name TEXT PRIMARY KEY);
                INSERT OR IGNORE INTO paper_tags SELECT value FROM paper_catalog, json_each(metadata, '$.tags') WHERE type='text';
                INSERT OR IGNORE INTO paper_tags SELECT value FROM paper_categories, json_each(tags) WHERE type='text';
                COMMIT;",
            );
        }
        Ok(())
    }

    pub fn recent(&self) -> Result<Vec<Value>, String> {
        let db = self.connection()?;
        let mut stmt = db
            .prepare("SELECT id, name, size, page, zoom FROM documents WHERE opened IS NOT NULL ORDER BY opened DESC")
            .map_err(|_| "无法读取最近阅读记录。")?;
        let rows = stmt
            .query_map([], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "name": row.get::<_, String>(1)?,
                    "size": row.get::<_, i64>(2)?,
                    "page": row.get::<_, i64>(3)?,
                    "zoom": row.get::<_, f64>(4)?,
                }))
            })
            .map_err(|_| "无法读取最近阅读记录。")?;
        rows.collect::<Result<_, _>>()
            .map_err(|_| "最近阅读记录无效。".into())
    }

    pub fn paper_library(&self) -> Result<Value, String> {
        self.paper_library_slice(-1, 0)
    }

    pub fn paper_library_page(&self, offset: u32) -> Result<Value, String> {
        self.paper_library_slice(128, i64::from(offset))
    }

    fn paper_library_slice(&self, limit: i64, offset: i64) -> Result<Value, String> {
        let db = self.connection()?;
        let mut cat_stmt = db
            .prepare("SELECT id, name, parent FROM paper_categories WHERE tags = '[]' ORDER BY name COLLATE NOCASE, id")
            .map_err(|_| "无法读取论文分类。")?;
        let categories: Vec<Value> = cat_stmt
            .query_map([], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "name": row.get::<_, String>(1)?,
                    "parent": row.get::<_, Option<String>>(2)?,
                }))
            })
            .map_err(|_| "无法读取论文分类。")?
            .collect::<Result<_, _>>()
            .map_err(|_| "论文分类数据无效。")?;

        let mut paper_stmt = db
            .prepare(
                "SELECT d.id, d.name, d.page, d.page_count, d.furthest_page, d.read_pages,
                    d.touched, d.opened, c.category, c.metadata, COALESCE(n.total, 0)
                FROM documents d
                LEFT JOIN paper_catalog c ON c.paper=d.id
                LEFT JOIN (SELECT paper, COUNT(*) AS total FROM notes WHERE paper IS NOT NULL GROUP BY paper) n ON n.paper=d.id
                ORDER BY d.touched DESC, d.id LIMIT ?1 OFFSET ?2",
            )
            .map_err(|_| "无法读取论文库。")?;
        let papers: Vec<Value> = paper_stmt
            .query_map(params![limit, offset], |row| {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                let page: i64 = row.get(2)?;
                let page_count: Option<i64> = row.get(3)?;
                let furthest_page: i64 = row.get::<_, Option<i64>>(4)?.unwrap_or(0);
                let read_pages_raw: String = row
                    .get::<_, Option<String>>(5)?
                    .unwrap_or_else(|| "[]".into());
                let touched: i64 = row.get(6)?;
                let opened: Option<i64> = row.get(7)?;
                let category: Option<String> = row.get(8)?;
                let metadata_raw: Option<String> = row.get(9)?;
                let note_count: i64 = row.get(10)?;

                let read_pages: Vec<i64> = serde_json::from_str::<Value>(&read_pages_raw)
                    .ok()
                    .and_then(|v| v.as_array().cloned())
                    .map(|arr| {
                        arr.into_iter()
                            .filter_map(|p| p.as_i64().filter(|&n| n >= 1))
                            .collect()
                    })
                    .unwrap_or_default();

                let mut obj = Map::new();
                obj.insert("id".into(), json!(id));
                obj.insert("name".into(), json!(name));
                obj.insert("page".into(), json!(page));
                obj.insert("pageCount".into(), json!(page_count));
                obj.insert("furthestPage".into(), json!(furthest_page));
                obj.insert("touched".into(), json!(touched));
                obj.insert("opened".into(), json!(opened));
                obj.insert("category".into(), json!(category));
                obj.insert("readPages".into(), json!(read_pages));
                if let Some(meta_str) = metadata_raw {
                    if let Ok(Value::Object(meta_map)) = serde_json::from_str::<Value>(&meta_str) {
                        for (k, v) in meta_map {
                            obj.insert(k, v);
                        }
                    }
                }
                obj.insert("noteCount".into(), json!(note_count));
                Ok(Value::Object(obj))
            })
            .map_err(|_| "无法读取论文库。")?
            .collect::<Result<_, _>>()
            .map_err(|_| "论文库数据无效。")?;

        let mut tag_stmt = db
            .prepare("SELECT name FROM paper_tags ORDER BY name COLLATE NOCASE")
            .map_err(|_| "无法读取标签。")?;
        let tags: Vec<String> = tag_stmt
            .query_map([], |row| row.get(0))
            .map_err(|_| "无法读取标签。")?
            .collect::<Result<_, _>>()
            .map_err(|_| "标签数据无效。")?;

        let next = (limit > 0 && papers.len() == limit as usize).then_some(offset + limit);
        let mut result = json!({
            "categories": categories,
            "papers": papers,
            "tags": tags,
        });
        if limit > 0 {
            result["next"] = json!(next);
        }
        Ok(result)
    }

    pub fn import_file(&self, file_path: &str, category_id: Option<&str>, mark_opened: bool) -> Result<Value, String> {
        if file_path.is_empty() {
            return Err("请选择本地 PDF。".into());
        }
        let db = self.connection()?;
        let valid_cat = self.require_category_conn(&db, category_id)?;
        let src = Path::new(file_path);
        let meta = fs::metadata(src).map_err(|_| "无法读取本地 PDF 文件。")?;
        if !meta.is_file() {
            return Err("请选择本地 PDF 文件。".into());
        }
        let mut reader = File::open(src).map_err(|_| "无法打开本地 PDF 文件。")?;
        let mut prefix = vec![0u8; 1024];
        let n = reader.read(&mut prefix).map_err(|_| "无法读取 PDF 文件头。")?;
        if !prefix[..n].windows(5).any(|w| w == b"%PDF-") {
            return Err("该文件不是可读取的 PDF。".into());
        }

        let papers_dir = self.root().join("papers");
        fs::create_dir_all(&papers_dir).map_err(|_| "无法创建论文目录。")?;
        let pending = papers_dir.join(format!("{}.part", Uuid::new_v4()));

        let write_result = (|| -> Result<(String, u64), String> {
            let mut out = File::create(&pending).map_err(|_| "无法写入临时 PDF 文件。")?;
            let mut hasher = Sha256::new();
            hasher.update(&prefix[..n]);
            out.write_all(&prefix[..n])
                .map_err(|_| "写入 PDF 数据失败。")?;
            let mut total = n as u64;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let read = reader.read(&mut buf).map_err(|_| "读取 PDF 数据失败。")?;
                if read == 0 {
                    break;
                }
                hasher.update(&buf[..read]);
                out.write_all(&buf[..read])
                    .map_err(|_| "写入 PDF 数据失败。")?;
                total += read as u64;
            }
            out.flush().map_err(|_| "刷盘 PDF 数据失败。")?;
            let digest = hasher.finalize();
            Ok((hex_encode(&digest), total))
        })();

        let (id, size) = match write_result {
            Ok(v) => v,
            Err(e) => {
                let _ = fs::remove_file(&pending);
                return Err(e);
            }
        };

        let destination = papers_dir.join(format!("{id}.pdf"));
        let need_move = match fs::metadata(&destination) {
            Ok(existing) => !existing.is_file() || existing.len() != size,
            Err(_) => true,
        };
        if need_move {
            if let Err(e) = rename_with_retry(&pending, &destination) {
                let _ = fs::remove_file(&pending);
                return Err(e);
            }
        } else {
            let _ = fs::remove_file(&pending);
        }

        let file_name = src
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| format!("{id}.pdf"));

        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "无法保存导入的论文。")?;
        let now = now_ms();
        let opened_val: Option<i64> = if mark_opened { Some(now) } else { None };
        let inserted = tx
            .execute(
                "INSERT OR IGNORE INTO documents (id, name, size, touched, opened) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, file_name, size as i64, now, opened_val],
            )
            .map_err(|_| "无法写入论文记录。")?;
        if inserted == 0 && mark_opened {
            let _ = tx.execute(
                "UPDATE documents SET touched=?1, opened=?2 WHERE id=?3",
                params![now, now, id],
            );
        }
        if inserted > 0 {
            if let Some(cat_id) = valid_cat {
                let _ = tx.execute(
                    "INSERT INTO paper_catalog (paper, category, metadata) VALUES (?1, ?2, '{}')
                     ON CONFLICT(paper) DO UPDATE SET category=excluded.category",
                    params![id, cat_id],
                );
            }
        }
        tx.commit().map_err(|_| "无法提交论文导入事务。")?;
        let paper = self.paper(&id)?;
        Ok(serde_json::to_value(paper).unwrap_or(Value::Null))
    }

    pub fn import_files(&self, paths: &[String], category: Option<&str>) -> Value {
        let mut papers = Vec::new();
        let mut errors = Vec::new();
        for p in paths {
            match self.import_file(p, category, false) {
                Ok(v) => {
                    if let Some(id) = v.get("id").and_then(Value::as_str) {
                        papers.push(id.to_string());
                    }
                }
                Err(e) => {
                    let base = Path::new(p)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| p.clone());
                    errors.push(format!("{base}：{e}"));
                }
            }
        }
        json!({ "count": papers.len(), "papers": papers, "errors": errors })
    }

    pub fn import_folder(&self, folder: &str, category: Option<&str>) -> Value {
        let mut papers = BTreeSet::new();
        let mut errors = Vec::new();
        let mut found = 0usize;
        if !folder.is_empty() {
            for entry in WalkDir::new(folder).into_iter() {
                match entry {
                    Ok(e) if e.file_type().is_file() => {
                        let name = e.file_name().to_string_lossy();
                        if name.to_ascii_lowercase().ends_with(".pdf") {
                            found += 1;
                            let path_str = e.path().to_string_lossy().into_owned();
                            match self.import_file(&path_str, category, false) {
                                Ok(v) => {
                                    if let Some(id) = v.get("id").and_then(Value::as_str) {
                                        papers.insert(id.to_string());
                                    }
                                }
                                Err(err) => errors.push(format!("{name}：{err}")),
                            }
                        }
                    }
                    Err(err) => errors.push(err.to_string()),
                    _ => {}
                }
            }
        }
        let paper_vec: Vec<String> = papers.into_iter().collect();
        json!({
            "count": paper_vec.len(),
            "empty": found == 0 && errors.is_empty(),
            "papers": paper_vec,
            "errors": errors,
        })
    }

    fn require_category_conn(
        &self,
        db: &rusqlite::Connection,
        id: Option<&str>,
    ) -> Result<Option<String>, String> {
        let Some(id) = id.filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let exists: Option<String> = db
            .query_row(
                "SELECT id FROM paper_categories WHERE id = ?1 AND tags = '[]'",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| "无法查询分类。")?;
        exists
            .map(Some)
            .ok_or_else(|| "此分类已不存在。".to_string())
    }

    pub fn create_paper_tag(&self, input: &str) -> Result<String, String> {
        let name = trim_chars(input, 48).to_lowercase();
        if name.is_empty() {
            return Err("请输入标签名称。".into());
        }
        self.connection()?
            .execute("INSERT OR IGNORE INTO paper_tags VALUES (?1)", [&name])
            .map_err(|_| "无法创建标签。")?;
        Ok(name)
    }

    pub fn save_paper_category(&self, input: &Value) -> Result<String, String> {
        let db = self.connection()?;
        let prev_id = self.require_category_conn(&db, input.get("id").and_then(Value::as_str))?;
        let parent_id =
            self.require_category_conn(&db, input.get("parent").and_then(Value::as_str))?;
        let name = trim_chars(
            input.get("name").and_then(Value::as_str).unwrap_or(""),
            80,
        );
        if name.is_empty() {
            return Err("请输入分类名称。".into());
        }
        if !normalize_tags(input.get("tags")).is_empty() {
            return Err("智能分类已停用。".into());
        }
        // Check cycle
        if let Some(ref pid) = prev_id {
            let mut cursor = parent_id.clone();
            while let Some(node) = cursor {
                if &node == pid {
                    return Err("不能移动到自身或下级分类。".into());
                }
                cursor = db
                    .query_row(
                        "SELECT parent FROM paper_categories WHERE id = ?1 AND tags = '[]'",
                        [&node],
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .optional()
                    .map_err(|_| "无法校验分类层级。")?
                    .flatten();
            }
        }
        let dup: Option<String> = db
            .query_row(
                "SELECT id FROM paper_categories WHERE parent IS ?1 AND name = ?2 COLLATE NOCASE AND id <> ?3 AND tags = '[]'",
                params![parent_id, name, prev_id.as_deref().unwrap_or("")],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| "无法检查重复分类。")?;
        if dup.is_some() {
            return Err("同一级已有这个分类。".into());
        }
        let id = prev_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        db.execute(
            "INSERT INTO paper_categories (id, name, parent) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, parent=excluded.parent",
            params![id, name, parent_id],
        )
        .map_err(|_| "无法保存分类。")?;
        Ok(id)
    }

    pub fn remove_paper_category(&self, id: &str) -> Result<(), String> {
        let mut db = self.connection()?;
        let row: Option<(String, Option<String>)> = db
            .query_row(
                "SELECT id, parent FROM paper_categories WHERE id = ?1 AND tags = '[]'",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|_| "无法读取分类。")?;
        let Some((cat_id, parent)) = row else {
            return Ok(());
        };
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "无法删除分类。")?;
        tx.execute(
            "WITH RECURSIVE subtree(id) AS (
                SELECT ?1 UNION ALL SELECT c.id FROM paper_categories c JOIN subtree s ON c.parent=s.id
            )
            UPDATE paper_catalog SET category=?2 WHERE category IN (SELECT id FROM subtree)",
            params![cat_id, parent],
        )
        .map_err(|_| "无法迁移分类下的论文。")?;
        tx.execute("DELETE FROM paper_categories WHERE id=?1", [&cat_id])
            .map_err(|_| "无法删除分类。")?;
        tx.commit().map_err(|_| "无法提交删除分类。")?;
        Ok(())
    }

    pub fn classify_papers(&self, ids: &[String], target: Option<&str>) -> Result<(), String> {
        if ids.is_empty() || ids.len() > 2000 {
            return Err("请选择要操作的论文。".into());
        }
        let mut db = self.connection()?;
        let cat_id = self.require_category_conn(&db, target)?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "无法更新分类。")?;
        let unique: HashSet<&str> = ids.iter().map(String::as_str).collect();
        for id in unique {
            self.paper(id)?;
            let meta: String = tx
                .query_row(
                    "SELECT metadata FROM paper_catalog WHERE paper = ?1",
                    [id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|_| "无法读取论文元数据。")?
                .unwrap_or_else(|| "{}".into());
            tx.execute(
                "INSERT INTO paper_catalog (paper, category, metadata) VALUES (?1, ?2, ?3)
                 ON CONFLICT(paper) DO UPDATE SET category=excluded.category, metadata=excluded.metadata",
                params![id, cat_id, meta],
            )
            .map_err(|_| "无法保存论文分类。")?;
        }
        tx.commit().map_err(|_| "无法提交论文分类。")?;
        Ok(())
    }

    pub fn remove_papers_from_category(&self, ids: &[String], category_id: &str) -> Result<(), String> {
        if ids.is_empty() || ids.len() > 2000 {
            return Err("请选择要操作的论文。".into());
        }
        let mut db = self.connection()?;
        let Some(cat_id) = self.require_category_conn(&db, Some(category_id))? else {
            return Err("请选择要移出的分类。".into());
        };
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "无法移出分类。")?;
        let unique: HashSet<&str> = ids.iter().map(String::as_str).collect();
        for id in unique {
            self.paper(id)?;
            tx.execute(
                "UPDATE paper_catalog SET category=NULL WHERE paper=?1 AND category=?2",
                params![id, cat_id],
            )
            .map_err(|_| "无法移出分类。")?;
        }
        tx.commit().map_err(|_| "无法提交移出分类。")?;
        Ok(())
    }

    pub fn update_paper_details(&self, id: &str, details: &Value) -> Result<(), String> {
        self.paper(id)?;
        let mut db = self.connection()?;
        let saved: Option<(Option<String>, String)> = db
            .query_row(
                "SELECT category, metadata FROM paper_catalog WHERE paper = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|_| "无法读取论文详情。")?;
        let (category, meta_str) = saved.unwrap_or((None, "{}".into()));
        let mut meta = serde_json::from_str::<Map<String, Value>>(&meta_str).unwrap_or_default();
        if let Some(d) = details.as_object() {
            for &(key, max) in PAPER_FIELDS {
                if let Some(val) = d.get(key) {
                    meta.insert(
                        key.into(),
                        json!(trim_chars(val.as_str().unwrap_or(""), max)),
                    );
                }
            }
            let abstract_str = meta
                .get("abstract")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let same_source = meta
                .get("abstractTranslation")
                .and_then(|v| v.get("source"))
                .and_then(Value::as_str)
                == Some(abstract_str.as_str());
            if !same_source {
                meta.remove("abstractTranslation");
            }
            if !abstract_str.is_empty() {
                if let Some(tr) = d.get("abstractTranslation").and_then(Value::as_str) {
                    let translated = trim_chars(tr, 30000);
                    if !translated.is_empty() {
                        meta.insert(
                            "abstractTranslation".into(),
                            json!({ "source": abstract_str, "text": translated }),
                        );
                    }
                }
            }
            let tags = normalize_tags(d.get("tags"));
            let status = match d.get("status").and_then(Value::as_str) {
                Some("reading") => "reading",
                Some("read") => "read",
                _ => "unread",
            };
            meta.insert("tags".into(), json!(tags));
            meta.insert("status".into(), json!(status));

            let tx = db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|_| "无法保存论文详情。")?;
            for tag in &tags {
                let _ = tx.execute("INSERT OR IGNORE INTO paper_tags VALUES (?1)", [tag]);
            }
            tx.execute(
                "INSERT INTO paper_catalog (paper, category, metadata) VALUES (?1, ?2, ?3)
                 ON CONFLICT(paper) DO UPDATE SET category=excluded.category, metadata=excluded.metadata",
                params![id, category, serde_json::to_string(&meta).unwrap_or_else(|_| "{}".into())],
            )
            .map_err(|_| "无法保存论文详情。")?;
            tx.commit().map_err(|_| "无法提交论文详情。")?;
        }
        Ok(())
    }

    pub fn save_paper_abstract_translation(
        &self,
        id: &str,
        source: &str,
        translation: &str,
    ) -> Result<Value, String> {
        self.paper(id)?;
        let db = self.connection()?;
        let saved: Option<(Option<String>, String)> = db
            .query_row(
                "SELECT category, metadata FROM paper_catalog WHERE paper = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|_| "无法读取论文摘要。")?;
        let (category, meta_str) = saved.unwrap_or((None, "{}".into()));
        let mut meta = serde_json::from_str::<Map<String, Value>>(&meta_str).unwrap_or_default();
        let translated = trim_chars(translation, 30000);
        let current_abstract = meta.get("abstract").and_then(Value::as_str).unwrap_or("");
        if translated.is_empty() || source.is_empty() || source != current_abstract {
            return Err("论文摘要已变更，请重新打开详情。".into());
        }
        let record = json!({ "source": source, "text": translated });
        meta.insert("abstractTranslation".into(), record.clone());
        db.execute(
            "INSERT INTO paper_catalog (paper, category, metadata) VALUES (?1, ?2, ?3)
             ON CONFLICT(paper) DO UPDATE SET category=excluded.category, metadata=excluded.metadata",
            params![id, category, serde_json::to_string(&meta).unwrap_or_else(|_| "{}".into())],
        )
        .map_err(|_| "无法保存摘要译文。")?;
        Ok(record)
    }

    pub fn save_paper_page_count(&self, id: &str, page_count: u32) -> Result<(), String> {
        self.paper(id)?;
        if page_count == 0 {
            return Err("无效的论文页数。".into());
        }
        self.connection()?
            .execute(
                "UPDATE documents SET page_count=?1 WHERE id=?2",
                params![page_count, id],
            )
            .map_err(|_| "无法保存论文页数。")?;
        Ok(())
    }

    pub fn mark_pages_read(&self, id: &str, pages: &[u32]) -> Result<Vec<u32>, String> {
        self.paper(id)?;
        let db = self.connection()?;
        let (page_count, read_raw): (Option<u32>, Option<String>) = db
            .query_row(
                "SELECT page_count, read_pages FROM documents WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|_| "无法读取阅读进度。")?;
        let max_page = page_count.filter(|&n| n > 0).unwrap_or(u32::MAX);
        let incoming: Vec<u32> = pages
            .iter()
            .copied()
            .filter(|&p| p >= 1 && p <= max_page)
            .collect();
        if incoming.is_empty() {
            return Ok(Vec::new());
        }
        let mut merged = BTreeSet::new();
        if let Some(raw) = read_raw {
            if let Ok(existing) = serde_json::from_str::<Vec<u32>>(&raw) {
                for p in existing {
                    if p >= 1 && p <= max_page {
                        merged.insert(p);
                    }
                }
            }
        }
        for p in incoming {
            merged.insert(p);
        }
        let result: Vec<u32> = merged.into_iter().collect();
        let furthest = result.last().copied().unwrap_or(0);
        db.execute(
            "UPDATE documents SET read_pages=?1, furthest_page=max(furthest_page, ?2) WHERE id=?3",
            params![
                serde_json::to_string(&result).unwrap_or_else(|_| "[]".into()),
                furthest,
                id
            ],
        )
        .map_err(|_| "无法保存阅读进度。")?;
        Ok(result)
    }

    pub fn index_paper(&self, id: &str, page_count: u32, details: &Value) -> Result<Value, String> {
        self.paper(id)?;
        if page_count == 0 {
            return Err("无效的论文页数。".into());
        }
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "无法更新论文索引。")?;
        let saved: Option<(Option<String>, String)> = tx
            .query_row(
                "SELECT category, metadata FROM paper_catalog WHERE paper = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|_| "无法读取论文元数据。")?;
        let (category, meta_str) = saved.unwrap_or((None, "{}".into()));
        let mut meta = serde_json::from_str::<Map<String, Value>>(&meta_str).unwrap_or_default();
        let mut added = Map::new();
        if !meta
            .get("metadataIndexed")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            if let Some(d) = details.as_object() {
                for &(key, max) in PAPER_FIELDS {
                    let val = trim_chars(
                        d.get(key).and_then(Value::as_str).unwrap_or(""),
                        max,
                    );
                    let has_existing = meta
                        .get(key)
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty());
                    if !val.is_empty() && !has_existing {
                        meta.insert(key.into(), json!(val));
                        added.insert(key.into(), json!(val));
                    }
                }
            }
            meta.insert("metadataIndexed".into(), json!(true));
            tx.execute(
                "INSERT INTO paper_catalog (paper, category, metadata) VALUES (?1, ?2, ?3)
                 ON CONFLICT(paper) DO UPDATE SET category=excluded.category, metadata=excluded.metadata",
                params![id, category, serde_json::to_string(&meta).unwrap_or_else(|_| "{}".into())],
            )
            .map_err(|_| "无法保存论文索引。")?;
        }
        tx.execute(
            "UPDATE documents SET page_count=?1 WHERE id=?2",
            params![page_count, id],
        )
        .map_err(|_| "无法保存论文页数。")?;
        tx.commit().map_err(|_| "无法提交论文索引。")?;
        added.insert("pageCount".into(), json!(page_count));
        added.insert("metadataIndexed".into(), json!(true));
        Ok(Value::Object(added))
    }

    pub fn terms_list(&self, id: &str) -> Result<Vec<Value>, String> {
        self.paper(id)?;
        let db = self.connection()?;
        let mut stmt = db
            .prepare("SELECT key, term, context, body, status, error FROM terms WHERE paper = ?1 ORDER BY touched DESC")
            .map_err(|_| "无法读取术语列表。")?;
        let rows = stmt
            .query_map([id], |row| {
                Ok(json!({
                    "key": row.get::<_, String>(0)?,
                    "term": row.get::<_, String>(1)?,
                    "context": row.get::<_, String>(2)?,
                    "body": row.get::<_, String>(3)?,
                    "status": row.get::<_, String>(4)?,
                    "error": row.get::<_, String>(5)?,
                }))
            })
            .map_err(|_| "无法读取术语列表。")?;
        rows.collect::<Result<_, _>>()
            .map_err(|_| "术语数据无效。".into())
    }

    pub fn legacy_marks_table(&self, id: &str) -> Result<Vec<Value>, String> {
        self.paper(id)?;
        let db = self.connection()?;
        let mut stmt = db
            .prepare("SELECT id, page, kind, quote, note, rects FROM marks WHERE paper = ?1 ORDER BY page, created")
            .map_err(|_| "无法读取批注表。")?;
        let rows = stmt
            .query_map([id], |row| {
                let rects_str: String = row.get(5)?;
                let rects: Value = serde_json::from_str(&rects_str).unwrap_or_else(|_| json!([]));
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "page": row.get::<_, i64>(1)?,
                    "kind": row.get::<_, String>(2)?,
                    "quote": row.get::<_, String>(3)?,
                    "note": row.get::<_, String>(4)?,
                    "rects": rects,
                }))
            })
            .map_err(|_| "无法读取批注表。")?;
        rows.collect::<Result<_, _>>()
            .map_err(|_| "批注数据无效。".into())
    }

    pub fn records(&self, id: &str) -> Result<Value, String> {
        let marks = self.legacy_marks_table(id)?;
        let terms = self.terms_list(id)?;
        Ok(json!({ "marks": marks, "terms": terms }))
    }

    pub fn begin_term(&self, id: &str, term: &str, request: &str, context: &str) -> Result<(), String> {
        self.paper(id)?;
        let key = term.to_lowercase();
        self.connection()?
            .execute(
                "INSERT INTO terms (paper, key, term, context, status, request, touched) VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6)
                 ON CONFLICT(paper, key) DO UPDATE SET term=excluded.term, context=excluded.context, status='pending', error='', request=excluded.request, touched=excluded.touched",
                params![id, key, term, context, request, now_ms()],
            )
            .map_err(|_| "无法记录术语请求。")?;
        Ok(())
    }

    pub fn finish_term(
        &self,
        id: &str,
        term: &str,
        request: &str,
        body: &str,
        error: &str,
    ) -> Result<Vec<Value>, String> {
        let status = if error.is_empty() { "ready" } else { "error" };
        self.connection()?
            .execute(
                "UPDATE terms SET body = CASE WHEN ?1 = 'ready' THEN ?2 ELSE body END, status = ?3, error = ?4 WHERE paper = ?5 AND key = ?6 AND request = ?7",
                params![status, body, status, error, id, term.to_lowercase(), request],
            )
            .map_err(|_| "无法更新术语结果。")?;
        self.terms_list(id)
    }

    pub fn delete_term(&self, id: &str, key: &str) -> Result<Vec<Value>, String> {
        self.paper(id)?;
        self.connection()?
            .execute("DELETE FROM terms WHERE paper = ?1 AND key = ?2", params![id, key])
            .map_err(|_| "无法删除术语。")?;
        self.terms_list(id)
    }

    pub fn reader_data(&self, id: &str) -> Result<Map<String, Value>, String> {
        self.paper(id)?;
        let db = self.connection()?;
        let mut stmt = db
            .prepare("SELECT kind, payload FROM reader_data WHERE paper=?1")
            .map_err(|_| "无法读取阅读数据。")?;
        let mut map = Map::new();
        let rows = stmt
            .query_map([id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|_| "无法读取阅读数据。")?;
        for row in rows.flatten() {
            if let Ok(val) = serde_json::from_str::<Value>(&row.1) {
                map.insert(row.0, val);
            }
        }
        Ok(map)
    }

    pub fn save_reader_data(&self, id: &str, kind: &str, data: &Value) -> Result<(), String> {
        self.paper(id)?;
        if !["marks", "terms", "result", "figures"].contains(&kind) {
            return Err("无效的记录类型。".into());
        }
        let payload = serde_json::to_string(data).map_err(|_| "无法编码阅读数据。")?;
        if payload.len() > 24_000_000 {
            return Err("这份文献记录超过保存上限。".into());
        }
        self.connection()?
            .execute(
                "INSERT INTO reader_data VALUES (?1, ?2, ?3) ON CONFLICT(paper,kind) DO UPDATE SET payload=excluded.payload",
                params![id, kind, payload],
            )
            .map_err(|_| "无法保存阅读数据。")?;
        Ok(())
    }

    pub fn research(&self, id: &str) -> Result<Value, String> {
        self.paper(id)?;
        let db = self.connection()?;
        let mut stmt = db
            .prepare("SELECT kind, payload FROM research WHERE paper = ?1 ORDER BY touched DESC")
            .map_err(|_| "无法读取论文研究记录。")?;
        let mut summary = Value::Null;
        let mut references = Value::Null;
        let mut figures = Vec::new();
        let rows = stmt
            .query_map([id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|_| "无法读取论文研究记录。")?;
        for row in rows.flatten() {
            if let Ok(val) = serde_json::from_str::<Value>(&row.1) {
                match row.0.as_str() {
                    "figure" => figures.push(val),
                    "summary" => summary = val,
                    "references" => references = val,
                    _ => {}
                }
            }
        }
        Ok(json!({
            "summary": summary,
            "references": references,
            "figures": figures,
        }))
    }

    pub fn save_research(&self, paper: &str, kind: &str, id: &str, value: &Value) -> Result<(), String> {
        self.paper(paper)?;
        let payload = serde_json::to_string(value).map_err(|_| "无法编码研究记录。")?;
        self.connection()?
            .execute(
                "INSERT INTO research VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(paper,kind,id) DO UPDATE SET payload=excluded.payload, touched=excluded.touched",
                params![paper, kind, id, payload, now_ms()],
            )
            .map_err(|_| "无法保存研究记录。")?;
        Ok(())
    }

    pub fn summary_draft(&self, paper: &str) -> Result<Value, String> {
        let payload: Option<String> = self.connection()?.query_row(
            "SELECT payload FROM research WHERE paper = ?1 AND kind = 'summary-draft' AND id = ''",
            [paper],
            |row| row.get(0),
        ).optional().map_err(|_| "无法读取论文分析草稿。")?;
        Ok(payload.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null))
    }

    pub fn finish_summary(&self, paper: &str, value: &Value) -> Result<(), String> {
        let payload = serde_json::to_string(value).map_err(|_| "无法编码论文分析。")?;
        let mut db = self.connection()?;
        let tx = db.transaction().map_err(|_| "无法保存论文分析。")?;
        tx.execute(
            "INSERT INTO research VALUES (?1, 'summary', '', ?2, ?3)
             ON CONFLICT(paper,kind,id) DO UPDATE SET payload=excluded.payload, touched=excluded.touched",
            params![paper, payload, now_ms()],
        ).map_err(|_| "无法保存论文分析。")?;
        tx.execute("DELETE FROM research WHERE paper = ?1 AND kind = 'summary-draft'", [paper])
            .map_err(|_| "无法清理论文分析草稿。")?;
        tx.commit().map_err(|_| "无法保存论文分析。".into())
    }

    pub fn remove_figure(&self, paper: &str, figure_id: &str) -> Result<Value, String> {
        self.paper(paper)?;
        self.connection()?
            .execute(
                "DELETE FROM research WHERE paper = ?1 AND kind = 'figure' AND id = ?2",
                params![paper, figure_id],
            )
            .map_err(|_| "无法删除图表记录。")?;
        Ok(self.research(paper)?["figures"].clone())
    }

    pub fn reader_snapshot(&self, id: &str) -> Result<Value, String> {
        let marks_raw = self.legacy_marks_table(id)?;
        let terms_raw = self.terms_list(id)?;
        let research = self.research(id)?;
        let marks: Vec<Value> = marks_raw
            .into_iter()
            .map(|mut item| {
                let quote = item["quote"].clone();
                let is_hl = item["kind"].as_str() == Some("highlight");
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("text".into(), quote);
                    obj.insert("hl".into(), json!(is_hl));
                    obj.insert("kind".into(), json!(if is_hl { "hl" } else { "note" }));
                }
                item
            })
            .collect();
        let terms: Vec<Value> = terms_raw
            .into_iter()
            .map(|item| {
                json!({
                    "id": item["key"],
                    "term": item["term"],
                    "body": item["body"],
                    "error": item["error"],
                    "surrounding": item["context"],
                })
            })
            .collect();
        let mut result_obj = Map::new();
        if let Some(summary) = research.get("summary").filter(|v| v.is_object()) {
            result_obj.insert("summary".into(), summary["text"].clone());
            let mut cov = summary
                .get("coverage")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            cov.insert("failedChunks".into(), summary["failedChunks"].clone());
            cov.insert("notes".into(), json!(summary["mode"].as_str() == Some("notes")));
            result_obj.insert("summaryCoverage".into(), Value::Object(cov));
            result_obj.insert("summaryMeta".into(), legacy_metadata(summary.get("metadata").or(Some(summary))));
            result_obj.insert(
                "summaryDetail".into(),
                json!({
                    "format": "detailed-markdown",
                    "mode": summary["mode"],
                    "draft": summary["summaryDraft"],
                    "error": summary["synthesisError"],
                }),
            );
        }
        let refs = research
            .get("references")
            .and_then(|r| r.get("entries"))
            .cloned()
            .unwrap_or_else(|| json!([]));
        result_obj.insert("references".into(), refs);

        let figures: Vec<Value> = research
            .get("figures")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|mut item| {
                let meta = legacy_metadata(item.get("metadata").or(Some(&item)));
                if let (Some(obj), Some(meta_obj)) = (item.as_object_mut(), meta.as_object()) {
                    for (k, v) in meta_obj {
                        if !v.is_null() && v.as_str() != Some("") {
                            obj.insert(k.clone(), v.clone());
                        }
                    }
                }
                item
            })
            .collect();

        let mut snapshot = Map::new();
        snapshot.insert("marks".into(), json!(marks));
        snapshot.insert("terms".into(), json!(terms));
        snapshot.insert("result".into(), Value::Object(result_obj));
        snapshot.insert("figures".into(), json!(figures));
        // reader_data overrides legacy tables, matching Electron readerSnapshot!
        for (k, v) in self.reader_data(id)? {
            snapshot.insert(k, v);
        }
        Ok(Value::Object(snapshot))
    }

    pub fn agent_history(&self, id: &str) -> Result<Vec<Value>, String> {
        self.paper(id)?;
        let db = self.connection()?;
        let mut stmt = db
            .prepare("SELECT payload FROM agent_turns WHERE paper=?1 ORDER BY rowid")
            .map_err(|_| "无法读取阅读助手历史。")?;
        let rows = stmt
            .query_map([id], |row| row.get::<_, String>(0))
            .map_err(|_| "无法读取阅读助手历史。")?;
        let mut out = Vec::new();
        for row in rows.flatten() {
            if let Ok(val) = serde_json::from_str::<Value>(&row) {
                out.push(val);
            }
        }
        Ok(out)
    }

    pub fn append_agent_turn(&self, paper: &str, turn: &Value) -> Result<Value, String> {
        self.paper(paper)?;
        let id = turn
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let payload = serde_json::to_string(turn).map_err(|_| "无法编码对话记录。")?;
        self.connection()?
            .execute(
                "INSERT INTO agent_turns VALUES (?1, ?2, ?3)",
                params![paper, id, payload],
            )
            .map_err(|_| "无法保存对话记录。")?;
        Ok(turn.clone())
    }

    pub fn save_parallel_block(&self, id: &str, page: u32, entry: &Value) -> Result<Value, String> {
        self.paper(id)?;
        let index = entry.get("index").and_then(Value::as_u64).unwrap_or(u64::MAX);
        let source = entry.get("source").and_then(Value::as_str).unwrap_or("");
        let text = entry.get("text").and_then(Value::as_str).unwrap_or("");
        let model = entry
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(200)
            .collect::<String>();
        if !(1..=20_000).contains(&page)
            || index > 40_001
            || source.trim().is_empty()
            || source.encode_utf16().count() > 6000
            || text.trim().is_empty()
            || text.encode_utf16().count() > 100_000
        {
            return Err("无法保存这段译文。".into());
        }
        let translated = now_ms();
        self.connection()?
            .execute(
                "INSERT INTO parallel_translations VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(paper,page,paragraph) DO UPDATE SET source=excluded.source,text=excluded.text,model=excluded.model,translated=excluded.translated",
                params![id, page, index as i64, source, text, model, translated],
            )
            .map_err(|_| "无法保存这段译文。")?;
        Ok(json!({
            "index": index,
            "source": source,
            "text": text,
            "model": model,
            "translated": translated,
        }))
    }

    pub fn merge_parallel_with_text(&self, id: &str, entry: &Value) -> Result<Value, String> {
        self.paper(id)?;
        let Some(parts) = entry.as_array() else {
            return Err("请选择相邻两页中的正文片段。".into());
        };
        if parts.len() != 2 {
            return Err("请选择相邻两页中的正文片段。".into());
        }
        let p0 = parts[0].get("page").and_then(Value::as_u64).unwrap_or(0);
        let p1 = parts[1].get("page").and_then(Value::as_u64).unwrap_or(0);
        if p0.abs_diff(p1) != 1 {
            return Err("请选择相邻两页中的正文片段。".into());
        }
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "无法保存跨页合并。")?;
        let batch = Uuid::new_v4().to_string();
        for part in parts {
            let page = part.get("page").and_then(Value::as_u64).unwrap_or(0);
            let index = part.get("index").and_then(Value::as_u64).unwrap_or(u64::MAX);
            let source = part.get("source").and_then(Value::as_str).unwrap_or("");
            let text = part.get("text").and_then(Value::as_str).unwrap_or("");
            let model = trim_chars(part.get("model").and_then(Value::as_str).unwrap_or(""), 200);
            if !(1..=20_000).contains(&page)
                || index > 40_001
                || source.trim().is_empty()
                || source.encode_utf16().count() > 6000
                || text.trim().is_empty()
                || text.encode_utf16().count() > 100_000
            {
                return Err("请选择相邻两页中的正文片段。".into());
            }
            let occupied: bool = tx
                .query_row(
                    "SELECT EXISTS(
                        SELECT 1 FROM parallel_hidden WHERE paper=?1 AND page=?2 AND paragraph=?3 AND source=?4
                        UNION ALL
                        SELECT 1 FROM parallel_merges WHERE paper=?1 AND page=?2 AND paragraph=?3 AND source=?4
                    )",
                    params![id, page as i64, index as i64, source],
                    |r| r.get(0),
                )
                .map_err(|_| "无法检查段落状态。")?;
            if occupied {
                return Err("选中段落已删除或已合并。请先恢复该段或取消原有合并。".into());
            }
            tx.execute(
                "INSERT INTO parallel_merges VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![id, page as i64, index as i64, source, batch, text, model],
            )
            .map_err(|_| "无法保存跨页合并。")?;
        }
        tx.commit().map_err(|_| "无法提交跨页合并。")?;
        let edits = self.parallel_edits(id)?;
        serde_json::to_value(edits).map_err(|_| "无法编码段落状态。".into())
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<Value>, String> {
        let row: Option<String> = self
            .connection()?
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
            .optional()
            .map_err(|_| "无法读取配置。")?;
        match row {
            Some(s) => Ok(serde_json::from_str(&s).ok()),
            None => Ok(None),
        }
    }

    pub fn set_setting(&self, key: &str, value: &Value) -> Result<(), String> {
        let raw = serde_json::to_string(value).map_err(|_| "无法编码配置。")?;
        self.connection()?
            .execute(
                "INSERT INTO settings VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![key, raw],
            )
            .map_err(|_| "无法保存配置。")?;
        Ok(())
    }

    pub fn remove_setting(&self, key: &str) -> Result<(), String> {
        self.connection()?.execute("DELETE FROM settings WHERE key = ?1", [key])
            .map_err(|_| "无法清空配置。")?;
        Ok(())
    }

    pub fn set_settings(&self, values: &[(String, Value)]) -> Result<(), String> {
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "无法批量保存配置。")?;
        for (k, v) in values {
            let raw = serde_json::to_string(v).map_err(|_| "无法编码配置。")?;
            tx.execute(
                "INSERT INTO settings VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![k, raw],
            )
            .map_err(|_| "无法保存配置。")?;
        }
        tx.commit().map_err(|_| "无法提交配置。")?;
        Ok(())
    }

    pub fn legacy_layout(&self) -> Result<Value, String> {
        let path = self.root().join("card-layout.json");
        match fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw).map_err(|_| "隔离库的旧卡片布局无法读取。".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
            Err(_) => Err("隔离库的旧卡片布局无法读取。".into()),
        }
    }
}

fn legacy_metadata(value: Option<&Value>) -> Value {
    let Some(v) = value.filter(|v| v.is_object()) else {
        return Value::Null;
    };
    let model = v
        .get("actualModel")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| v.get("modelId").and_then(Value::as_str).filter(|s| !s.is_empty()))
        .or_else(|| v.get("model").and_then(Value::as_str))
        .unwrap_or("");
    let effort = v.get("reasoningEffort").or_else(|| v.get("effort")).and_then(Value::as_str).unwrap_or("default");
    let time = ["generatedAt", "finishedAt"].into_iter().filter_map(|key| v.get(key)).find_map(|value| {
        let millis = value.as_u64().or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()));
        if let Some(ms) = millis.filter(|ms| *ms <= 8_640_000_000_000_000) {
            return Some(format_utc_iso_ms(ms));
        }
        value.as_str().filter(|text| text.as_bytes().get(4) == Some(&b'-')).map(str::to_owned)
    });
    json!({
        "provider": v.get("provider").cloned().unwrap_or(Value::Null),
        "model": model,
        "modelName": v.get("modelName").or_else(|| v.get("model")).and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(model),
        "reasoningEffort": if effort == "default" { "" } else { effort },
        "followDefault": v.get("followDefault").and_then(Value::as_bool).unwrap_or(effort == "default"),
        "generatedAt": time,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::MediaServer;
    use std::io::{Read, Write};
    use std::net::TcpStream;

    #[test]
    fn formats_utc_milliseconds_and_legacy_generation_metadata() {
        for (ms, expected) in [
            (0, "1970-01-01T00:00:00.000Z"),
            (1_709_164_800_999, "2024-02-29T00:00:00.999Z"),
            (1_796_627_854_123, "2026-12-07T07:17:34.123Z"),
        ] {
            assert_eq!(format_utc_iso_ms(ms), expected);
            for metadata in [json!({"generatedAt": ms.to_string()}), json!({"finishedAt": ms})] {
                assert_eq!(legacy_metadata(Some(&metadata))["generatedAt"], expected);
            }
        }
    }

    struct TempDir(std::path::PathBuf);
    impl TempDir {
        fn new(prefix: &str) -> Self {
            let p = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
            fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn phase1_library_categories_tags_snapshot_and_parallel() {
        let dir = TempDir::new("coreader-p1-lib");
        let lib = Library::open_standalone(&dir.0).unwrap();

        let pdf_path = dir.0.join("sample.pdf");
        fs::write(&pdf_path, b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n").unwrap();

        let cat_id = lib.save_paper_category(&json!({ "name": "Time Series" })).unwrap();
        let imported = lib.import_file(pdf_path.to_str().unwrap(), Some(&cat_id), true).unwrap();
        let paper_id = imported["id"].as_str().unwrap().to_string();
        assert_eq!(paper_id.len(), 64);

        // Deduplication on second import
        let second = lib.import_file(pdf_path.to_str().unwrap(), None, false).unwrap();
        assert_eq!(second["id"].as_str().unwrap(), paper_id);

        lib.create_paper_tag("Transformer").unwrap();
        lib.update_paper_details(
            &paper_id,
            &json!({
                "title": "TimesNet",
                "abstract": "Temporal variation modeling.",
                "tags": ["transformer", "Forecasting"],
                "status": "reading"
            }),
        )
        .unwrap();
        let tr = lib
            .save_paper_abstract_translation(&paper_id, "Temporal variation modeling.", "时间变化建模。")
            .unwrap();
        assert_eq!(tr["text"], "时间变化建模。");

        lib.save_paper_page_count(&paper_id, 12).unwrap();
        let read = lib.mark_pages_read(&paper_id, &[1, 3, 2, 3]).unwrap();
        assert_eq!(read, vec![1, 2, 3]);

        // reader_snapshot priority: reader_data overrides legacy tables
        lib.save_reader_data(&paper_id, "marks", &json!([{ "id": "m1", "kind": "hl", "text": "hello" }]))
            .unwrap();
        let snap = lib.reader_snapshot(&paper_id).unwrap();
        assert_eq!(snap["marks"][0]["id"], "m1");

        // Parallel save + cross-page merge
        let saved = lib
            .save_parallel_block(
                &paper_id,
                1,
                &json!({ "index": 0, "source": "Part A", "text": "部分A", "model": "Hy-MT2" }),
            )
            .unwrap();
        assert_eq!(saved["text"], "部分A");
        let edits = lib
            .merge_parallel_with_text(
                &paper_id,
                &json!([
                    { "page": 1, "index": 0, "source": "Part A", "text": "合译A", "model": "Hy-MT2" },
                    { "page": 2, "index": 0, "source": "Part B", "text": "合译B", "model": "Hy-MT2" }
                ]),
            )
            .unwrap();
        assert_eq!(edits["merged"].as_array().unwrap().len(), 2);

        let pl = lib.paper_library().unwrap();
        assert_eq!(pl["papers"].as_array().unwrap().len(), 1);
        assert_eq!(pl["categories"].as_array().unwrap().len(), 1);
        assert!(pl["tags"].as_array().unwrap().iter().any(|t| t == "forecasting"));
    }

    #[test]
    fn phase1_media_server_range_and_auth() {
        let dir = TempDir::new("coreader-p1-media");
        let lib = Library::open_standalone(&dir.0).unwrap();
        let pdf_path = dir.0.join("doc.pdf");
        fs::write(&pdf_path, b"%PDF-1.7\n0123456789abcdef\n").unwrap();
        let imported = lib.import_file(pdf_path.to_str().unwrap(), None, false).unwrap();
        let id = imported["id"].as_str().unwrap().to_string();

        let server = MediaServer::start(lib).unwrap();

        // Missing token -> 403
        let mut s = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
        write!(s, "GET /documents/{id} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap();
        let mut resp = String::new();
        s.read_to_string(&mut resp).unwrap();
        assert!(resp.starts_with("HTTP/1.1 403"));

        // Valid token + Range -> 206
        let mut s2 = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
        write!(
            s2,
            "GET /documents/{id}?access={} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://tauri.localhost\r\nRange: bytes=0-7\r\n\r\n",
            server.access_token
        )
        .unwrap();
        let mut resp2 = String::new();
        s2.read_to_string(&mut resp2).unwrap();
        assert!(resp2.starts_with("HTTP/1.1 206"));
        assert!(resp2.contains("Content-Range: bytes 0-7/"));
        assert!(resp2.ends_with("%PDF-1.7"));
    }
}
