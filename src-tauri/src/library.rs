use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

const MARKER: &str = "coreader-tauri-preview-v1";
const MAX_RANGE: u64 = 512 * 1024;

#[derive(Debug, PartialEq, Serialize)]
pub struct Paper {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub page: u32,
    pub zoom: f64,
}

#[derive(Clone)]
pub struct Library {
    root: PathBuf,
}

impl Library {
    pub fn open(root: &Path) -> Result<Self, String> {
        Self::open_with_options(root, true)
    }

    pub fn open_standalone(root: &Path) -> Result<Self, String> {
        fs::create_dir_all(root).map_err(|_| "无法创建应用数据目录")?;
        Self::open_with_options(root, false)
    }

    fn open_with_options(root: &Path, require_marker: bool) -> Result<Self, String> {
        let root = root.canonicalize().map_err(|_| "预览数据目录不可用")?;
        if require_marker
            && fs::read_to_string(root.join(".coreader-tauri-preview"))
                .ok()
                .as_deref()
                .map(str::trim)
                != Some(MARKER)
        {
            return Err("请选择已初始化的隔离测试库".into());
        }
        let papers_dir = root.join("papers");
        fs::create_dir_all(&papers_dir).map_err(|_| "无法创建论文目录")?;
        // Clean up any stale .part temp files left from interrupted imports.
        if let Ok(entries) = fs::read_dir(&papers_dir) {
            for entry in entries.flatten() {
                if entry
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".part")
                {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        let db_path = root.join("library.sqlite");
        if require_marker && !db_path.exists() {
            return Err("测试库数据库不存在".into());
        }
        let library = Self { root };
        library.ensure_schema()?;
        Ok(library)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn connection(&self) -> Result<Connection, String> {
        let db_path = self.root.join("library.sqlite");
        let connection = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(|_| "无法打开测试库数据库")?;
        connection
            .busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|_| "测试库数据库无法配置")?;
        let _ = connection.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
        Ok(connection)
    }

    pub fn list(&self) -> Result<Vec<Paper>, String> {
        let connection = self.connection()?;
        let mut query = connection
            .prepare("SELECT id,name,size,page,zoom FROM documents ORDER BY touched DESC,id")
            .map_err(|_| "无法查询论文库")?;
        let rows = query
            .query_map([], paper_from_row)
            .map_err(|_| "无法读取论文库")?;
        rows.collect::<Result<_, _>>()
            .map_err(|_| "测试库论文记录无效".into())
    }

    pub fn paper(&self, id: &str) -> Result<Paper, String> {
        validate_id(id)?;
        self.connection()?
            .query_row(
                "SELECT id,name,size,page,zoom FROM documents WHERE id=?1",
                [id],
                paper_from_row,
            )
            .optional()
            .map_err(|_| "无法读取论文记录")?
            .ok_or_else(|| "论文不存在".into())
    }

    pub fn open_paper(&self, id: &str) -> Result<Paper, String> {
        let paper = self.paper(id)?;
        self.connection()?
            .execute(
                "UPDATE documents SET opened=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE id=?1",
                [id],
            )
            .map_err(|_| "无法更新最近阅读记录")?;
        Ok(paper)
    }

    pub fn position(&self, id: &str, page: u32, zoom: f64, page_count: u32) -> Result<(), String> {
        validate_id(id)?;
        if page == 0 || page > page_count || !(0.25..=6.0).contains(&zoom) {
            return Err("阅读位置无效".into());
        }
        let count = self
            .connection()?
            .execute(
                "UPDATE documents SET page=?1,zoom=?2,page_count=?3 WHERE id=?4",
                params![page, zoom, page_count, id],
            )
            .map_err(|_| "无法保存阅读位置")?;
        if count == 0 {
            return Err("论文不存在".into());
        }
        Ok(())
    }

    pub fn document_path(&self, id: &str) -> Result<PathBuf, String> {
        self.paper(id)?;
        let directory = self
            .root
            .join("papers")
            .canonicalize()
            .map_err(|_| "论文目录不可用")?;
        let path = directory
            .join(format!("{id}.pdf"))
            .canonicalize()
            .map_err(|_| "论文文件不可用")?;
        if directory.parent() != Some(self.root.as_path())
            || path.parent() != Some(directory.as_path())
        {
            return Err("论文文件路径无效".into());
        }
        Ok(path)
    }

    pub fn read_range(&self, id: &str, offset: u64, length: u64) -> Result<Vec<u8>, String> {
        if !(1..=MAX_RANGE).contains(&length) {
            return Err("PDF 读取范围无效".into());
        }
        let mut file = File::open(self.document_path(id)?).map_err(|_| "无法读取论文文件")?;
        let size = file.metadata().map_err(|_| "无法读取论文大小")?.len();
        if offset.checked_add(length).is_none_or(|end| end > size) {
            return Err("PDF 读取范围无效".into());
        }
        let mut bytes = vec![0; length as usize];
        file.seek(SeekFrom::Start(offset))
            .and_then(|_| file.read_exact(&mut bytes))
            .map_err(|_| "无法读取 PDF 数据")?;
        Ok(bytes)
    }
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.len() == 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Ok(())
    } else {
        Err("论文编号无效".into())
    }
}

fn paper_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Paper> {
    Ok(Paper {
        id: row.get(0)?,
        name: row.get(1)?,
        size: row.get(2)?,
        page: row.get(3)?,
        zoom: row.get(4)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_existing_schema_and_preserves_unrelated_data() {
        let name = format!("coreader-preview-lib-{}", std::process::id());
        let root = std::env::temp_dir().join(name);
        fs::create_dir(&root).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(root.clone());
        assert!(Library::open(&root).is_err());
        fs::write(root.join(".coreader-tauri-preview"), MARKER).unwrap();
        fs::create_dir(root.join("papers")).unwrap();
        let id = "a".repeat(64);
        let path = root.join("library.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE documents(id TEXT PRIMARY KEY,name TEXT,size INTEGER,page INTEGER,zoom REAL,page_count INTEGER,touched INTEGER);
          CREATE TABLE notes(id TEXT PRIMARY KEY,body TEXT); INSERT INTO notes VALUES ('kept','example');").unwrap();
        db.execute(
            "INSERT INTO documents VALUES (?1,'Example',8,1,1.0,5,42)",
            [&id],
        )
        .unwrap();
        drop(db);
        fs::write(root.join("papers").join(format!("{id}.pdf")), b"%PDF-1.5").unwrap();
        let library = Library::open(&root).unwrap();
        assert_eq!(library.list().unwrap()[0].id, id);
        assert_eq!(library.read_range(&id, 0, 4).unwrap(), b"%PDF");
        assert!(library.read_range(&id, 7, 2).is_err());
        assert!(library.read_range("../sample", 0, 4).is_err());
        assert!(library.position(&id, 6, 1.5, 5).is_err());
        library.position(&id, 4, 1.5, 5).unwrap();
        let paper = Library::open(&root).unwrap().paper(&id).unwrap();
        assert_eq!((paper.page, paper.zoom), (4, 1.5));
        let db = Connection::open(path).unwrap();
        let row: (u32, String) = db
            .query_row("SELECT touched,body FROM documents,notes", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(row, (42, "example".to_owned()));
    }
}
