//! The Reminders: each Workspace's list of things the user means to do later, added by hand or by
//! an Agent session through the editor's MCP server (`serve_reminders_mcp`). They're kept in a JSON
//! file of their own, which the editor and the MCP server processes (one per Agent session) all read
//! and write, each change under a lock file; the editor watches it to show what an Agent added.
//! A reminder can have a time it's due, when the editor notifies the user (once).

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The argument that starts the editor's executable as the Reminders' MCP server instead of the app.
pub const REMINDERS_MCP_ARG: &str = "--reminders-mcp";

/// The name the MCP server goes by in Claude Code (its tools are `mcp__orchard__…`).
pub(crate) const MCP_SERVER_NAME: &str = "orchard";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reminder {
    pub id: u64,
    pub text: String,
    #[serde(default)]
    pub done: bool,
    /// When it was added, in milliseconds since the Unix epoch.
    pub created: u64,
    /// The Worktree of the Agent session that added it; `None`: the user added it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<PathBuf>,
    /// When to notify the user, in milliseconds since the Unix epoch; `None`: never.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due: Option<u64>,
    /// The user has been notified it's due (so they aren't again, even after a restart).
    #[serde(default, skip_serializing_if = "is_false")]
    pub notified: bool,
}

impl Reminder {
    /// It's still to notify about, and its time has come by `now`.
    fn is_due(&self, now: u64) -> bool {
        !self.done && !self.notified && self.due.is_some_and(|due| due <= now)
    }
}

fn is_false(b: &bool) -> bool {
    !b
}

/// The earliest time one of `reminders` is still to notify about.
pub(crate) fn next_due(reminders: &[Reminder]) -> Option<u64> {
    reminders
        .iter()
        .filter(|r| !r.done && !r.notified)
        .filter_map(|r| r.due)
        .min()
}

/// Which of `reminders` are due by `now` (and not notified yet).
pub(crate) fn any_due(reminders: &[Reminder], now: u64) -> bool {
    reminders.iter().any(|r| r.is_due(now))
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemindersFile {
    /// The id the next reminder gets (any Workspace's): ids aren't used twice.
    #[serde(default)]
    next_id: u64,
    /// Oldest first, by the Workspace's main checkout path.
    #[serde(default)]
    workspaces: BTreeMap<PathBuf, Vec<Reminder>>,
}

/// The reminders file at `path`.
#[derive(Debug, Clone)]
pub(crate) struct Store {
    path: PathBuf,
}

impl Store {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path }
    }

    /// The Workspace's reminders, oldest first.
    pub(crate) fn list(&self, workspace: &Path) -> Result<Vec<Reminder>, String> {
        let _lock = self.lock(false)?;
        Ok(self
            .read()?
            .workspaces
            .remove(workspace)
            .unwrap_or_default())
    }

    pub(crate) fn add(
        &self,
        workspace: &Path,
        text: &str,
        due: Option<u64>,
        worktree: Option<PathBuf>,
        now: u64,
    ) -> Result<Reminder, String> {
        let text = text.trim();
        if text.is_empty() {
            return Err("a reminder needs some text".into());
        }
        self.change(|file| {
            file.next_id += 1;
            let reminder = Reminder {
                id: file.next_id,
                text: text.to_owned(),
                done: false,
                created: now,
                worktree,
                due,
                notified: false,
            };
            file.workspaces
                .entry(workspace.to_owned())
                .or_default()
                .push(reminder.clone());
            reminder
        })
    }

    /// Ticks the reminder off (or back on); `false` if the Workspace has no such reminder.
    pub(crate) fn set_done(&self, workspace: &Path, id: u64, done: bool) -> Result<bool, String> {
        self.change(|file| {
            let found = file
                .workspaces
                .get_mut(workspace)
                .and_then(|list| list.iter_mut().find(|r| r.id == id));
            found.map(|r| r.done = done).is_some()
        })
    }

    /// Sets (or, with `None`, takes away) the time it's due, to notify about afresh; `false` if the
    /// Workspace has no such reminder.
    pub(crate) fn set_due(
        &self,
        workspace: &Path,
        id: u64,
        due: Option<u64>,
    ) -> Result<bool, String> {
        self.change(|file| {
            let found = file
                .workspaces
                .get_mut(workspace)
                .and_then(|list| list.iter_mut().find(|r| r.id == id));
            found
                .map(|r| {
                    r.due = due;
                    r.notified = false;
                })
                .is_some()
        })
    }

    /// The Workspace's reminders due by `now`, marked notified (so whoever takes them notifies).
    pub(crate) fn take_due(&self, workspace: &Path, now: u64) -> Result<Vec<Reminder>, String> {
        self.change(|file| {
            let list = file.workspaces.get_mut(workspace).into_iter().flatten();
            list.filter(|r| r.is_due(now))
                .map(|r| {
                    r.notified = true;
                    r.clone()
                })
                .collect()
        })
    }

    /// `false` if the Workspace has no such reminder.
    pub(crate) fn remove(&self, workspace: &Path, id: u64) -> Result<bool, String> {
        self.change(|file| {
            let Some(list) = file.workspaces.get_mut(workspace) else {
                return false;
            };
            let before = list.len();
            list.retain(|r| r.id != id);
            list.len() != before
        })
    }

    pub(crate) fn clear_done(&self, workspace: &Path) -> Result<(), String> {
        self.change(|file| {
            if let Some(list) = file.workspaces.get_mut(workspace) {
                list.retain(|r| !r.done);
            }
        })
    }

    /// Reads, changes and writes the file under the lock, so no other process's change is lost.
    fn change<T>(&self, f: impl FnOnce(&mut RemindersFile) -> T) -> Result<T, String> {
        let _lock = self.lock(true)?;
        let mut file = self.read()?;
        let out = f(&mut file);
        file.workspaces.retain(|_, list| !list.is_empty());
        let text = serde_json::to_string_pretty(&file).map_err(|e| e.to_string())?;
        // Written aside and moved into place, so a reader never sees half a file.
        let partial = self.path.with_extension("json.partial");
        std::fs::write(&partial, text).map_err(|e| self.failed("write", e))?;
        std::fs::rename(&partial, &self.path).map_err(|e| self.failed("write", e))?;
        Ok(out)
    }

    /// A missing file has no reminders; one that isn't reminders is an error, so it isn't written
    /// over.
    fn read(&self) -> Result<RemindersFile, String> {
        match std::fs::read_to_string(&self.path) {
            Ok(text) => serde_json::from_str(&text)
                .map_err(|e| format!("{} isn't a reminders file: {e}", self.path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(RemindersFile::default()),
            Err(e) => Err(self.failed("read", e)),
        }
    }

    /// Holds the lock file (shared to read, exclusive to change) until the returned file drops.
    fn lock(&self, exclusive: bool) -> Result<File, String> {
        if let Some(folder) = self.path.parent() {
            std::fs::create_dir_all(folder).map_err(|e| self.failed("make a folder for", e))?;
        }
        let file = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.path.with_extension("json.lock"))
            .map_err(|e| self.failed("lock", e))?;
        if exclusive {
            file.lock()
        } else {
            file.lock_shared()
        }
        .map_err(|e| self.failed("lock", e))?;
        Ok(file)
    }

    fn failed(&self, what: &str, err: std::io::Error) -> String {
        format!("couldn't {what} {}: {err}", self.path.display())
    }
}

/// The MCP server's arguments (after `REMINDERS_MCP_ARG`): where the reminders are kept, and the
/// Workspace and Worktree of the Agent session it serves.
pub(crate) fn mcp_args(file: &Path, workspace: &Path, worktree: &Path) -> Vec<String> {
    vec![
        "--file".into(),
        file.display().to_string(),
        "--workspace".into(),
        workspace.display().to_string(),
        "--worktree".into(),
        worktree.display().to_string(),
    ]
}

/// Runs the Reminders' MCP server for one Agent session: MCP over stdio (one JSON-RPC message per
/// line), until `input` ends. `args` are those `mcp_args` made.
pub fn serve_reminders_mcp(
    args: impl IntoIterator<Item = String>,
    input: impl BufRead,
    mut output: impl Write,
) -> Result<(), String> {
    let mut args = args.into_iter();
    let (mut file, mut workspace, mut worktree) = (None, None, None);
    while let Some(arg) = args.next() {
        let slot = match arg.as_str() {
            "--file" => &mut file,
            "--workspace" => &mut workspace,
            "--worktree" => &mut worktree,
            _ => return Err(format!("unknown argument `{arg}`")),
        };
        *slot = args.next().map(PathBuf::from);
    }
    let server = McpServer {
        store: Store::new(file.ok_or("--file is missing")?),
        workspace: workspace.ok_or("--workspace is missing")?,
        worktree,
    };
    for line in input.lines() {
        let line = line.map_err(|e| e.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(message) => server.handle(&message),
            Err(e) => Some(error_reply(&Value::Null, -32700, &e.to_string())),
        };
        if let Some(reply) = reply {
            writeln!(output, "{reply}").map_err(|e| e.to_string())?;
            output.flush().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

struct McpServer {
    store: Store,
    workspace: PathBuf,
    worktree: Option<PathBuf>,
}

impl McpServer {
    /// The reply to `message`; none to a notification.
    fn handle(&self, message: &Value) -> Option<Value> {
        let id = message.get("id")?;
        let params = &message["params"];
        let result = match message["method"].as_str().unwrap_or_default() {
            "initialize" => json!({
                // The basics used here are in every version, so the client's is taken.
                "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"),
                "capabilities": { "tools": {} },
                "serverInfo": { "name": MCP_SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
                "instructions": "The user's reminder list in Orchard, the editor this session runs in. \
                    Add a reminder when the user asks to be reminded of something, or for a follow-up \
                    only they can do later. It's their list, not your own to-do list.",
            }),
            "ping" => json!({}),
            "tools/list" => json!({ "tools": tools() }),
            "tools/call" => self.call(
                params["name"].as_str().unwrap_or_default(),
                &params["arguments"],
            ),
            method => return Some(error_reply(id, -32601, &format!("no method `{method}`"))),
        };
        Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
    }

    /// A tool call's result: its text, flagged as an error if it failed.
    fn call(&self, tool: &str, arguments: &Value) -> Value {
        let now = now();
        let outcome = match tool {
            "add_reminder" => match (arguments["text"].as_str(), due_of(arguments, now)) {
                (None, _) => Err("`text` is missing".into()),
                (_, Err(err)) => Err(err),
                (Some(text), Ok(due)) => self
                    .store
                    .add(&self.workspace, text, due, self.worktree.clone(), now)
                    .map(|r| {
                        format!(
                            "Added reminder #{}: {}{}",
                            r.id,
                            r.text,
                            due_text(r.due, now)
                        )
                    }),
            },
            "list_reminders" => self.store.list(&self.workspace).map(|list| {
                let listed = list.iter().map(|r| {
                    let tick = if r.done { "x" } else { " " };
                    format!("#{} [{tick}] {}{}", r.id, r.text, due_text(r.due, now))
                });
                let listed: Vec<String> = listed.collect();
                match listed.is_empty() {
                    true => format!("The reminder list is empty. (It's {} now.)", utc(now)),
                    false => format!("{}\n(It's {} now.)", listed.join("\n"), utc(now)),
                }
            }),
            "complete_reminder" => match arguments["id"].as_u64() {
                Some(id) => match self.store.set_done(&self.workspace, id, true) {
                    Ok(true) => Ok(format!("Reminder #{id} is done.")),
                    Ok(false) => Err(format!("There's no reminder #{id}.")),
                    Err(e) => Err(e),
                },
                None => Err("`id` is missing".into()),
            },
            _ => Err(format!("no tool `{tool}`")),
        };
        let (text, is_error) = match outcome {
            Ok(text) => (text, false),
            Err(text) => (text, true),
        };
        json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
    }
}

/// When an `add_reminder` call says it's due: `in_minutes` from `now`, or at the RFC 3339 time `at`.
fn due_of(arguments: &Value, now: u64) -> Result<Option<u64>, String> {
    if let Some(minutes) = arguments["in_minutes"].as_f64() {
        if !(0.0..=60.0 * 24.0 * 366.0).contains(&minutes) {
            return Err("`in_minutes` must be between 0 and a year".into());
        }
        return Ok(Some(now + (minutes * 60_000.0) as u64));
    }
    match arguments["at"].as_str() {
        Some(at) => parse_rfc3339(at).map(Some).ok_or_else(|| {
            format!("`at` isn't an RFC 3339 time with its offset (like 2026-12-18T15:00:00+01:00): `{at}`")
        }),
        None => Ok(None),
    }
}

/// " (due …)" for a reminder due at `due`, else nothing.
fn due_text(due: Option<u64>, now: u64) -> String {
    let Some(due) = due else {
        return String::new();
    };
    let minutes = (due as i64 - now as i64) / 60_000;
    let when = match minutes {
        m if m < 0 => format!("{} min ago", -m),
        m => format!("in {m} min"),
    };
    format!(" (due {}, {when})", utc(due))
}

/// Milliseconds since the Unix epoch, from an RFC 3339 time (`2026-12-18T15:00:00+01:00`, seconds,
/// their fraction and `Z` as they come).
pub(crate) fn parse_rfc3339(text: &str) -> Option<u64> {
    let text = text.trim();
    let (date, rest) = text.split_once(['T', 't', ' '])?;
    let mut ymd = date.splitn(3, '-').map(|p| p.parse::<i64>().ok());
    let (year, month, day) = (ymd.next()??, ymd.next()??, ymd.next()??);
    // The offset is the `Z` or the last `+`/`-` (the time itself has none).
    let (time, offset_minutes) = if let Some(time) = rest.strip_suffix(['Z', 'z']) {
        (time, 0)
    } else {
        let at = rest.rfind(['+', '-'])?;
        let (hours, minutes) = rest[at + 1..].split_once(':')?;
        let minutes = hours.parse::<i64>().ok()? * 60 + minutes.parse::<i64>().ok()?;
        let sign = if rest[at..].starts_with('-') { -1 } else { 1 };
        (&rest[..at], sign * minutes)
    };
    let mut hms = time.splitn(3, ':');
    let hour = hms.next()?.parse::<i64>().ok()?;
    let minute = hms.next()?.parse::<i64>().ok()?;
    let second = hms.next().map_or(Some(0.0), |s| s.parse::<f64>().ok())?;
    let valid = (1..=12).contains(&month)
        && (1..=31).contains(&day)
        && (0..24).contains(&hour)
        && (0..60).contains(&minute)
        && (0.0..61.0).contains(&second);
    if !valid {
        return None;
    }
    let seconds = days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60
        - offset_minutes * 60;
    let millis = seconds * 1000 + (second * 1000.0) as i64;
    u64::try_from(millis).ok()
}

/// `ms` (since the Unix epoch) as an RFC 3339 time in UTC, to the minute.
fn utc(ms: u64) -> String {
    let minutes = ms / 60_000;
    let (days, minute_of_day) = ((minutes / 1440) as i64, minutes % 1440);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}Z",
        minute_of_day / 60,
        minute_of_day % 60
    )
}

// Howard Hinnant's day counting (proleptic Gregorian), so no date library is needed for this.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let days = days + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn tools() -> Value {
    json!([
        {
            "name": "add_reminder",
            "description": "Adds a reminder to the user's reminder list, shown on Orchard's Dashboard. \
                Use it when the user asks to be reminded of something, or for a follow-up only they \
                can do later (not for your own steps in this task). Give it a time (`in_minutes`, or \
                `at`) and Orchard notifies the user then. For `at` you need the local time and UTC \
                offset: if you don't know them, run `date --iso-8601=seconds` (PowerShell: \
                `Get-Date -Format o`) first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string", "description": "What to remind the user of, in one short line." },
                    "in_minutes": { "type": "number", "description": "Notify the user this many minutes from now." },
                    "at": { "type": "string", "description": "Notify the user at this RFC 3339 time, with its offset (2026-12-18T15:00:00+01:00)." },
                },
                "required": ["text"],
            },
        },
        {
            "name": "list_reminders",
            "description": "Lists the user's reminders in this repository, with their ids, whether they're done ([x]) and when they're due (in UTC).",
            "inputSchema": { "type": "object", "properties": {} },
        },
        {
            "name": "complete_reminder",
            "description": "Ticks a reminder off as done, by its id (from list_reminders). Only when the user asks, or it's clearly done.",
            "inputSchema": {
                "type": "object",
                "properties": { "id": { "type": "integer" } },
                "required": ["id"],
            },
        },
    ])
}

fn error_reply(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc3339_times_read_with_their_offset() {
        let utc_three = 1_797_606_000_000; // 2026-12-18T15:00:00Z
        assert_eq!(parse_rfc3339("2026-12-18T15:00:00Z"), Some(utc_three));
        assert_eq!(parse_rfc3339("2026-12-18T16:00:00+01:00"), Some(utc_three));
        assert_eq!(parse_rfc3339("2026-12-18T10:00-05:00"), Some(utc_three));
        assert_eq!(
            parse_rfc3339("2026-12-18T15:00:00.250Z"),
            Some(utc_three + 250)
        );
        assert_eq!(
            parse_rfc3339("2024-02-29T00:00:00Z"),
            Some(1_709_164_800_000)
        );
        assert_eq!(parse_rfc3339("2026-12-18T15:00:00"), None, "no offset");
        assert_eq!(parse_rfc3339("2026-13-18T15:00:00Z"), None);
        assert_eq!(parse_rfc3339("tomorrow"), None);
    }

    #[test]
    fn times_are_told_in_utc() {
        assert_eq!(utc(1_797_606_000_000), "2026-12-18T15:00Z");
        assert_eq!(utc(1_709_164_800_000), "2024-02-29T00:00Z");
        assert_eq!(utc(0), "1970-01-01T00:00Z");
    }
}
