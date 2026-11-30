//! Which Claude account a Workspace's Agent sessions run under. Claude Code keeps an account's
//! login, settings and conversations in one folder (`~/.claude` unless `CLAUDE_CONFIG_DIR` says
//! otherwise), so a repo set to another folder runs its Agents on the account logged in there:
//! a work repo on the company's account, say, beside personal ones on the user's own.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

use crate::acp::AdapterCommand;

/// The variable Claude Code reads its account folder from.
pub(crate) const CONFIG_DIR_VAR: &str = "CLAUDE_CONFIG_DIR";

/// The open Workspace's Claude account, for the settings page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeAccount {
    /// The account's folder.
    pub config_dir: PathBuf,
    /// Whether it's Claude Code's default folder (no `claude_config_dir` for the repo).
    pub default: bool,
    /// Whether it's the open Workspace's (in a list of accounts).
    pub current: bool,
    /// Who is logged in there; `None`: nobody yet (or it couldn't be read).
    pub email: Option<String>,
    /// The organization it's in, as claude.ai names it: "Personal" for an individual plan's (whose
    /// organization is named after the email), else its name ("PLAYipp"). One email can be in
    /// several, so this is what tells two logins of the same person apart.
    pub organization: Option<String>,
    /// Its plan, as claude.ai shows it: "Pro", "Max 5x", "Team · Premium seat", …
    pub plan: Option<String>,
}

/// How logging in to a Claude account (`Core::log_in_claude`) is going.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LoginState {
    /// Waiting for the user to log in, in the browser Claude Code opened. `url` is the page to
    /// open by hand if it didn't, which then shows a code to paste (`claude_login_code`).
    Waiting {
        url: Option<String>,
    },
    /// Logged in.
    Done,
    Failed {
        message: String,
    },
    Cancelled,
}

/// A login running (Claude Code's `auth login`, through the adapter's `--cli`). Dropping it stops it.
pub(crate) struct Login {
    pub(crate) config_dir: Option<PathBuf>,
    code: mpsc::UnboundedSender<String>,
    task: tokio::task::JoinHandle<()>,
}

impl Login {
    /// Starts `adapter` (made for the account's folder) as `--cli auth login --claudeai`, telling
    /// `on_state` how it goes (from `Waiting` to `Done` or `Failed`).
    pub(crate) fn start(
        mut adapter: AdapterCommand,
        config_dir: Option<PathBuf>,
        on_state: impl Fn(LoginState) + Send + 'static,
    ) -> Result<Self, String> {
        adapter
            .args
            .extend(["--cli", "auth", "login", "--claudeai"].map(String::from));
        let mut cmd = crate::process::command(&adapter.program);
        cmd.args(&adapter.args)
            .envs(adapter.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Couldn't start the Claude login: {e}"))?;
        let mut stdin = child.stdin.take().expect("piped stdin");
        let (lines_tx, mut lines) = mpsc::unbounded_channel::<String>();
        for out in [
            child
                .stdout
                .take()
                .map(|o| Box::new(o) as Box<dyn tokio::io::AsyncRead + Send + Unpin>),
            child
                .stderr
                .take()
                .map(|e| Box::new(e) as Box<dyn tokio::io::AsyncRead + Send + Unpin>),
        ]
        .into_iter()
        .flatten()
        {
            let lines_tx = lines_tx.clone();
            tokio::spawn(async move {
                let mut read = BufReader::new(out).lines();
                while let Ok(Some(line)) = read.next_line().await {
                    let _ = lines_tx.send(line);
                }
            });
        }
        drop(lines_tx);
        let (code, mut codes) = mpsc::unbounded_channel::<String>();
        let task = tokio::spawn(async move {
            on_state(LoginState::Waiting { url: None });
            let mut said = vec![];
            let mut url_sent = false;
            let mut output_open = true;
            let status = loop {
                tokio::select! {
                    line = lines.recv(), if output_open => match line {
                        Some(line) => {
                            if !url_sent {
                                if let Some(url) = login_url(&line) {
                                    url_sent = true;
                                    on_state(LoginState::Waiting { url: Some(url) });
                                }
                            }
                            said.push(line);
                        }
                        None => output_open = false,
                    },
                    Some(code) = codes.recv() => {
                        let line = format!("{}\n", code.trim());
                        let _ = stdin.write_all(line.as_bytes()).await;
                        let _ = stdin.flush().await;
                    }
                    status = child.wait(), if !output_open => break status,
                }
            };
            on_state(match status {
                Ok(status) if status.success() => LoginState::Done,
                Ok(_) => LoginState::Failed {
                    message: failure(&said),
                },
                Err(err) => LoginState::Failed {
                    message: err.to_string(),
                },
            });
        });
        Ok(Self {
            config_dir,
            code,
            task,
        })
    }

    /// Passes on the code the login page showed (for when the browser couldn't finish by itself).
    pub(crate) fn send_code(&self, code: &str) {
        let _ = self.code.send(code.to_owned());
    }

    pub(crate) fn is_finished(&self) -> bool {
        self.task.is_finished()
    }
}

impl Drop for Login {
    fn drop(&mut self) {
        // (Which drops the process, killing it.)
        self.task.abort();
    }
}

/// The page to log in on, if `line` gives it.
fn login_url(line: &str) -> Option<String> {
    let start = line.find("https://")?;
    let url = line[start..].split_whitespace().next()?;
    Some(url.to_owned())
}

/// Why a login failed, from what it said last (its error, not the URL it gave).
fn failure(said: &[String]) -> String {
    said.iter()
        .rev()
        .map(|l| l.trim())
        .find(|l| !l.is_empty() && login_url(l).is_none() && !l.ends_with('>'))
        .map(str::to_owned)
        .unwrap_or_else(|| "The Claude login didn't finish.".to_owned())
}

/// A folder for another account: the first of `~/.claude-2`, `~/.claude-3`, … not in `taken` and
/// not on disk.
pub(crate) fn new_config_dir(taken: &[PathBuf]) -> Option<PathBuf> {
    new_config_dir_in(&home()?, taken)
}

fn new_config_dir_in(home: &Path, taken: &[PathBuf]) -> Option<PathBuf> {
    (2..1000)
        .map(|n| home.join(format!(".claude-{n}")))
        .find(|dir| !taken.contains(dir) && !dir.exists())
}

/// The folder a `claude_config_dir` setting names, with a leading `~` as the home folder. `None`
/// for no setting (or a blank one).
pub(crate) fn config_dir(setting: Option<&str>) -> Option<PathBuf> {
    let setting = setting.map(str::trim).filter(|s| !s.is_empty())?;
    let rest = setting
        .strip_prefix("~/")
        .or_else(|| setting.strip_prefix("~\\"))
        .or_else(|| (setting == "~").then_some(""));
    match (rest, home()) {
        (Some(rest), Some(home)) => Some(home.join(rest)),
        _ => Some(PathBuf::from(setting)),
    }
}

/// The account in `config_dir` (`None`: Claude Code's default, which `CLAUDE_CONFIG_DIR` in the
/// editor's own environment may move), read from the login Claude Code keeps there.
pub fn read(config_dir: Option<&Path>) -> ClaudeAccount {
    let inherited = std::env::var_os(CONFIG_DIR_VAR)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let chosen = config_dir.map(Path::to_owned).or(inherited);
    let home = home().unwrap_or_default();
    // In the default folder's place, Claude Code keeps it beside the folder, in the home folder.
    let (dir, file) = match &chosen {
        Some(dir) => (dir.clone(), dir.join(".claude.json")),
        None => (home.join(".claude"), home.join(".claude.json")),
    };
    let account = std::fs::read_to_string(&file)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .map(|json| json["oauthAccount"].clone())
        .unwrap_or_default();
    let text = |key: &str| {
        account[key]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    ClaudeAccount {
        config_dir: dir,
        default: config_dir.is_none(),
        current: false,
        organization: organization(
            text("organizationName").as_deref(),
            text("organizationType").as_deref(),
        ),
        plan: plan(
            text("organizationType").as_deref(),
            text("seatTier").as_deref(),
            text("userRateLimitTier").as_deref(),
        ),
        email: text("emailAddress"),
    }
}

/// An individual plan's organization is "Personal" (its name is only "<email>'s Organization").
fn organization(name: Option<&str>, kind: Option<&str>) -> Option<String> {
    let personal = matches!(kind, Some("claude_free" | "claude_pro" | "claude_max"))
        || name.is_some_and(|n| n.ends_with("'s Organization"));
    match personal {
        true => Some("Personal".to_owned()),
        false => name.map(str::to_owned),
    }
}

/// The plan's name from the organization's type, with the seat (Team) or usage tier (Max).
fn plan(kind: Option<&str>, seat: Option<&str>, user_tier: Option<&str>) -> Option<String> {
    let base = match kind? {
        "claude_free" => "Free",
        "claude_pro" => "Pro",
        "claude_max" => "Max",
        "claude_team" => "Team",
        "claude_enterprise" => "Enterprise",
        _ => return None,
    };
    let detail = match (kind?, seat, user_tier) {
        ("claude_team", Some("team_tier_1"), _) => Some("Premium seat"),
        ("claude_max", _, Some(tier)) if tier.ends_with("max_20x") => Some("20x"),
        ("claude_max", _, Some(tier)) if tier.ends_with("max_5x") => Some("5x"),
        _ => None,
    };
    Some(match (kind?, detail) {
        ("claude_max", Some(times)) => format!("{base} {times}"),
        (_, Some(seat)) => format!("{base} · {seat}"),
        (_, None) => base.to_owned(),
    })
}

fn home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_setting_is_a_folder_with_tilde_as_home() {
        let home = home().unwrap();
        assert_eq!(config_dir(None), None);
        assert_eq!(config_dir(Some("  ")), None);
        assert_eq!(
            config_dir(Some("~/.claude-work")),
            Some(home.join(".claude-work"))
        );
        assert_eq!(config_dir(Some("/opt/claude")), Some("/opt/claude".into()));
    }

    #[test]
    fn a_new_account_gets_a_folder_no_other_has() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        std::fs::create_dir(home.join(".claude-2")).unwrap();
        let taken = [home.join(".claude-3")];
        assert_eq!(
            new_config_dir_in(home, &taken),
            Some(home.join(".claude-4"))
        );
    }

    #[test]
    fn a_failed_login_says_its_error_not_the_url() {
        let said = [
            "Opening browser to sign in…".to_owned(),
            "If the browser didn't open, visit: https://claude.com/oauth?code=true".to_owned(),
            "Login failed: invalid code".to_owned(),
            "Paste code here if prompted >".to_owned(),
        ];
        assert_eq!(
            login_url(&said[1]).as_deref(),
            Some("https://claude.com/oauth?code=true")
        );
        assert_eq!(failure(&said), "Login failed: invalid code");
    }

    #[test]
    fn the_account_is_read_from_the_folders_login() {
        let dir = tempfile::tempdir().unwrap();
        let account = read(Some(dir.path()));
        assert_eq!(account.email, None, "nobody logged in yet");
        std::fs::write(
            dir.path().join(".claude.json"),
            r#"{"oauthAccount":{"emailAddress":"me@work.com","organizationName":"Work"}}"#,
        )
        .unwrap();
        let account = read(Some(dir.path()));
        assert_eq!(account.config_dir, dir.path());
        assert!(!account.default);
        assert_eq!(account.email.as_deref(), Some("me@work.com"));
        assert_eq!(account.organization.as_deref(), Some("Work"));
    }

    #[test]
    fn two_logins_of_one_email_are_told_apart_by_organization_and_plan() {
        assert_eq!(
            organization(Some("PLAYipp"), Some("claude_team")).as_deref(),
            Some("PLAYipp")
        );
        assert_eq!(
            plan(Some("claude_team"), Some("team_tier_1"), None).as_deref(),
            Some("Team · Premium seat")
        );
        assert_eq!(
            organization(Some("me@work.com's Organization"), Some("claude_pro")).as_deref(),
            Some("Personal")
        );
        assert_eq!(plan(Some("claude_pro"), None, None).as_deref(), Some("Pro"));
        assert_eq!(
            plan(Some("claude_max"), None, Some("default_claude_max_20x")).as_deref(),
            Some("Max 20x")
        );
        assert_eq!(plan(Some("something_new"), None, None), None);
    }
}
