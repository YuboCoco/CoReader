use crate::{library::Library, library_ext::now_ms};
use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const LIMIT: usize = 2000;
const CONFLICT: &str = "这条备忘已更新或删除，请重新读取后再提交。";
const READ: &str = "无法读取日历备忘。";
const WRITE: &str = "无法保存日历备忘。";
const COLUMNS: &str = "id,local_day,body,done,created_ms,updated_ms,revision";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarMemo {
    id: String,
    local_day: String,
    body: String,
    done: bool,
    created_ms: i64,
    updated_ms: i64,
    revision: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewCalendarMemo {
    local_day: String,
    body: String,
}

#[derive(Deserialize)]
pub struct CalendarMemoRevision {
    id: String,
    revision: i64,
}

#[derive(Deserialize)]
pub struct UpdateCalendarMemo {
    #[serde(flatten)]
    key: CalendarMemoRevision,
    body: Option<String>,
    done: Option<bool>,
}

fn ordinal(day: &str) -> Option<i32> {
    let bytes = day.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes
            .iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
    {
        return None;
    }
    let year = day[..4].parse::<i32>().ok()?;
    let month = day[5..7].parse::<usize>().ok()?;
    let date = day[8..].parse::<i32>().ok()?;
    let leap = |year: i32| year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let lengths = [
        31,
        if leap(year) { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if year < 1 || !(1..=12).contains(&month) || !(1..=lengths[month - 1]).contains(&date) {
        return None;
    }
    let before = year - 1;
    Some(
        before * 365 + before / 4 - before / 100
            + before / 400
            + lengths[..month - 1].iter().sum::<i32>()
            + date,
    )
}

fn clean_body(body: &str) -> Result<&str, String> {
    let body = body.trim();
    if body.is_empty() || body.chars().count() > LIMIT {
        return Err("备忘正文须为 1 至 2000 个字符。".into());
    }
    Ok(body)
}

fn check_key(key: &CalendarMemoRevision) -> Result<(), String> {
    if key.revision < 1 || Uuid::parse_str(&key.id).is_err() {
        return Err("备忘标识或版本无效。".into());
    }
    Ok(())
}

fn read_row(row: &Row<'_>) -> rusqlite::Result<CalendarMemo> {
    Ok(CalendarMemo {
        id: row.get(0)?,
        local_day: row.get(1)?,
        body: row.get(2)?,
        done: row.get(3)?,
        created_ms: row.get(4)?,
        updated_ms: row.get(5)?,
        revision: row.get(6)?,
    })
}

impl Library {
    pub fn calendar_memos(&self, first: &str, end: &str) -> Result<Vec<CalendarMemo>, String> {
        let span = ordinal(end)
            .zip(ordinal(first))
            .map(|(end, first)| end - first);
        if !span.is_some_and(|span| (1..=42).contains(&span)) {
            return Err("备忘查询日期范围无效，最多 42 天。".into());
        }
        let db = self.connection()?;
        let mut statement = db
            .prepare(&format!(
                "SELECT {COLUMNS} FROM calendar_memos
            WHERE local_day >= ?1 AND local_day < ?2 ORDER BY local_day,done,created_ms,id"
            ))
            .map_err(|_| READ)?;
        let rows = statement
            .query_map(params![first, end], read_row)
            .map_err(|_| READ)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| READ)?;
        Ok(rows)
    }

    pub fn create_calendar_memo(&self, input: NewCalendarMemo) -> Result<CalendarMemo, String> {
        if ordinal(&input.local_day).is_none() {
            return Err("备忘日期无效。".into());
        }
        let body = clean_body(&input.body)?;
        let db = self.connection()?;
        db.query_row(
            &format!(
                "INSERT INTO calendar_memos(id,local_day,body,created_ms,updated_ms)
            VALUES (?1,?2,?3,?4,?4) RETURNING {COLUMNS}"
            ),
            params![Uuid::new_v4().to_string(), input.local_day, body, now_ms()],
            read_row,
        )
        .map_err(|_| WRITE.into())
    }

    pub fn update_calendar_memo(&self, input: UpdateCalendarMemo) -> Result<CalendarMemo, String> {
        check_key(&input.key)?;
        let body = input.body.as_deref().map(clean_body).transpose()?;
        if body.is_none() && input.done.is_none() {
            return Err("未提供备忘修改内容。".into());
        }
        let db = self.connection()?;
        db.query_row(
            &format!(
                "UPDATE calendar_memos SET body=COALESCE(?1,body), done=COALESCE(?2,done),
            updated_ms=?3, revision=revision+1 WHERE id=?4 AND revision=?5 RETURNING {COLUMNS}"
            ),
            params![body, input.done, now_ms(), input.key.id, input.key.revision],
            read_row,
        )
        .optional()
        .map_err(|_| WRITE)?
        .ok_or_else(|| CONFLICT.into())
    }

    pub fn delete_calendar_memo(&self, input: CalendarMemoRevision) -> Result<(), String> {
        check_key(&input)?;
        let changed = self
            .connection()?
            .execute(
                "DELETE FROM calendar_memos WHERE id=?1 AND revision=?2",
                params![input.id, input.revision],
            )
            .map_err(|_| "无法删除日历备忘。")?;
        if changed == 0 {
            return Err(CONFLICT.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_crud_conflicts_and_reopen() {
        let root = std::env::temp_dir().join(format!("calendar-{}", Uuid::new_v4()));
        let library = Library::open_standalone(&root).unwrap();
        assert!(library
            .calendar_memos("2028-02-01", "2028-03-01")
            .unwrap()
            .is_empty());
        let first = library
            .create_calendar_memo(NewCalendarMemo {
                local_day: "2028-02-29".into(),
                body: " \n读论文\n📚 ".into(),
            })
            .unwrap();
        let second = library
            .create_calendar_memo(NewCalendarMemo {
                local_day: "2028-03-01".into(),
                body: "第二条".into(),
            })
            .unwrap();
        let update = library
            .update_calendar_memo(UpdateCalendarMemo {
                key: CalendarMemoRevision {
                    id: first.id.clone(),
                    revision: 1,
                },
                body: None,
                done: Some(true),
            })
            .unwrap();
        assert_eq!(update.body, "读论文\n📚");
        assert!(update.done);
        assert_eq!(update.revision, 2);
        assert_eq!(
            library
                .delete_calendar_memo(CalendarMemoRevision {
                    id: first.id.clone(),
                    revision: 1
                })
                .unwrap_err(),
            CONFLICT
        );
        drop(library);
        let library = Library::open_standalone(&root).unwrap();
        assert_eq!(
            library
                .calendar_memos("2028-02-01", "2028-03-01")
                .unwrap()
                .len(),
            1
        );
        library
            .delete_calendar_memo(CalendarMemoRevision {
                id: first.id,
                revision: 2,
            })
            .unwrap();
        assert_eq!(
            library.calendar_memos("2028-03-01", "2028-03-02").unwrap()[0].id,
            second.id
        );
        assert!(library.calendar_memos("2028-02-01", "2028-04-01").is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn civil_date_and_unicode_length_validation() {
        assert_eq!(
            ordinal("2029-01-01").unwrap() - ordinal("2028-12-31").unwrap(),
            1
        );
        assert!(ordinal("2100-02-29").is_none());
        assert!(ordinal("2028-02-29").is_some());
        assert!(ordinal("2028-2-29").is_none());
        assert!(clean_body(&"📚".repeat(2000)).is_ok());
        assert!(clean_body(&"📚".repeat(2001)).is_err());
        assert!(clean_body("\r\n").is_err());
    }
}
