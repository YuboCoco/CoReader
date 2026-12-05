use crate::{
    crypto::hex_encode,
    library::Library,
    note_content::{clip, image_id, image_ids, validate, whitespace},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;
use sha2::{Digest, Sha256};

const MISSING: &str = "这条笔记已不存在。";
const STORAGE: &str = "无法读写笔记。";
const FIELDS: &str =
    "id,paper,paper_title,page,in_global,title,preview,updated,revision,format_version";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    id: String,
    paper: Option<String>,
    paper_title: String,
    page: Option<u32>,
    in_global: bool,
    title: String,
    preview: String,
    updated: i64,
    revision: i64,
    format_version: u32,
}

#[derive(Debug, Serialize)]
pub struct Note {
    #[serde(flatten)]
    summary: Summary,
    body: Value,
}

#[derive(Deserialize)]
pub struct NoteInput {
    revision: i64,
    page: Option<u32>,
    title: String,
    body: Value,
}

impl Library {
    pub fn add_note_image(&self, note: &str, encoded: &str) -> Result<String, String> {
        if encoded.len() > 11_184_812 { return Err("图片超过 8 MiB。".into()); }
        let bytes = STANDARD.decode(encoded).map_err(|_| "图片无效。")?;
        if bytes.len() > 8 * 1024 * 1024 { return Err("图片超过 8 MiB。".into()); }
        let (ext, mime) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") { ("png", "image/png") }
        else if bytes.starts_with(&[0xff, 0xd8, 0xff]) { ("jpg", "image/jpeg") }
        else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") { ("gif", "image/gif") }
        else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") { ("webp", "image/webp") }
        else { return Err("请选择 PNG、JPEG、GIF 或 WebP 图片。".into()); };
        let id = format!("{}.{ext}", hex_encode(&Sha256::digest(&bytes)));
        let db = self.connection()?;
        read_note(&db, note)?;
        db.execute("INSERT OR IGNORE INTO note_images VALUES (?1,?2,?3,?4)", params![note, id, mime, bytes])
            .map_err(|_| STORAGE)?;
        Ok(id)
    }

    pub fn note_image_data(&self, note: &str, id: &str) -> Result<String, String> {
        let (mime, bytes) = read_image(&self.connection()?, note, id)?;
        Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
    }

    pub fn export_note_images(&self, note: &str, output: &Path) -> Result<(), String> {
        let db = self.connection()?;
        let record = read_note(&db, note)?;
        let ids = image_ids(&record.body);
        if ids.is_empty() { return Ok(()); }
        let parent = output.parent().ok_or("无效的导出位置。")?.canonicalize().map_err(|_| STORAGE)?;
        let folder = parent.join("note-assets");
        fs::create_dir_all(&folder).map_err(|_| STORAGE)?;
        if folder.canonicalize().map_err(|_| STORAGE)? != folder { return Err("笔记图片导出目录无效。".into()); }
        for id in ids {
            let (_, bytes) = read_image(&db, note, id)?;
            let destination = folder.join(id);
            match OpenOptions::new().write(true).create_new(true).open(&destination) {
                Ok(mut file) => file.write_all(&bytes).map_err(|_| STORAGE)?,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists
                    && fs::read(&destination).is_ok_and(|old| old == bytes) => {},
                Err(_) => return Err("无法导出笔记图片。".into()),
            }
        }
        Ok(())
    }
    pub fn markdown_directory(&self) -> Result<PathBuf, String> {
        let path = self.root().join("exports");
        fs::create_dir_all(&path).map_err(|_| "无法建立 Markdown 导出目录。")?;
        let canonical = path
            .canonicalize()
            .map_err(|_| "无法打开 Markdown 导出目录。")?;
        if canonical.parent() != Some(self.root()) {
            return Err("Markdown 导出目录无效。".into());
        }
        Ok(canonical)
    }

    pub fn notes(&self, paper: Option<&str>) -> Result<Vec<Summary>, String> {
        if let Some(paper) = paper {
            self.paper(paper)?;
        }
        let connection = self.connection()?;
        let filter = if paper.is_some() {
            "paper=?1"
        } else {
            "in_global=1"
        };
        let mut query = connection
            .prepare(&format!(
                "SELECT {FIELDS} FROM notes WHERE {filter} ORDER BY updated DESC,id DESC"
            ))
            .map_err(|_| STORAGE)?;
        let rows = query
            .query_map(rusqlite::params_from_iter(paper), summary)
            .map_err(|_| STORAGE)?;
        rows.collect::<Result<_, _>>().map_err(|_| STORAGE.into())
    }

    pub fn note(&self, id: &str) -> Result<Note, String> {
        read_note(&self.connection()?, id)
    }

    pub fn create_note(&self, paper: Option<&str>) -> Result<Note, String> {
        let source = paper.map(|paper| self.paper(paper)).transpose()?;
        let connection = self.connection()?;
        let paper_title =
            if let Some(record) = source {
                connection.query_row(
                "SELECT json_extract(metadata, '$.title') FROM paper_catalog WHERE paper=?1",
                [&record.id], |row| row.get::<_, Option<String>>(0),
            ).optional().map_err(|_| STORAGE)?.flatten().filter(|title| !title.is_empty())
                .unwrap_or(record.name)
            } else {
                String::new()
            };
        let id = Uuid::new_v4().to_string();
        let time = now()?;
        let body = json!({"type":"doc","content":[{"type":"paragraph"}]}).to_string();
        connection.execute(
            "INSERT INTO notes (id,paper,paper_title,in_global,title,body,preview,created,updated) VALUES (?1,?2,?3,?4,'',?5,'',?6,?6)",
            params![id, paper, paper_title, paper.is_none(), body, time],
        ).map_err(|_| STORAGE)?;
        read_note(&connection, &id)
    }

    pub fn save_note(&self, id: &str, input: NoteInput) -> Result<Note, String> {
        let (body, preview) = validate(&input.body)?;
        let mut connection = self.connection()?;
        let write = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| STORAGE)?;
        let current = read_note(&write, id)?;
        for image in image_ids(&body) {
            let exists = write.query_row("SELECT 1 FROM note_images WHERE note=?1 AND id=?2", params![id, image], |_| Ok(()))
                .optional().map_err(|_| STORAGE)?;
            if exists.is_none() { return Err("找不到笔记图片。".into()); }
        }
        if input.revision != current.summary.revision {
            return Err("笔记已有更新，请保留草稿后重新打开。".into());
        }
        if input
            .page
            .is_some_and(|page| current.summary.paper.is_none() || !(1..=20_000).contains(&page))
        {
            return Err("无效的论文页码。".into());
        }
        write.execute(
            "UPDATE notes SET title=?1,body=?2,preview=?3,page=?4,updated=?5,revision=revision+1 WHERE id=?6",
            params![clip(input.title.trim_matches(whitespace), 200), body.to_string(), preview, input.page, now()?, id],
        ).map_err(|_| STORAGE)?;
        let saved = read_note(&write, id)?;
        write.commit().map_err(|_| STORAGE)?;
        Ok(saved)
    }

    pub fn set_note_global(&self, id: &str, enabled: bool) -> Result<Note, String> {
        let mut connection = self.connection()?;
        let write = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| STORAGE)?;
        if read_note(&write, id)?.summary.paper.is_none() {
            return Err("只有本文笔记可以加入或移出全局。".into());
        }
        write
            .execute(
                "UPDATE notes SET in_global=?1 WHERE id=?2",
                params![enabled, id],
            )
            .map_err(|_| STORAGE)?;
        let note = read_note(&write, id)?;
        write.commit().map_err(|_| STORAGE)?;
        Ok(note)
    }

    pub fn delete_note(&self, id: &str) -> Result<(), String> {
        if self
            .connection()?
            .execute("DELETE FROM notes WHERE id=?1", [id])
            .map_err(|_| STORAGE)?
            == 0
        {
            return Err(MISSING.into());
        }
        Ok(())
    }
}

fn read_image(db: &Connection, note: &str, id: &str) -> Result<(String, Vec<u8>), String> {
    if !image_id(id) { return Err("无效的笔记图片。".into()); }
    db.query_row("SELECT mime, bytes FROM note_images WHERE note=?1 AND id=?2", params![note, id],
        |row| Ok((row.get(0)?, row.get(1)?))).optional().map_err(|_| STORAGE)?
        .ok_or_else(|| "找不到笔记图片。".into())
}

fn now() -> Result<i64, &'static str> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| STORAGE)?
        .as_millis();
    i64::try_from(millis).map_err(|_| STORAGE)
}

fn summary(row: &Row<'_>) -> rusqlite::Result<Summary> {
    Ok(Summary {
        id: row.get(0)?,
        paper: row.get(1)?,
        paper_title: row.get(2)?,
        page: row.get(3)?,
        in_global: row.get(4)?,
        title: row.get(5)?,
        preview: row.get(6)?,
        updated: row.get(7)?,
        revision: row.get(8)?,
        format_version: row.get(9)?,
    })
}

fn read_note(connection: &Connection, id: &str) -> Result<Note, String> {
    let (summary, body): (Summary, String) = connection
        .query_row(
            &format!("SELECT {FIELDS}, body FROM notes WHERE id=?1"),
            [id],
            |row| Ok((summary(row)?, row.get(10)?)),
        )
        .optional()
        .map_err(|_| STORAGE)?
        .ok_or(MISSING)?;
    let body = serde_json::from_str(&body).map_err(|_| "笔记正文无法读取。")?;
    Ok(Note { summary, body })
}

pub fn export_name(title: &str, markdown: &str) -> Result<String, String> {
    if title.encode_utf16().count() > 200 || markdown.is_empty() || markdown.len() > 8_000_000 {
        return Err("无法导出这条笔记。".into());
    }
    let clean: String = title
        .chars()
        .filter(|ch| {
            !matches!(
                ch,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\0'..='\x1f'
            )
        })
        .collect();
    let mut name: String = clean
        .trim_matches(whitespace)
        .trim_end_matches(['.', ' '])
        .chars()
        .take(60)
        .collect();
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let device = matches!(base.as_str(), "con" | "prn" | "aux" | "nul")
        || ["com", "lpt"].iter().any(|prefix| {
            base.strip_prefix(prefix).is_some_and(|suffix| {
                "123456789¹²³"
                    .chars()
                    .any(|digit| suffix == digit.to_string())
            })
        });
    name.truncate(name.trim_end_matches(['.', ' ']).len());
    if name.is_empty() || device {
        name = "未命名笔记".into();
    }
    if !name.to_ascii_lowercase().ends_with(".md") {
        name.push_str(".md");
    }
    Ok(name)
}

pub fn write_markdown(path: &Path, markdown: &str) -> Result<(), String> {
    let parent = path.parent().ok_or("无效的导出位置。")?;
    let temp = parent.join(format!(".coreader-{}.tmp", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|_| "无法写入 Markdown 文件。")?;
    let written = file
        .write_all(markdown.as_bytes())
        .and_then(|_| file.sync_all());
    drop(file);
    let replaced = written.and_then(|_| fs::rename(&temp, path));
    if replaced.is_err() {
        let _ = fs::remove_file(&temp);
    }
    replaced.map_err(|_| "无法写入 Markdown 文件。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_export_preserves_utf8_and_replaces_the_selected_file() {
        let body = "# 文献笔记\n\n第 2 页\n";
        assert_eq!(export_name("CON.md", body).unwrap(), "未命名笔记.md");
        assert_eq!(export_name("Review.MD", body).unwrap(), "Review.MD");
        assert!(export_name("Review", "").is_err());
        let path = std::env::temp_dir().join(format!("coreader-note-{}.md", Uuid::new_v4()));
        fs::write(&path, b"old").unwrap();
        let result = write_markdown(&path, body)
            .and_then(|_| fs::read_to_string(&path).map_err(|error| error.to_string()));
        fs::remove_file(path).unwrap();
        assert_eq!(result.unwrap(), body);
    }
}
