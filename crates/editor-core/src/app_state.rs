//! App state persisted between runs (ticket 11): JSON in the app data folder, per Workspace. It
//! records which Tabs were open and each Worktree's Recent sessions, never a conversation (those
//! live in Claude Code's own transcripts and come back through ACP).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::code_review::PendingReview;
use crate::session::PermissionMode;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppState {
    pub(crate) version: u32,
    /// By the Workspace's main checkout path.
    pub(crate) workspaces: BTreeMap<PathBuf, WorkspaceState>,
}

const VERSION: u32 = 1;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceState {
    /// The open Tabs, in order.
    pub(crate) tabs: Vec<SavedSession>,
    /// Closed sessions, most recently closed first.
    pub(crate) recent: Vec<SavedSession>,
    /// The ACP id of the Tab last shown, to show again.
    #[serde(default)]
    pub(crate) active: Option<String>,
    /// Each Worktree's Base, where it isn't the default.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) bases: BTreeMap<PathBuf, String>,
    /// The Worktrees pinned as columns of the Columns view.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) pinned: Vec<PathBuf>,
    /// The columns' widths, as shares (see `Core::column_shares`), where they aren't even.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) column_shares: BTreeMap<PathBuf, u32>,
    /// The days the Dashboard's statistics cover, where it isn't the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) statistics_days: Option<u32>,
    /// When it was last opened, in milliseconds since the Unix epoch (none for Workspaces saved
    /// before this was recorded).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) opened: Option<u64>,
    /// Removed from the Recent Workspaces (opening it again lists it again); its Tabs are kept.
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) hidden: bool,
    /// The Code reviews with a Review Worktree, by PR number.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) code_reviews: BTreeMap<u64, SavedCodeReview>,
}

/// A Code review as it's remembered: its Review Worktree and how far it has got.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedCodeReview {
    pub(crate) worktree: PathBuf,
    /// The PR's title as last opened, which names the review Agent session.
    #[serde(default)]
    pub(crate) title: String,
    /// The PR's GraphQL node id, which its Viewed ticks are set with.
    #[serde(default)]
    pub(crate) pull_request_id: String,
    /// The branch the PR goes into.
    #[serde(default)]
    pub(crate) base: String,
    /// The PR head the Review Worktree is at.
    pub(crate) head: String,
    /// Where the head split from the PR's base branch, which its diff runs from.
    #[serde(default)]
    pub(crate) merge_base: String,
    /// The commit the user's last review (before this one) was on, for "since last review".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_review: Option<String>,
    /// Its Worktree setup has finished, so it isn't run again.
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) setup_done: bool,
    /// The review was submitted (so the Review Worktree can go).
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) submitted: bool,
    /// The comments not submitted yet.
    #[serde(default, skip_serializing_if = "PendingReview::is_empty")]
    pub(crate) pending: PendingReview,
    /// The review Agent session's ACP id: one per PR, continued when it's re-requested.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) session: Option<String>,
    /// The id the next pending comment gets: ids aren't used twice, so one removed can't be
    /// mistaken for a later one.
    #[serde(default)]
    pub(crate) next_comment_id: u64,
}

fn is_false(b: &bool) -> bool {
    !b
}

/// An Agent session as it's remembered: enough to show its Tab and resume it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedSession {
    /// The ACP session id, which Claude Code resumes it by.
    pub(crate) acp_id: String,
    pub(crate) name: String,
    pub(crate) worktree: PathBuf,
    pub(crate) permission_mode: PermissionMode,
    /// The files it read or edited (for Edit notes, before its conversation is loaded again).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) files: Vec<PathBuf>,
    /// It was sent a prompt, so Claude Code has a conversation to load. One that never was has
    /// none: Claude Code writes a conversation down with its first message. (Saves from before
    /// this was recorded count as started.)
    #[serde(default = "started_by_default")]
    pub(crate) started: bool,
    /// The model it last ran on, to show until the Agent says again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) model: Option<String>,
    /// When it last started or finished a turn (ms since the Unix epoch).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_active: Option<u64>,
    /// The Claude account folder its conversation is kept under (`CLAUDE_CONFIG_DIR`), which it
    /// must be resumed with; `None`: Claude Code's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) claude_config_dir: Option<PathBuf>,
}

fn started_by_default() -> bool {
    true
}

/// How many Recent sessions are kept per Worktree.
pub(crate) const RECENT_PER_WORKTREE: usize = 20;

/// The state saved at `path`; a missing file is a first run. A file that isn't state this editor
/// understands is set aside (as `<name>.bad`) and the editor starts afresh. `Err` if the file is
/// there but can't be read (say, another program has it open): then nothing must be saved over it.
pub(crate) fn load(path: &Path) -> Result<AppState, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(AppState::default()),
        Err(err) => return Err(format!("couldn't read {}: {err}", path.display())),
    };
    match serde_json::from_str::<AppState>(&text) {
        Ok(state) if state.version <= VERSION => Ok(state),
        Ok(_) | Err(_) => {
            eprintln!(
                "{} isn't app state this editor understands; set aside",
                path.display()
            );
            let _ = std::fs::rename(path, path.with_extension("json.bad"));
            Ok(AppState::default())
        }
    }
}

/// Saves one Workspace's state into the file, keeping the other Workspaces' entries as the file
/// has them now.
pub(crate) fn save_workspace(
    path: &Path,
    root: &Path,
    saved: &WorkspaceState,
) -> Result<(), String> {
    update(path, |state| {
        state.workspaces.insert(root.to_owned(), saved.clone());
    })
}

/// Takes `root` off the Recent Workspaces, keeping its saved Tabs.
pub(crate) fn hide_workspace(path: &Path, root: &Path) -> Result<(), String> {
    update(path, |state| {
        if let Some(saved) = state.workspaces.get_mut(root) {
            saved.hidden = true;
        }
    })
}

/// Changes the file as it is now with `change`, replacing it in one step so a crash mid-write
/// can't leave half of it.
fn update(path: &Path, change: impl FnOnce(&mut AppState)) -> Result<(), String> {
    let mut state = load(path)?;
    state.version = VERSION;
    change(&mut state);
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
    // Per process, so two editors saving at once don't write the same half-done file.
    let partial = path.with_extension(format!("json.{}.partial", std::process::id()));
    std::fs::write(&partial, text).map_err(|e| e.to_string())?;
    std::fs::rename(&partial, path).map_err(|e| {
        let _ = std::fs::remove_file(&partial);
        format!("couldn't replace {}: {e}", path.display())
    })
}

/// The Workspaces to list as Recent Workspaces, most recently opened first; ones saved before
/// the time was recorded come after, by path.
pub(crate) fn recent_workspaces(state: &AppState) -> Vec<(&PathBuf, &WorkspaceState)> {
    let mut listed: Vec<_> = state.workspaces.iter().filter(|(_, w)| !w.hidden).collect();
    // (The map is ordered by path, and the sort is stable.)
    listed.sort_by_key(|(_, w)| std::cmp::Reverse(w.opened));
    listed
}

/// Remembers `closed` as its Worktree's most recent session (once), keeping the list short.
pub(crate) fn remember_closed(recent: &mut Vec<SavedSession>, closed: SavedSession) {
    recent.retain(|s| s.acp_id != closed.acp_id);
    recent.insert(0, closed);
    let mut per_worktree: BTreeMap<PathBuf, usize> = BTreeMap::new();
    recent.retain(|s| {
        let kept = per_worktree.entry(s.worktree.clone()).or_default();
        *kept += 1;
        *kept <= RECENT_PER_WORKTREE
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(acp_id: &str, worktree: &str) -> SavedSession {
        SavedSession {
            acp_id: acp_id.into(),
            name: format!("Session {acp_id}"),
            worktree: worktree.into(),
            permission_mode: PermissionMode::Plan,
            files: vec![],
            started: true,
            model: None,
            last_active: None,
            claude_config_dir: None,
        }
    }

    #[test]
    fn the_state_round_trips_and_other_workspaces_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let repo = WorkspaceState {
            tabs: vec![saved("a", "C:/repo"), saved("b", "C:/repo.worktrees/x")],
            recent: vec![saved("c", "C:/repo")],
            active: Some("b".into()),
            bases: [(PathBuf::from("C:/repo.worktrees/x"), "wip".to_owned())].into(),
            pinned: vec![
                PathBuf::from("C:/repo"),
                PathBuf::from("C:/repo.worktrees/x"),
            ],
            column_shares: [(PathBuf::from("C:/repo"), 1400)].into(),
            statistics_days: Some(7),
            opened: Some(1_700_000_000_000),
            hidden: true,
            code_reviews: [(
                7,
                SavedCodeReview {
                    worktree: PathBuf::from("C:/repo.worktrees/review-pr-7"),
                    title: "Make it better".into(),
                    pull_request_id: "PR_kw7".into(),
                    head: "abc".into(),
                    merge_base: "def".into(),
                    last_review: Some("123".into()),
                    setup_done: true,
                    submitted: true,
                    pending: PendingReview::default(),
                    next_comment_id: 3,
                    session: Some("acp-1".into()),
                    base: "main".into(),
                },
            )]
            .into(),
        };
        let other = WorkspaceState {
            tabs: vec![saved("d", "C:/other")],
            ..WorkspaceState::default()
        };
        save_workspace(&path, Path::new("C:/repo"), &repo).unwrap();
        save_workspace(&path, Path::new("C:/other"), &other).unwrap();
        let loaded = load(&path).unwrap();
        assert_eq!(loaded.workspaces[Path::new("C:/repo")], repo);
        assert_eq!(loaded.workspaces[Path::new("C:/other")], other);
        assert_eq!(loaded.version, VERSION);
    }

    #[test]
    fn state_that_isnt_ours_is_set_aside_not_lost() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        std::fs::write(&path, "{ not json").unwrap();
        assert_eq!(load(&path), Ok(AppState::default()));
        assert!(dir.path().join("state.json.bad").exists());
    }

    #[test]
    fn a_file_that_cant_be_read_isnt_saved_over() {
        let dir = tempfile::tempdir().unwrap();
        // A folder where the file should be: reading it fails with something other than NotFound.
        let path = dir.path().join("state.json");
        std::fs::create_dir(&path).unwrap();
        assert!(load(&path).is_err());
        assert!(save_workspace(&path, Path::new("C:/repo"), &WorkspaceState::default()).is_err());
        assert!(path.is_dir(), "left alone");
    }

    #[test]
    fn recent_workspaces_are_newest_first_then_untimed_by_path_without_hidden_ones() {
        let at = |opened: Option<u64>, hidden: bool| WorkspaceState {
            opened,
            hidden,
            ..WorkspaceState::default()
        };
        let mut state = AppState::default();
        state.workspaces.insert("C:/b".into(), at(None, false));
        state.workspaces.insert("C:/a".into(), at(None, false));
        state.workspaces.insert("C:/old".into(), at(Some(1), false));
        state.workspaces.insert("C:/new".into(), at(Some(2), false));
        state.workspaces.insert("C:/gone".into(), at(Some(3), true));
        let order: Vec<_> = recent_workspaces(&state)
            .into_iter()
            .map(|(root, _)| root.to_str().unwrap())
            .collect();
        assert_eq!(order, ["C:/new", "C:/old", "C:/a", "C:/b"]);
    }

    #[test]
    fn hiding_a_workspace_keeps_its_tabs() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let repo = WorkspaceState {
            tabs: vec![saved("a", "C:/repo")],
            opened: Some(5),
            ..WorkspaceState::default()
        };
        save_workspace(&path, Path::new("C:/repo"), &repo).unwrap();
        hide_workspace(&path, Path::new("C:/repo")).unwrap();
        let loaded = load(&path).unwrap();
        assert!(loaded.workspaces[Path::new("C:/repo")].hidden);
        assert_eq!(loaded.workspaces[Path::new("C:/repo")].tabs, repo.tabs);
    }

    #[test]
    fn recent_sessions_are_newest_first_without_repeats_and_capped() {
        let mut recent = vec![];
        for i in 0..RECENT_PER_WORKTREE + 5 {
            remember_closed(&mut recent, saved(&i.to_string(), "w"));
        }
        remember_closed(&mut recent, saved("other", "v"));
        remember_closed(&mut recent, saved("3", "w"));
        assert_eq!(recent[0].acp_id, "3");
        assert_eq!(recent.iter().filter(|s| s.acp_id == "3").count(), 1);
        assert_eq!(
            recent
                .iter()
                .filter(|s| s.worktree == Path::new("w"))
                .count(),
            RECENT_PER_WORKTREE
        );
        assert!(recent.iter().any(|s| s.acp_id == "other"));
    }
}
