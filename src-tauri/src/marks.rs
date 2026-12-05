use crate::library::Library;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

#[derive(Deserialize)]
pub struct MarkInput {
    text: String,
    note: Option<String>,
    color: Option<String>,
    anchors: Vec<Anchor>,
}

#[derive(Deserialize, serde::Serialize)]
struct Anchor {
    page: u32,
    rects: Vec<Rect>,
}

#[derive(Deserialize, serde::Serialize)]
struct Rect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

impl Rect {
    fn valid(&self) -> bool {
        self.x >= 0.0
            && self.y >= 0.0
            && self.w > 0.0
            && self.h > 0.0
            && self.x + self.w <= 1.001
            && self.y + self.h <= 1.001
    }
}

impl Library {
    pub fn marks(&self, paper: &str) -> Result<Vec<Value>, String> {
        self.paper(paper)?;
        read_marks(&self.connection()?, paper)
    }

    pub fn add_mark(&self, paper: &str, input: MarkInput) -> Result<Vec<Value>, String> {
        let text = checked_text(&input.text, 6000)?;
        let note = input
            .note
            .as_deref()
            .map(|value| checked_text(value, 8000))
            .transpose()?;
        let color = input.color.as_deref().unwrap_or("yellow");
        if input.anchors.is_empty()
            || input.anchors.len() > 80
            || input
                .anchors
                .iter()
                .map(|anchor| anchor.rects.len())
                .sum::<usize>()
                > 5000
            || !["yellow", "green", "blue", "red"].contains(&color)
        {
            return Err("选区无效或超出范围。".into());
        }
        self.change_marks(paper, |marks, page_count| {
            let mut previous = 0;
            for anchor in &input.anchors {
                if anchor.page <= previous || anchor.page > page_count || anchor.rects.is_empty()
                    || !anchor.rects.iter().all(Rect::valid)
                {
                    return Err("选区坐标无效。".into());
                }
                previous = anchor.page;
            }
            let anchors = serde_json::to_value(input.anchors).map_err(|_| "无法编码选区。")?;
            let existing = marks.iter().position(|item| {
                item["text"] == text && item["anchors"] == anchors
                    && is_note(item) == note.is_some()
            });
            if let Some(index) = existing {
                match note {
                    Some(note) => marks[index]["note"] = json!(note),
                    None => marks[index]["color"] = json!(color),
                }
                return Ok(());
            }
            let id = Uuid::new_v4().to_string();
            let entry = match note {
                Some(note) => json!({ "id": id, "kind": "note", "hl": false, "text": text, "note": note, "anchors": anchors }),
                None => json!({ "id": id, "kind": "hl", "hl": true, "text": text, "note": "", "color": color, "anchors": anchors }),
            };
            marks.insert(0, entry);
            Ok(())
        })
    }

    pub fn edit_mark(&self, paper: &str, id: &str, note: &str) -> Result<Vec<Value>, String> {
        let note = checked_text(note, 8000)?;
        self.change_marks(paper, |marks, _| {
            let entry = marks
                .iter_mut()
                .find(|item| item["id"] == id && is_note(item))
                .ok_or("找不到这条批注。")?;
            entry["note"] = json!(note);
            Ok(())
        })
    }

    pub fn remove_mark(&self, paper: &str, id: &str) -> Result<Vec<Value>, String> {
        self.change_marks(paper, |marks, _| {
            marks.retain(|item| item["id"] != id);
            Ok(())
        })
    }

    fn change_marks(
        &self,
        paper: &str,
        change: impl FnOnce(&mut Vec<Value>, u32) -> Result<(), String>,
    ) -> Result<Vec<Value>, String> {
        self.paper(paper)?;
        let mut db = self.connection()?;
        let write = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "无法开始保存标记。")?;
        let page_count = write
            .query_row(
                "SELECT page_count FROM documents WHERE id=?1",
                [paper],
                |row| row.get(0),
            )
            .map_err(|_| "无法读取论文页数。")?;
        let mut marks = read_marks(&write, paper)?;
        change(&mut marks, page_count)?;
        let payload = serde_json::to_string(&marks).map_err(|_| "无法编码标记。")?;
        if payload.encode_utf16().count() > 24_000_000 {
            return Err("这份文献记录超过保存上限。".into());
        }
        write.execute("INSERT INTO reader_data(paper,kind,payload) VALUES (?1,'marks',?2) ON CONFLICT(paper,kind) DO UPDATE SET payload=excluded.payload", params![paper, payload])
            .map_err(|_| "无法保存标记。")?;
        write.commit().map_err(|_| "无法保存标记。")?;
        Ok(marks)
    }
}

fn checked_text(value: &str, limit: usize) -> Result<&str, String> {
    let value = value.trim();
    if value.is_empty() || value.encode_utf16().count() > limit {
        return Err("标记文字为空或超过长度限制。".into());
    }
    Ok(value)
}

fn is_note(value: &Value) -> bool {
    match value["kind"].as_str() {
        Some("note") => true,
        Some("hl" | "highlight") => false,
        _ => value["note"]
            .as_str()
            .is_some_and(|note| !note.trim().is_empty()),
    }
}

fn read_marks(db: &Connection, paper: &str) -> Result<Vec<Value>, String> {
    let saved: Option<String> = db
        .query_row(
            "SELECT payload FROM reader_data WHERE paper=?1 AND kind='marks'",
            [paper],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| "无法读取标记。")?;
    if let Some(saved) = saved {
        let mut marks: Vec<Value> =
            serde_json::from_str(&saved).map_err(|_| "旧标记的格式无效。")?;
        let mut ids: std::collections::HashSet<String> = marks
            .iter()
            .filter_map(|mark| mark["id"].as_str().map(str::to_owned))
            .collect();
        for (index, value) in marks
            .iter_mut()
            .enumerate()
            .filter(|(_, value)| value.is_object())
        {
            if value["id"].as_str().is_none_or(str::is_empty) {
                let mut id = format!("legacy-{index}");
                while !ids.insert(id.clone()) {
                    id.push('-');
                }
                value["id"] = json!(id);
            }
        }
        return Ok(marks);
    }
    let mut query = db.prepare("SELECT id,page,kind,quote,note,rects FROM marks WHERE paper=?1 ORDER BY page,created,id")
        .map_err(|_| "无法读取旧版标记。")?;
    let entries = query
        .query_map([paper], |row| {
            let id = row.get::<_, String>(0)?;
            let page = row.get::<_, u32>(1)?;
            let note = row.get::<_, String>(2)? == "note";
            let text = row.get::<_, String>(3)?;
            let body = row.get::<_, String>(4)?;
            let rects = row.get::<_, String>(5)?;
            Ok((id, page, note, text, body, rects))
        })
        .map_err(|_| "无法读取旧版标记。")?;
    entries.map(|row| {
        let (id, page, note, text, body, rects) = row.map_err(|_| "旧版标记无效。")?;
        let rects: Value = serde_json::from_str(&rects).map_err(|_| "旧标记的坐标无效。")?;
        Ok(json!({"id":id,"page":page,"kind":if note {"note"} else {"hl"},"hl":!note,"text":text,"note":body,"rects":rects}))
    }).collect()
}
