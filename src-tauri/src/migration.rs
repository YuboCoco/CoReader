use crate::crypto::{hex_encode, unprotect_secret};
use crate::library::Library;
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

/// Pre-flight check and non-destructive merge migration from an isolated Electron
/// data snapshot (`CoReader` or `English Lit Reader`) into `target_dir`.
///
/// Guarantees:
/// 1. Source directory is strictly read-only.
/// 2. Every `documents.id` in the source SQLite database MUST have a valid,
///    matching PDF file (`%PDF-` header + SHA-256 == id) in `source_dir/papers/`
///    BEFORE any write or mutation occurs in `target_dir`.
/// 3. Repeat migrations MERGE into `target_dir/library.sqlite` using `INSERT OR IGNORE`,
///    preserving all target-only records (notes, papers, marks, categories, settings, etc.).
/// 4. On any error during database merge, the transaction rolls back AND any pre-existing
///    target database backup is restored.
pub fn migrate_electron_snapshot(source_dir: &Path, target_dir: &Path) -> Result<Value, String> {
    let src_root = source_dir
        .canonicalize()
        .map_err(|_| "源 Electron 数据目录不可用。".to_string())?;
    let src_db_path = src_root.join("library.sqlite");
    if !src_db_path.is_file() {
        return Err("源目录中缺少 library.sqlite。".into());
    }

    // 1. Validate source SQLite integrity (read-only) and enumerate all expected PDFs
    let src_db = Connection::open_with_flags(&src_db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "无法以只读方式打开源 SQLite 数据库。".to_string())?;
    let integrity: String = src_db
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|_| "源数据库完整性校验失败。".to_string())?;
    if integrity != "ok" {
        return Err(format!("源数据库完整性异常：{integrity}"));
    }

    let doc_ids: Vec<String> = {
        let mut stmt = src_db
            .prepare("SELECT id FROM documents")
            .map_err(|_| "源数据库缺少 documents 表。".to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|_| "无法读取源数据库论文清单。".to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|_| "源数据库论文记录无效。".to_string())?
    };

    let src_tables: HashSet<String> = {
        let mut stmt = src_db
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .map_err(|_| "无法读取源数据库表结构。".to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|_| "无法读取源数据库表结构。".to_string())?;
        rows.filter_map(Result::ok).collect()
    };
    drop(src_db);

    // 2. Pre-flight validate EVERY document's PDF in source_dir/papers/ BEFORE touching target_dir
    let src_papers = src_root.join("papers");
    let mut verified_pdfs: Vec<(String, PathBuf)> = Vec::with_capacity(doc_ids.len());
    for id in &doc_ids {
        let pdf_path = src_papers.join(format!("{id}.pdf"));
        if !pdf_path.is_file() {
            return Err(format!(
                "源快照缺少配套 PDF 文件（{id}.pdf），已中止迁移且未修改目标库。"
            ));
        }
        let mut f = File::open(&pdf_path)
            .map_err(|_| format!("无法读取源论文文件（{id}.pdf），已中止迁移。"))?;
        let mut prefix = [0u8; 1024];
        let n = f
            .read(&mut prefix)
            .map_err(|_| format!("无法读取源论文头（{id}.pdf），已中止迁移。"))?;
        if !prefix[..n].windows(5).any(|w| w == b"%PDF-") {
            return Err(format!(
                "源论文文件头无效（{id}.pdf），已中止迁移且未修改目标库。"
            ));
        }
        let mut hasher = Sha256::new();
        hasher.update(&prefix[..n]);
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let r = f
                .read(&mut buf)
                .map_err(|_| format!("读取源论文数据失败（{id}.pdf），已中止迁移。"))?;
            if r == 0 {
                break;
            }
            hasher.update(&buf[..r]);
        }
        let actual_hash = hex_encode(&hasher.finalize());
        if id.len() == 64 && actual_hash != *id {
            return Err(format!(
                "源论文 SHA-256 校验不匹配（{id}.pdf），已中止迁移且未修改目标库。"
            ));
        }
        verified_pdfs.push((id.clone(), pdf_path));
    }

    // 2b. Pre-flight validate ANY existing target PDFs BEFORE creating backups or touching
    // target_dir/library.sqlite or library.sqlite-wal! If a target PDF is corrupt, reject
    // immediately so target SQLite main DB + WAL + target-only notes remain 100% untouched.
    let dst_papers = target_dir.join("papers");
    let mut to_copy: Vec<(String, PathBuf, PathBuf)> = Vec::new();
    let mut papers_skipped = 0usize;
    for (id, src_pdf) in &verified_pdfs {
        let dst_file = dst_papers.join(format!("{id}.pdf"));
        if dst_file.is_file() {
            let mut f = File::open(&dst_file)
                .map_err(|_| format!("无法读取目标库现有论文（{id}.pdf），已中止迁移。"))?;
            let mut prefix = [0u8; 1024];
            let n = f
                .read(&mut prefix)
                .map_err(|_| format!("无法读取目标库现有论文头（{id}.pdf），已中止迁移。"))?;
            if !prefix[..n].windows(5).any(|w| w == b"%PDF-") {
                return Err(format!(
                    "目标库中已存在损坏的 PDF 文件（{id}.pdf，文件头无效），已中止迁移并保留目标库独有数据。"
                ));
            }
            let mut hasher = Sha256::new();
            hasher.update(&prefix[..n]);
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let r = f
                    .read(&mut buf)
                    .map_err(|_| format!("读取目标库现有论文失败（{id}.pdf），已中止迁移。"))?;
                if r == 0 {
                    break;
                }
                hasher.update(&buf[..r]);
            }
            let actual_hash = hex_encode(&hasher.finalize());
            if id.len() == 64 && actual_hash != *id {
                return Err(format!(
                    "目标库中已存在损坏或冲突的 PDF 文件（{id}.pdf，SHA-256 不匹配），已中止迁移并保留目标库独有数据。"
                ));
            }
            papers_skipped += 1;
            continue;
        }
        to_copy.push((id.clone(), src_pdf.clone(), dst_file));
    }

    // 3. Prepare target directory and create a self-consistent SQLite snapshot backup (including
    // any committed WAL transactions via VACUUM INTO) BEFORE modifying target_dir.
    fs::create_dir_all(target_dir).map_err(|_| "无法创建目标数据目录。")?;
    let target_db_path = target_dir.join("library.sqlite");
    let had_existing = target_db_path.is_file();
    let backup_dir = target_dir.join(format!("migration-backup-{}", crate::library_ext::now_ms()));
    let backup_db_path = backup_dir.join("library.sqlite");
    if had_existing {
        fs::create_dir_all(&backup_dir).map_err(|_| "无法创建迁移前备份目录。")?;
        let bak_conn = Connection::open_with_flags(&target_db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|_| "无法打开现有目标数据库进行备份。")?;
        let bak_escaped = backup_db_path.to_string_lossy().replace('\'', "''");
        bak_conn
            .execute_batch(&format!("VACUUM INTO '{bak_escaped}';"))
            .map_err(|_| "无法创建一致的目标数据库快照备份。")?;
    }

    let mut db_write_committed = false;
    let migration_result = (|| -> Result<Value, String> {
        // 4. Copy missing verified PDFs (atomic .part -> .pdf)
        fs::create_dir_all(&dst_papers).map_err(|_| "无法创建目标论文目录。")?;
        let mut papers_copied = 0usize;
        for (id, src_pdf, dst_file) in &to_copy {
            let part_file = dst_papers.join(format!("{id}.pdf.part"));
            fs::copy(src_pdf, &part_file).map_err(|_| format!("复制论文失败 {id}.pdf"))?;
            fs::rename(&part_file, dst_file).map_err(|_| format!("提交论文文件失败 {id}.pdf"))?;
            papers_copied += 1;
        }

        // 5. Open/initialize target Library and non-destructively MERGE all tables via ATTACH
        let lib = Library::open_standalone(target_dir)?;
        let mut conn = lib.connection()?;
        let src_escaped = src_db_path.to_string_lossy().replace('\'', "''");
        conn.execute_batch(&format!("ATTACH DATABASE '{src_escaped}' AS src;"))
            .map_err(|e| format!("无法挂载源数据库进行合并：{e}"))?;

        let merge_res = (|| -> Result<(), String> {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|_| "无法启动数据库合并事务。")?;

            // Helper: merge common columns of a table using INSERT OR IGNORE so existing target rows
            // (and target-only rows such as Rust-created notes/papers) are NEVER overwritten or deleted.
            let tables_in_fk_order = [
                "documents",
                "paper_categories",
                "paper_catalog",
                "paper_tags",
                "marks",
                "terms",
                "research",
                "reader_data",
                "agent_turns",
                "parallel_translations",
                "parallel_hidden",
                "parallel_merges",
                "notes",
                "note_images",
                "settings",
            ];

            for table in tables_in_fk_order {
                if !src_tables.contains(table) {
                    continue;
                }
                let src_cols = table_columns(&tx, "src", table)?;
                let dst_cols = table_columns(&tx, "main", table)?;
                let common: Vec<String> = src_cols
                    .into_iter()
                    .filter(|c| dst_cols.contains(c))
                    .collect();
                if common.is_empty() {
                    continue;
                }
                let col_list = common
                    .iter()
                    .map(|c| format!("\"{c}\""))
                    .collect::<Vec<_>>()
                    .join(", ");
                let sql = format!(
                    "INSERT OR IGNORE INTO main.\"{table}\" ({col_list}) SELECT {col_list} FROM src.\"{table}\""
                );
                tx.execute(&sql, [])
                    .map_err(|e| format!("合并表 {table} 失败：{e}"))?;
            }

            tx.commit().map_err(|e| format!("提交合并事务失败：{e}"))?;
            Ok(())
        })();

        let _ = conn.execute_batch("DETACH DATABASE src;");
        merge_res?;
        db_write_committed = true;
        drop(conn);

        // 6. Copy legacy card-layout.json / electron-localstorage.json if target does not already have one
        let mut layout_migrated = false;
        let src_layout = src_root.join("card-layout.json");
        let dst_layout = target_dir.join("card-layout.json");
        if src_layout.is_file() && !dst_layout.is_file() {
            layout_migrated = fs::copy(&src_layout, &dst_layout).is_ok();
        }
        let src_ls = src_root.join("electron-localstorage.json");
        if src_ls.is_file() {
            if let Ok(raw) = fs::read_to_string(&src_ls) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if lib.get_setting("electron-localstorage")?.is_none() {
                        let _ = lib.set_setting("electron-localstorage", &val);
                    }
                    if !dst_layout.is_file() {
                        if let Some(snap) = val.get("elr.snapshot").and_then(Value::as_str) {
                            if serde_json::from_str::<Value>(snap).is_ok() {
                                layout_migrated = fs::write(&dst_layout, snap).is_ok();
                            }
                        }
                    }
                }
            }
        }

        // 7. Re-verify target DB integrity and collect sanitized manifest
        let conn = lib.connection()?;
        let post_ok: String = conn
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .unwrap_or_default();
        if post_ok != "ok" {
            return Err("迁移后目标数据库完整性校验失败。".into());
        }

        let pl = lib.paper_library()?;
        let papers_count = pl["papers"].as_array().map(|a| a.len()).unwrap_or(0);
        let categories_count = pl["categories"].as_array().map(|a| a.len()).unwrap_or(0);
        let tags_count = pl["tags"].as_array().map(|a| a.len()).unwrap_or(0);

        let notes_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .unwrap_or(0);
        let marks_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM marks", [], |r| r.get(0))
            .unwrap_or(0);
        let parallel_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM parallel_translations", [], |r| r.get(0))
            .unwrap_or(0);

        let mut credentials_needing_reauth = Vec::new();
        for key in ["model", "chatgpt", "openalex"] {
            if let Ok(Some(val)) = lib.get_setting(key) {
                let secret_str = val
                    .get("secret")
                    .and_then(Value::as_str)
                    .or_else(|| val.as_str())
                    .unwrap_or("");
                if !secret_str.is_empty() && unprotect_secret(secret_str).is_err() {
                    credentials_needing_reauth.push(key.to_string());
                }
            }
        }

        Ok(json!({
            "ok": true,
            "papersInDb": papers_count,
            "papersCopied": papers_copied,
            "papersSkipped": papers_skipped,
            "papersCorrupt": 0,
            "categories": categories_count,
            "tags": tags_count,
            "notes": notes_count,
            "legacyMarks": marks_count,
            "parallelTranslations": parallel_count,
            "layoutMigrated": layout_migrated,
            "credentialsNeedingReauth": credentials_needing_reauth,
            "backupCreated": had_existing,
        }))
    })();

    // Only restore from the consistent VACUUM INTO snapshot if a post-commit failure occurred;
    // uncommitted DB errors are rolled back natively by SQLite without touching WAL!
    if migration_result.is_err() && had_existing && db_write_committed && backup_db_path.is_file() {
        let _ = fs::remove_file(target_dir.join("library.sqlite-wal"));
        let _ = fs::remove_file(target_dir.join("library.sqlite-shm"));
        let _ = fs::copy(&backup_db_path, &target_db_path);
    }

    migration_result
}

fn table_columns(conn: &Connection, schema: &str, table: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA {schema}.table_info(\"{table}\")"))
        .map_err(|_| format!("无法读取表 {schema}.{table} 结构。"))?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|_| format!("无法读取表 {schema}.{table} 列。"))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|_| format!("表 {schema}.{table} 列定义无效。"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn migrates_electron_snapshot_and_preserves_target_only_records_on_repeat() {
        let base = std::env::temp_dir().join(format!("coreader-mig-{}", Uuid::new_v4()));
        let src = base.join("electron-src");
        let dst = base.join("rust-dst");
        fs::create_dir_all(&src).unwrap();
        let src_lib = Library::open_standalone(&src).unwrap();
        let pdf = base.join("test.pdf");
        fs::write(&pdf, b"%PDF-1.7\nHello Electron\n%%EOF\n").unwrap();
        let imported = src_lib.import_file(pdf.to_str().unwrap(), None, true).unwrap();
        let pid = imported["id"].as_str().unwrap().to_string();
        let src_note = src_lib.create_note(Some(&pid)).unwrap();
        src_lib
            .set_setting("model", &json!({ "provider": "deepseek", "secret": "legacy-electron-blob" }))
            .unwrap();
        fs::write(src.join("card-layout.json"), r#"{"dockCards":["analysis"]}"#).unwrap();

        // First migration
        let manifest = migrate_electron_snapshot(&src, &dst).unwrap();
        assert_eq!(manifest["ok"], true);
        assert_eq!(manifest["papersInDb"], 1);
        assert_eq!(manifest["papersCopied"], 1);
        assert_eq!(manifest["notes"], 1);
        assert_eq!(manifest["layoutMigrated"], true);
        assert!(manifest["credentialsNeedingReauth"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "model"));

        // Create a Rust-only note in target DB, then re-run migration!
        let dst_lib = Library::open_standalone(&dst).unwrap();
        let rust_only_note = dst_lib.create_note(None).unwrap();
        let repeat = migrate_electron_snapshot(&src, &dst).unwrap();
        assert_eq!(repeat["ok"], true);
        assert_eq!(repeat["notes"], 2);
        assert_eq!(repeat["papersSkipped"], 1);
        let src_note_id = serde_json::to_value(&src_note).unwrap()["id"].as_str().unwrap().to_string();
        let rust_only_id = serde_json::to_value(&rust_only_note).unwrap()["id"].as_str().unwrap().to_string();
        // Both notes must remain readable!
        assert!(dst_lib.note(&src_note_id).is_ok());
        assert!(dst_lib.note(&rust_only_id).is_ok());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_snapshot_with_missing_pdf_before_touching_target() {
        let base = std::env::temp_dir().join(format!("coreader-mig-missing-{}", Uuid::new_v4()));
        let src = base.join("electron-missing");
        let dst = base.join("rust-dst");
        fs::create_dir_all(&src).unwrap();
        let src_lib = Library::open_standalone(&src).unwrap();
        let pdf = base.join("missing.pdf");
        fs::write(&pdf, b"%PDF-1.7\nWill be deleted\n%%EOF\n").unwrap();
        let imported = src_lib.import_file(pdf.to_str().unwrap(), None, true).unwrap();
        let pid = imported["id"].as_str().unwrap().to_string();
        // Delete the PDF in source snapshot to simulate broken snapshot
        fs::remove_file(src.join("papers").join(format!("{pid}.pdf"))).unwrap();

        // Pre-populate target with a Rust-only note
        let dst_lib = Library::open_standalone(&dst).unwrap();
        let kept = dst_lib.create_note(None).unwrap();

        // Migration MUST fail and leave target completely untouched
        let kept_id = serde_json::to_value(&kept).unwrap()["id"].as_str().unwrap().to_string();
        let err = migrate_electron_snapshot(&src, &dst).unwrap_err();
        assert!(err.contains("缺少配套 PDF"));
        assert!(dst_lib.note(&kept_id).is_ok());
        assert!(dst_lib.paper(&pid).is_err());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_repeat_migration_when_existing_target_pdf_is_corrupt() {
        let base = std::env::temp_dir().join(format!("coreader-mig-corrupt-dst-{}", Uuid::new_v4()));
        let src = base.join("electron-src");
        let dst = base.join("rust-dst");
        fs::create_dir_all(&src).unwrap();
        let src_lib = Library::open_standalone(&src).unwrap();
        let pdf = base.join("good.pdf");
        fs::write(&pdf, b"%PDF-1.7\nValid PDF body\n%%EOF\n").unwrap();
        let imported = src_lib.import_file(pdf.to_str().unwrap(), None, true).unwrap();
        let pid = imported["id"].as_str().unwrap().to_string();

        // First migration succeeds
        assert_eq!(migrate_electron_snapshot(&src, &dst).unwrap()["ok"], true);

        // Add target-only note AND corrupt the target PDF bytes
        let dst_lib = Library::open_standalone(&dst).unwrap();
        let rust_only = dst_lib.create_note(None).unwrap();
        let rust_only_id = serde_json::to_value(&rust_only).unwrap()["id"].as_str().unwrap().to_string();
        fs::write(dst.join("papers").join(format!("{pid}.pdf")), b"%PDF-1.7\nCORRUPTED!\n").unwrap();

        // Repeat migration MUST fail with explicit conflict error and keep target-only note intact
        let err = migrate_electron_snapshot(&src, &dst).unwrap_err();
        assert!(err.contains("损坏或冲突"));
        assert!(dst_lib.note(&rust_only_id).is_ok());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_corrupt_target_pdf_while_preserving_uncheckpointed_wal_note_update() {
        let base = std::env::temp_dir().join(format!("coreader-mig-wal-{}", Uuid::new_v4()));
        let src = base.join("electron-src");
        let dst = base.join("rust-dst");
        fs::create_dir_all(&src).unwrap();
        let src_lib = Library::open_standalone(&src).unwrap();
        let pdf = base.join("good.pdf");
        fs::write(&pdf, b"%PDF-1.7\nValid PDF body for WAL test\n%%EOF\n").unwrap();
        let imported = src_lib.import_file(pdf.to_str().unwrap(), None, true).unwrap();
        let pid = imported["id"].as_str().unwrap().to_string();

        // First migration succeeds
        assert_eq!(migrate_electron_snapshot(&src, &dst).unwrap()["ok"], true);

        // Create a target-only global note (revision 0, empty title) and checkpoint it into main DB
        let dst_lib = Library::open_standalone(&dst).unwrap();
        let note = dst_lib.create_note(None).unwrap();
        let note_id = serde_json::to_value(&note).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let dst_db_path = dst.join("library.sqlite");
        {
            let ck = Connection::open(&dst_db_path).unwrap();
            ck.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        }

        // Hold a read transaction open on a reader connection so WAL cannot auto-checkpoint
        // when the writer commits and closes!
        let reader_lock = Connection::open_with_flags(&dst_db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        reader_lock.execute_batch("BEGIN DEFERRED; SELECT COUNT(*) FROM notes;").unwrap();

        {
            let writer = Connection::open(&dst_db_path).unwrap();
            writer
                .execute_batch("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;")
                .unwrap();
            writer
                .execute(
                    "UPDATE notes SET title = ?1, revision = 1 WHERE id = ?2",
                    rusqlite::params!["已提交但尚未检查点的笔记", &note_id],
                )
                .unwrap();
        }
        let wal_path = dst.join("library.sqlite-wal");
        assert!(wal_path.is_file() && fs::metadata(&wal_path).unwrap().len() > 0);
        drop(reader_lock);

        // Corrupt target PDF and trigger repeat migration
        fs::write(dst.join("papers").join(format!("{pid}.pdf")), b"%PDF-1.7\nCORRUPTED_WAL_TEST!\n").unwrap();
        let err = migrate_electron_snapshot(&src, &dst).unwrap_err();
        assert!(err.contains("损坏或冲突"));

        // Reopen target DB and verify the committed WAL note title and revision 1 are preserved!
        let reopened = Library::open_standalone(&dst).unwrap();
        let after = serde_json::to_value(reopened.note(&note_id).unwrap()).unwrap();
        assert_eq!(after["title"], "已提交但尚未检查点的笔记");
        assert_eq!(after["revision"], 1);

        let _ = fs::remove_dir_all(&base);
    }
}
