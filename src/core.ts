// Typed access to the Rust core over Tauri IPC. The shapes mirror editor-core's serde types.
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type SessionId = number;
export type SessionState = "working" | "needsYou" | "idle" | "suspended" | "exited";
export type PermissionMode = "askForEdits" | "acceptEdits" | "plan" | "auto";

export interface WorkspaceInfo {
  root: string;
  name: string;
}

/** One of the Recent Workspaces, as the Workspace picker lists it. */
export interface RecentWorkspace {
  root: string;
  name: string;
  /** When it was last opened (ms since the Unix epoch); null if before this was recorded. */
  opened: number | null;
  /** How many Tabs opening it restores. */
  sessions: number;
  /** Its folder is there (one that isn't can't be opened). */
  exists: boolean;
  /** Byte offsets into `root` of the characters the filter matched. */
  indices: number[];
}

/** A running shell (a Worktree can have several), numbered from 0 per Workspace. */
export interface TerminalInfo {
  id: number;
  worktree: string;
  /** What it's running: the foreground command where that can be told (Linux), else the shell. */
  name: string;
  /** Something other than the shell is in the foreground (Linux only). */
  busy: boolean;
  /** The Action that started it (it's then named after the Action, or its command). */
  action: string | null;
}

/** What a Worktree's terminal sends the Terminal panel. */
export type TerminalOutput =
  | { kind: "output"; text: string }
  /** What it printed before the panel came back to it: its queries were answered then. */
  | { kind: "replay"; text: string }
  | { kind: "exited"; code: number | null };

/** The Tabs view's view slot (each Columns view column has its own). */
export const TABS_SLOT = "tabs";

export interface SessionInfo {
  id: SessionId;
  name: string;
  worktree: string;
  state: SessionState;
  permissionMode: PermissionMode;
  /** Its mode can't be changed: it's in a Review Worktree, so it stays in Plan mode. */
  modeLocked: boolean;
  /** New transcript items since the Tab was last shown. */
  unread: number;
  /** The model it runs on, as the Agent names it ("Opus 4.8"); null until it's said. */
  model: string | null;
  /** When it last started or finished a turn (ms since the Unix epoch); null if it never has. */
  lastActive: number | null;
}

/** A file as the Manual editor opens it; `version` goes back with the save. */
/** Where a name is defined: an absolute path and a 1-based line. */
export interface Definition {
  path: string;
  line: number;
}

export interface OpenedFile {
  path: string;
  content:
    | {
        kind: "text";
        /** With "\n" line endings; `lineEnding` is the file's own, put back on save. */
        text: string;
        lineEnding: string;
        mixedLineEndings: boolean;
        readOnly: boolean;
        minified: boolean;
      }
    | { kind: "binary"; bytes: number }
    | { kind: "notUtf8"; bytes: number }
    | { kind: "tooBig"; bytes: number };
  version: string;
}

/** A file popped out into a window of its own: what it carries (undo history doesn't come along). */
export interface PoppedOutFile {
  path: string;
  text: string;
  /** As last saved, so the new window knows what's unsaved. */
  savedText: string;
  /** CodeMirror offsets into `text`. */
  cursor: number;
  anchor: number;
  version: string;
  lineEnding: string;
  wrap: boolean;
}

/** What a save may write over: the version read, or (once the user said so) anything. */
export type SaveOver = { kind: "version"; version: string } | { kind: "anything" };

export type SaveOutcome = { kind: "saved"; version: string } | { kind: "changedOnDisk" };

/** A Ctrl+P result. */
export interface FileMatch {
  /** `/`-separated, relative to the Worktree. */
  path: string;
  /** Offsets of the matched characters, for highlighting. */
  indices: number[];
}

/** An entry of a folder in the Files drawer. */
export interface DirEntry {
  name: string;
  /** `/`-separated, relative to the Worktree. */
  path: string;
  isDir: boolean;
  /** The file's git status code (`M`, `A`, `D`, `??`), if it's changed. */
  change: string | null;
  /** A folder with changed files inside. */
  hasChanges: boolean;
}

/** A closed Tab in a Worktree's Recent sessions. */
export interface RecentSession {
  /** The ACP session id, which `reopenSession` takes. */
  acpId: string;
  name: string;
  worktree: string;
}

/** A conversation the Agent has for a Worktree that the editor doesn't (started in a terminal…). */
export interface OtherConversation {
  /** The ACP session id, which `openConversation` takes. */
  acpId: string;
  /** What the Agent calls it (its summary or first prompt). */
  title: string | null;
  worktree: string;
  /** When it last changed (ISO 8601). */
  updatedAt: string | null;
}

export interface WorktreeInfo {
  path: string;
  /** The checked-out branch, or null when HEAD is detached. */
  branch: string | null;
  /** HEAD's short commit id. */
  head: string;
  isMain: boolean;
  /** Commits ahead of / behind the upstream; null without an upstream. */
  ahead: number | null;
  behind: number | null;
  changed: number;
  /** The PR number of a Review Worktree; null for any other Worktree. */
  review: number | null;
}

/** What "＋ worktree" creates: a new branch from a start point, or an existing (local or remote) branch. */
export type NewWorktree =
  | { kind: "newBranch"; name: string; startPoint: string | null }
  | { kind: "existingBranch"; name: string }
  /** Detached at `commit` (what a Review Worktree is). */
  | { kind: "detached"; name: string; commit: string };

export interface BranchInfo {
  /** `feat/x` for a local branch, `origin/feat/x` for a remote one. */
  name: string;
  remote: boolean;
  /** Where a local branch is checked out; such a branch can't be checked out again. */
  checkedOutIn: string | null;
}

export interface CreatedWorktree {
  worktree: WorktreeInfo;
  /** E.g. the fetch failed, so it started from what was fetched last. */
  warning: string | null;
  /** The repo's Worktree setup, now running; the core starts the first session after it. Null when
   *  the repo has none, so the caller starts the session. */
  setup: SetupInfo | null;
}

export interface CommitSummary {
  id: string;
  subject: string;
}

/** What removing a Worktree would stop and lose, for the confirmation dialog. */
export interface RemovalCheck {
  worktree: string;
  branch: string | null;
  /** Agent sessions that removal stops first. */
  sessions: SessionId[];
  /** A Review Worktree's review session (stopping it with the Worktree loses nothing). */
  reviewSession: SessionId | null;
  /** `XY path` lines as `git status --short` shows them (`??` = untracked); the first 100. */
  changes: string[];
  changedCount: number;
  /** Ignored files and folders (`node_modules/`, `.env`): deleted too, shown so it's no surprise. */
  ignored: string[];
  ignoredCount: number;
  /** Commits only this Worktree has (not pushed, merged into the Base, or on another branch). */
  unpushed: CommitSummary[];
  unpushedCount: number;
  base: string;
  /** Merged into the Base (or its changes are, after a squash or rebase merge), or nothing of its own:
   *  "Delete branch too" starts ticked, and deleting the branch loses nothing. */
  merged: boolean;
  /** Where: the Base, or another branch its PR went into (`origin/project`). Null if not merged. */
  mergedInto: string | null;
  /** Removing it at all needs "Discard and remove". */
  discardToRemove: boolean;
  /** Deleting the branch too needs "Discard and remove". */
  discardToDeleteBranch: boolean;
  /** Identifies exactly the work listed; "Discard and remove" sends it back. */
  fingerprint: string;
}

/** How a Worktree's branch stands against its Base, or another branch its PR went into. */
export type MergeState =
  /** Its commits are in `into` (a merge commit, or a fast-forward into the Base). */
  | { kind: "merged"; into: string }
  /** Its changes are in `into` under other commits: a squash or rebase merge. */
  | { kind: "changesInBase"; into: string }
  /** No commits of its own yet. */
  | { kind: "nothingNew" }
  /** Not found in the Base, but its remote branch was deleted (the PR merged some other way, or closed). */
  | { kind: "remoteDeleted"; commits: number }
  /** Its PR was closed without merging: its commits will never reach the Base. */
  | { kind: "pullRequestClosed"; number: number; commits: number }
  | { kind: "notMerged"; commits: number };

/** One row of the Worktrees overview. */
export interface WorktreeMerge {
  path: string;
  branch: string | null;
  isMain: boolean;
  /** The Worktree's Base, which it's measured against. */
  base: string;
  /** Null for the main checkout, and when it couldn't be told (`error`). */
  merge: MergeState | null;
  error: string | null;
  /** Uncommitted changes (removal loses them whatever `merge` says). */
  changed: number;
  /** A Review Worktree's Code review (its `merge` is then null: its commits are the PR's). */
  review: ReviewRow | null;
}

/** The Code review a Review Worktree is for, as the Worktrees overview shows it. */
export interface ReviewRow {
  number: number;
  /** The review was submitted, or the PR merged or closed: the Review Worktree can go. */
  done: boolean;
}

export interface RemoveWorktree {
  /** "Discard and remove": the shown check's fingerprint (work that changed since is refused). */
  discard: string | null;
  deleteBranch: boolean;
}

export interface RemovedWorktree {
  /** E.g. the Worktree is gone but its branch couldn't be deleted. */
  warning: string | null;
}

export type SetupStatus =
  | { kind: "running"; step: number }
  | { kind: "startingSession" }
  | { kind: "failed"; step: number; message: string }
  /** The commands ran (or were skipped), but the Agent session didn't start. */
  | { kind: "sessionFailed"; message: string }
  | { kind: "done"; sessionId: SessionId }
  /** Done in a Review Worktree, where no session starts by itself. */
  | { kind: "finished" };

/** The setup is over: its session started (`done`), or a Review Worktree's, which starts none, ran (`finished`). */
export const setupOver = (status: SetupStatus) => status.kind === "done" || status.kind === "finished";

export interface SetupInfo {
  worktree: string;
  commands: string[];
  status: SetupStatus;
  /** What the commands printed so far (the latest 256 KB). */
  output: string;
}

export interface Appearance {
  /** null: the bundled default (Geist / Geist Mono). */
  uiFont: string | null;
  codeFont: string | null;
  codeFontSize: number;
  ligatures: boolean;
  userBubble: BubbleColor;
}

/** The colours the user's chat bubbles can have. */
export const BUBBLE_COLORS = ["grey", "green", "blue", "purple", "pink", "orange"] as const;
export type BubbleColor = (typeof BUBBLE_COLORS)[number];

export interface FontFamily {
  name: string;
  monospace: boolean;
}

/** A Node.js found on this machine. */
export interface NodeInstall {
  /** Without the "v" (24.1.0). */
  version: string;
  path: string;
  /** nvm, fnm, volta, asdf, mise, n or system. */
  source: string;
  /** Used when none is picked. */
  automatic: boolean;
}

export interface Settings {
  appearance: Appearance;
  editor: { vim: boolean };
  notifications: { turnFinished: boolean };
  dashboard: { openOnStart: boolean };
  agents: {
    memoryLimitMb: number;
    idleSuspend: boolean;
    idleSuspendMinutes: number;
    /** The `node` executable the Agents run on; null: the one on the login shell's PATH. */
    node: string | null;
    /** The permission mode a new Tab starts in. */
    defaultMode: PermissionMode;
  };
}

export type WindowsShell = "powershell" | "git-bash";

/** One repo's section of the settings file. */
export interface RepoSettings {
  /** Worktree setup commands, run in order in each new Worktree. */
  setup: string[];
  /** Replaces `setup` on Windows / Linux, when set. */
  setupWindows: string[] | null;
  setupLinux: string[] | null;
  windowsShell: WindowsShell;
  /** Named commands run on demand, each command in a shell of its own. */
  actions: Action[];
  /** Added to every push (`--no-verify`, say), one argument each. */
  pushArgs: string[];
  /** The Claude account's folder its Agent sessions run under (`~` allowed); null: the default. */
  claudeConfigDir: string | null;
}

/** A Claude account the open Workspace's Agent sessions can run on. */
export interface ClaudeAccount {
  configDir: string;
  /** Claude Code's default folder (the repo names none). */
  default: boolean;
  /** The open Workspace's. */
  current: boolean;
  /** Who is logged in there; null: nobody yet. */
  email: string | null;
  /** "Personal" for an individual plan, else the organization's name: what tells two logins of
   *  one email apart. */
  organization: string | null;
  /** As claude.ai shows it: "Pro", "Team · Premium seat", … */
  plan: string | null;
}

/** An Action: its commands each run in a new shell of the Worktree's Terminal panel. */
export interface Action {
  name: string;
  run: string[];
}

/** How a Claude login is going: `url` is the page to open by hand if the browser didn't open. */
export type ClaudeLoginState =
  | { kind: "waiting"; url: string | null }
  | { kind: "done" }
  | { kind: "failed"; message: string }
  | { kind: "cancelled" };

/** One change the settings page makes (repo ones are to the open repo's section). */
export type SettingChange =
  | { kind: "uiFont"; family: string | null }
  | { kind: "codeFont"; family: string | null }
  | { kind: "codeFontSize"; px: number }
  | { kind: "ligatures"; on: boolean }
  | { kind: "userBubble"; color: BubbleColor }
  | { kind: "vim"; on: boolean }
  | { kind: "turnFinished"; on: boolean }
  | { kind: "dashboardOpenOnStart"; on: boolean }
  | { kind: "memoryLimitMb"; mb: number }
  | { kind: "idleSuspend"; on: boolean }
  | { kind: "idleSuspendMinutes"; minutes: number }
  | { kind: "node"; path: string | null }
  | { kind: "defaultMode"; mode: PermissionMode }
  | { kind: "pushArgs"; args: string[] }
  | { kind: "setup"; commands: string[] }
  | { kind: "setupWindows"; commands: string[] | null }
  | { kind: "setupLinux"; commands: string[] | null }
  | { kind: "windowsShell"; shell: WindowsShell }
  | { kind: "actions"; actions: Action[] }
  | { kind: "claudeConfigDir"; path: string | null };

export interface MemoryUsage {
  usedBytes: number;
  limitBytes: number;
}

export interface LoadedSettings {
  settings: Settings;
  /** Why the settings file was rejected; the settings above are the last good ones. */
  error: string | null;
}

export interface BranchList {
  branches: BranchInfo[];
  /** Set when origin couldn't be fetched (the list is as last fetched). */
  warning: string | null;
}

export interface MissingPrerequisite {
  tool: string;
  found: string | null;
  message: string;
}

export type PermissionOptionKind = "allowOnce" | "allowAlways" | "rejectOnce" | "rejectAlways";

export interface PermissionOption {
  id: string;
  name: string;
  kind: PermissionOptionKind;
}

export interface DiffLine {
  kind: "hunk" | "context" | "added" | "removed";
  text: string;
}

export interface PermissionRequest {
  toolCallId: string;
  title: string;
  kind: string | null;
  target: string | null;
  /** The file it would change (absolute), if it's a file. */
  file: string | null;
  diff: DiffLine[] | null;
  options: PermissionOption[];
}

/** The Git drawer's view of a Worktree. */
export interface GitStatus {
  branch: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  files: GitFile[];
  lastCommit: { id: string; subject: string } | null;
  /** A merge, rebase, cherry-pick or revert in progress; its conflicted files are the `conflicted` ones. */
  operation: "merge" | "rebase" | "cherryPick" | "revert" | "am" | null;
  /** Sessions in this Worktree in the middle of a turn (a branch switch waits for them). */
  midTurn: string[];
}

/** A changed file: git's status letters for what's staged and what isn't (`?`: untracked). */
export interface GitFile {
  /** Relative to the Worktree, `/`-separated. */
  path: string;
  staged: string | null;
  unstaged: string | null;
  renamedFrom: string | null;
  conflicted: boolean;
}

export interface CommitRequest {
  message: string;
  amend?: boolean;
  evenIfWorking?: boolean;
  evenIfPushed?: boolean;
}

export type CommitOutcome =
  | { kind: "committed"; id: string }
  /** Sessions in the Worktree are Working: ask first. */
  | { kind: "sessionsWorking"; sessions: string[] }
  /** Amending would rewrite a pushed commit: ask first. */
  | { kind: "alreadyPushed" };

/** "Changes vs base": what the branch changed since it split from its Base. */
export interface BaseChanges {
  /** The Worktree's Base: the default (`origin/<default>`), its start point, or one set for it. */
  base: string;
  isDefault: boolean;
  /** Where the branch split from it: what each file's diff runs from. */
  split: string;
  files: BaseChange[];
}

export interface BaseChange {
  /** Relative to the Worktree. */
  path: string;
  change: "added" | "modified" | "deleted" | "renamed";
  renamedFrom: string | null;
}

/** What a push did. */
/** "Review": every file the Worktree's PR would change, committed or not. */
export interface Review {
  /** null when HEAD is detached. */
  branch: string | null;
  base: string;
  /** Where the branch split from its Base: what each file's diff runs from. */
  split: string;
  files: ReviewFile[];
  /** The branch's commits since the split, oldest first. */
  commits: ReviewCommit[];
  /** Files with changes not committed yet (committed on Create PR). */
  uncommitted: number;
  operationInProgress: boolean;
  /** The remote the branch is pushed to, and its branches (without `<remote>/`). */
  remote: string;
  targets: string[];
  /** The branch the PR goes into unless another is chosen ("" if none could be told). */
  target: string;
}

export interface ReviewCommit {
  id: string;
  shortId: string;
  subject: string;
  /** A merge commit: what it changed is only its conflicts' resolutions. */
  merge: boolean;
}

/** What one commit changed on its own, and the parent its diffs run from (for a merge, git's own redo of it, conflict markers and all). */
export interface CommitChanges {
  parent: string;
  files: ReviewFile[];
}

export interface ReviewFile {
  path: string;
  change: BaseChange["change"];
  renamedFrom: string | null;
  uncommitted: boolean;
}

export interface PullRequestRequest {
  target: string;
  title: string;
  body: string;
  commitMessage: string;
  draft: boolean;
  evenIfWorking?: boolean;
}

/** The PR already open from the Worktree's branch (Review then offers Push instead). */
export interface OpenPullRequest {
  number: number;
  url: string;
  /** The branch it goes into. */
  target: string;
}

/** The PR of a Worktree's branch, as the PR overlay shows it. */
export interface PullRequestDetails {
  /** Its GraphQL node id. */
  id: string;
  number: number;
  title: string;
  url: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  /** Markdown. */
  body: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  mergedBy: string | null;
  closedAt: string | null;
  /** The branch it comes from, and the one it goes into. */
  head: string;
  base: string;
  /** The commits its head and base branches are at. */
  headOid: string;
  baseOid: string;
  /** The user is asked to review it, or has reviewed it. */
  viewerIsReviewer: boolean;
  /** The commit the user's last review was on, if they've reviewed it. */
  viewerLastReviewOid: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  mergeable: string;
  mergeState: string;
  labels: { name: string; color: string }[];
  milestone: string | null;
  assignees: string[];
  reviewers: Reviewer[];
  checks: Check[];
  /** The conversation, oldest first. */
  comments: PullRequestComment[];
  reviews: SubmittedReview[];
  /** The comments on its code, by thread. */
  threads: CodeThread[];
  /** Why the comments on its code couldn't be read. */
  threadsError: string | null;
  /** The organisation's top-level teams, each with its sub-teams' members too (none for a user's repo). */
  teams: { name: string; slug: string; members: string[] }[];
  /** Why the teams couldn't be read. */
  teamsError: string | null;
  commits: { shortId: string; subject: string; author: string; date: string }[];
}

/** One of the user's PRs, as the Dashboard and the PR board show it. */
export interface MyPullRequest {
  number: number;
  title: string;
  url: string;
  /** The branch it comes from, and the one it goes into. */
  head: string;
  base: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  /** Where it stands: its column on the PR board. */
  stage: PullRequestStage;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  reviewers: Reviewer[];
  checks: Check[];
  /** It conflicts with the branch it goes into. */
  conflicts: boolean;
  /** How many review threads CodeRabbit started on it aren't resolved: the changes it still asks for. */
  codeRabbitComments: number;
  /** How many review threads Claude started on it still ask for something: its review workflow's
   * findings not resolved, the Claude app's comments nobody has replied to. */
  claudeComments: number;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
}

/** CodeRabbit's open review comments on one PR. */
export interface CodeRabbitFeedback {
  /** Who the comments are from: "CodeRabbit" or "Claude". */
  reviewer: string;
  number: number;
  title: string;
  comments: CodeRabbitComment[];
}

/** Where one PR conflicts with the branch it goes into. */
export interface MergeConflicts {
  number: number;
  title: string;
  /** The PR's branch. */
  head: string;
  /** The branch it goes into. */
  base: string;
  /** Empty when the two merge cleanly now (GitHub's answer may lag behind a push). */
  files: ConflictedFile[];
}

/** One file that merging the base branch in would leave conflicted. */
export interface ConflictedFile {
  path: string;
  /** git's kind of conflict ("content", "modify/delete", …), if it named one. */
  kind: string | null;
  /** What git said about it. */
  messages: string[];
}

/** One review thread CodeRabbit started that isn't resolved. */
export interface CodeRabbitComment {
  /** The thread's first comment's id (what a reply on GitHub goes to). */
  id: number;
  path: string;
  /** The line it's on now, else (outdated) the one it was made on. */
  line: number | null;
  /** The code it was made on has changed since. */
  outdated: boolean;
  /** How much it matters: "Critical", "Major", "Minor", "Trivial" or "Info" (Claude's review
   * workflow: "Should fix", "Nit", …). */
  severity: string | null;
  /** Its id among the findings of Claude's review workflow ("F1"). */
  finding: string | null;
  /** The rest of CodeRabbit's labels for it ("Functional Correctness", "Quick win"). */
  tags: string[];
  /** What it's about in a line. */
  headline: string;
  /** The rest of what it says, in Markdown. */
  body: string;
  /** What CodeRabbit wrote for an AI agent to act on. */
  agentPrompt: string | null;
  url: string;
  /** What's been said on the thread since, in order. */
  replies: { author: string; body: string }[];
}

/** A Worktree (the main checkout too) that needs attention, with every reason, for the Dashboard. */
export interface WorktreeAttention {
  path: string;
  /** null when HEAD is detached. */
  branch: string | null;
  reasons: AttentionReason[];
}

export type AttentionReason =
  | { kind: "uncommitted"; files: number }
  | { kind: "unpushed"; commits: number }
  | { kind: "behind"; commits: number }
  /** A branch with no upstream, and commits since its Base. */
  | { kind: "noUpstream"; commits: number }
  | { kind: "operation"; operation: "merge" | "rebase" | "cherryPick" | "revert" | "am" };

/** An open, non-draft PR asking the user (not a team of theirs) for a review. */
export interface ReviewRequest {
  number: number;
  title: string;
  url: string;
  author: string;
  /** The branch it comes from. */
  head: string;
  checks: Check[];
  /** When the user was last asked (null if GitHub doesn't say). */
  requestedAt: string | null;
  /** They've reviewed it before and are asked again. */
  reRequested: boolean;
}

/** A median time over some PRs (`seconds` null: nothing to count). */
export interface Median {
  seconds: number | null;
  count: number;
}

/** A figure for the period and for the one before it. */
export interface Compared<T> {
  now: T;
  before: T;
}

/** A PR that has waited since a time (ISO, as GitHub gave it). */
export interface Waiting {
  number: number;
  title: string;
  since: string;
}

/** The days the Dashboard's statistics can cover. */
export type StatisticsDays = 7 | 30 | 90;

/** The Dashboard's statistics of the user's work in the Worktree's repo, each against the period before. */
export interface Statistics {
  days: StatisticsDays;
  /** The user's PRs merged, into any base branch. */
  merged: Compared<number>;
  /** From first ready for review to merged, draft time left out. */
  timeToMerge: Compared<Median>;
  /** From first ready to the first review by someone else (bots left out). */
  timeToFirstReview: Compared<Median>;
  /** The period's open, non-draft PRs nobody else has reviewed yet. */
  stillWaiting: number;
  /** PRs by others the user reviewed (several reviews of one count once). */
  reviewsGiven: Compared<number>;
  oldestOpen: Waiting | null;
  longestRequest: Waiting | null;
}

export type PullRequestStage = "draft" | "waitingForReview" | "changesRequested" | "checksFailing" | "approved" | "merged" | "closed";

export type ReviewerState = "requested" | "approved" | "changesRequested" | "commented" | "dismissed";

export interface Reviewer {
  name: string;
  team: boolean;
  state: ReviewerState;
  /** Asked to review (again, when they already have). */
  requested: boolean;
}

export interface Check {
  name: string;
  workflow: string | null;
  outcome: "pending" | "success" | "failure" | "skipped";
  url: string | null;
  /** The GitHub Actions job it is (it can be re-run), if it's one. */
  job: { run: number; job: number } | null;
}

export interface PullRequestComment {
  /** Its id on GitHub, for a comment on code (what a reply goes under); null in the conversation. */
  id: number | null;
  author: string;
  body: string;
  createdAt: string;
  url: string | null;
  edited: boolean;
  minimized: boolean;
  /** The review it was made in (its `SubmittedReview.id`), for a comment on code. */
  reviewId: number | null;
}

export interface SubmittedReview {
  /** Its id on GitHub (what its comments on code name); null when it couldn't be read. */
  id: number | null;
  author: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  body: string;
  submittedAt: string;
}

export interface CodeThread {
  path: string;
  /** None once the code it was on has changed (outdated). */
  line: number | null;
  originalLine: number | null;
  /** Which side of the diff its lines are on, and the first of them for a range. */
  side: DiffSide;
  startLine: number | null;
  /** The code it was on has changed since (GitHub no longer places it in the diff). */
  outdated: boolean;
  url: string;
  diffHunk: string;
  comments: PullRequestComment[];
}

/** A diff's old side (the base's lines) or new side (the head's). */
export type DiffSide = "left" | "right";

/** A Code review, as its overlay shows it. */
export interface CodeReview {
  number: number;
  title: string;
  /** The Review Worktree. */
  worktree: string;
  /** The PR's head as fetched (what the Review Worktree is at), its base branch, and where they split. */
  head: string;
  base: string;
  mergeBase: string;
  files: CodeReviewFile[];
  /** The PR's commits since it split from its base branch, oldest first. */
  commits: ReviewCommit[];
  /** What changed since the user's last review, when they've reviewed it before. */
  sinceLastReview: SinceLastReview | null;
  pending: PendingReview;
  /** The Review Worktree's setup, while it runs (or after it failed) in this run of the editor. */
  setup: SetupInfo | null;
  /** The review Agent session, whose Tab the Code review is; null while the setup runs or after it failed. */
  session: SessionId | null;
}

/** A file the PR changes. */
export interface CodeReviewFile {
  /** `/`-separated, relative to the repository. */
  path: string;
  change: BaseChange["change"];
  renamedFrom: string | null;
  additions: number;
  deletions: number;
  /** Ticked Viewed on GitHub by the user. */
  viewed: boolean;
}

/** The files changed since the user last reviewed the PR (a re-requested review). */
export interface SinceLastReview {
  /** The commit their last review was on. */
  commit: string;
  files: CodeReviewFile[];
  /** The ids of the PR's commits that weren't in it (all of them after a force-push). */
  commits: string[];
}

/** The comments not submitted yet, and the lines Claude was asked about. */
export interface PendingReview {
  comments: PendingComment[];
  questions: Question[];
}

/** A comment on a line (`line`) or a range (`startLine` to `line`) of one side of a file's diff. */
export interface PendingComment {
  id: number;
  path: string;
  side: DiffSide;
  startLine: number | null;
  line: number;
  /** Markdown. */
  body: string;
  /** The text of `line` when the comment was made. */
  lineText: string;
  /** Its line is gone from the diff since (new commits): it must be moved or removed to submit. */
  outdated: boolean;
  /** It started as an answer of Claude's to a question about these lines. */
  fromQuestion: boolean;
}

export interface NewReviewComment {
  path: string;
  side: DiffSide;
  startLine?: number | null;
  line: number;
  body: string;
  fromQuestion?: boolean;
}

/** Lines Claude was asked about ("Ask Claude"); `attachment` is the name of what was attached. */
export interface Question {
  path: string;
  side: DiffSide;
  startLine: number | null;
  line: number;
  attachment: string;
}

/** What a submitted review says of the PR. */
export type Verdict = "approve" | "requestChanges" | "comment";

/** What `submitReview` rejects with: GitHub turned it down (`message` is GitHub's, `paths` the
 *  files its errors name), comments are outdated (`count`), or something else went wrong. */
export interface SubmitError {
  kind: "submitFailed" | "outdatedComments" | "other";
  message: string;
  paths: string[];
  count: number;
}

export type PushToPullRequestOutcome =
  | { kind: "sessionsWorking"; sessions: string[] }
  | { kind: "pushed"; to: string; committed: string | null }
  | { kind: "rejected"; committed: string | null };

/** How Create PR is getting on: a step starting, or output from what it runs (hooks, git, gh). */
export type PullRequestProgress = { kind: "step"; text: string } | { kind: "output"; text: string };

export type PullRequestOutcome =
  | { kind: "sessionsWorking"; sessions: string[] }
  | { kind: "created"; url: string; committed: string | null }
  /** The branch already had an open PR: the push updated it. */
  | { kind: "alreadyOpen"; url: string; committed: string | null }
  | { kind: "pushRejected"; committed: string | null };

export type PushOutcome =
  | { kind: "pushed"; to: string }
  /** The remote has commits this branch hasn't. */
  | { kind: "rejected" };

/** What a pull did: it only ever fast-forwards. */
export type PullOutcome =
  /** Sessions in the Worktree are mid-turn: ask first. */
  | { kind: "sessionsWorking"; sessions: string[] }
  | { kind: "upToDate" }
  | { kind: "fastForwarded"; commits: number }
  /** A merge or rebase would be needed: left to an Agent or a terminal. */
  | { kind: "diverged"; ahead: number; behind: number };

/** What merging `origin/<branch>` (a PR's base) into a Worktree's branch did. */
export type MergeOutcome =
  /** Sessions in the Worktree are mid-turn: ask first. */
  | { kind: "sessionsWorking"; sessions: string[] }
  /** The branch and its remote have both moved on: nothing was done. */
  | { kind: "diverged"; ahead: number; behind: number }
  /** `pulled`: the commits first fast-forwarded from the branch's upstream. */
  | { kind: "upToDate"; pulled: number }
  /** Merged, then pushed to `to` (`remote/branch`). */
  | { kind: "merged"; pulled: number; commits: number; to: string }
  /** Merged, but the push failed or was turned down. */
  | { kind: "mergedNotPushed"; pulled: number; commits: number; reason: string }
  /** The merge stopped on conflicts in these files and is left in progress. */
  | { kind: "conflicts"; pulled: number; files: string[] };

/** A hand edit to a file the session read or edited, waiting for its next prompt. */
export interface EditNote {
  path: string;
  /** Relative to the session's Worktree. */
  name: string;
  added: number;
  removed: number;
  /** Null when it's too big: the note just says the file changed substantially. */
  diff: DiffLine[] | null;
}

/** A file open in a Manual editor, in some window. */
export interface OpenDocument {
  path: string;
  window: string;
  dirty: boolean;
  version: string;
}

/** A file or image going with the next prompt (made by `attachFile` / `attachData`). */
export type Attachment =
  | { kind: "image"; name: string; mimeType: string; /** base64 */ data: string; /** Its kept copy, which the transcript shows it from. */ saved?: string }
  | { kind: "text"; name: string; path: string | null; text: string };

/** An image a sent message shows: `path` is its kept copy (for `sentImage`), null if none was kept. */
export interface SentImage {
  name: string;
  path: string | null;
}

/** A message written while the Agent worked, sent when the turn ends Idle. */
export interface QueuedPrompt {
  text: string;
  attachments: Attachment[];
}

export type PermissionOutcome = { kind: "selected"; optionId: string } | { kind: "cancelled" };

export type TranscriptItem =
  /** `editNotes`: the Edit notes sent with it ("a.rs (+1 −1)"); `attachments`: the names of the files sent with it; `images`: its images. */
  | { kind: "user"; text: string; editNotes?: string[]; attachments?: string[]; images?: SentImage[] }
  | { kind: "agent"; text: string }
  | { kind: "notice"; text: string }
  | { kind: "permission"; request: PermissionRequest; outcome: PermissionOutcome | null }
  | {
      kind: "toolCall";
      toolCallId: string;
      title: string;
      /** ACP's tool kind: read, edit, execute, … */
      toolKind: string | null;
      target: string | null;
      status: "pending" | "inProgress" | "completed" | "failed";
    };

/** A run of transcript items starting at absolute index `start`. */
export interface TranscriptPage {
  start: number;
  items: TranscriptItem[];
}

export type TranscriptDelta =
  /** The latest page: items `start..`. Indexes in the other deltas are absolute. */
  | { kind: "reset"; start: number; items: TranscriptItem[] }
  | { kind: "itemAdded"; index: number; item: TranscriptItem }
  | { kind: "textAppended"; index: number; text: string }
  | { kind: "itemUpdated"; index: number; item: TranscriptItem };

/** Why Idle sessions were Suspended automatically. */
export type AutoSuspendReason =
  | { kind: "memoryLimit"; usedBytes: number; limitBytes: number }
  | { kind: "lowMemory"; availableBytes: number }
  | { kind: "idle"; minutes: number };

/** A slash command the Agent offers (Claude Code's own, a custom command or a skill); typing
 *  `/name args` as the prompt runs it. */
export interface SlashCommand {
  name: string;
  description: string;
  /** What to type after it, if it takes input. */
  hint: string | null;
}

/** How much of its context window a session fills, and the tokens it has spent (none of it is
 *  kept across restarts). */
export interface SessionUsage {
  /** Tokens in the context window now; null until the Agent has said. */
  contextUsed: number | null;
  /** The model's context window. */
  contextSize: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** In US dollars, since the Agent last picked the conversation up. */
  costUsd: number | null;
}

/** One of the Workspace's Reminders. */
export interface Reminder {
  id: number;
  text: string;
  done: boolean;
  /** When it was added, in ms since the Unix epoch. */
  created: number;
  /** The Worktree of the Agent session that added it; absent when the user did. */
  worktree?: string;
  /** When the user is notified, in ms since the Unix epoch; absent: never. */
  due?: number;
  /** The user has been notified it's due. */
  notified?: boolean;
}

export type CoreEvent =
  /** The open Workspace's Reminders changed (by the user or an Agent): all of them, oldest first. */
  | { kind: "remindersChanged"; reminders: Reminder[] }
  /** A reminder's time has come (or came while the editor was closed): notify, once. */
  | { kind: "reminderDue"; reminder: Reminder }
  /** An Agent session added a reminder. */
  | { kind: "reminderAdded"; reminder: Reminder }
  | { kind: "sessionCreated"; session: SessionInfo }
  | { kind: "sessionStateChanged"; sessionId: SessionId; state: SessionState }
  | { kind: "permissionModeChanged"; sessionId: SessionId; mode: PermissionMode }
  | { kind: "sessionModelChanged"; sessionId: SessionId; model: string }
  | { kind: "sessionActivityChanged"; sessionId: SessionId; at: number }
  | { kind: "sessionUnreadChanged"; sessionId: SessionId; unread: number }
  /** The slash commands (and skills) the session's Agent offers: the whole list. */
  | { kind: "availableCommandsChanged"; sessionId: SessionId; commands: SlashCommand[] }
  /** The session's context window use or tokens spent changed. */
  | { kind: "usageChanged"; sessionId: SessionId; usage: SessionUsage }
  | { kind: "worktreesChanged"; worktrees: WorktreeInfo[] }
  /** A shell started or went: every running shell, oldest first. */
  | { kind: "terminalsChanged"; terminals: TerminalInfo[] }
  | { kind: "sessionClosed"; sessionId: SessionId }
  /** A popped-out window closed before it showed its file: `window` reopens it. */
  | { kind: "popOutReturned"; window: string; file: PoppedOutFile }
  /** A clean file open in `window` changed on disk: reload it. */
  | { kind: "documentChangedOnDisk"; window: string; path: string }
  /** A file with unsaved changes open in `window` changed on disk (or was deleted): ask. */
  | { kind: "documentConflicted"; window: string; path: string; deleted: boolean }
  /** A file `window` was told changed is back as the editor has it: nothing to ask. */
  | { kind: "documentBackOnDisk"; window: string; path: string }
  | { kind: "documentsChanged"; documents: OpenDocument[] }
  | { kind: "editNotesChanged"; sessionId: SessionId; notes: EditNote[] }
  /** Queued, added to, taken back, or sent (null). */
  | { kind: "queuedPromptChanged"; sessionId: SessionId; queued: QueuedPrompt | null }
  /** The Worktree's git status may have changed (coalesced). */
  | { kind: "gitStatusChanged"; worktree: string }
  | { kind: "filesChanged"; worktree: string }
  | { kind: "fileWatchFallback"; worktree: string; message: string }
  | { kind: "autoSuspended"; suspended: { session: SessionInfo; reason: AutoSuspendReason }[] }
  | { kind: "recentSessionsChanged"; worktree: string; sessions: RecentSession[] }
  | { kind: "settingsChanged"; settings: LoadedSettings }
  /** How logging in to the Claude account in `configDir` (null: the default) is going. */
  | { kind: "claudeLogin"; configDir: string | null; state: ClaudeLoginState }
  | { kind: "setupChanged"; worktree: string; commands: string[]; status: SetupStatus }
  | { kind: "setupOutput"; worktree: string; text: string }
  /** PR `number`'s Pending review changed (a comment added, edited or removed, a question, or Submit). */
  | { kind: "pendingReviewChanged"; number: number };

export const core = {
  prerequisites: () => invoke<MissingPrerequisite[]>("prerequisites"),
  /** Whether an installed app still has to fetch the ACP adapter (its first run). */
  adapterMissing: () => invoke<boolean>("adapter_missing"),
  /** Fetches the pinned ACP adapter with npm; rejects with npm's error. */
  installAdapter: () => invoke<void>("install_adapter"),
  defaultWorkspacePath: () => invoke<string | null>("default_workspace_path"),
  /** Opens the repository containing `path` (a leading `~` is the home folder). */
  openWorkspace: (path: string) => invoke<WorkspaceInfo>("open_workspace", { path }),
  /** The Workspace opening `path` would open, without opening it. */
  workspaceFor: (path: string) => invoke<WorkspaceInfo>("workspace_for", { path }),
  /** Closes every popped-out Manual editor window, unsaved changes or not. */
  closePopOuts: () => invoke<void>("close_pop_outs"),
  /** The Workspace picker's list: the Recent Workspaces matching `query` (all, newest first, if empty). */
  recentWorkspaces: (query: string) => invoke<RecentWorkspace[]>("recent_workspaces", { query }),
  /** Takes a Workspace off the Recent Workspaces; its saved Tabs stay. */
  removeRecentWorkspace: (root: string) => invoke<void>("remove_recent_workspace", { root }),
  /** The native folder dialog (titled "Open a repository" unless `title`); null if it was cancelled. */
  pickFolder: (title?: string) => invoke<string | null>("pick_folder", { title }),
  /** Makes the folder `name` in `location` a new git repository with an empty first commit; its folder. */
  createRepository: (location: string, name: string) => invoke<string>("create_repository", { location, name }),
  newSession: () => invoke<SessionId>("new_session"),
  newSessionIn: (worktree: string) => invoke<SessionId>("new_session_in", { worktree }),
  /** The Worktree being looked at (its files are indexed and watched). */
  showWorktree: (worktree: string) => invoke<void>("show_worktree", { worktree }),
  /** Ctrl+P: files best matching `query`, typos allowed. */
  /** With `typos`, files a typo or two away match too (Ctrl+P); without, only ones with all of the
   *  query's characters in order (the `@` menu, which then narrows as more is typed). */
  findFiles: (worktree: string, query: string, limit: number, typos = true) =>
    invoke<FileMatch[]>("find_files", { worktree, query, limit, typos }),
  /** A folder (`""` = the Worktree's root) for the Files drawer. */
  listDir: (worktree: string, dir: string) => invoke<DirEntry[]>("list_dir", { worktree, dir }),
  /** The open Tabs in order (after a restart, the restored ones, Suspended). */
  sessions: () => invoke<SessionInfo[]>("sessions"),
  /** Closes a Tab; its session goes to its Worktree's Recent sessions. */
  closeTab: (sessionId: SessionId) => invoke<void>("close_tab", { sessionId }),
  /** Closes a Tab without keeping it in the Recent sessions. */
  closeAndForget: (sessionId: SessionId) => invoke<void>("close_and_forget", { sessionId }),
  clearSession: (sessionId: SessionId) => invoke<SessionId>("clear_session", { sessionId }),
  recentSessions: (worktree: string) => invoke<RecentSession[]>("recent_sessions", { worktree }),
  /** Reopens a Recent session in a new Tab, with its conversation. */
  reopenSession: (acpId: string) => invoke<SessionId>("reopen_session", { acpId }),
  /** The Agent's conversations in a Worktree that aren't Tabs or Recent sessions, newest first. */
  otherConversations: (worktree: string) => invoke<OtherConversation[]>("other_conversations", { worktree }),
  /** Opens one of `otherConversations` in a new Tab (or shows its Tab, if it's one already). */
  openConversation: (c: OtherConversation) =>
    invoke<SessionId>("open_conversation", { worktree: c.worktree, acpId: c.acpId, title: c.title }),
  /** `Ctrl+Shift+T`: the most recently closed session (null when there's none). */
  reopenLastClosed: () => invoke<SessionId | null>("reopen_last_closed"),
  /** The Tab shown last (before the restart, if restored). */
  lastActiveSession: () => invoke<SessionId | null>("last_active_session"),
  worktrees: () => invoke<WorktreeInfo[]>("worktrees"),
  refreshWorktrees: () => invoke<void>("refresh_worktrees"),
  createWorktree: (spec: NewWorktree) => invoke<CreatedWorktree>("create_worktree", { spec }),
  /** Every Worktree, main checkout first, with whether its branch is merged into its Base (as last fetched). */
  mergeOverview: () => invoke<WorktreeMerge[]>("merge_overview"),
  removalCheck: (worktree: string) => invoke<RemovalCheck>("removal_check", { worktree }),
  /** Stops the Worktree's sessions and setup, then removes it; refuses if that loses work without `discard`. */
  removeWorktree: (worktree: string, options: RemoveWorktree) => invoke<RemovedWorktree>("remove_worktree", { worktree, options }),
  /** Fetches first, so remote branches are current. */
  branches: () => invoke<BranchList>("branches"),
  /** As last fetched, without fetching: shown while `branches` fetches. */
  branchesAsFetched: () => invoke<BranchList>("branches_as_fetched"),
  suggestBranchName: () => invoke<string>("suggest_branch_name"),
  defaultStartPoint: () => invoke<string>("default_start_point"),
  settings: () => invoke<LoadedSettings>("settings"),
  /** Adds this repo's section to the settings file if need be; the file's path, to edit. */
  openRepoSettings: () => invoke<string>("open_repo_settings"),
  /** The fonts installed on this machine (found once per run). */
  installedFonts: () => invoke<FontFamily[]>("installed_fonts"),
  /** The Node.js installs on this machine, newest first. */
  installedNode: () => invoke<NodeInstall[]>("installed_node"),
  /** The open repo's settings (its defaults if the file has no section for it). */
  repoSettings: () => invoke<RepoSettings>("repo_settings"),
  /** The Claude accounts the open Workspace can run on (its own marked `current`). */
  claudeAccounts: () => invoke<ClaudeAccount[]>("claude_accounts"),
  /** Logs in to the open Workspace's Claude account; `claudeLogin` events say how it goes. */
  logInClaude: () => invoke<void>("log_in_claude"),
  /** The code the login page showed, when the browser couldn't finish the login itself. */
  claudeLoginCode: (code: string) => invoke<void>("claude_login_code", { code }),
  cancelClaudeLogin: () => invoke<void>("cancel_claude_login"),
  /** Points the open repo at a new Claude account and logs in to it. */
  newClaudeAccount: () => invoke<void>("new_claude_account"),
  /** Writes one change from the settings page to the settings file; the settings now in force. */
  changeSetting: (change: SettingChange) => invoke<LoadedSettings>("change_setting", { change }),
  /** Tells the core this window's Manual editor opened, changed or closed a file. */
  documentOpened: (path: string, version: string) => invoke<void>("document_opened", { path, version }),
  documentChanged: (path: string, dirty: boolean) => invoke<void>("document_changed", { path, dirty }),
  documentClosed: (path: string) => invoke<void>("document_closed", { path }),
  /** The files open in Manual editors, in every window. */
  openDocuments: () => invoke<OpenDocument[]>("open_documents"),
  /** The diff from a Manual editor's `text` to the file on disk. */
  diffWithDisk: (path: string, text: string) => invoke<DiffLine[]>("diff_with_disk", { path, text }),
  /** If the file is open in another window, brings that window forward; whether it did. */
  showWhereOpen: (path: string) => invoke<boolean>("show_where_open", { path }),
  /** Moves a file into a window of its own; that window's label. */
  popOut: (file: PoppedOutFile) => invoke<string>("pop_out", { file }),
  /** In a popped-out window: its file (again after a reload). */
  collectPopOut: () => invoke<PoppedOutFile>("collect_pop_out"),
  /** A popped-out file as it is now (this window's, or window `label`'s). */
  updatePopOut: (label: string | null, text: string, savedText: string, version: string) =>
    invoke<void>("update_pop_out", { label, text, savedText, version }),
  /** Opens a file (a Worktree's, or the settings file) for the Manual editor. */
  readFile: (path: string) => invoke<OpenedFile>("read_file", { path }),
  /** Where `symbol`, clicked in the file at `path` (whose current `text` may be unsaved), is
   *  defined: the file its import names, else the file itself, else the Worktree's likes. */
  findDefinition: (path: string, text: string, symbol: string) =>
    invoke<Definition[]>("find_definition", { path, text, symbol }),
  /** Saves `text` ("\n" line endings, written as `lineEnding`) if `over` allows; refused with
   *  `changedOnDisk` if the file changed since it was read. */
  saveFile: (path: string, text: string, lineEnding: string, over: SaveOver) =>
    invoke<SaveOutcome>("save_file", { path, text, lineEnding, over }),
  /** Setups this editor ran or is running, for a view that opened after they started. */
  setups: () => invoke<SetupInfo[]>("setups"),
  /** Reruns a failed setup from the command that failed, as the settings file has it now. */
  retrySetup: (worktree: string) => invoke<void>("retry_setup", { worktree }),
  /** Skips the rest of a failed setup and starts the session. */
  startAnyway: (worktree: string) => invoke<void>("start_anyway", { worktree }),
  /** A Suspended session is resumed first. */
  sendPrompt: (sessionId: SessionId, text: string, attachments: Attachment[] = []) => invoke<void>("send_prompt", { sessionId, text, attachments }),
  /** While the session is Working: sent when the turn ends Idle (added to a message already queued). */
  queuePrompt: (sessionId: SessionId, text: string, attachments: Attachment[]) => invoke<void>("queue_prompt", { sessionId, text, attachments }),
  queuedPrompt: (sessionId: SessionId) => invoke<QueuedPrompt | null>("queued_prompt", { sessionId }),
  /** Takes the queued message back (it won't be sent). */
  takeQueuedPrompt: (sessionId: SessionId) => invoke<QueuedPrompt | null>("take_queued_prompt", { sessionId }),
  /** Stop: cancels the turn in progress. */
  cancelTurn: (sessionId: SessionId) => invoke<void>("cancel_turn", { sessionId }),
  /** The native open-files dialog; empty if it was cancelled. */
  pickFiles: () => invoke<string[]>("pick_files"),
  /** A file to attach to the next prompt; rejects with why it can't be. */
  attachFile: (sessionId: SessionId, path: string) => invoke<Attachment>("attach_file", { sessionId, path }),
  /** Something pasted (base64), to attach to the next prompt. */
  attachData: (sessionId: SessionId, name: string, mimeType: string | null, data: string) =>
    invoke<Attachment>("attach_data", { sessionId, name, mimeType, data }),
  /** A sent image's kept copy (a `SentImage`'s path), as a `data:` URL. */
  sentImage: (path: string) => invoke<string>("sent_image", { path }),
  /** The image on the clipboard, to attach to the next prompt (`null` if there's none): for a paste the webview didn't hand the page. */
  attachClipboardImage: (sessionId: SessionId) => invoke<Attachment | null>("attach_clipboard_image", { sessionId }),
  /** What the Agents use against the memory limit setting (`limitBytes` 0: no limit). */
  memoryUsage: () => invoke<MemoryUsage>("memory_usage"),
  /** Stops an Idle session's Agent process to free memory; the conversation stays. */
  suspendSession: (sessionId: SessionId) => invoke<void>("suspend_session", { sessionId }),
  /** Brings a Suspended or Exited session back. */
  resumeSession: (sessionId: SessionId) => invoke<void>("resume_session", { sessionId }),
  gitStatus: (worktree: string) => invoke<GitStatus>("git_status", { worktree }),
  gitStage: (worktree: string, paths: string[]) => invoke<void>("git_stage", { worktree, paths }),
  gitUnstage: (worktree: string, paths: string[]) => invoke<void>("git_unstage", { worktree, paths }),
  gitStageAll: (worktree: string) => invoke<void>("git_stage_all", { worktree }),
  gitUnstageAll: (worktree: string) => invoke<void>("git_unstage_all", { worktree }),
  gitCommit: (worktree: string, request: CommitRequest) => invoke<CommitOutcome>("git_commit", { worktree, request }),
  gitFetch: (worktree: string) => invoke<void>("git_fetch", { worktree }),
  gitPush: (worktree: string) => invoke<PushOutcome>("git_push", { worktree }),
  /** Fast-forward only. */
  gitPull: (worktree: string, evenIfWorking = false) => invoke<PullOutcome>("git_pull", { worktree, evenIfWorking }),
  /** Pulls the Worktree's branch (fast-forward only), fetches `branch` (a PR's base) from origin and merges `origin/<branch>` into the Worktree's branch, then pushes it. */
  mergeFromOrigin: (worktree: string, branch: string, evenIfWorking = false) => invoke<MergeOutcome>("merge_from_origin", { worktree, branch, evenIfWorking }),
  /** The window got focus: the core lists the Worktrees again, and fetches if it's due. */
  windowFocused: () => invoke<void>("window_focused"),
  /** Switches the Worktree to another branch (local, or remote: it gets a local one tracking it). */
  switchBranch: (worktree: string, branch: string) => invoke<void>("switch_branch", { worktree, branch }),
  /** What the branch changed since it split from its Base. */
  changesVsBase: (worktree: string) => invoke<BaseChanges>("changes_vs_base", { worktree }),
  /** The Worktree's Base from now on (null: the default). */
  setBase: (worktree: string, base: string | null) => invoke<void>("set_base", { worktree, base }),
  /** One file's change since the split (as the list gave it). */
  diffVsBase: (worktree: string, split: string, file: BaseChange) =>
    invoke<DiffLine[]>("diff_vs_base", { worktree, split, path: file.path, renamedFrom: file.renamedFrom, change: file.change }),
  /** One file's working change: staged (HEAD to the index) or not (the index to the file on disk). */
  diffWorking: (worktree: string, file: BaseChange, staged: boolean) =>
    invoke<DiffLine[]>("diff_working", { worktree, path: file.path, renamedFrom: file.renamedFrom, change: file.change, staged }),
  /** Everything the Worktree's PR would change (committed or not), its commits and targets. */
  review: (worktree: string) => invoke<Review>("review", { worktree }),
  /** One file's change in the review: from the split to the file on disk. */
  reviewDiff: (worktree: string, split: string, file: ReviewFile) =>
    invoke<DiffLine[]>("review_diff", { worktree, split, path: file.path, renamedFrom: file.renamedFrom, change: file.change }),
  /** What one commit changed on its own (against its first parent). */
  commitChanges: (worktree: string, commit: string) => invoke<CommitChanges>("commit_changes", { worktree, commit }),
  /** One file's change in one commit (from `parent`, as `commitChanges` gave it). */
  commitDiff: (worktree: string, parent: string, commit: string, file: ReviewFile) =>
    invoke<DiffLine[]>("commit_diff", { worktree, parent, commit, path: file.path, renamedFrom: file.renamedFrom, change: file.change }),
  /** Commits what's left, pushes, and opens the PR with the GitHub CLI (assigned to the user). */
  createPullRequest: (worktree: string, request: PullRequestRequest, onProgress: (progress: PullRequestProgress) => void) => {
    const channel = new Channel<PullRequestProgress>();
    channel.onmessage = onProgress;
    return invoke<PullRequestOutcome>("create_pull_request", { worktree, request, onProgress: channel });
  },
  /** The PR open from the Worktree's branch, if it has one (asked of the GitHub CLI). */
  openPullRequest: (worktree: string) => invoke<OpenPullRequest | null>("open_pull_request", { worktree }),
  /** The PR of the Worktree's branch (its open one, else its latest), with its reviews and comments. */
  pullRequestDetails: (worktree: string, number?: number) =>
    invoke<PullRequestDetails | null>("pull_request_details", { worktree, number: number ?? null }),
  /** Re-runs GitHub Actions jobs in the Worktree's repo: `job` (its id as its link has it, and its
   *  name) alone, or else every failed job of run `run`. */
  rerunChecks: (worktree: string, run: number, job?: { id: number; name: string }) =>
    invoke<void>("rerun_checks", { worktree, run, job: job?.id ?? null, name: job?.name ?? null }),
  /** The user's open PRs in the Worktree's repo, most recently updated first. */
  myPullRequests: (worktree: string) => invoke<MyPullRequest[]>("my_pull_requests", { worktree }),
  /** The user's latest merged or closed PRs in the Worktree's repo (the PR board's Done column). */
  myDonePullRequests: (worktree: string) => invoke<MyPullRequest[]>("my_done_pull_requests", { worktree }),
  /** Until when (ms since the epoch) GitHub's rate limit is used up for `gh`, if it is now: asking GitHub fails at once till then. */
  githubRateLimitedUntil: () => invoke<number | null>("github_rate_limited_until"),
  /** The Dashboard's Worktrees that need attention, main checkout first, each with every reason; with `changed`, only those are read again. */
  worktreeAttention: (changed?: string[]) => invoke<WorktreeAttention[]>("worktree_attention", { changed: changed ?? null }),
  /** The open, non-draft PRs in the Worktree's repo asking the user for a review, most recently asked first. */
  reviewRequests: (worktree: string) => invoke<ReviewRequest[]>("review_requests", { worktree }),
  /** The Dashboard's statistics for the Worktree's repo over the last `days` days, each against the period before. */
  statistics: (worktree: string, days: StatisticsDays) => invoke<Statistics>("statistics", { worktree, days }),
  /** The days the open Workspace's statistics cover (30 unless another was chosen). */
  statisticsPeriod: () => invoke<StatisticsDays>("statistics_period"),
  /** Chooses the days the open Workspace's statistics cover; remembered across restarts. */
  setStatisticsPeriod: (days: StatisticsDays) => invoke<void>("set_statistics_period", { days }),
  /** The prompt that starts an Agent session on PR `number`'s failing checks (with their logs' last lines). */
  failingCheckPrompt: (worktree: string, number: number) => invoke<string>("failing_check_prompt", { worktree, number }),
  /** The prompt that starts an Agent session on PR `number`'s requested changes and unresolved threads. */
  reviewFeedbackPrompt: (worktree: string, number: number) => invoke<string>("review_feedback_prompt", { worktree, number }),
  /** CodeRabbit's open review comments on PR `number`. */
  codeRabbitComments: (worktree: string, number: number) => invoke<CodeRabbitFeedback>("code_rabbit_comments", { worktree, number }),
  /** Claude's review comments on PR `number` that still ask for something. */
  claudeComments: (worktree: string, number: number) => invoke<CodeRabbitFeedback>("claude_comments", { worktree, number }),
  /** The prompt that starts an Agent session on the CodeRabbit comments chosen (by id). */
  codeRabbitPrompt: (feedback: CodeRabbitFeedback, chosen: number[]) => invoke<string>("code_rabbit_prompt", { feedback, chosen }),
  /** Where PR `number` conflicts with the branch it goes into (both fetched from origin and merged without touching a Worktree). */
  mergeConflicts: (worktree: string, number: number) => invoke<MergeConflicts>("merge_conflicts", { worktree, number }),
  /** The prompt that starts an Agent session to merge a PR's base branch in and resolve its conflicts. */
  mergeConflictPrompt: (conflicts: MergeConflicts) => invoke<string>("merge_conflict_prompt", { conflicts }),
  /** Opens PR `number`'s Code review, making its Review Worktree the first time. */
  openCodeReview: (number: number) => invoke<CodeReview>("open_code_review", { number }),
  /** One file's diff in the Code review: the PR's, or only what changed since the last review. */
  codeReviewDiff: (number: number, path: string, sinceLastReview: boolean) =>
    invoke<DiffLine[]>("code_review_diff", { number, path, sinceLastReview }),
  /** What one of the PR's commits changed on its own, file by file. */
  codeReviewCommit: (number: number, commit: string) => invoke<CodeReviewFile[]>("code_review_commit", { number, commit }),
  /** One file's diff in one of the PR's commits. */
  codeReviewCommitDiff: (number: number, commit: string, path: string) =>
    invoke<DiffLine[]>("code_review_commit_diff", { number, commit, path }),
  /** Adds a comment to the Pending review; rejects if its lines aren't in the diff. */
  addReviewComment: (number: number, comment: NewReviewComment) =>
    invoke<PendingComment>("add_review_comment", { number, comment }),
  editReviewComment: (number: number, id: number, body: string) => invoke<void>("edit_review_comment", { number, id, body }),
  removeReviewComment: (number: number, id: number) => invoke<void>("remove_review_comment", { number, id }),
  /** Records lines asked about with "Ask Claude", for their gutter marker. */
  addReviewQuestion: (number: number, question: Question) => invoke<void>("add_review_question", { number, question }),
  /** Submits the Pending review in one go; rejects with a `SubmitError`. */
  submitReview: (number: number, verdict: Verdict, summary: string) =>
    invoke<void>("submit_review", { number, verdict, summary }),
  /** Replies to a thread on the PR's code, under its comment `commentId`; the reply as posted. */
  replyToThread: (number: number, commentId: number, body: string) =>
    invoke<PullRequestComment>("reply_to_thread", { number, commentId, body }),
  /** Ticks (or unticks) a file Viewed on GitHub. */
  setReviewFileViewed: (number: number, path: string, viewed: boolean) =>
    invoke<void>("set_review_file_viewed", { number, path, viewed }),
  /** How many commits were pushed to the PR since the Review Worktree's head. */
  codeReviewNewCommits: (number: number) => invoke<number>("code_review_new_commits", { number }),
  /** Moves the Review Worktree to the PR's new head; pending comments follow their lines (or go outdated). */
  refreshCodeReview: (number: number) => invoke<CodeReview>("refresh_code_review", { number }),
  /** The Code review's Agent session (started, or reopened, if need be). */
  codeReviewSession: (number: number) => invoke<SessionId>("code_review_session", { number }),
  /** "Claude review": asks the review session to review the whole PR; the session. */
  claudeReview: (number: number) => invoke<SessionId>("claude_review", { number }),
  /** "Ask Claude": the selected lines, with some around them, to attach to the review session's prompt. */
  /** "Ask Claude" on lines of the changes beside a session: the lines and some around them. */
  askAttachmentInWorktree: (worktree: string, split: string, file: ReviewFile, side: DiffSide, startLine: number | null, line: number) =>
    invoke<Attachment>("ask_attachment_in_worktree", { worktree, split, path: file.path, renamedFrom: file.renamedFrom, side, startLine, line }),
  askAttachment: (number: number, path: string, side: DiffSide, startLine: number | null, line: number) =>
    invoke<Attachment>("ask_attachment", { number, path, side, startLine, line }),
  /** The PR number of a Review Worktree; null for any other Worktree. */
  isReviewWorktree: (worktree: string) => invoke<number | null>("is_review_worktree", { worktree }),
  /** Push for a branch whose PR is open: commits what's left with `commitMessage`, then pushes. */
  pushToPullRequest: (worktree: string, commitMessage: string, evenIfWorking: boolean, onProgress: (progress: PullRequestProgress) => void) => {
    const channel = new Channel<PullRequestProgress>();
    channel.onmessage = onProgress;
    return invoke<PushToPullRequestOutcome>("push_to_pull_request", { worktree, commitMessage, evenIfWorking, onProgress: channel });
  },
  /** Aborts the merge, rebase, cherry-pick or revert in progress. */
  abortOperation: (worktree: string) => invoke<void>("abort_operation", { worktree }),
  /** Throws away every change to the file (ask first). */
  gitDiscard: (worktree: string, path: string) => invoke<void>("git_discard", { worktree, path }),
  /** The session's Edit notes (sent with its next prompt). */
  editNotes: (sessionId: SessionId) => invoke<EditNote[]>("edit_notes", { sessionId }),
  /** Don't tell the Agent about this hand edit. */
  removeEditNote: (sessionId: SessionId, path: string) => invoke<void>("remove_edit_note", { sessionId, path }),
  /** The oldest permission card waiting in the session (for the Board). */
  pendingPermission: (sessionId: SessionId) => invoke<PermissionRequest | null>("pending_permission", { sessionId }),
  answerPermission: (sessionId: SessionId, toolCallId: string, optionId: string) =>
    invoke<void>("answer_permission", { sessionId, toolCallId, optionId }),
  setPermissionMode: (sessionId: SessionId, mode: PermissionMode) =>
    invoke<void>("set_permission_mode", { sessionId, mode }),
  /** Makes the session the visible Tab of view `slot` (the Tabs view's by default, or a column's);
   *  its transcript streams to `onBatch` until another is shown there. Slots stream side by side. */
  showSession: (sessionId: SessionId, onBatch: (batch: TranscriptDelta[]) => void, slot: string = TABS_SLOT) => {
    const channel = new Channel<TranscriptDelta[]>();
    channel.onmessage = onBatch;
    return invoke<void>("show_session", { sessionId, slot, onBatch: channel });
  },
  /** No Tab visible in `slot` (an empty Worktree is selected there, or a column went away): the
   *  Tab it showed stops streaming. */
  hideTabs: (slot: string = TABS_SLOT) => invoke<void>("hide_tabs", { slot }),
  /** The Worktrees pinned as columns of the Columns view. */
  pinnedWorktrees: () => invoke<string[]>("pinned_worktrees"),
  /** The slash commands the session's Agent last said it offers (none before its process starts). */
  availableCommands: (sessionId: SessionId) => invoke<SlashCommand[]>("available_commands", { sessionId }),
  /** How much of its context window the session fills and the tokens it has spent. */
  sessionUsage: (sessionId: SessionId) => invoke<SessionUsage>("session_usage", { sessionId }),
  /** Pins or unpins a Worktree as a column; resolves to the pinned Worktrees now. */
  setPinned: (worktree: string, pinned: boolean) => invoke<string[]>("set_pinned", { worktree, pinned }),
  /** The columns' widths, as shares of the row (1000 each when even); a column without one has
   *  1000. Pinning or unpinning evens them out (clears them). */
  columnShares: () => invoke<Record<string, number>>("column_shares"),
  setColumnShares: (shares: Record<string, number>) => invoke<void>("set_column_shares", { shares }),
  /** Up to a page of items just before index `before` (for scrolling back). */
  transcriptPageBefore: (sessionId: SessionId, before: number) =>
    invoke<TranscriptPage>("transcript_page_before", { sessionId, before }),
  /** Every running shell, oldest first. */
  terminals: () => invoke<TerminalInfo[]>("terminals"),
  /** Shows a shell of the Worktree in view slot `slot`'s Terminal panel: `id` if it still runs
   *  there, else the Worktree's oldest, else a new one (`cols` x `rows`). Its output streams to
   *  `onOutput`; whatever the slot showed before stops sending there. */
  openTerminal: (slot: string, worktree: string, id: number | null, cols: number, rows: number, onOutput: (batch: TerminalOutput[]) => void) => {
    const channel = new Channel<TerminalOutput[]>();
    channel.onmessage = onOutput;
    return invoke<TerminalInfo>("open_terminal", { slot, worktree, id, cols, rows, onOutput: channel });
  },
  /** Starts another shell in the Worktree and shows it in view slot `slot`'s Terminal panel. */
  newTerminal: (slot: string, worktree: string, cols: number, rows: number, onOutput: (batch: TerminalOutput[]) => void) => {
    const channel = new Channel<TerminalOutput[]>();
    channel.onmessage = onOutput;
    return invoke<TerminalInfo>("new_terminal", { slot, worktree, cols, rows, onOutput: channel });
  },
  /** Types keystrokes (or a paste) into a shell. */
  terminalInput: (id: number, data: string) => invoke<void>("terminal_input", { id, data }),
  resizeTerminal: (id: number, cols: number, rows: number) => invoke<void>("resize_terminal", { id, cols, rows }),
  /** Runs the repo's Action `name` in the Worktree, restarting it if it runs there: its new shells. */
  runAction: (worktree: string, name: string) => invoke<TerminalInfo[]>("run_action", { worktree, name }),
  /** Stops an Action's shell and runs its command again in a new one. */
  restartTerminal: (id: number) => invoke<TerminalInfo>("restart_terminal", { id }),
  /** View slot `slot`'s Terminal panel is hidden; the shells keep running. */
  hideTerminal: (slot: string) => invoke<void>("hide_terminal", { slot }),
  /** Stops a shell and everything it started. */
  closeTerminal: (id: number) => invoke<void>("close_terminal", { id }),
  /** The open Workspace's Reminders, oldest first. */
  reminders: () => invoke<Reminder[]>("reminders"),
  /** `due`: when to notify, in ms since the Unix epoch. */
  addReminder: (text: string, due: number | null) => invoke<Reminder>("add_reminder", { text, due }),
  /** Sets the time a reminder is due, to notify afresh (null takes it away). */
  setReminderDue: (id: number, due: number | null) => invoke<void>("set_reminder_due", { id, due }),
  /** Ticks a reminder off, or back on. */
  setReminderDone: (id: number, done: boolean) => invoke<void>("set_reminder_done", { id, done }),
  removeReminder: (id: number) => invoke<void>("remove_reminder", { id }),
  /** Removes the reminders ticked off. */
  clearDoneReminders: () => invoke<void>("clear_done_reminders"),
  /** True when launched by the memory benchmark (ticket 05). */
  benchMode: () => invoke<boolean>("bench_mode"),
  /** Records that the benchmark scenario reached `phase`. */
  benchMark: (phase: string) => invoke<void>("bench_mark", { phase }),
  onEvent: (handler: (event: CoreEvent) => void): Promise<UnlistenFn> =>
    listen<CoreEvent>("core-event", (e) => handler(e.payload)),
};
