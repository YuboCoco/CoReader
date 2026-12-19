use crate::library::Library;
use crate::library_ext::{format_utc_iso_ms, now_ms};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::time::Instant;
use uuid::Uuid;

const DAY: i64 = 86_400_000;
const MAX_GAP: i64 = 8_000;
const CHECKPOINT: i64 = 28_000;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Action {
    Start,
    Pulse,
    Stop,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingTick {
    paper: String,
    session: String,
    sequence: u32,
    action: Action,
    offset_minutes: i32,
}

#[derive(Clone, Copy)]
struct Sample {
    wall: i64,
    mono: Instant,
    offset: i32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Interval {
    date: String,
    start: i64,
    end: i64,
    millis: i64,
}

struct Session {
    owner: String,
    paper: String,
    token: Uuid,
    sequence: u32,
    previous: Sample,
    intervals: Vec<Interval>,
    millis: i64,
}

#[derive(Default)]
pub struct ReadingClock {
    active: Option<Session>,
}

fn iso_day(epoch: i64, offset: i32) -> String {
    format_utc_iso_ms((epoch + i64::from(offset) * 60_000).max(0) as u64)[..10].to_owned()
}

fn valid_day(value: &str) -> bool {
    let parts: Vec<_> = value.split('-').collect();
    if value.len() != 10 || parts.iter().map(|part| part.len()).collect::<Vec<_>>() != [4, 2, 2] {
        return false;
    }
    let Ok(numbers) = parts
        .iter()
        .map(|part| part.parse::<u32>())
        .collect::<Result<Vec<_>, _>>()
    else {
        return false;
    };
    let (year, month, day) = (numbers[0], numbers[1], numbers[2]);
    let max = match month {
        2 => {
            28 + u32::from(
                year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)),
            )
        }
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => 0,
    };
    year >= 1970 && day > 0 && day <= max
}

fn intervals(previous: Sample, current: Sample) -> Vec<Interval> {
    let elapsed = current
        .mono
        .saturating_duration_since(previous.mono)
        .as_millis() as i64;
    let wall = current.wall - previous.wall;
    if elapsed <= 0
        || wall <= 0
        || elapsed > MAX_GAP
        || wall > MAX_GAP
        || (elapsed - wall).abs() > 1_500
    {
        return Vec::new();
    }
    let start = previous.wall;
    let end = current.wall;
    let first = iso_day(start, previous.offset);
    let last = iso_day(end, current.offset);
    let millis = elapsed.min(wall);
    if first == last {
        return vec![Interval {
            date: first,
            start,
            end,
            millis,
        }];
    }
    let offset = i64::from(current.offset) * 60_000;
    let civil_midnight = (end + offset).div_euclid(DAY) * DAY - offset;
    // If the offset jumps at local midnight, the new zone may skip or repeat
    // midnight itself. A modern zone transition falls on a UTC minute boundary.
    let transition = end.div_euclid(60_000) * 60_000;
    let split = if previous.offset != current.offset && transition > start {
        transition
    } else {
        civil_midnight
    }
    .clamp(start, end);
    let first_ms = millis * (split - start) / wall;
    [
        Interval {
            date: first,
            start,
            end: split,
            millis: first_ms,
        },
        Interval {
            date: last,
            start: split,
            end,
            millis: millis - first_ms,
        },
    ]
    .into_iter()
    .filter(|part| part.millis > 0)
    .collect()
}

impl Session {
    fn observe(&mut self, sample: Sample) {
        for interval in intervals(self.previous, sample) {
            self.millis += interval.millis;
            if let Some(last) = self
                .intervals
                .last_mut()
                .filter(|last| last.date == interval.date && last.end == interval.start)
            {
                last.end = interval.end;
                last.millis += interval.millis;
            } else {
                self.intervals.push(interval);
            }
        }
        self.previous = sample;
    }

    fn flush(&mut self, library: &Library) -> Result<(), String> {
        library.save_reading_intervals(&self.paper, self.token, self.sequence, &self.intervals)?;
        self.intervals.clear();
        self.millis = 0;
        Ok(())
    }
}

impl ReadingClock {
    pub fn suspend(
        &mut self,
        library: &Library,
        owner: &str,
        mono: Instant,
        wall: i64,
    ) -> Result<(), String> {
        if !self
            .active
            .as_ref()
            .is_some_and(|clock| clock.owner == owner && clock.previous.mono <= mono)
        {
            return Ok(());
        }
        if let Some(mut clock) = self.active.take() {
            let offset = clock.previous.offset;
            clock.observe(Sample { mono, wall, offset });
            if !clock.intervals.is_empty() {
                clock.sequence = clock.sequence.saturating_add(1);
                clock.flush(library)?;
            }
        }
        Ok(())
    }

    pub fn tick(
        &mut self,
        library: &Library,
        owner: &str,
        focused: bool,
        input: ReadingTick,
    ) -> Result<bool, String> {
        let sample = Sample {
            wall: now_ms(),
            mono: Instant::now(),
            offset: input.offset_minutes,
        };
        self.sample(library, owner, focused, input, sample)
    }

    fn sample(
        &mut self,
        library: &Library,
        owner: &str,
        focused: bool,
        input: ReadingTick,
        sample: Sample,
    ) -> Result<bool, String> {
        if !valid_paper(&input.paper)
            || input.sequence == 0
            || !(-840..=840).contains(&input.offset_minutes)
        {
            return Err("阅读计时参数无效。".into());
        }
        let token = Uuid::parse_str(&input.session).map_err(|_| "阅读计时标识无效。")?;
        let same = self.active.as_ref().is_some_and(|clock| {
            clock.owner == owner && clock.token == token && clock.paper == input.paper
        });
        if input.action == Action::Start {
            if !focused || same {
                return Ok(focused && same);
            }
            // A new foreground owner can never extend the previous owner's clock.
            if let Some(mut previous) = self.active.take() {
                previous.flush(library)?;
            }
            library.enable_reading_activity(&input.paper, &iso_day(sample.wall, sample.offset))?;
            self.active = Some(Session {
                owner: owner.to_owned(),
                paper: input.paper,
                token,
                sequence: input.sequence,
                previous: sample,
                intervals: Vec::new(),
                millis: 0,
            });
            return Ok(true);
        }
        let Some(clock) = self
            .active
            .as_mut()
            .filter(|clock| same && input.sequence > clock.sequence)
        else {
            return Ok(false);
        };
        if focused || input.action == Action::Stop {
            clock.observe(sample);
        }
        clock.sequence = input.sequence;
        if input.action == Action::Stop || !focused {
            if let Some(mut finished) = self.active.take() {
                finished.flush(library)?;
            }
        } else if clock.millis >= CHECKPOINT {
            clock.flush(library)?;
        }
        Ok(input.action == Action::Pulse && focused)
    }
}

fn valid_paper(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    since: Option<String>,
    days: Vec<ActivityDay>,
}

#[derive(Serialize)]
struct ActivityDay {
    date: String,
    millis: i64,
}

#[derive(Serialize)]
struct ActivityPaper {
    paper: String,
    millis: i64,
}

#[derive(Serialize)]
pub struct ActivityDetails {
    papers: Vec<ActivityPaper>,
}

const ACTIVITY_ERROR: &str = "无法读取阅读活动。";
const SAVE_ERROR: &str = "无法保存阅读活动。";

impl Library {
    fn enable_reading_activity(&self, paper: &str, day: &str) -> Result<(), String> {
        let db = self.connection()?;
        db.execute(
            "INSERT OR IGNORE INTO settings(key,value)
            SELECT 'reading-activity-since',?2 FROM documents WHERE id=?1",
            params![paper, day],
        )
        .map_err(|_| SAVE_ERROR)?;
        Ok(())
    }

    fn save_reading_intervals(
        &self,
        paper: &str,
        token: Uuid,
        sequence: u32,
        intervals: &[Interval],
    ) -> Result<(), String> {
        if intervals.is_empty() {
            return Ok(());
        }
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| SAVE_ERROR)?;
        for (part, interval) in intervals.iter().enumerate() {
            let span = interval.end - interval.start;
            if span <= 0 {
                continue;
            }
            let event = format!("{token}:{sequence}:{part}");
            let already_saved: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM reading_activity WHERE event GLOB ?1)",
                    [format!("{event}:*")],
                    |row| row.get(0),
                )
                .map_err(|_| SAVE_ERROR)?;
            if already_saved {
                continue;
            }
            let start = interval.start;
            let end = interval.end;
            let occupied = {
                let mut statement = tx
                    .prepare(
                        "SELECT start_ms,end_ms FROM reading_activity
                    WHERE end_ms > ?1 AND start_ms < ?2 ORDER BY start_ms",
                    )
                    .map_err(|_| SAVE_ERROR)?;
                let rows = statement
                    .query_map(params![start, end], |row| {
                        Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
                    })
                    .map_err(|_| SAVE_ERROR)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| SAVE_ERROR)?;
                rows
            };
            let mut cursor = start;
            for (segment, (blocked_start, blocked_end)) in
                occupied.into_iter().chain([(end, end)]).enumerate()
            {
                let stop = blocked_start.min(end);
                let counted = interval.millis * (stop - start) / span
                    - interval.millis * (cursor - start) / span;
                if stop > cursor && counted > 0 {
                    tx.execute("INSERT OR IGNORE INTO reading_activity(event,paper,local_date,start_ms,end_ms,millis)
                        SELECT ?1,id,?3,?4,?5,?6 FROM documents WHERE id=?2",
                        params![format!("{event}:{segment}"), paper, interval.date, cursor, stop, counted])
                        .map_err(|_| SAVE_ERROR)?;
                }
                cursor = cursor.max(blocked_end);
                if cursor >= end {
                    break;
                }
            }
        }
        tx.commit().map_err(|_| SAVE_ERROR.to_owned())
    }

    pub fn reading_activity(&self, first: &str, last: &str) -> Result<Activity, String> {
        validate_range(first, last)?;
        let db = self.connection()?;
        let since = db
            .query_row(
                "SELECT value FROM settings WHERE key='reading-activity-since'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|_| ACTIVITY_ERROR)?;
        let mut query = db
            .prepare(
                "SELECT local_date,SUM(millis) FROM reading_activity
            WHERE local_date BETWEEN ?1 AND ?2 GROUP BY local_date ORDER BY local_date",
            )
            .map_err(|_| ACTIVITY_ERROR)?;
        let days = query
            .query_map(params![first, last], |row| {
                Ok(ActivityDay {
                    date: row.get(0)?,
                    millis: row.get(1)?,
                })
            })
            .map_err(|_| ACTIVITY_ERROR)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| ACTIVITY_ERROR)?;
        Ok(Activity { since, days })
    }

    pub fn reading_activity_details(
        &self,
        first: &str,
        last: &str,
    ) -> Result<ActivityDetails, String> {
        validate_range(first, last)?;
        let db = self.connection()?;
        let mut query = db
            .prepare(
                "SELECT paper,SUM(millis) AS ms FROM reading_activity
            WHERE local_date BETWEEN ?1 AND ?2 GROUP BY paper ORDER BY ms DESC,paper",
            )
            .map_err(|_| ACTIVITY_ERROR)?;
        let papers = query
            .query_map(params![first, last], |row| {
                Ok(ActivityPaper {
                    paper: row.get(0)?,
                    millis: row.get(1)?,
                })
            })
            .map_err(|_| ACTIVITY_ERROR)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| ACTIVITY_ERROR)?;
        Ok(ActivityDetails { papers })
    }
}

fn validate_range(first: &str, last: &str) -> Result<(), String> {
    if !valid_day(first) || !valid_day(last) || first > last {
        return Err("日期范围无效。".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf, time::Duration};

    struct Fixture(PathBuf);
    impl Fixture {
        fn old() -> (Self, Library) {
            let root = std::env::temp_dir().join(format!("coreader-r5-{}", Uuid::new_v4()));
            fs::create_dir_all(&root).unwrap();
            let db = rusqlite::Connection::open(root.join("library.sqlite")).unwrap();
            db.execute_batch("CREATE TABLE documents (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, page INTEGER NOT NULL DEFAULT 1,
                zoom REAL NOT NULL DEFAULT 1.15, touched INTEGER NOT NULL);").unwrap();
            drop(db);
            let library = Library::open_standalone(&root).unwrap();
            (Self(root), library)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn paper(index: usize) -> String {
        format!("{index:064x}")
    }
    fn add(db: &rusqlite::Connection, index: usize, metadata: &str) {
        let id = paper(index);
        db.execute(
            "INSERT INTO documents(id,name,size,touched) VALUES (?1,?2,100,1)",
            params![id, format!("Paper {index}.pdf")],
        )
        .unwrap();
        db.execute(
            "INSERT INTO paper_catalog(paper,metadata) VALUES (?1,?2)",
            params![id, metadata],
        )
        .unwrap();
    }
    fn segment(start: i64, end: i64) -> Interval {
        Interval {
            date: iso_day(start, 0),
            start,
            end,
            millis: end - start,
        }
    }

    #[test]
    fn legacy_schema_is_repeatable_and_never_synthesizes_reading_time() {
        let (_fixture, lib) = Fixture::old();
        let db = lib.connection().unwrap();
        add(&db, 1, "{}");
        db.execute(
            "UPDATE documents SET opened=1690000000000,read_pages='[1,2,3]',page=3",
            [],
        )
        .unwrap();
        lib.ensure_schema().unwrap();
        let activity = lib.reading_activity("2020-01-01", "2027-01-01").unwrap();
        assert!(activity.since.is_none() && activity.days.is_empty());
        assert_eq!(lib.paper_library().unwrap()["papers"][0]["page"], 3);
        assert!(lib.reading_activity("2025-02-29", "2025-03-01").is_err());
    }

    #[test]
    fn cross_midnight_offset_and_suspension_use_bounded_monotonic_samples() {
        let midnight = DAY * 20_000 - 480 * 60_000;
        let mono = Instant::now();
        let previous = Sample {
            wall: midnight - 2_000,
            mono,
            offset: 480,
        };
        let next = Sample {
            wall: midnight + 3_000,
            mono: mono + Duration::from_secs(5),
            offset: 480,
        };
        assert_eq!(
            intervals(previous, next),
            vec![
                Interval {
                    date: iso_day(midnight - 1, 480),
                    start: midnight - 2_000,
                    end: midnight,
                    millis: 2_000
                },
                Interval {
                    date: iso_day(midnight, 480),
                    start: midnight,
                    end: midnight + 3_000,
                    millis: 3_000
                },
            ]
        );
        assert!(intervals(
            previous,
            Sample {
                wall: next.wall + 60_000,
                ..next
            }
        )
        .is_empty());
        assert!(intervals(
            previous,
            Sample {
                mono: mono + Duration::from_secs(60),
                ..next
            }
        )
        .is_empty());
        let daylight_start = Sample {
            offset: 540,
            ..next
        };
        let split_at_jump = intervals(previous, daylight_start);
        assert_eq!(split_at_jump[0].millis, 2_000);
        assert_eq!(split_at_jump[1].millis, 3_000);
        let spring = Sample {
            wall: midnight + 14_000_000,
            offset: -300,
            ..previous
        };
        let switched = Sample {
            wall: spring.wall + 5_000,
            offset: -240,
            ..next
        };
        assert_eq!(
            intervals(spring, switched)
                .iter()
                .map(|part| part.millis)
                .sum::<i64>(),
            5_000
        );
    }

    #[test]
    fn retry_overlap_and_delete_keep_activity_and_details_consistent() {
        let (_fixture, lib) = Fixture::old();
        let db = lib.connection().unwrap();
        add(&db, 1, "{}");
        add(&db, 2, "{}");
        let base = DAY * 20_000;
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        lib.save_reading_intervals(&paper(1), first, 7, &[segment(base + 2_000, base + 3_000)])
            .unwrap();
        lib.save_reading_intervals(&paper(2), second, 2, &[segment(base + 1_000, base + 4_000)])
            .unwrap();
        lib.save_reading_intervals(&paper(2), second, 2, &[segment(base + 1_000, base + 4_000)])
            .unwrap();
        let date = iso_day(base, 0);
        let day = lib.reading_activity(&date, &date).unwrap();
        let details = lib.reading_activity_details(&date, &date).unwrap();
        assert_eq!(day.days[0].millis, 3000);
        assert_eq!(
            details.papers.iter().map(|item| item.millis).sum::<i64>(),
            3000
        );
        db.execute("DELETE FROM paper_catalog WHERE paper=?1", [paper(1)])
            .unwrap();
        db.execute("DELETE FROM documents WHERE id=?1", [paper(1)])
            .unwrap();
        assert_eq!(
            lib.reading_activity(&date, &date).unwrap().days[0].millis,
            2000
        );
    }

    #[test]
    fn two_owner_switch_and_late_pulse_do_not_extend_previous_reader() {
        let (_fixture, lib) = Fixture::old();
        let db = lib.connection().unwrap();
        add(&db, 1, "{}");
        add(&db, 2, "{}");
        let mut clock = ReadingClock::default();
        let mono = Instant::now();
        let base = DAY * 20_000;
        let token = Uuid::new_v4();
        let other = Uuid::new_v4();
        let tick = |clock: &mut ReadingClock,
                    owner,
                    paper_id,
                    session: Uuid,
                    sequence,
                    action,
                    secs,
                    focused| {
            clock
                .sample(
                    &lib,
                    owner,
                    focused,
                    ReadingTick {
                        paper: paper(paper_id),
                        session: session.to_string(),
                        sequence,
                        action,
                        offset_minutes: 0,
                    },
                    Sample {
                        wall: base + secs as i64 * 1000,
                        mono: mono + Duration::from_secs(secs),
                        offset: 0,
                    },
                )
                .unwrap();
        };
        tick(&mut clock, "A", 1, token, 1, Action::Start, 0, true);
        tick(&mut clock, "A", 1, token, 2, Action::Pulse, 5, true);
        tick(&mut clock, "A", 1, token, 2, Action::Pulse, 6, true);
        tick(&mut clock, "B", 2, other, 1, Action::Start, 7, true);
        tick(&mut clock, "A", 1, token, 3, Action::Stop, 8, false);
        tick(&mut clock, "B", 2, other, 2, Action::Stop, 10, false);
        let day = iso_day(base, 0);
        assert_eq!(
            lib.reading_activity(&day, &day).unwrap().days[0].millis,
            8000
        );
    }
}
