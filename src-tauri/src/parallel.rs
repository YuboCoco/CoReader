use crate::library::Library;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Deserialize, Serialize)]
pub struct Paragraph {
    page: u32,
    index: u32,
    source: String,
}

#[derive(Deserialize)]
#[serde(tag = "action", content = "entry", rename_all = "lowercase")]
pub enum Edit {
    Hide(Paragraph),
    Restore(Paragraph),
    Unmerge(Paragraph),
    Merge([Paragraph; 2]),
}

#[derive(Serialize)]
pub struct Translation {
    index: u32,
    source: String,
    text: String,
    model: String,
    translated: u64,
}

#[derive(Serialize)]
struct Merged {
    #[serde(flatten)]
    paragraph: Paragraph,
    batch: String,
    text: String,
    model: String,
}

#[derive(Serialize)]
pub struct Edits {
    hidden: Vec<Paragraph>,
    merged: Vec<Merged>,
}

const READ_ERROR: &str = "无法读取对照译文记录。";
const WRITE_ERROR: &str = "无法保存段落操作。";

impl Library {
    pub fn translations(&self, paper: &str, page: u32) -> Result<Vec<Translation>, String> {
        self.paper(paper)?;
        if !(1..=20_000).contains(&page) {
            return Err("无效的 PDF 页码。".into());
        }
        let db = self.connection()?;
        let mut query = db.prepare("SELECT paragraph,source,text,model,translated FROM parallel_translations WHERE paper=?1 AND page=?2 ORDER BY paragraph")
            .map_err(|_| READ_ERROR)?;
        let rows = query
            .query_map(params![paper, page], |row| {
                Ok(Translation {
                    index: row.get(0)?,
                    source: row.get(1)?,
                    text: row.get(2)?,
                    model: row.get(3)?,
                    translated: row.get(4)?,
                })
            })
            .map_err(|_| READ_ERROR)?;
        rows.collect::<Result<_, _>>()
            .map_err(|_| READ_ERROR.into())
    }

    pub fn parallel_edits(&self, paper: &str) -> Result<Edits, String> {
        self.paper(paper)?;
        read_edits(&self.connection()?, paper).map_err(|_| READ_ERROR.into())
    }

    pub fn edit_parallel(&self, paper: &str, edit: Edit) -> Result<Edits, String> {
        self.paper(paper)?;
        let mut db = self.connection()?;
        let write = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| WRITE_ERROR)?;
        match edit {
            Edit::Hide(part) => {
                part.validate()?;
                write.execute("INSERT OR IGNORE INTO parallel_hidden(paper,page,paragraph,source) VALUES (?1,?2,?3,?4)", part.key(paper)).map_err(|_| WRITE_ERROR)?;
            }
            Edit::Restore(part) => {
                part.validate()?;
                write.execute("DELETE FROM parallel_hidden WHERE paper=?1 AND page=?2 AND paragraph=?3 AND source=?4", part.key(paper)).map_err(|_| WRITE_ERROR)?;
            }
            Edit::Unmerge(part) => {
                part.validate()?;
                write.execute("DELETE FROM parallel_merges WHERE paper=?1 AND batch=(SELECT batch FROM parallel_merges WHERE paper=?1 AND page=?2 AND paragraph=?3 AND source=?4)", part.key(paper)).map_err(|_| WRITE_ERROR)?;
            }
            Edit::Merge(parts) => merge_existing(&write, paper, parts)?,
        }
        let result = read_edits(&write, paper).map_err(|_| READ_ERROR)?;
        write.commit().map_err(|_| WRITE_ERROR)?;
        Ok(result)
    }
}

impl Paragraph {
    fn validate(&self) -> Result<(), String> {
        if !(1..=20_000).contains(&self.page)
            || self.index > 40_001
            || self.source.trim().is_empty()
            || self.source.encode_utf16().count() > 6000
        {
            return Err("无效的译文段落。".into());
        }
        Ok(())
    }

    fn key<'a>(&'a self, paper: &'a str) -> impl rusqlite::Params + 'a {
        (paper, self.page, self.index, self.source.as_str())
    }
}

fn read_edits(db: &Connection, paper: &str) -> rusqlite::Result<Edits> {
    let paragraph = |row: &rusqlite::Row| {
        Ok(Paragraph {
            page: row.get(0)?,
            index: row.get(1)?,
            source: row.get(2)?,
        })
    };
    let mut hidden = db.prepare(
        "SELECT page,paragraph,source FROM parallel_hidden WHERE paper=?1 ORDER BY page,paragraph",
    )?;
    let hidden = hidden
        .query_map([paper], paragraph)?
        .collect::<Result<_, _>>()?;
    let mut merged = db.prepare("SELECT page,paragraph,source,batch,text,model FROM parallel_merges WHERE paper=?1 ORDER BY page,paragraph")?;
    let merged = merged
        .query_map([paper], |row| {
            Ok(Merged {
                paragraph: paragraph(row)?,
                batch: row.get(3)?,
                text: row.get(4)?,
                model: row.get(5)?,
            })
        })?
        .collect::<Result<_, _>>()?;
    Ok(Edits { hidden, merged })
}

fn merge_existing(db: &Connection, paper: &str, parts: [Paragraph; 2]) -> Result<(), String> {
    if parts[0].page.abs_diff(parts[1].page) != 1 {
        return Err("请选择相邻两页中的续段。".into());
    }
    let batch = Uuid::new_v4().to_string();
    for part in parts {
        part.validate()?;
        let occupied: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM parallel_hidden WHERE paper=?1 AND page=?2 AND paragraph=?3 AND source=?4 UNION ALL SELECT 1 FROM parallel_merges WHERE paper=?1 AND page=?2 AND paragraph=?3 AND source=?4)", part.key(paper), |row| row.get(0)).map_err(|_| READ_ERROR)?;
        if occupied {
            return Err("选中段落已删除或已合并。".into());
        }
        let translation: Option<(String, String)> = db.query_row(
            "SELECT text,model FROM parallel_translations WHERE paper=?1 AND page=?2 AND source=?4 AND (paragraph=?3 OR (SELECT count(*) FROM parallel_translations WHERE paper=?1 AND page=?2 AND source=?4)=1)",
            part.key(paper), |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional().map_err(|_| READ_ERROR)?;
        let (text, model) = translation
            .filter(|(text, _)| !text.trim().is_empty())
            .ok_or("两段都需要已有译文才能合并。")?;
        db.execute("INSERT INTO parallel_merges(paper,page,paragraph,source,batch,text,model) VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![paper, part.page, part.index, part.source, batch, text, model]).map_err(|_| WRITE_ERROR)?;
    }
    Ok(())
}
