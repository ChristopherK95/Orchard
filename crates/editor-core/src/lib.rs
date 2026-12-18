//! The Rust core of the agent-first editor. It owns every process and all state; the frontend is a
//! view over its commands and events (ADR 0003). Vocabulary follows `CONTEXT.md`.

mod acp;
mod app_state;
mod attachments;
mod auto_suspend;
mod claude_account;
mod code_rabbit;
mod code_review;
mod core;
mod create_worktree;
mod dashboard;
mod definition;
mod diff;
mod documents;
mod edit_notes;
mod files;
mod fonts;
mod git;
mod git_status;
mod merge_conflicts;
mod merged;
mod names;
mod node;
mod permissions;
mod prerequisites;
mod process;
mod pull_request;
mod reminders;
mod remove_worktree;
mod session;
mod session_log;
mod settings;
mod setup;
mod statistics;
mod terminal;
mod worktrees;

pub use crate::acp::{AcpError, AdapterCommand, PROTOCOL_VERSION};
pub use crate::attachments::{Attachment, SentImage};
pub use crate::auto_suspend::{AutoSuspendReason, Clock, MemoryProbe, MemorySample, MemoryUsage};
pub use crate::claude_account::{ClaudeAccount, LoginState};
pub use crate::code_rabbit::{
    code_rabbit_prompt, CodeRabbitComment, CodeRabbitFeedback, CodeRabbitReply,
};
pub use crate::code_review::{
    CodeReview, CodeReviewFile, NewReviewComment, PendingComment, PendingReview, Question,
    SinceLastReview, Verdict,
};
pub use crate::core::{
    AutoSuspension, Core, CoreConfig, CoreError, CoreEvent, OtherConversation, QueuedPrompt,
    RecentSession, RecentWorkspace, SessionUsage, SlashCommand, TranscriptStream, WorkspaceInfo,
    TABS_SLOT,
};
pub use crate::create_worktree::{BranchInfo, BranchList, CreatedWorktree, NewWorktree};
pub use crate::dashboard::{AttentionReason, ReviewRequest, WorktreeAttention};
pub use crate::definition::Definition;
pub use crate::documents::{FileContent, OpenDocument, OpenedFile, PoppedOutFile, SaveOver};
pub use crate::edit_notes::EditNote;
pub use crate::files::{DirEntry, FileMatch, FileWatchConfig, IndexStats, WatchStatus};
pub use crate::fonts::FontFamily;
pub use crate::git_status::{
    BaseChange, BaseChanges, ChangeKind, CommitOutcome, CommitRequest, GitFile, GitOperation,
    GitStatus, LastCommit, MergeOutcome, PullOutcome, PushOutcome,
};
pub use crate::merge_conflicts::{merge_conflict_prompt, ConflictedFile, MergeConflicts};
pub use crate::merged::{MergeState, ReviewRow, WorktreeMerge};
pub use crate::node::NodeInstall;
pub use crate::prerequisites::{check_prerequisites, MissingPrerequisite, ToolCommand, Tools};
pub use crate::process::host_env;
pub use crate::pull_request::{
    ActionsJob, Check, CheckOutcome, CodeThread, CommitChanges, DiffSide, MyPullRequest,
    OpenPullRequest, PullRequestComment, PullRequestCommit, PullRequestDetails, PullRequestLabel,
    PullRequestOutcome, PullRequestProgress, PullRequestRequest, PullRequestStage,
    PullRequestState, PushToPullRequestOutcome, Review, ReviewCommit, ReviewFile, Reviewer,
    ReviewerState, SubmittedReview, Team,
};
pub use crate::reminders::{serve_reminders_mcp, Reminder, REMINDERS_MCP_ARG};
pub use crate::remove_worktree::{CommitSummary, RemovalCheck, RemoveWorktree, RemovedWorktree};
pub use crate::session::{
    DiffLine, DiffLineKind, PermissionMode, PermissionOption, PermissionOptionKind,
    PermissionOutcome, PermissionRequest, SessionId, SessionInfo, SessionState, ToolCallStatus,
    TranscriptDelta, TranscriptItem, TranscriptPage, TRANSCRIPT_PAGE,
};
pub use crate::settings::{
    Action, AgentSettings, Appearance, DashboardSettings, EditorSettings, LoadedSettings,
    Notifications, RepoSettings, SettingChange, Settings, WindowsShell,
};
pub use crate::setup::{SetupInfo, SetupStatus};
pub use crate::statistics::{Compared, Median, Statistics, Waiting};
pub use crate::terminal::{TerminalId, TerminalInfo, TerminalOutput, TerminalStream};
pub use crate::worktrees::WorktreeInfo;
