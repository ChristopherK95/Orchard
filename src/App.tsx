// Walking skeleton view (ticket 01): prerequisite gate → open a Workspace → one Tab with a
// streaming transcript and a composer. It only renders core state and sends commands (ADR 0003).
import { batch, createEffect, createMemo, createSignal, For, lazy, Match, on, onCleanup, onMount, Show, Switch } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import {
  core,
  setupOver,
  type BaseChange,
  type LoadedSettings,
  type MemoryUsage,
  type MissingPrerequisite,
  type MyPullRequest,
  type SetupStatus,
  type OpenDocument,
  type AutoSuspendReason,
  type RecentSession,
  type SessionId,
  type SessionInfo,
  type SessionState,
  TABS_SLOT,
  type WorkspaceInfo,
  type WorktreeInfo,
} from "./core";
import { type BenchDriver, runBenchmark } from "./benchmark";
import { answerByKey } from "./PermissionCard";
import { NewWorktreeDialog } from "./NewWorktreeDialog";
import { RemoveWorktreeDialog } from "./RemoveWorktreeDialog";
import { WorktreesOverview } from "./WorktreesOverview";
import { SWITCHER_CLOSE_MS, WorktreeSwitcher } from "./WorktreeSwitcher";
import { AgentPicker } from "./AgentPicker";
import { CommandPalette, type PaletteCommand } from "./CommandPalette";
import { ChangesPanel } from "./ChangesPanel";
import { FilesDrawer } from "./FilesDrawer";
import { type BranchPopover, BranchSwitcher, popoverUnder } from "./BranchPicker";
import { GitDrawer } from "./GitDrawer";
import { myPrs, PrBoard, stale, watchMyPrs } from "./PrBoard";
import { reviewRequests, watchAttention, watchCleanUp, watchReviewRequests, watchStatistics } from "./dashboardData";
import { PrButton, PrOverlay } from "./PrOverlay";
import { ReviewOverlay } from "./ReviewOverlay";
import { CodeReviewView, openCodeReview } from "./CodeReviewView";
import { watchReviews } from "./reviewWatch";
import { ReviewChat } from "./ReviewChat";
import type { OpenRequest } from "./ManualEditor";
// CodeMirror loads with the first file opened, not at startup.
const ManualEditor = lazy(() => import("./ManualEditor").then((m) => ({ default: m.ManualEditor })));
// (xterm.js loads with the panel, the first time it opens.)
const TerminalPanel = lazy(() => import("./TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
import { Board } from "./Board";
import { Dashboard, type PrStart } from "./Dashboard";
import { StatisticsPage } from "./Statistics";
import { Transcript } from "./Transcript";
import { ContextStrip, removedWorktree, ReviewBadge, worktreeColour, worktreeLabel, type WorktreeTab } from "./Worktrees";
import { notify, notifyReminder, onNotificationClicked, onReminderNotificationClicked } from "./notify";
import { clear as clearNotification, eventOf, raise, reminderKey, sessionKey, setupKey, type Notification, type NotificationEvent } from "./notificationData";
import { Notifications } from "./Notifications";
import { keepOutput, Setup, type SetupView } from "./Setup";
import { StateBadge } from "./StateDot";
import { setShells, shellRunning, showShellOf } from "./shells";
import { Banner, Composer, FindOtherConversations, OtherConversations, RecentList, setDraft } from "./Chat";
import { Columns, COLUMNS_MIN_WIDTH, SessionTabs } from "./Columns";
import { createTabView, type TabView } from "./TabView";
import { BareTitlebar, WindowControls } from "./WindowControls";
import { WorkspacePicker } from "./WorkspacePicker";
import { SettingsPage, type SettingsSection } from "./SettingsPage";
import { applyAppearance } from "./appearance";
// The compact cut of the mark: the one for 32 px and below. Inline, not an <img>: its outer fruit
// overhang its box, and an <img> would clip them.
import orchardMark from "./assets/orchard-mark-small.svg?raw";
import { Bell, ChevronDown, ChevronRight, FileDiff, GitBranch, GitCompareArrows, GitPullRequest, History, LayoutGrid, Loader, PanelRight, Plus, Search, Settings, Sparkles, SquareTerminal, X } from "./icons";

export function App() {
  const [problems, setProblems] = createSignal<MissingPrerequisite[] | null>(null);
  // The ACP adapter, which an installed app fetches on its first run: null until that's known.
  const [adapter, setAdapter] = createSignal<"installing" | "ready" | { error: string } | null>(null);
  const [workspace, setWorkspace] = createSignal<WorkspaceInfo | null>(null);

  const installAdapter = async () => {
    setAdapter("installing");
    setAdapter(await core.installAdapter().then(() => "ready" as const, (e) => ({ error: String(e) })));
  };
  onMount(async () => {
    const found = await core.prerequisites();
    setProblems(found);
    if (found.length) return;
    if (await core.adapterMissing()) await installAdapter();
    else setAdapter("ready");
  });
  // The chosen fonts from the start (the Workspace keeps them up to date after).
  onMount(() => void core.settings().then((loaded) => applyAppearance(loaded.settings.appearance), () => {}));

  return (
    <Show
      when={workspace()}
      keyed
      fallback={
        // Before a Workspace is open, a bare title bar (the window has no native one).
        <div class="startup-window">
          <BareTitlebar />
          <Switch
            fallback={
              <div class="startup">
                <div class="startup-card">
                  <AppMark />
                  <div class="muted small">
                    <Loader class="spin" />
                    &nbsp;Checking prerequisites…
                  </div>
                </div>
              </div>
            }
          >
            <Match when={problems()?.length}>
              <Prerequisites problems={problems()!} />
            </Match>
            <Match when={adapter() === "installing"}>
              <div class="center muted small">
                <Loader class="spin" />
                &nbsp;Installing the Claude agent (first run only)…
              </div>
            </Match>
            <Match when={typeof adapter() === "object" && adapter()}>
              {(failed) => <AdapterFailed error={(failed() as { error: string }).error} onRetry={installAdapter} />}
            </Match>
            <Match when={adapter() === "ready"}>
              <OpenWorkspace onOpened={setWorkspace} />
            </Match>
          </Switch>
        </div>
      }
    >
      {/* (Keyed: switching Workspace builds a fresh view, so nothing of the old one stays.) */}
      {(w) => <WorkspaceView workspace={w} onSwitched={setWorkspace} />}
    </Show>
  );
}

/** The logo lockup the startup panels open with: the mark and the wordmark. */
function AppMark() {
  return (
    <div class="app-mark">
      <span class="mark" aria-hidden="true" innerHTML={orchardMark} />
      Orchard
    </div>
  );
}

function Prerequisites(props: { problems: MissingPrerequisite[] }) {
  return (
    <div class="startup">
      <div class="startup-card">
        <AppMark />
        <h1>Orchard can't start until these are installed:</h1>
        <div class="list-box">
          <For each={props.problems}>
            {(p) => (
              <div class="list-box-row">
                <X />
                <span>{p.message}</span>
              </div>
            )}
          </For>
        </div>
        <p class="muted small">Restart Orchard afterwards.</p>
      </div>
    </div>
  );
}

function AdapterFailed(props: { error: string; onRetry: () => void }) {
  return (
    <div class="startup">
      <div class="startup-card">
        <AppMark />
        <h1>The Claude agent couldn't be installed:</h1>
        <pre class="list-box startup-error">{props.error}</pre>
        <div class="startup-actions">
          <button class="primary" onClick={props.onRetry}>
            Retry
          </button>
          <span class="muted small">It's fetched with npm, so it needs an internet connection.</span>
        </div>
      </div>
    </div>
  );
}

/** The CLI argument's repo opens straight away; otherwise (or if it can't) the Workspace picker. */
function OpenWorkspace(props: { onOpened: (w: WorkspaceInfo) => void }) {
  const [picker, setPicker] = createSignal<{ text: string; error: string } | null>(null);
  onMount(async () => {
    const path = (await core.defaultWorkspacePath()) ?? "";
    if (!path) return setPicker({ text: "", error: "" });
    try {
      props.onOpened(await core.openWorkspace(path));
    } catch (err) {
      setPicker({ text: path, error: String(err) });
    }
  });
  return (
    <Show when={picker()}>
      {(p) => <WorkspacePicker header={<AppMark />} onOpened={props.onOpened} initialText={p().text} error={p().error} />}
    </Show>
  );
}

function WorkspaceView(props: { workspace: WorkspaceInfo; onSwitched: (w: WorkspaceInfo) => void }) {
  // Sessions as the core reports them; one of them is the Tabs view's visible Tab.
  const [sessions, setSessions] = createStore<Record<SessionId, SessionInfo>>({});
  const [order, setOrder] = createSignal<SessionId[]>([]);
  /** The Tabs view's visible Tab and its transcript (each column has its own; see Columns.tsx). */
  const tabs = createTabView(TABS_SLOT);
  const activeId = tabs.shown;
  const session = () => {
    const id = activeId();
    return id === null ? undefined : sessions[id];
  };
  const [error, setError] = createSignal("");
  /** The floating composer's height: the transcript's last item stays above it. */
  const [composerHeight, setComposerHeight] = createSignal(0);

  // Worktrees as the core reports them, the one whose sessions are shown, and the session last
  // used in each (so switching back returns to it).
  // A store, so a new listing updates the rows of the Worktrees that changed in place (keyed by
  // path) rather than replacing every row: a file an Agent saves changes one count.
  const [worktreeList, setWorktreeList] = createStore<WorktreeInfo[]>([]);
  const worktrees = () => worktreeList;
  const setWorktrees = (next: WorktreeInfo[]) => setWorktreeList(reconcile(next, { key: "path" }));
  // In the Columns view the active Worktree is the focused column's.
  const [activeWorktree, setActiveWorktree] = createSignal(props.workspace.root);
  const [lastSessionIn, setLastSessionIn] = createStore<Record<string, SessionId>>({});
  const [creatingWorktree, setCreatingWorktree] = createSignal(false);
  /** Tabs or Columns, with the Board of every session by state over either, and the Dashboard over
   *  all three (they stay as they are underneath, so leaving it lands back in the one before). */
  const [mainView, setMainView] = createSignal<"tabs" | "columns">("tabs");
  const [boardOpen, setBoardOpen] = createSignal(false);
  /** Which board: every session by state, the user's PRs by where each stands, or the statistics of their work. */
  const [boardOf, setBoardOf] = createSignal<"sessions" | "prs" | "statistics">("sessions");
  const [dashboardOpen, setDashboardOpen] = createSignal(false);
  const openBoard = (of: "sessions" | "prs" | "statistics") => {
    setBoardOf(of);
    setBoardOpen(true);
    setDashboardOpen(false);
  };
  const view = () => (dashboardOpen() ? "dashboard" : boardOpen() ? "board" : mainView());
  /** Back to the Tabs or Columns, from the Dashboard or the Board. */
  const toMainView = () =>
    batch(() => {
      setDashboardOpen(false);
      setBoardOpen(false);
    });
  /** The Worktrees pinned as columns, in the Worktree switcher's order. */
  const [pinned, setPinnedList] = createSignal<string[]>([]);
  /** The columns' widths, as shares of the row (none: even). */
  const [columnShares, setColumnShares] = createSignal<Record<string, number>>({});
  const changeShares = (shares: Record<string, number>, save: boolean) => {
    setColumnShares(shares);
    if (save) core.setColumnShares(shares).catch((err) => setError(String(err)));
  };
  const pinnedRow = () => rowWorktrees().filter((w) => pinned().includes(w.path));
  const setPinned = (path: string, on: boolean) =>
    core
      .setPinned(path, on)
      .then((list) => {
        if (list.length !== pinned().length) setColumnShares({}); // (the core evened them out)
        setPinnedList(list);
      })
      .catch((err) => setError(String(err)));
  /** Gives a Worktree a column and focuses it. */
  const pin = async (path: string) => {
    await setPinned(path, true);
    setActiveWorktree(path);
  };
  /** Closes a Worktree's column; focus moves to a neighbour. */
  const unpin = (path: string) => {
    const row = pinnedRow();
    const at = row.findIndex((w) => w.path === path);
    const next = row[at + 1] ?? row[at - 1];
    if (path === activeWorktree() && next) setActiveWorktree(next.path);
    void setPinned(path, false);
  };
  /** Gives exactly these Worktrees a column (the column picker's confirmation). */
  const setColumns = async (paths: string[]) => {
    const wanted = new Set(paths);
    for (const path of pinned()) if (!wanted.has(path)) await setPinned(path, false);
    for (const path of paths) if (!pinned().includes(path)) await setPinned(path, true);
    if (!wanted.has(activeWorktree()) && paths[0]) setActiveWorktree(paths[0]);
  };
  /** The Columns view is offered from COLUMNS_MIN_WIDTH up. */
  const [wide, setWide] = createSignal(window.innerWidth >= COLUMNS_MIN_WIDTH);
  /** Each column's view slot, by Worktree (Y / N answer the focused one's card). */
  const columnViews = new Map<string, TabView>();
  /** The session a column shows: its last-used one, else its first. */
  const shownIn = (path: string) => {
    const here = sessionsIn(path);
    const last = lastSessionIn[path];
    return here.some((s) => s.id === last) ? last : here[0]?.id;
  };
  /** Whether a session's transcript is on screen (so it shouldn't notify). */
  const onScreen = (id: SessionId) =>
    mainView() === "columns" ? pinnedRow().some((w) => shownIn(w.path) === id) : id === activeId();
  /** Switches between the Tabs and Columns views (closing the Board, and the Dashboard unless `quiet`
   *  as for `show`). */
  const chooseView = (next: "tabs" | "columns", opts: { quiet?: boolean } = {}) => {
    if (opts.quiet) setBoardOpen(false);
    else toMainView();
    if (next === mainView()) return;
    setMainView(next);
    if (next === "columns") {
      tabs.hide(); // (its columns stream instead)
      setRecentOpen(false);
      const focus = pinnedRow().find((w) => w.path === activeWorktree()) ?? pinnedRow()[0];
      if (focus) setActiveWorktree(focus.path);
    } else selectWorktree(activeWorktree(), opts);
  };
  /** The drawer can be parked on one Worktree in the Columns view; otherwise it follows focus. */
  const [drawerPin, setDrawerPin] = createSignal<string | null>(null);
  const drawerWorktree = () => (mainView() === "columns" && drawerPin()) || activeWorktree();
  const drawerTab = () => rowWorktrees().find((w) => w.path === drawerWorktree());
  /** The Board's Worktree filter (null: all), kept between visits. */
  const [boardOnly, setBoardOnly] = createSignal<string | null>(null);
  let titlebar!: HTMLElement;
  // Back on the Tabs, focus goes back where it was (the composer, say).
  let focusedBefore: Element | null = null;
  const overMain = (v: string) => v === "board" || v === "dashboard";
  let viewBefore = view();
  createEffect(
    on(
      view,
      (now) => {
        if (!overMain(now)) {
          // Nothing to go back to (the Workspace opened on the Dashboard, or what had focus is gone):
          // the composer that's showing, so typing works straight away.
          const usable = (el: Element | null): el is HTMLElement =>
            el instanceof HTMLElement && el !== document.body && el.isConnected && !el.closest(".board") && el.getClientRects().length > 0;
          const composer = [...document.querySelectorAll<HTMLTextAreaElement>(".composer textarea")].find((el) => usable(el) && !el.disabled);
          (usable(focusedBefore) ? focusedBefore : composer)?.focus();
        } else if (!overMain(viewBefore)) focusedBefore = document.activeElement;
        viewBefore = now;
      },
      { defer: true },
    ),
  );
  const needYou = () => order().filter((id) => sessions[id]?.state === "needsYou").length;
  /** The header's needs-you count: in the Columns view, not those already shown in a column. */
  const needYouUnseen = () =>
    view() === "columns" ? order().filter((id) => sessions[id]?.state === "needsYou" && !onScreen(id)).length : needYou();
  /** The Worktrees button's count: sessions that need you outside the active Worktree. */
  const needYouElsewhere = () => order().filter((id) => sessions[id]?.state === "needsYou" && sessions[id].worktree !== activeWorktree()).length;
  /** "New Worktree from this branch" (from the Git drawer's branch picker). */
  const [creatingFrom, setCreatingFrom] = createSignal<string | undefined>(undefined);
  const newWorktreeFrom = (branch: string) => {
    setCreatingFrom(branch);
    setCreatingWorktree(true);
  };
  /** The branch picker opened from a branch name (a column's header, the breadcrumb). */
  const [branchPopover, setBranchPopover] = createSignal<BranchPopover | null>(null);
  const toggleBranches = (worktree: string, anchor: Element) =>
    setBranchPopover((open) => (open?.worktree === worktree ? null : popoverUnder(worktree, anchor)));
  /** Each Worktree's Recent sessions (closed Tabs), as the core last reported them. */
  const [recent, setRecent] = createStore<Record<string, RecentSession[]>>({});
  const [recentOpen, setRecentOpen] = createSignal(false);
  /** Where the Recent menu opens, under the Tabs view's Recent button (its right edge in line). */
  const [recentAt, setRecentAt] = createSignal({ right: 0, top: 0 });
  const loadRecent = (path: string) => {
    if (!recent[path]) void core.recentSessions(path).then((list) => !recent[path] && setRecent(path, list));
  };
  createEffect(() => loadRecent(activeWorktree()));
  /** The Worktree switcher (Ctrl+Space). */
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  /** The switcher stays on screen a moment after it closes, for its closing animation. */
  const [switcherShown, setSwitcherShown] = createSignal(false);
  createEffect(() => {
    if (switcherOpen()) return setSwitcherShown(true);
    const timer = setTimeout(() => setSwitcherShown(false), SWITCHER_CLOSE_MS);
    onCleanup(() => clearTimeout(timer));
  });
  /** The header's Worktrees button. */
  const openSwitcher = () => {
    setRecentOpen(false);
    setSwitcherOpen(true);
    setNotifications([]); // (it shows what each Worktree needs)
  };
  /** The sticky Notifications, oldest first; in memory only, so a restart starts with none. */
  const [notifications, setNotifications] = createSignal<Notification[]>([]);
  const dismiss = (key: string) => setNotifications((list) => clearNotification(list, key));
  /** The Files drawer and Ctrl+P; `revision` per Worktree, bumped when its files change. */
  /** The drawer on the right edge: the Worktree's files, or its git status (one at a time). */
  const [drawer, setDrawer] = createSignal<"files" | "git" | null>(null);
  /** The Changes side panel of the Tabs view, beside the transcript (and beside a drawer). */
  const [changesOpen, setChangesOpen] = createSignal(false);
  const filesOpen = () => drawer() === "files";
  const gitOpen = () => drawer() === "git";
  const setFilesOpen = (open: boolean) => setDrawer(open ? "files" : null);
  /** The Worktrees with their terminal open, in both views: the Tabs view's panel beside the
   *  transcript while one is active, its column's Terminal tab. */
  const [openTerminals, setOpenTerminals] = createSignal<string[]>([]);
  const terminalOpen = (path: string) => openTerminals().includes(path);
  const toggleTerminalOf = (path: string) =>
    setOpenTerminals((open) => (open.includes(path) ? open.filter((p) => p !== path) : [...open, path]));
  const [terminalWidth, setTerminalWidth] = createSignal(560);
  /** The Tabs view's terminal takes the transcript's room too. */
  const [terminalMaximized, setTerminalMaximized] = createSignal(false);
  /** Ctrl+` and the header's button: the active Worktree's (the focused column's). */
  const toggleTerminal = () => {
    toMainView();
    toggleTerminalOf(activeWorktree());
  };
  const toggleDrawer = (which: "files" | "git") => {
    toMainView(); // (the drawers are beside the Tabs or columns)
    setDrawer((now) => (now === which ? null : which));
  };
  const [paletteOpen, setPaletteOpen] = createSignal(false);
  /** Ctrl+K: the Agent picker, for hopping to another session. */
  const [agentPickerOpen, setAgentPickerOpen] = createSignal(false);
  /** The Worktree being reviewed for a PR (ticket 42), over everything else. */
  const [reviewing, setReviewing] = createSignal<string | null>(null);
  const review = () => {
    toMainView();
    if (!worktree()?.removed) setReviewing(activeWorktree());
  };
  /** The PR shown over everything else: the Worktree's branch's, or PR `number` of its repo. */
  const [prOf, setPrOf] = createSignal<{ worktree: string; number?: number } | null>(null);
  const openPrOf = (worktree: string) => setPrOf({ worktree });
  /** The Worktree the user's PRs are read in: the main one. */
  const mainWorktree = () => rowWorktrees().find((w) => w.isMain)?.path ?? props.workspace.root;
  /** One of the user's PRs: a Worktree on its branch shows it as its own; any other is shown from the main one. */
  const openMyPr = (pr: MyPullRequest) => {
    const w = rowWorktrees().find((w) => !w.removed && w.branch === pr.head);
    setPrOf(w ? { worktree: w.path } : { worktree: mainWorktree(), number: pr.number });
  };
  const [filesRevision, setFilesRevision] = createStore<Record<string, number>>({});
  const [revealed, setRevealed] = createSignal<{ path: string; n: number } | null>(null);
  /** The Worktree being looked at gets its files indexed and watched. */
  createEffect(() => void core.showWorktree(activeWorktree()).catch(() => {}));
  /** The Manual editor modal, open while it has file tabs. */
  const [editorOpen, setEditorOpen] = createSignal(false);
  /** Hidden but still mounted, so its tabs and unsaved edits are kept while you do something else. */
  const [editorMinimized, setEditorMinimized] = createSignal(false);
  /** Every open request, in order (none lost while the pane's code is still loading). */
  const [editorRequests, setEditorRequests] = createSignal<{ open: OpenRequest; n: number }[]>([]);
  let requested = 0;
  const openInEditor = (open: OpenRequest) => {
    setEditorOpen(true);
    setEditorMinimized(false);
    setEditorRequests((all) => [...all.slice(-20), { open, n: ++requested }]);
  };
  /** The settings page (ticket 31), open at a section. */
  const [settingsAt, setSettingsAt] = createSignal<SettingsSection | null>(null);
  const openSettingsPage = (section: SettingsSection = "general") => setSettingsAt(section);
  /** The settings file, with a section for this repo, in the Manual editor. */
  const openRepoSettings = () =>
    core
      .openRepoSettings()
      .then((path) => openInEditor({ kind: "file", path }))
      .catch((err) => setError(String(err)));
  /** A file of the active Worktree, by its `/`-separated relative path (joined the way the
   *  Worktree's own path is written, which matters for `\\?\UNC\…` paths). */
  const worktreePath = (rel: string, root = activeWorktree()) => {
    return root.includes("\\") ? `${root.replace(/\\$/, "")}\\${rel.replaceAll("/", "\\")}` : `${root}/${rel}`;
  };
  const openWorktreeFile = (rel: string, root = activeWorktree()) => openInEditor({ kind: "file", path: worktreePath(rel, root) });
  /** A file picked by name: its diff if it has uncommitted changes (the diff tab's "Edit file"
   *  opens it for editing), else the file itself. */
  const openWorktreeFileOrDiff = async (rel: string, root = activeWorktree()) => {
    try {
      const file = (await core.gitStatus(root)).files.find((f) => f.path === rel && !f.conflicted);
      const letter = file && (file.unstaged ?? file.staged);
      if (file && letter) {
        const staged = !file.unstaged;
        const change: BaseChange = {
          path: rel,
          change: letter === "?" || letter === "A" ? "added" : letter === "D" ? "deleted" : letter === "R" ? "renamed" : "modified",
          renamedFrom: staged ? file.renamedFrom : null,
        };
        const side = staged ? "staged" : "unstaged";
        const lines = await core.diffWorking(root, change, staged);
        openInEditor({
          kind: "diff",
          key: [root, rel, side].join("\n"),
          title: `${rel.split("/").pop()} (${side})`,
          name: rel,
          path: file.staged === "D" || file.unstaged === "D" ? null : worktreePath(rel, root),
          before: staged || !file.staged ? "last commit" : "staged",
          after: staged ? "staged" : "on disk",
          renamedFrom: change.renamedFrom,
          lines,
        });
        return;
      }
    } catch {
      // Fall back to the plain file.
    }
    openWorktreeFile(rel, root);
  };
  const runCommand = (command: PaletteCommand) =>
    command.kind === "runAction"
      ? runAction(command.name)
      : command.kind === "review"
        ? review()
        : command.kind === "newSessionHere"
        ? void newSession()
        : command.kind === "switchSession"
          ? setAgentPickerOpen(true)
        : command.kind === "switchWorkspace"
          ? setSwitching(true)
          : setCreatingWorktree(true);
  /** Runs (or restarts) an Action in the active Worktree, and shows its first shell. */
  const runAction = (name: string) => {
    const path = activeWorktree();
    void core
      .runAction(path, name)
      .then((started) => {
        if (!started.length) return;
        toMainView();
        if (!terminalOpen(path)) toggleTerminalOf(path);
        showShellOf(path, started[0].id);
      })
      .catch((err) => setError(String(err)));
  };

  /** The Workspace picker is open over this Workspace (ticket 30). */
  const [switching, setSwitching] = createSignal(false);
  /** Leaving this Workspace waits on the user: sessions mid-turn, or unsaved files. */
  const [leaving, setLeaving] = createSignal<{
    busy: string[];
    unsaved: OpenDocument[];
    answer: (go: "save" | "discard" | null) => void;
  } | null>(null);
  let editorControls: { saveAll: () => Promise<boolean> } | undefined;
  /** Asks (if anything would be lost) whether to leave this Workspace; saves first if told to. */
  const mayLeave = async () => {
    const busy = order()
      .map((id) => sessions[id])
      .filter((s) => s && (s.state === "working" || s.state === "needsYou"))
      .map((s) => s.name);
    const unsaved = (await core.openDocuments().catch(() => [])).filter((d) => d.dirty);
    if (!busy.length && !unsaved.length) return true;
    const go = await new Promise<"save" | "discard" | null>((answer) => setLeaving({ busy, unsaved, answer }));
    setLeaving(null);
    if (go === "save") return (await editorControls?.saveAll()) ?? true; // (a refused save says why in its banner)
    return go === "discard";
  };
  /** The picker's open: the one already open just closes it; another is switched to, if allowed. */
  const switchTo = async (path: string) => {
    const target = await core.workspaceFor(path);
    if (target.root === props.workspace.root) {
      setSwitching(false);
      return null;
    }
    if (!(await mayLeave())) return null;
    await core.closePopOuts();
    return core.openWorkspace(target.root);
  };
  /** The Worktree whose removal dialog is open. */
  const [removing, setRemoving] = createSignal<WorktreeTab | null>(null);
  /** The Worktrees overview (which are merged and can go) is open. */
  const [overviewOpen, setOverviewOpen] = createSignal(false);
  /** The dialogs that cover the Tab (the keyboard shortcuts stand down while one is open). */
  const dialogs = {
    removing,
    switcher: switcherOpen,
    overview: overviewOpen,
    creatingWorktree,
    palette: paletteOpen,
    agentPicker: agentPickerOpen,
    switching,
    settings: settingsAt,
    reviewing,
    prOf,
  };
  /** Whether a dialog is open, other than `but` (a shortcut may open its own dialog again). */
  const dialogOpen = (but?: keyof typeof dialogs) => Object.entries(dialogs).some(([name, open]) => name !== but && !!open());
  /** A Worktree was removed (from its dialog, or with others from the overview). */
  const afterRemoved = (path: string, warning: string | null) => {
    if (warning) setNotice(warning);
    setSetups(produce((all) => void delete all[path]));
    if (activeWorktree() !== path) return;
    // In the Columns view, focus moves to another column rather than leaving the view.
    const other = mainView() === "columns" ? pinnedRow().find((p) => p.path !== path) : undefined;
    if (other) setActiveWorktree(other.path);
    else selectWorktree(props.workspace.root, { quiet: true }); // (a Dashboard it was removed from stays up)
  };
  /** Worktree setups this editor started, by Worktree path; shown until the first session opens. */
  const [setups, setSetups] = createStore<Record<string, SetupView>>({});
  /** Waiting on a Worktree's setup to end, by Worktree path: true once it has. */
  const setupWaiters = new Map<string, (status: SetupStatus) => boolean>();
  const updateSetup = (worktree: string, change: (setup: SetupView) => void) =>
    setSetups(
      produce((all) => {
        all[worktree] ??= { commands: [], status: { kind: "running", step: 0 }, output: "" };
        change(all[worktree]);
      }),
    );
  const [settings, setSettings] = createSignal<LoadedSettings | null>(null);
  createEffect(() => settings() && applyAppearance(settings()!.settings.appearance));
  /** The Agents' memory against the limit setting, polled as often as the core checks it. */
  const [memory, setMemory] = createSignal<MemoryUsage | null>(null);
  onMount(() => {
    const poll = () => void core.memoryUsage().then(setMemory, () => {});
    poll();
    const timer = setInterval(poll, 10_000);
    onCleanup(() => clearInterval(timer));
  });
  /** Something to know that isn't an error (e.g. a fetch failed, so a Worktree started from stale refs). */
  const [notice, setNotice] = createSignal("");
  /** Each Worktree's sessions, in Tab order (asked for several times per switcher card). */
  const sessionsBy = createMemo(() => {
    const by = new Map<string, SessionInfo[]>();
    for (const id of order()) {
      const session = sessions[id];
      const here = by.get(session.worktree);
      if (here) here.push(session);
      else by.set(session.worktree, [session]);
    }
    return by;
  });
  const sessionsIn = (path: string): SessionInfo[] => sessionsBy().get(path) ?? [];
  // (The same row for a removed Worktree each time, so the switcher and columns keep it rather than redrawing it.)
  const removedRows = new Map<string, WorktreeTab>();
  const rowWorktrees = createMemo((): WorktreeTab[] => {
    const listed = worktrees();
    const known = new Set(listed.map((w) => w.path));
    const vanished = [...sessionsBy().keys()].filter((p) => !known.has(p));
    for (const path of removedRows.keys()) if (!vanished.includes(path)) removedRows.delete(path);
    const removed = vanished.map((path) => {
      let row = removedRows.get(path);
      if (!row) removedRows.set(path, (row = removedWorktree(path)));
      return row;
    });
    return [...listed, ...removed];
  });
  const worktree = () => rowWorktrees().find((w) => w.path === activeWorktree());
  /** The PR whose Code review the Tabs view shows: its Review Worktree is the active one (in place
   *  of the review session's transcript, or of an empty Worktree while its setup runs). */
  const shownReview = () => {
    const w = worktree();
    const s = session();
    return w && !w.removed && w.review !== null && (!s || s.worktree === w.path) ? w.review : null;
  };
  watchMyPrs(mainWorktree);
  // (What the Dashboard shows besides the sessions: the review requests kept current whether or not
  // it's showing; its Worktree lists only while it is. The statistics only while their page is.)
  watchReviewRequests(mainWorktree);
  watchReviews(() => worktrees().flatMap((w) => (w.review === null ? [] : [w.review])));
  const dashboardShown = () => view() === "dashboard";
  watchAttention(dashboardShown);
  watchCleanUp(dashboardShown);
  watchStatistics(mainWorktree, () => view() === "board" && boardOf() === "statistics");
  /** The Dashboard entry's badge: what waits on the user (not Worktree hygiene). */
  const dashboardBadge = () =>
    needYou() +
    reviewRequests.list().length +
    myPrs.prs().filter((p) => p.state === "open" && (p.stage === "changesRequested" || p.stage === "checksFailing")).length;
  // The Workspace opened on the Dashboard: the watchers above just asked GitHub.
  let openedOnDashboard = false;
  // The view has changed since the Workspace opened (the user's choice, the open-on-start one stands down).
  let viewChosen = false;
  // Showing the Dashboard asks GitHub again, unless it was asked under a minute ago (its Worktree
  // lists are read again by their watchers).
  createEffect(
    on(
      view,
      (now) => {
        viewChosen = true;
        if (now !== "dashboard") return;
        if (openedOnDashboard) {
          openedOnDashboard = false;
          return;
        }
        if (stale(myPrs.refreshedAt())) myPrs.refresh();
        if (stale(reviewRequests.refreshedAt())) reviewRequests.refresh();
      },
      { defer: true },
    ),
  );

  /** Shows a session: in its column if the Columns view is up and its Worktree is pinned, else as
   *  the Tabs view's visible Tab (a notification, a reopened Tab, the palette, the Board). `quiet`:
   *  the Workspace's own doing (restoring the Tabs, a Worktree gone), not the user's, so the
   *  Dashboard stays shown with the session behind it. */
  const show = async (id: SessionId, opts: { quiet?: boolean } = {}) => {
    const leave = () => (opts.quiet ? setBoardOpen(false) : toMainView());
    const path = sessions[id]?.worktree;
    if (path) setLastSessionIn(path, id);
    if (path && mainView() === "columns" && pinned().includes(path)) {
      leave();
      setActiveWorktree(path);
      return;
    }
    if (mainView() === "columns") setMainView("tabs"); // (its columns go, and stop streaming)
    leave();
    if (path) setActiveWorktree(path);
    try {
      await tabs.show(id);
    } catch (err) {
      setError(String(err));
    }
  };

  /** Shows a Worktree: its last-used session, else its first, else an empty Tab row (`quiet` as for `show`). */
  const selectWorktree = (path: string, opts: { quiet?: boolean } = {}) => {
    setRecentOpen(false);
    if (mainView() === "columns" && pinned().includes(path)) return void setActiveWorktree(path);
    const id = shownIn(path);
    if (id !== undefined) return void show(id, opts);
    if (mainView() === "columns") setMainView("tabs");
    setActiveWorktree(path);
    tabs.hide(); // nothing should stream into an empty Worktree's view
  };


  const isReviewWorktree = (path: string) => (worktrees().find((w) => w.path === path)?.review ?? null) !== null;
  /** The Tabs view on a Review Worktree: its review session's Tab, or (until that has started) the
   *  Code review with its setup. */
  const showReviewOf = (path: string) => {
    toMainView();
    setActiveWorktree(path);
    if (mainView() === "columns") chooseView("tabs");
    else selectWorktree(path);
  };
  /** Opens PR `number`'s Code review (the Dashboard, the PR overlay, a Review badge): its Tab. */
  const openCodeReviewTab = async (number: number) => {
    setError("");
    const there = worktrees().find((w) => w.review === number);
    if (there) showReviewOf(there.path);
    else setNotice(`Opening the Code review of #${number} (the first time, this fetches the PR and makes its Review Worktree)…`);
    try {
      const r = await openCodeReview(number);
      if (!there) setNotice("");
      if (r.session !== null && sessions[r.session]) {
        if (mainView() === "columns") chooseView("tabs");
        if (activeId() !== r.session) await show(r.session);
      } else if (!there) showReviewOf(r.worktree);
    } catch (err) {
      if (!there) setNotice("");
      setError(String(err));
    }
  };

  /** Brings a closed session back in a new Tab and shows it. */
  const reopen = async (opening: Promise<SessionId | null>) => {
    setError("");
    setRecentOpen(false);
    try {
      const id = await opening;
      if (id !== null) await show(id); // (nothing to reopen is no error)
    } catch (err) {
      setError(String(err));
    }
  };

  const closeTab = (id: SessionId) => core.closeTab(id).catch((err) => setError(String(err)));
  /** A removed Worktree's "Close all and forget": its sessions closed, not kept in Recent sessions. */
  const forgetSessionsIn = async (path: string) => {
    const results = await Promise.allSettled(sessionsIn(path).map((s) => core.closeAndForget(s.id)));
    const failures = results.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []));
    if (failures.length) setError(failures.join("\n"));
  };

  /** Whether going to a Worktree in the Columns view gives it a column first. */
  const needsColumn = (path: string) => mainView() === "columns" && !pinned().includes(path);
  /** Goes to a Worktree: in the Columns view its column (given one first), else as `selectWorktree`. */
  const goToWorktree = (path: string) => (needsColumn(path) ? void pin(path) : selectWorktree(path));

  /** Picking a Worktree's card in the switcher: in the Columns view its column, given one first; in
   *  the Tabs view its last-used Tab (or the empty-Worktree screen). Either closes the Board or Dashboard. */
  const pickWorktree = (path: string) => {
    setSwitcherOpen(false);
    toMainView();
    goToWorktree(path);
  };
  /** A session line in the switcher: straight to it (in the Columns view, its column given one first). */
  const pickSession = async (id: SessionId) => {
    setSwitcherOpen(false);
    const path = sessions[id]?.worktree;
    if (path && needsColumn(path)) await pin(path);
    await show(id);
  };

  /** A new Agent session in the active Worktree (`quiet` as for `show`). */
  const newSession = async (path = activeWorktree(), opts: { quiet?: boolean } = {}): Promise<SessionId | undefined> => {
    // (A Review Worktree has only its Code review's session.)
    if (isReviewWorktree(path)) return;
    setError("");
    try {
      const id = await core.newSessionIn(path);
      await show(id, opts);
      return id;
    } catch (err) {
      setError(String(err));
    }
  };

  /** Where each PR's "Start an Agent session" stands, by number: kept here, as the Dashboard's rows
   *  are made anew with each refresh of the PRs (and the Dashboard goes once the session shows). */
  const [prStarts, setPrStarts] = createStore<Record<number, PrStart | undefined>>({});
  /** Starts one (with `prompt`, else the one its stage asks for), unless one is already under way
   *  for that PR; what went wrong stays on its row. */
  const startOnPr = async (pr: MyPullRequest, prompt?: Promise<string>) => {
    if (prStarts[pr.number]?.starting) return;
    setPrStarts(pr.number, { starting: true, error: "" });
    try {
      await startSessionOn(pr, prompt);
      setPrStarts(pr.number, undefined);
    } catch (err) {
      setPrStarts(pr.number, { starting: false, error: String(err) });
    }
  };

  /** "Start an Agent session" on one of the user's PRs (from the Dashboard): its prompt (the failed
   *  checks' logs, the changes asked for, or `asked`) goes in the composer of a new session in the Worktree
   *  on its branch, unsent, and that session's Tab is shown. With no such Worktree one is made
   *  first, and with a Worktree setup it's the session the setup starts. Rejects with what went
   *  wrong, for the Dashboard's row to say. */
  const startSessionOn = async (pr: MyPullRequest, asked?: Promise<string>) => {
    const why = (err: unknown) => Promise.reject(err instanceof Error ? err.message : String(err));
    const asking =
      asked ?? (pr.stage === "checksFailing" ? core.failingCheckPrompt(mainWorktree(), pr.number) : core.reviewFeedbackPrompt(mainWorktree(), pr.number));
    const prompt = await asking.catch(why);
    const there = rowWorktrees().find((w) => !w.removed && w.branch === pr.head);
    const startIn = async (path: string) => {
      const id = await core.newSessionIn(path).catch(why);
      setDraft(id, prompt);
      await show(id);
    };
    if (there) return startIn(there.path);
    const created = await core.createWorktree({ kind: "existingBranch", name: `origin/${pr.head}` }).catch(why);
    setNotice(created.warning ?? "");
    const path = created.worktree.path;
    if (mainView() === "columns") await pin(path);
    const setup = created.setup;
    if (!setup) return startIn(path);
    // Events may have got here first: keep their status and output. The draft goes in as soon as
    // the setup's session exists, before anything shows it.
    updateSetup(setup.worktree, (s) => (s.commands = setup.commands));
    const id = await new Promise<SessionId>((resolve, reject) => {
      const settle = (status: SetupStatus) => {
        if (status.kind === "done") {
          setDraft(status.sessionId, prompt);
          resolve(status.sessionId);
        } else if (status.kind === "failed") reject(`The Worktree setup failed: ${status.message}`);
        else if (status.kind === "sessionFailed") reject(status.message);
        else return false;
        return true;
      };
      if (!settle(setups[setup.worktree].status)) setupWaiters.set(setup.worktree, settle);
    });
    await show(id);
  };

  // Benchmark turns in flight: finished once that session has been Working and is Idle again.
  const turnWaiters = new Map<SessionId, { sawWorking: boolean; resolve: () => void; reject: (e: Error) => void }>();
  const benchDriver: BenchDriver = {
    newSession: async () => {
      const id = await newSession();
      if (id === undefined) throw new Error(error());
      return id;
    },
    show,
    openFile: async () => {
      // The file bench-memory.ps1 writes; reading it first makes a missing file fail the run.
      const path = worktreePath("src/main.rs");
      await core.readFile(path);
      openInEditor({ kind: "file", path });
      await new Promise((resolve) => setTimeout(resolve, 1500)); // (opened, grammar loaded)
    },
    newWorktree: async (name) => (await core.createWorktree({ kind: "newBranch", name, startPoint: null })).worktree.path,
    newSessionIn: async (worktree) => {
      const id = await newSession(worktree);
      if (id === undefined) throw new Error(error());
      return id;
    },
    showColumns: async (paths) => {
      for (const path of [props.workspace.root, ...paths]) if (!pinned().includes(path)) setPinnedList(await core.setPinned(path, true));
      chooseView("columns");
      await new Promise((resolve) => setTimeout(resolve, 1500)); // (each column shown and streaming)
    },
    turn: (id, text) =>
      new Promise((resolve, reject) => {
        turnWaiters.set(id, { sawWorking: false, resolve, reject });
        core.sendPrompt(id, text).catch((err) => {
          turnWaiters.delete(id);
          reject(err);
        });
      }),
  };
  const onBenchState = (id: SessionId, state: SessionState) => {
    const waiter = turnWaiters.get(id);
    if (!waiter) return;
    if (state === "working") waiter.sawWorking = true;
    else if (state === "exited") waiter.reject(new Error("the Agent exited mid-turn"));
    else if (state === "idle" && waiter.sawWorking) waiter.resolve();
    else return;
    if (state !== "working") turnWaiters.delete(id);
  };

  /** Whether a Worktree's setup screen (or its column) is on screen. */
  const setupOnScreen = (path: string) =>
    !boardOpen() && !dashboardOpen() && (mainView() === "columns" ? pinned().includes(path) : activeWorktree() === path && activeId() === null);
  // A due reminder stays until it's closed, clicked or ticked off (the Dashboard showing it isn't
  // enough: it's about the time, not the list); one an Agent added is seen on the Dashboard.
  const notifiedOnScreen = (n: Notification) =>
    n.event === "reminderDue" ? false
    : n.event === "reminderAdded" ? dashboardOpen()
    : n.session === null ? setupOnScreen(n.worktree)
    : !boardOpen() && !dashboardOpen() && onScreen(n.session);
  const raiseNotification = (n: Omit<Notification, "at">) => {
    if (!notifiedOnScreen({ ...n, at: 0 })) setNotifications((list) => raise(list, { ...n, at: Date.now() }));
  };
  // Opening a Notification's session any way at all (Ctrl+K, Alt+↑/↓, the switcher) clears it.
  createEffect(() => {
    const list = notifications();
    const left = list.filter((n) => !notifiedOnScreen(n));
    if (left.length !== list.length) setNotifications(left);
  });
  /** Clicking a Notification: on to its session (or, for a failed setup, its Worktree). */
  const openNotification = (n: Notification) => {
    dismiss(n.key);
    if (n.reminder !== undefined) {
      setBoardOpen(false);
      return void setDashboardOpen(true);
    }
    if (n.session !== null) return void (sessions[n.session] && show(n.session));
    toMainView();
    goToWorktree(n.worktree);
  };

  // A session you're not looking at (another Tab is visible, or the window is in the background)
  // raises an OS notification when it needs you (spec story 25). The in-app Notification follows
  // the same check, but also while the window has focus, and for an unexpected exit.
  const onStateChanged = (id: SessionId, state: SessionState) => {
    const { name, state: previous, worktree } = sessions[id]; // read before the store updates
    setSessions(id, "state", state);
    onBenchState(id, state);
    const event: NotificationEvent | null = eventOf(previous, state, !!settings()?.settings.notifications.turnFinished);
    if (event) raiseNotification({ key: sessionKey(id), worktree, session: id, name, event });
    const unseen = !onScreen(id) || boardOpen() || dashboardOpen() || !document.hasFocus();
    if (!unseen) return;
    if (state === "needsYou") void notify(id, `${name} needs you`, "The Agent is waiting for your answer.");
    else if (settings()?.settings.notifications.turnFinished && previous === "working" && state === "idle")
      void notify(id, `${name} finished`, "The Agent's turn is done.");
  };

  let sawWorktreesEvent = false;
  let sawSettingsEvent = false;
  let sawTerminalsEvent = false;
  // Solid only ties an onCleanup to this view if it's registered before anything is awaited, and
  // the listeners below arrive after awaits: this one cleanup removes them all. Without it, a
  // Workspace switched away from would keep handling events (and hide the new view's Tab).
  const stops: (() => void)[] = [];
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    stops.splice(0).forEach((stop) => stop());
  });
  /** Removed with the view (at once, if the view went while it was being added). */
  const untilGone = (stop: () => void) => (disposed ? stop() : void stops.push(stop));
  onMount(async () => {
    const unlisten = await core.onEvent((event) => {
      if (disposed) return; // (one already on its way when the view went)
      if (event.kind === "worktreesChanged") {
        sawWorktreesEvent = true;
        setWorktrees(event.worktrees);
        // The active Worktree was removed: fall back to the main checkout.
        const active = activeWorktree();
        if (!event.worktrees.some((w) => w.path === active) && sessionsIn(active).length === 0) selectWorktree(props.workspace.root, { quiet: true });
      } else if (event.kind === "terminalsChanged") {
        sawTerminalsEvent = true;
        setShells(event.terminals);
      } else if (event.kind === "sessionClosed") {
        // Closed (its × or a middle-click, or its Worktree is being removed): its Tab goes.
        const id = event.sessionId;
        const path = sessions[id]?.worktree;
        dismiss(sessionKey(id)); // (nothing left to go to)
        setOrder((ids) => ids.filter((other) => other !== id));
        setSessions(produce((all) => void delete all[id]));
        // Back to what's left of its Worktree, or to the main checkout if the Worktree's gone.
        if (activeId() === id && path) selectWorktree(worktrees().some((w) => w.path === path) ? path : props.workspace.root, { quiet: true });
      } else if (event.kind === "popOutReturned") {
        // A popped-out window closed before it showed its file: back into the pane, unsaved work and all.
        if (event.window === "main") openInEditor({ kind: "poppedOut", file: event.file });
      } else if (event.kind === "filesChanged") {
        setFilesRevision(event.worktree, (n) => (n ?? 0) + 1);
      } else if (event.kind === "fileWatchFallback") {
        setNotice(event.message);
      } else if (event.kind === "autoSuspended") {
        setNotice(autoSuspendNotice(event.suspended));
      } else if (event.kind === "recentSessionsChanged") {
        setRecent(event.worktree, event.sessions);
      } else if (event.kind === "settingsChanged") {
        sawSettingsEvent = true;
        setSettings(event.settings);
      } else if (event.kind === "setupChanged") {
        const { worktree, commands, status } = event;
        const failed = status.kind === "failed" || status.kind === "sessionFailed";
        if (failed && setups[worktree]?.status.kind !== status.kind)
          raiseNotification({ key: setupKey(worktree), worktree, session: null, name: "Worktree setup", event: "setupFailed" });
        updateSetup(worktree, (s) => Object.assign(s, { commands, status }));
        if (setupWaiters.get(worktree)?.(status)) setupWaiters.delete(worktree);
        // Setup finished while you watched it: on to its session (behind the Dashboard, if that's up).
        if (status.kind === "done" && mainView() === "tabs" && activeWorktree() === worktree && activeId() === null) void show(status.sessionId, { quiet: true });
      } else if (event.kind === "setupOutput") {
        const { text } = event;
        updateSetup(event.worktree, (s) => (s.output = keepOutput(s.output, text)));
      } else if (event.kind === "sessionCreated") {
        setSessions(event.session.id, event.session);
        setOrder((ids) => [...ids, event.session.id]);
        // A review session started (its setup over) while its Code review was on screen: its Tab.
        const path = event.session.worktree;
        if (mainView() === "tabs" && activeWorktree() === path && activeId() === null && isReviewWorktree(path)) void show(event.session.id, { quiet: true });
      } else if (
        event.kind === "documentChangedOnDisk" ||
        event.kind === "documentConflicted" ||
        event.kind === "documentBackOnDisk" ||
        event.kind === "documentsChanged" ||
        event.kind === "editNotesChanged" ||
        event.kind === "availableCommandsChanged" ||
        event.kind === "usageChanged" ||
        event.kind === "queuedPromptChanged" ||
        event.kind === "gitStatusChanged" ||
        event.kind === "pendingReviewChanged" ||
        event.kind === "claudeLogin"
      ) {
        return; // (the Manual editors', permission cards', Edit note chips', Git drawer's, composer's, Code review's and settings page's business)
      } else if (event.kind === "remindersChanged") {
        // (The list is the Dashboard's business.) A reminder ticked off or removed has nothing left to say.
        const open = new Set(event.reminders.filter((r) => !r.done).map((r) => r.id));
        const left = notifications().filter((n) => n.reminder === undefined || open.has(n.reminder));
        if (left.length !== notifications().length) setNotifications(left);
        return;
      } else if (event.kind === "reminderDue" || event.kind === "reminderAdded") {
        const r = event.reminder;
        raiseNotification({ key: reminderKey(r.id), worktree: r.worktree ?? props.workspace.root, session: null, reminder: r.id, name: r.text, event: event.kind });
        if (event.kind === "reminderDue" && !document.hasFocus()) void notifyReminder("Reminder", r.text);
        return;
      } else if (!sessions[event.sessionId]) return;
      else if (event.kind === "sessionStateChanged") onStateChanged(event.sessionId, event.state);
      else if (event.kind === "permissionModeChanged") setSessions(event.sessionId, "permissionMode", event.mode);
      else if (event.kind === "sessionModelChanged") setSessions(event.sessionId, "model", event.model);
      else if (event.kind === "sessionActivityChanged") setSessions(event.sessionId, "lastActive", event.at);
      else setSessions(event.sessionId, "unread", event.unread);
    });
    untilGone(unlisten);
    // Clicking a notification opens the session it was about.
    const unlistenReminderClicks = await onReminderNotificationClicked(() => {
      setBoardOpen(false);
      setDashboardOpen(true);
    });
    untilGone(unlistenReminderClicks);
    const unlistenClicks = await onNotificationClicked((id) => sessions[id] && (boardOpen() || dashboardOpen() || !onScreen(id)) && void show(id));
    untilGone(unlistenClicks);
    // Y/N answer the oldest open permission card anywhere in the Tab (outside text fields).
    const onKey = (e: KeyboardEvent) => {
      // Ctrl+Space toggles the Worktree switcher (not in the Terminal, whose shell may use the key).
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code === "Space" && !e.defaultPrevented && !e.isComposing && !document.activeElement?.closest(".terminal-panel")) {
        e.preventDefault();
        if (e.repeat) return;
        if (switcherOpen()) setSwitcherOpen(false);
        else if (!dialogOpen()) openSwitcher();
        return;
      }
      // (Ctrl+P is never the browser's print, even with a dialog open.)
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        if (!dialogOpen("palette")) setPaletteOpen(true);
        return;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        if (!dialogOpen("switching")) setSwitching(true);
        return;
      }
      // (Not when the Manual editor or the Terminal took it: there it's theirs.)
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k" && !e.defaultPrevented && !document.activeElement?.closest(".terminal-panel")) {
        e.preventDefault();
        if (!dialogOpen("agentPicker")) setAgentPickerOpen(true);
        return;
      }
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key === ",") {
        e.preventDefault();
        if (!dialogOpen("settings")) openSettingsPage();
        return;
      }
      if (dialogOpen()) return; // a dialog is open over the Tab
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "e") {
        e.preventDefault();
        return void toggleDrawer("files");
      }
      // (Not when the editor took it: there it's find-previous.)
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "g" && !e.defaultPrevented) {
        e.preventDefault();
        return void toggleDrawer("git");
      }
      // (By position: the key under Esc, whatever the layout prints on it.)
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code === "Backquote") {
        e.preventDefault();
        if (!e.repeat) toggleTerminal();
        return;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        if (!e.repeat) void reopen(core.reopenLastClosed());
        return;
      }
      // (Ctrl+B is the editor's own when it takes it.)
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === "b" && !e.defaultPrevented) {
        e.preventDefault();
        if (!e.repeat) view() === "board" && boardOf() === "sessions" ? setBoardOpen(false) : openBoard("sessions");
        return;
      }
      // Ctrl+D: the Dashboard, or back to the view before it. (Not when the Manual editor took it,
      // where it's the next occurrence, nor in the Terminal, where it ends the shell's input.)
      const inTerminal = !!(document.activeElement as Element | null)?.closest?.(".terminal-panel");
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "d" && !e.defaultPrevented && !inTerminal) {
        e.preventDefault();
        if (!e.repeat) setDashboardOpen((open) => !open);
        return;
      }
      // Ctrl+N: a new Worktree. (Not when the Manual editor took it, nor in the Terminal, where it's
      // the shell's next history entry.)
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "n" && !e.defaultPrevented && !inTerminal) {
        e.preventDefault();
        if (!e.repeat) setCreatingWorktree(true);
        return;
      }
      // (The Dashboard is a view, not an overlay: Escape doesn't close it.)
      if (dashboardOpen()) return; // (Y/N answer the Tab's card, which isn't showing)
      if (boardOpen()) {
        if (e.key === "Escape") setBoardOpen(false);
        return; // (Y/N answer the Tab's card, which isn't showing)
      }
      if (e.key === "Escape") setRecentOpen(false);
      // Alt+arrows: ←/→ the column on the left / right (Columns view), ↑/↓ the previous / next session.
      if (e.altKey && !e.ctrlKey && !e.shiftKey && e.key.startsWith("Arrow") && !e.defaultPrevented) {
        e.preventDefault();
        return void altArrow(e.key);
      }
      // Y/N answer the oldest open card of the Tab on screen (in the Columns view: the focused column's).
      const shown = mainView() === "columns" ? columnViews.get(activeWorktree()) : tabs;
      const id = shown?.shown();
      const s = id === null || id === undefined ? undefined : sessions[id];
      if (s?.state === "needsYou" && shown && answerByKey(e, s.id, shown.items)) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    untilGone(() => window.removeEventListener("keydown", onKey));
    // Narrower than the Columns view allows: back to the Tabs.
    const onResize = () => {
      setWide(window.innerWidth >= COLUMNS_MIN_WIDTH);
      if (!wide() && mainView() === "columns") chooseView("tabs", { quiet: true });
    };
    window.addEventListener("resize", onResize);
    untilGone(() => window.removeEventListener("resize", onResize));
    // The Recent menu closes on a click anywhere else.
    const onClick = (e: MouseEvent) => {
      if ((e.target as Element | null)?.closest?.(".recent-menu, .menu")) return;
      setRecentOpen(false);
    };
    window.addEventListener("click", onClick);
    untilGone(() => window.removeEventListener("click", onClick));
    // Worktrees may have changed while the editor was in the background (the watcher covers the rest),
    // and they're fetched if it's due (the core keeps it to every 5 minutes at most). The PRs and
    // review requests are asked for again too, unless they were read under a minute ago.
    const onFocus = () => {
      void core.windowFocused().catch(() => {});
      if (stale(myPrs.refreshedAt())) myPrs.refresh();
      if (stale(reviewRequests.refreshedAt())) reviewRequests.refresh();
    };
    window.addEventListener("focus", onFocus);
    untilGone(() => window.removeEventListener("focus", onFocus));
    // Shells started before this view (the webview reloaded, say); events since then win.
    void core.terminals().then((list) => !sawTerminalsEvent && setShells(list), () => {});
    const loaded = await core.settings();
    if (disposed) return;
    if (!sawSettingsEvent) setSettings(loaded);
    // Every Workspace opens on the Dashboard, unless the settings say not to, or the user has
    // changed the view while they were being read.
    if (!viewChosen && (settings() ?? loaded).settings.dashboard.openOnStart) {
      openedOnDashboard = true;
      setDashboardOpen(true);
    }
    // Setups started before this view (e.g. the webview reloaded); events since then win.
    for (const setup of await core.setups()) if (!setups[setup.worktree]) setSetups(setup.worktree, setup);
    const snapshot = await core.worktrees();
    if (!sawWorktreesEvent) setWorktrees(snapshot);
    setPinnedList(await core.pinnedWorktrees());
    setColumnShares(await core.columnShares());
    // The Tabs open when the editor last closed come back (Suspended until used).
    const restored = (await core.sessions()).filter((s) => !sessions[s.id]);
    batch(() => {
      for (const s of restored) setSessions(s.id, s);
      setOrder((ids) => [...restored.map((s) => s.id), ...ids]);
    });
    if (restored.length) {
      const last = await core.lastActiveSession();
      return void show(restored.find((s) => s.id === last)?.id ?? restored[0].id, { quiet: true });
    }
    const first = await newSession(undefined, { quiet: true });
    if (first !== undefined && (await core.benchMode())) void runBenchmark(benchDriver, first).catch((err) => setError(`Benchmark failed: ${err}`));
  });

  /** Alt+←/→ move focus between columns; Alt+↑/↓ show the previous / next session of the focused
   *  column (or the Tabs view's Worktree). */
  const altArrow = (key: string) => {
    const path = activeWorktree();
    if (key === "ArrowLeft" || key === "ArrowRight") {
      if (mainView() !== "columns") return;
      const row = pinnedRow();
      const at = row.findIndex((w) => w.path === path);
      const next = row[at + (key === "ArrowLeft" ? -1 : 1)];
      if (next) setActiveWorktree(next.path);
      return;
    }
    const here = sessionsIn(path);
    const at = here.findIndex((s) => s.id === (mainView() === "columns" ? shownIn(path) : activeId()));
    const next = here[at + (key === "ArrowUp" ? -1 : 1)];
    if (next) void show(next.id);
  };

  /** The drawer head's "Pin to this Worktree" (Columns view only). */
  const drawerPinControl = () =>
    mainView() === "columns"
      ? { pinned: drawerPin() !== null, onToggle: () => setDrawerPin((now) => (now === null ? activeWorktree() : null)) }
      : undefined;

  const sharing = () => {
    const s = session();
    return s ? order().filter((id) => sessions[id].worktree === s.worktree).length : 0;
  };

  /** The Workspace's error and notice banners, for over the Board. */
  const banners = () => (
    <>
      <Show when={error()}>
        <Banner tone="error" onDismiss={() => setError("")}>
          {error()}
        </Banner>
      </Show>
      <Show when={notice()}>
        <Banner tone="info" onDismiss={() => setNotice("")}>
          {notice()}
        </Banner>
      </Show>
    </>
  );

  return (
    <div class="workspace" classList={{ "board-open": view() === "board" }}>
      <Show when={recentOpen() && mainView() === "tabs"}>
        <div class="menu scroll" style={{ right: `${recentAt().right}px`, top: `${recentAt().top}px` }}>
          <Show when={recent[activeWorktree()]?.length}>
            <div class="menu-label">Recent sessions</div>
            <For each={recent[activeWorktree()] ?? []}>
              {(r) => (
                <button class="menu-item" onClick={() => void reopen(core.reopenSession(r.acpId))} title="Reopen with its conversation">
                  <Sparkles />
                  {r.name}
                </button>
              )}
            </For>
            <div class="menu-sep" />
          </Show>
          <OtherConversations worktree={activeWorktree()} inMenu onOpen={(c) => void reopen(core.openConversation(c))} />
        </div>
      </Show>
      <div class="inset">
      {/* The window's title bar (no native one): drag it by any bare part; double-click maximises. */}
      <header class="app-header" ref={titlebar} data-tauri-drag-region>
        <button class="outline worktrees-button" onClick={openSwitcher} title="Every Worktree, names in full (Ctrl+Space)" aria-label="Worktree switcher">
          <LayoutGrid />
          <span class="label">Worktrees</span>
          <Show when={needYouElsewhere() > 0}>
            <span class="badge needs" title="Sessions in other Worktrees that need you">
              {needYouElsewhere()}
            </span>
          </Show>
        </button>
        <span class="vsep" />
        <nav class="breadcrumb" data-tauri-drag-region>
          <button class="crumb workspace-crumb" onClick={() => setSwitching(true)} title={`${props.workspace.root}\nSwitch repository (Ctrl+Shift+O)`}>
            {props.workspace.name}
          </button>
          <ChevronRight />
          <Show
            when={mainView() === "tabs"}
            fallback={
              <span class="crumb current">
                {pinned().length} of {rowWorktrees().filter((w) => !w.removed).length} Worktrees pinned
              </span>
            }
          >
            <Show when={worktree()} fallback={<span class="crumb" />}>
              {(w) => (
                <Switch
                  fallback={
                    <button
                      class="crumb branch-crumb opens-branches"
                      classList={{ current: !session() }}
                      onClick={(e) => toggleBranches(w().path, e.currentTarget)}
                      title="Switch this Worktree's branch"
                    >
                      {worktreeLabel(w())}
                      <ChevronDown class="chev" />
                    </button>
                  }
                >
                  <Match when={w().removed}>
                    <span class="crumb">{worktreeLabel(w())}</span>
                  </Match>
                  {/* (A Review Worktree stays on its PR's head: no branch to switch.) */}
                  <Match when={w().review}>
                    {(n) => (
                      <>
                        <span class="crumb" classList={{ current: !session() }}>
                          {worktreeLabel(w())}
                        </span>
                        <ReviewBadge number={n()} onOpen={(number) => void openCodeReviewTab(number)} />
                      </>
                    )}
                  </Match>
                </Switch>
              )}
            </Show>
            <Show when={session()}>
              {(s) => (
                <>
                  <ChevronRight />
                  <span class="crumb current">{s().name}</span>
                  <StateBadge state={s().state} />
                </>
              )}
            </Show>
          </Show>
        </nav>
        <span class="grow" data-tauri-drag-region />
        <Show when={memory()}>
          {(m) => {
            const fraction = () => (m().limitBytes > 0 ? Math.min(1, m().usedBytes / m().limitBytes) : 0);
            // Hue 142 is the Idle green (--idle, #22c55e); it falls to 0 (red) as the Agents approach the limit.
            const fillColor = () => `hsl(${Math.round(142 * (1 - fraction()))}, 71%, 45%)`;
            return (
              <div
                class="memory-meter"
                title={
                  m().limitBytes > 0
                    ? `The Agents use ${gb(m().usedBytes)} of the ${gb(m().limitBytes)} memory limit (Settings → Agents)`
                    : `The Agents use ${gb(m().usedBytes)}; no memory limit is set`
                }
              >
                <Show when={m().limitBytes > 0}>
                  <div class="memory-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction() * 100)}>
                    <div class="memory-fill" style={{ width: `${fraction() * 100}%`, background: fillColor() }} />
                  </div>
                </Show>
                <span class="memory-text">
                  {gb(m().usedBytes)}
                  {m().limitBytes > 0 ? ` / ${gb(m().limitBytes)}` : ""}
                </span>
              </div>
            );
          }}
        </Show>
        <div class="segmented">
          <button classList={{ on: view() === "dashboard" }} onClick={() => setDashboardOpen(true)} title="Your work in this repository at a glance (Ctrl+D)">
            Dashboard
            <Show when={view() !== "dashboard" && dashboardBadge() > 0}>
              <span class="badge needs" title="Sessions that need you, reviews requested, and your PRs with changes requested or checks failing">
                {dashboardBadge()}
              </span>
            </Show>
          </button>
          <button classList={{ on: view() === "tabs" }} onClick={() => chooseView("tabs")} title="One session at a time">
            Tabs
          </button>
          <button
            classList={{ on: view() === "columns" }}
            onClick={() => chooseView("columns")}
            disabled={!wide()}
            title={wide() ? "A column per pinned Worktree, side by side (Alt+←/→ move between them)" : "Columns needs a window at least 1 600 px wide"}
          >
            Columns
          </button>
          <button classList={{ on: view() === "board" && boardOf() === "sessions" }} onClick={() => openBoard("sessions")} title="Every session by state (Ctrl+B)">
            Board
          </button>
          <button classList={{ on: view() === "board" && boardOf() === "statistics" }} onClick={() => openBoard("statistics")} title="Your work in this repository over the last days, from GitHub">
            Statistics
          </button>
        </div>
        <Show when={needYouUnseen() > 0}>
          <button class="outline needs-you-button" onClick={() => openBoard("sessions")} title="See them on the Board">
            <Bell />
            {needYouUnseen()} need{needYouUnseen() === 1 ? "s" : ""} you
          </button>
        </Show>
        <button class="search-button" onClick={() => !removing() && !creatingWorktree() && setPaletteOpen(true)} title="Go to a file in this Worktree, or start a session">
          <Search />
          <span class="grow">Search files…</span>
          <kbd>Ctrl P</kbd>
        </button>
        <button
          class="terminal-button"
          classList={{ outline: !terminalOpen(activeWorktree()) }}
          onClick={toggleTerminal}
          title={mainView() === "columns" ? "The focused column's Terminal tab (Ctrl+`)" : "A terminal in this Worktree (Ctrl+`)"}
        >
          <SquareTerminal />
          <span class="label">Terminal</span>
          <Show when={shellRunning(activeWorktree())}>
            <span class="shell-dot" title="This Worktree has a shell running" />
          </Show>
          <kbd>Ctrl `</kbd>
        </button>
        <button class="outline changes-button" classList={{ on: gitOpen() }} onClick={() => toggleDrawer("git")} title="This Worktree's changes, commits and branches (Ctrl+Shift+G)">
          <GitCompareArrows />
          <span class="label">Git</span>
        </button>
        <button
          class="outline review-button"
          classList={{ on: !!reviewing() }}
          onClick={review}
          disabled={!worktree() || worktree()!.removed}
          title="Done with this Worktree? Review its changes file by file, then open a PR"
        >
          <GitPullRequest />
          <span class="label">Review</span>
        </button>
        <Show when={view() === "tabs" && worktree() && !worktree()!.removed}>
          <PrButton worktree={activeWorktree()} class="outline" onOpen={() => openPrOf(activeWorktree())} />
        </Show>
        <Show when={view() === "tabs" && worktree() && !worktree()!.removed}>
          <button class="ghost icon" classList={{ on: changesOpen() }} onClick={() => setChangesOpen((now) => !now)} title="This Worktree's changes against its Base, to ask Claude about" aria-label="Changes">
            <FileDiff />
          </button>
        </Show>
        <button class="ghost icon" classList={{ on: filesOpen() }} onClick={() => toggleDrawer("files")} title="This Worktree's files (Ctrl+Shift+E)" aria-label="Files drawer">
          <PanelRight />
        </button>
        <button class="ghost icon" onClick={() => openSettingsPage()} title="Settings (Ctrl+,)" aria-label="Settings">
          <Settings />
        </button>
        <WindowControls />
      </header>
      <Show when={view() === "board" && boardOf() === "sessions"}>
        <Board
          sessions={order().map((id) => sessions[id])}
          worktrees={rowWorktrees()}
          only={boardOnly()}
          onOnly={setBoardOnly}
          onOpenPr={openPrOf}
          top={titlebar.offsetHeight}
          banners={banners()}
          onOpen={(id) => {
            toMainView();
            if (mainView() === "columns" || id !== activeId()) void show(id);
          }}
          onOpenSnippet={(code, label) => openInEditor({ kind: "snippet", code, label })}
          onOpenProposal={(sessionId, request) => openInEditor({ kind: "proposal", sessionId, request })}
          onError={setError}
        />
      </Show>
      <Show when={view() === "dashboard"}>
        {/* Each item leads to where it lives; a session opens in the view that was showing before. */}
        <Dashboard
          sessions={order().map((id) => sessions[id])}
          worktrees={rowWorktrees()}
          top={titlebar.offsetHeight}
          banners={banners()}
          onSession={(id) => {
            toMainView();
            if (mainView() === "columns" || id !== activeId()) void show(id);
          }}
          onPr={openMyPr}
          onReviewRequest={(r) => void openCodeReviewTab(r.number)}
          onWorktree={(path) => {
            toMainView();
            selectWorktree(path);
            setDrawer("git");
          }}
          onCleanUp={() => setOverviewOpen(true)}
          onAllPrs={() => openBoard("prs")}
          onStartSession={(pr, prompt) => void startOnPr(pr, prompt)}
          codeRabbitComments={(pr) => core.codeRabbitComments(mainWorktree(), pr.number)}
          claudeComments={(pr) => core.claudeComments(mainWorktree(), pr.number)}
          mergeConflicts={(pr) => core.mergeConflicts(mainWorktree(), pr.number)}
          starts={prStarts}
        />
      </Show>
      <Show when={view() === "board" && boardOf() === "prs"}>
        <PrBoard worktrees={rowWorktrees()} top={titlebar.offsetHeight} banners={banners()} onOpen={openMyPr} />
      </Show>
      <Show when={view() === "board" && boardOf() === "statistics"}>
        <StatisticsPage top={titlebar.offsetHeight} banners={banners()} />
      </Show>
      <Show when={creatingWorktree()}>
        <NewWorktreeDialog
          existing={creatingFrom()}
          onCreated={async (created) => {
            // The Worktree exists now: close, and start its session in the main view, where a
            // failure leaves the (empty) Worktree selected with "＋ session" to retry. With a
            // setup, show it running; the core starts the session once it's done. In the Columns
            // view it gets a column first.
            setCreatingWorktree(false);
            setCreatingFrom(undefined);
            setNotice(created.warning ?? "");
            if (mainView() === "columns") await pin(created.worktree.path);
            const setup = created.setup;
            if (!setup) return void newSession(created.worktree.path);
            // Events may have got here first: keep their status and output.
            updateSetup(setup.worktree, (s) => (s.commands = setup.commands));
            selectWorktree(setup.worktree);
          }}
          onGoToWorktree={(path) => {
            setCreatingWorktree(false);
            setCreatingFrom(undefined);
            selectWorktree(path);
          }}
          onClose={() => {
            setCreatingWorktree(false);
            setCreatingFrom(undefined);
          }}
        />
      </Show>
      <Show when={mainView() === "tabs"}>
        <SessionTabs
          path={activeWorktree()}
          sessions={sessionsIn(activeWorktree())}
          shown={activeId()}
          facts={session()}
          onShow={(id) => id !== activeId() && void show(id)}
          onClose={(id) => void closeTab(id)}
          actions={
            // (A Review Worktree has only its Code review's session.)
            <Show when={!worktree()?.removed && worktree()?.review === null}>
              <button
                class="ghost icon"
                onClick={() => void newSession()}
                disabled={!!setups[activeWorktree()] && !setupOver(setups[activeWorktree()].status)}
                title="New Agent session in this Worktree"
                aria-label="New Agent session"
              >
                <Plus />
              </button>
              <button
                class="ghost icon recent-menu"
                classList={{ on: recentOpen() }}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setRecentAt({ right: window.innerWidth - r.right, top: r.bottom + 4 });
                  setRecentOpen((now) => !now);
                }}
                title="Closed sessions in this Worktree, and its conversations started elsewhere"
                aria-label="Recent sessions"
              >
                <History />
              </button>
            </Show>
          }
        />
        <ContextStrip
          worktree={worktree()}
          session={session()}
          onRemove={() => setRemoving(worktree() ?? null)}
          onSuspend={(s) => core.suspendSession(s.id).catch((err) => setError(String(err)))}
          onResume={(s) => core.resumeSession(s.id).catch((err) => setError(String(err)))}
        />
      </Show>
      <Show when={settingsAt()}>
        {(section) => (
          <SettingsPage
            settings={settings()}
            repoName={props.workspace.name}
            section={section()}
            onOpenFile={() => {
              setSettingsAt(null);
              void openRepoSettings();
            }}
            onClose={() => setSettingsAt(null)}
          />
        )}
      </Show>
      <Show when={switching()}>
        <WorkspacePicker
          overlay={{ current: props.workspace.root, onCancel: () => setSwitching(false) }}
          open={switchTo}
          onOpened={props.onSwitched}
        />
      </Show>
      <Show when={leaving()}>
        {(leave) => (
          <div class="modal-backdrop leave-workspace" onClick={(e) => e.target === e.currentTarget && leave().answer(null)}>
            <div class="modal" role="dialog" aria-label="Switch repository">
              <div class="modal-head">
                <b>Switch repository?</b>
              </div>
              <div class="modal-body">
                <Show when={leave().busy.length}>
                  <p>
                    {leave().busy.length === 1 ? "1 Agent session is working" : `${leave().busy.length} Agent sessions are working`} ({leave().busy.join(", ")}).
                    Switching stops them; they can be resumed when you come back.
                  </p>
                </Show>
                <Show when={leave().unsaved.length}>
                  <p>
                    Unsaved changes in <span class="mono">{leave().unsaved.map((d) => d.path.split(/[\\/]/).pop()).join(", ")}</span>
                    <Show when={leave().unsaved.some((d) => d.window !== "main")}> (some are in popped-out windows: save them there first, or they're discarded)</Show>.
                  </p>
                </Show>
              </div>
              <div class="modal-foot">
                <button class="ghost" onClick={() => leave().answer(null)}>
                  Cancel
                </button>
                <Show
                  when={leave().unsaved.length}
                  fallback={
                    <button class="primary" onClick={() => leave().answer("discard")}>
                      Switch
                    </button>
                  }
                >
                  <button onClick={() => leave().answer("discard")}>Discard and switch</button>
                  <Show when={leave().unsaved.every((d) => d.window === "main")}>
                    <button class="primary" onClick={() => leave().answer("save")}>
                      Save and switch
                    </button>
                  </Show>
                </Show>
              </div>
            </div>
          </div>
        )}
      </Show>
      <Show when={paletteOpen()}>
        <CommandPalette
          worktree={activeWorktree()}
          label={worktree() ? worktreeLabel(worktree()!) : ""}
          colour={worktreeColour(activeWorktree())}
          onFile={(path) => {
            void openWorktreeFileOrDiff(path);
            // (and marked in the Files drawer, if that's open)
            if (filesOpen()) setRevealed((now) => ({ path, n: (now?.n ?? 0) + 1 }));
          }}
          revision={filesRevision[activeWorktree()] ?? 0}
          onCommand={runCommand}
          onClose={() => setPaletteOpen(false)}
        />
      </Show>
      <Show when={agentPickerOpen()}>
        <AgentPicker
          sessions={order().map((id) => sessions[id])}
          current={mainView() === "columns" ? shownIn(activeWorktree()) : (activeId() ?? undefined)}
          label={(path) => {
            const w = rowWorktrees().find((w) => w.path === path);
            return w ? worktreeLabel(w) : path.split(/[\\/]/).pop() ?? path;
          }}
          colour={worktreeColour}
          onPick={(id) => void show(id)}
          onClose={() => setAgentPickerOpen(false)}
        />
      </Show>
      <Show when={switcherShown()}>
        <WorktreeSwitcher
          closing={!switcherOpen()}
          worktrees={rowWorktrees()}
          active={activeWorktree()}
          activeSession={mainView() === "columns" ? shownIn(activeWorktree()) ?? null : activeId()}
          pinned={mainView() === "columns" ? pinned() : null}
          sessionsIn={sessionsIn}
          settingUp={(path) => !!setups[path] && !setupOver(setups[path].status)}
          recentIn={(path) => recent[path] ?? []}
          loadRecent={loadRecent}
          onPick={pickWorktree}
          onCodeReview={(number) => {
            setSwitcherOpen(false);
            void openCodeReviewTab(number);
          }}
          onShowSession={(id) => void pickSession(id)}
          onShowTerminal={(path) => {
            pickWorktree(path);
            if (!terminalOpen(path)) toggleTerminalOf(path);
          }}
          onCloseSession={(id) => void closeTab(id)}
          onForget={(path) => void forgetSessionsIn(path)}
          onNewSession={(path) => {
            setSwitcherOpen(false);
            void (async () => {
              if (needsColumn(path)) await pin(path);
              await newSession(path);
            })();
          }}
          onReopen={(r) => {
            setSwitcherOpen(false);
            void reopen(core.reopenSession(r.acpId));
          }}
          onOpenConversation={(c) => {
            setSwitcherOpen(false);
            void reopen(core.openConversation(c));
          }}
          onPin={(path) => void pin(path)}
          onUnpin={unpin}
          onNewWorktree={() => {
            setSwitcherOpen(false);
            setCreatingWorktree(true);
          }}
          onCleanUp={() => {
            setSwitcherOpen(false);
            setOverviewOpen(true);
          }}
          onClose={() => setSwitcherOpen(false)}
        />
      </Show>
      <Notifications
        notifications={notifications()}
        worktreeName={(path) => {
          const w = rowWorktrees().find((w) => w.path === path);
          return w ? worktreeLabel(w) : path.split(/[\\/]/).pop() ?? path;
        }}
        onOpen={openNotification}
        onClose={dismiss}
      />
      <Show when={overviewOpen()}>
        <WorktreesOverview
          root={props.workspace.root}
          worktrees={rowWorktrees()}
          label={(path) => {
            const w = rowWorktrees().find((w) => w.path === path);
            return w ? worktreeLabel(w) : path;
          }}
          sessionCount={(path) => sessionsIn(path).length}
          covered={!!removing()}
          onRemove={(path) => setRemoving(rowWorktrees().find((w) => w.path === path) ?? null)}
          onRemoved={afterRemoved}
          onOpen={(path) => {
            setOverviewOpen(false);
            toMainView();
            selectWorktree(path);
          }}
          onCodeReview={(number) => {
            setOverviewOpen(false);
            void openCodeReviewTab(number);
          }}
          onClose={() => setOverviewOpen(false)}
        />
      </Show>
      <Show when={reviewing()}>
        {(path) => {
          const w = rowWorktrees().find((w) => w.path === path());
          return (
            <ReviewOverlay
              worktree={path()}
              label={w ? worktreeLabel(w) : path()}
              colour={worktreeColour(path())}
              sessions={sessionsIn(path())}
              onSendToSession={async (id, text) => {
                const to = id ?? (await core.newSessionIn(path()));
                // (One mid-turn, or waiting on the user, gets it once that turn is over.)
                const busy = sessions[to]?.state === "working" || sessions[to]?.state === "needsYou";
                await (busy ? core.queuePrompt(to, text, []) : core.sendPrompt(to, text));
                setReviewing(null);
                await show(to);
              }}
              onClose={() => setReviewing(null)}
            />
          );
        }}
      </Show>
      <Show when={prOf()}>
        {(of) => {
          const w = rowWorktrees().find((w) => w.path === of().worktree);
          return (
            <PrOverlay
              worktree={of().worktree}
              number={of().number}
              label={w ? worktreeLabel(w) : of().worktree}
              colour={worktreeColour(of().worktree)}
              onOpenSnippet={(code, label) => {
                toMainView();
                openInEditor({ kind: "snippet", code, label });
              }}
              onCodeReview={(number) => void openCodeReviewTab(number)}
              onClose={() => setPrOf(null)}
            />
          );
        }}
      </Show>
      <Show when={branchPopover()}>
        {(at) => (
          <BranchSwitcher at={at()} onGoToWorktree={selectWorktree} onNewWorktreeFrom={newWorktreeFrom} onClose={() => setBranchPopover(null)} />
        )}
      </Show>
      <Show when={removing()}>
        {(w) => (
          <RemoveWorktreeDialog
            worktree={w().path}
            label={worktreeLabel(w())}
            sessionName={(id) => sessions[id]?.name ?? `Session ${id}`}
            onRemoved={(warning) => {
              setRemoving(null);
              afterRemoved(w().path, warning);
            }}
            onClose={() => setRemoving(null)}
          />
        )}
      </Show>
      <Show when={mainView() === "tabs" && sharing() > 1}>
        <Banner tone="warn">{sharing()} Agent sessions share this Worktree, so they can edit the same files.</Banner>
      </Show>
      <Show when={notice()}>
        <Banner tone="info" onDismiss={() => setNotice("")}>
          {notice()}
        </Banner>
      </Show>
      <Show when={settings()?.error}>
        {(e) => (
          <Banner
            tone="error"
            action={
              <button class="link" onClick={openRepoSettings}>
                Open settings
              </button>
            }
          >
            Settings not applied: {e()}
          </Banner>
        )}
      </Show>
      <Show when={error()}>
        <Banner tone="error" onDismiss={() => setError("")}>
          {error()}
        </Banner>
      </Show>
      {/* Under the Dashboard or Board it's not painted: WebKit paints every layer under a repaint,
          so a hover over the Dashboard would also repaint the transcripts beneath it. */}
      <div class="main-row" classList={{ "under-overlay": view() !== mainView() }}>
      <Show when={mainView() === "columns"}>
        <Columns
          worktrees={pinnedRow()}
          available={rowWorktrees()}
          unpinned={rowWorktrees().filter((w) => !w.removed && !pinned().includes(w.path))}
          onSetColumns={(paths) => void setColumns(paths)}
          onPin={(path) => void pin(path)}
          onUnpin={unpin}
          focused={activeWorktree()}
          sessionsIn={sessionsIn}
          shownIn={shownIn}
          setupOf={(path) => setups[path]}
          recentIn={(path) => recent[path] ?? []}
          register={(path, v) => (v ? columnViews.set(path, v) : columnViews.delete(path))}
          onFocus={setActiveWorktree}
          onShow={(path, id) => {
            setLastSessionIn(path, id);
            setActiveWorktree(path);
          }}
          onNewSession={(path) => void newSession(path)}
          onCloseTab={(id) => void closeTab(id)}
          onReopen={(r) => void reopen(core.reopenSession(r.acpId))}
          onOpenOther={(c) => void reopen(core.openConversation(c))}
          onSuspend={(s) => core.suspendSession(s.id).catch((err) => setError(String(err)))}
          onResume={(s) => core.resumeSession(s.id).catch((err) => setError(String(err)))}
          onRemove={setRemoving}
          onSwitchBranch={toggleBranches}
          onOpenPr={openPrOf}
          onCodeReview={(number) => void openCodeReviewTab(number)}
          onOpenSettings={() => openSettingsPage("repo")}
          onOpenSnippet={(code, label) => openInEditor({ kind: "snippet", code, label })}
          onOpenProposal={(sessionId, request) => openInEditor({ kind: "proposal", sessionId, request })}
          terminalOpen={terminalOpen}
          onToggleTerminal={toggleTerminalOf}
          shares={columnShares()}
          onShares={changeShares}
          onError={setError}
        />
      </Show>
      <Show when={mainView() === "tabs"}>
      <div class="main-col" classList={{ hidden: terminalOpen(activeWorktree()) && terminalMaximized() }}>
      <Show
        when={shownReview()}
        keyed
        fallback={
          <Show
            when={session()}
            keyed
            fallback={
              <Show
                when={setups[activeWorktree()] && !setupOver(setups[activeWorktree()].status) && setups[activeWorktree()]}
                fallback={
                  <div class="center empty-worktree" style={{ "--c": worktreeColour(activeWorktree()) }}>
                    <GitBranch />
                    <p>No Agent sessions in this Worktree yet.</p>
                    <Show when={!worktree()?.removed}>
                      <button class="primary" onClick={() => void newSession()}>
                        <Sparkles />
                        New Agent session here
                      </button>
                    </Show>
                    <Show when={recent[activeWorktree()]?.length}>
                      <RecentList sessions={recent[activeWorktree()] ?? []} onReopen={(r) => void reopen(core.reopenSession(r.acpId))} />
                    </Show>
                    <Show when={!worktree()?.removed}>
                      <FindOtherConversations worktree={activeWorktree()} onOpen={(c) => void reopen(core.openConversation(c))} />
                    </Show>
                  </div>
                }
              >
                {(setup) => <Setup worktree={activeWorktree()} setup={setup()} onError={setError} onOpenSettings={() => openSettingsPage("repo")} />}
              </Show>
        }
      >
        {(s) => (
          <>
            <Transcript
              sessionId={s.id}
              items={tabs.items}
              start={tabs.start()}
              onLoadEarlier={tabs.loadEarlier}
              onError={setError}
              onOpenSnippet={(code, label) => openInEditor({ kind: "snippet", code, label })}
              onOpenProposal={(sessionId, request) => openInEditor({ kind: "proposal", sessionId, request })}
              bottomInset={composerHeight}
            />
            <Composer session={s} onHeight={setComposerHeight} onCleared={(id) => void show(id)} />
          </>
        )}
      </Show>
        }
      >
        {(number) => (
          <CodeReviewView
            number={number}
            session={session()}
            active={view() === "tabs"}
            colourOf={worktreeColour}
            setupOf={(path) => setups[path]}
            onOpenSettings={() => openSettingsPage("repo")}
            onRemoveWorktree={(path) => setRemoving(rowWorktrees().find((w) => w.path === path) ?? null)}
            chat={(dock) => (
              <ReviewChat
                dock={dock}
                session={sessions[dock.session]}
                view={tabs}
                onOpenSnippet={(code, label) => openInEditor({ kind: "snippet", code, label })}
                onOpenProposal={(sessionId, request) => openInEditor({ kind: "proposal", sessionId, request })}
                onCleared={(id) => void show(id)}
              />
            )}
          />
        )}
      </Show>
      </div>
      </Show>
      <Show when={editorOpen()}>
        {/* A modal rather than a pane. No click-outside close: the file tabs may hold unsaved
            changes, so they're closed one by one (which asks), and the last one closes this. */}
        <div class="modal-backdrop editor-overlay" classList={{ minimized: editorMinimized() }}>
          <div class="modal editor-modal" role="dialog" aria-label="Files">
            <ManualEditor
              requests={editorRequests()}
              onMinimize={() => setEditorMinimized(true)}
              controls={(c) => (editorControls = c)}
              vim={settings()?.settings.editor?.vim ?? false}
              onEmpty={() => {
                setEditorOpen(false);
                setEditorMinimized(false);
              }}
              onError={setError}
            />
          </div>
        </div>
        <Show when={editorMinimized()}>
          <button class="editor-restore" onClick={() => setEditorMinimized(false)} title="Back to your files">
            Files
          </button>
        </Show>
      </Show>
      <Show when={mainView() === "tabs" && terminalOpen(activeWorktree())}>
        <TerminalPanel
          slot={TABS_SLOT}
          worktree={activeWorktree()}
          label={worktree() ? worktreeLabel(worktree()!) : ""}
          colour={worktreeColour(activeWorktree())}
          placement="side"
          size={terminalWidth()}
          onSize={setTerminalWidth}
          maximized={terminalMaximized()}
          onMaximize={() => setTerminalMaximized((now) => !now)}
          takeFocus
          onClose={() => toggleTerminalOf(activeWorktree())}
        />
      </Show>
      <Show when={mainView() === "tabs" && changesOpen() && worktree() && !worktree()!.removed && !shownReview()}>
        <ChangesPanel
          worktree={activeWorktree()}
          session={session()?.id ?? null}
          label={worktreeLabel(worktree()!)}
          colour={worktreeColour(activeWorktree())}
          onClose={() => setChangesOpen(false)}
        />
      </Show>
      <Show when={filesOpen()}>
        <FilesDrawer
          worktree={drawerWorktree()}
          revision={filesRevision[drawerWorktree()] ?? 0}
          reveal={drawerWorktree() === activeWorktree() ? revealed() : null}
          onOpenFile={(rel) => openWorktreeFile(rel, drawerWorktree())}
          label={drawerTab() ? worktreeLabel(drawerTab()!) : ""}
          colour={worktreeColour(drawerWorktree())}
          pin={drawerPinControl()}
          onGit={() => toggleDrawer("git")}
          onClose={() => setFilesOpen(false)}
        />
      </Show>
      <Show when={gitOpen()}>
        <GitDrawer
          worktree={drawerWorktree()}
          onOpenFile={(rel) => openWorktreeFile(rel, drawerWorktree())}
          onGoToWorktree={selectWorktree}
          onOpenDiff={(diff) =>
            openInEditor({
              kind: "diff",
              key: diff.key,
              title: diff.title,
              name: diff.file.path,
              path: diff.file.change === "deleted" ? null : worktreePath(diff.file.path, diff.worktree),
              before: diff.before,
              after: diff.after,
              renamedFrom: diff.file.renamedFrom,
              lines: diff.lines,
            })
          }
          onNewWorktreeFrom={newWorktreeFrom}
          label={drawerTab() ? worktreeLabel(drawerTab()!) : ""}
          colour={worktreeColour(drawerWorktree())}
          pin={drawerPinControl()}
          onFiles={() => toggleDrawer("files")}
          onClose={() => setDrawer(null)}
        />
      </Show>
      </div>
      </div>
    </div>
  );
}

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

const andList = (names: string[]) =>
  names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** The toast after Idle sessions were Suspended automatically (one check's, by reason). */
function autoSuspendNotice(suspended: { session: SessionInfo; reason: AutoSuspendReason }[]): string {
  const why = (reason: AutoSuspendReason) =>
    reason.kind === "memoryLimit"
      ? `to free memory: the Agents were using ${gb(reason.usedBytes)}, over the ${gb(reason.limitBytes)} limit`
      : reason.kind === "lowMemory"
        ? `because the computer is low on memory (${gb(reason.availableBytes)} free)`
        : `after ${reason.minutes} minutes Idle`;
  const byReason = new Map<string, { reason: AutoSuspendReason; names: string[] }>();
  for (const { session, reason } of suspended) {
    const key = JSON.stringify(reason);
    const entry = byReason.get(key) ?? { reason, names: [] };
    entry.names.push(session.name);
    byReason.set(key, entry);
  }
  const parts = [...byReason.values()].map(({ reason, names }) => `${andList(names)} ${why(reason)}`);
  return `Suspended ${parts.join("; and ")}. Sending a message resumes a session.`;
}

