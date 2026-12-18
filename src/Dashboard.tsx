// The Dashboard (ticket 43): the live status wall of the user's own work in the Workspace, and the
// view a Workspace opens on. Fixed sections in this order: the Agent sessions that need the user,
// reviews requested from them, their open PRs by stage, their Reminders (added here or by an Agent
// session; one with a time notifies them then), Worktrees that need attention, Worktrees ready to
// clean up, how many sessions are Working and Idle. The layout follows the window's width: one
// column when narrow, and on a wide one the sessions, reviews and PRs beside the Worktrees. (The
// statistics of the user's work are a page of their own, Statistics.tsx, so opening the Dashboard
// doesn't ask GitHub for them.) Each item leads to where it lives (the Workspace view
// decides how); a PR with failing checks or review feedback can start an Agent session on it, and
// one CodeRabbit still asks changes of shows how many, and opens them to start one on; one that
// conflicts with the branch it goes into opens where, to start one resolving it; one with a Worktree
// can merge its base branch in from origin and push ("Rebase"). A Worktree that needs attention
// can be pulled (fetched and fast-forwarded), one at a time or all at once. The
// GitHub sections say when they were last read, and say so inline when `gh` can't be used, while
// the local ones work as ever.
import { createSignal, For, type JSX, onCleanup, onMount, Show } from "solid-js";
import { ago } from "./Chat";
import { CodeRabbitComments } from "./CodeRabbitComments";
import { MergeConflicts as MergeConflictsDialog } from "./MergeConflicts";
import { core, type AttentionReason, type Check, type Reminder, type CodeRabbitFeedback, type MergeConflicts, type MergeState, type MyPullRequest, type PullRequestStage, type ReviewRequest, type SessionInfo, type WorktreeAttention, type WorktreeMerge } from "./core";
import { attention, cleanUp, reviewRequests } from "./dashboardData";
import {
  ArrowDown,
  Bell,
  Bot,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleX,
  Clock,
  Eraser,
  GitBranch,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestDraft,
  ListTodo,
  Loader,
  MessageSquare,
  Plus,
  MessageSquareCode,
  RefreshCw,
  Sparkles,
  TriangleAlert,
  X,
} from "./icons";
import { myPrs } from "./PrBoard";
import { withCountdown } from "./rateLimit";
import { StateDot } from "./StateDot";
import { worktreeColour, worktreeLabel, type WorktreeTab } from "./Worktrees";

/** The core's `gh` hint for the PR list speaks of creating a PR; the Dashboard's sections say this instead. */
const PR_HINT = "Creating a PR takes the GitHub CLI: install `gh`, run `gh auth login` in a terminal once, then try again.";
const GH_HINT = "This takes the GitHub CLI: install `gh`, run `gh auth login` in a terminal once, then refresh.";

/** The user's open PRs, grouped by stage, most in need of them first. */
const STAGES: { title: string; stage: PullRequestStage; icon: () => JSX.Element }[] = [
  { title: "Changes requested", stage: "changesRequested", icon: () => <MessageSquare /> },
  { title: "Checks failing", stage: "checksFailing", icon: () => <CircleX /> },
  { title: "Approved", stage: "approved", icon: () => <CircleCheck /> },
  { title: "Waiting for review", stage: "waitingForReview", icon: () => <Clock /> },
  { title: "Draft", stage: "draft", icon: () => <GitPullRequestDraft /> },
];

const plural = (n: number, thing: string) => `${n} ${thing}${n === 1 ? "" : "s"}`;

const OPERATION: Record<Extract<AttentionReason, { kind: "operation" }>["operation"], string> = {
  merge: "merge",
  rebase: "rebase",
  cherryPick: "cherry-pick",
  revert: "revert",
  am: "patch apply",
};

/** One reason a Worktree needs attention, as its row says it ("3 uncommitted"). */
function reasonText(r: AttentionReason): string {
  switch (r.kind) {
    case "uncommitted":
      return `${r.files} uncommitted`;
    case "unpushed":
      return `${r.commits} unpushed`;
    case "behind":
      return `${r.commits} behind`;
    case "noUpstream":
      return `no upstream, ${plural(r.commits, "commit")}`;
    case "operation":
      return `${OPERATION[r.operation]} in progress`;
  }
}

/** Where a PR's "Start an Agent session" stands: under way, or what went wrong. */
export type PrStart = { starting: boolean; error: string };

/** Where a PR row's "Rebase" (a merge of its base from origin into its Worktree) stands, and what it
 *  last said; `working` holds the sessions mid-turn there, while it asks first. */
export type PrRebase = { busy: boolean; text: string; tone: "ok" | "warn" | "error"; working?: string[] };

/** Where a Worktree row's "Pull" stands, and what it last said; `working` holds the sessions
 *  mid-turn there, while it asks first. */
type WorktreePull = { busy: boolean; text: string; tone: "ok" | "warn" | "error"; working?: string[] };

/** A Worktree with a branch that tracks a remote one: there's something to pull from. */
const pullable = (w: WorktreeAttention) => w.branch !== null && !w.reasons.some((r) => r.kind === "noUpstream");

/** Why a Worktree can go, as its clean-up row says it. */
function mergeText(m: MergeState | null): string {
  if (m?.kind === "merged") return `merged into ${m.into}`;
  if (m?.kind === "changesInBase") return `its changes are in ${m.into}`;
  if (m?.kind === "pullRequestClosed") return `PR #${m.number} closed without merging`;
  if (m?.kind === "remoteDeleted") return "remote branch deleted";
  return "";
}

export function Dashboard(props: {
  sessions: SessionInfo[];
  worktrees: WorktreeTab[];
  /** Where the Dashboard sits: under the title bar. */
  top: number;
  /** The Workspace's error and notice banners, shown here too. */
  banners?: JSX.Element;
  onSession: (id: number) => void;
  onPr: (pr: MyPullRequest) => void;
  onReviewRequest: (request: ReviewRequest) => void;
  onWorktree: (path: string) => void;
  /** The Worktrees overview. */
  onCleanUp: () => void;
  /** The PR board. */
  onAllPrs: () => void;
  /** Starts an Agent session on the PR with its prompt (else the one its stage asks for) in the composer. */
  onStartSession: (pr: MyPullRequest, prompt?: Promise<string>) => void;
  /** CodeRabbit's open review comments on the PR. */
  codeRabbitComments: (pr: MyPullRequest) => Promise<CodeRabbitFeedback>;
  /** Claude's review comments on the PR that still ask for something. */
  claudeComments: (pr: MyPullRequest) => Promise<CodeRabbitFeedback>;
  /** Where the PR conflicts with the branch it goes into. */
  mergeConflicts: (pr: MyPullRequest) => Promise<MergeConflicts>;
  /** Where each PR's start stands, by number (kept outside the rows, which each refresh makes anew). */
  starts: Record<number, PrStart | undefined>;
}) {
  // "Refreshed 2 min ago" and "asked 3 h ago" move on while the Dashboard is showing.
  const [now, setNow] = createSignal(Date.now());
  const tick = setInterval(() => setNow(Date.now()), 30_000);
  onCleanup(() => clearInterval(tick));
  const since = (at: number | null) => (now(), at === null ? "" : ago(new Date(at).toISOString()));

  const worktreeOn = (branch: string) => props.worktrees.find((w) => !w.removed && w.branch === branch);
  const label = (path: string, branch: string | null) => {
    const w = props.worktrees.find((w) => w.path === path);
    return w ? worktreeLabel(w) : (branch ?? path.split(/[\\/]/).pop() ?? path);
  };
  const needYou = () => props.sessions.filter((s) => s.state === "needsYou");
  const openPrs = () => myPrs.prs().filter((p) => p.state === "open");
  // A suspended session counts as Idle, as in the Worktree switcher: it's only been put to sleep while idle.
  const count = (...states: SessionInfo["state"][]) => props.sessions.filter((s) => states.includes(s.state)).length;

  /** The PR whose CodeRabbit comments are shown. */
  const [codeRabbitOf, setCodeRabbitOf] = createSignal<MyPullRequest | null>(null);
  /** The PR whose Claude review comments are shown. */
  const [claudeOf, setClaudeOf] = createSignal<MyPullRequest | null>(null);
  /** The PR whose merge conflicts are shown. */
  const [conflictsOf, setConflictsOf] = createSignal<MyPullRequest | null>(null);

  /** Each PR row's "Rebase", by number (kept here, as each refresh makes the rows anew). */
  const [rebases, setRebases] = createSignal<Record<number, PrRebase | undefined>>({});
  const setRebase = (n: number, r: PrRebase) => setRebases((all) => ({ ...all, [n]: r }));
  const commits = (n: number) => plural(n, "commit");
  const rebase = async (pr: MyPullRequest, worktree: WorktreeTab, evenIfWorking = false) => {
    if (rebases()[pr.number]?.busy) return;
    setRebase(pr.number, { busy: true, text: "", tone: "ok" });
    try {
      const outcome = await core.mergeFromOrigin(worktree.path, pr.base, evenIfWorking);
      if (outcome.kind === "sessionsWorking")
        setRebase(pr.number, { busy: false, text: `${outcome.sessions.join(", ")} ${outcome.sessions.length === 1 ? "is" : "are"} working there: the merge would change files under ${outcome.sessions.length === 1 ? "it" : "them"}.`, tone: "warn", working: outcome.sessions });
      else if (outcome.kind === "diverged")
        setRebase(pr.number, {
          busy: false,
          text: `${pr.head} and its remote have diverged (${commits(outcome.ahead)} here, ${commits(outcome.behind)} there), so nothing was merged: pull it in a terminal or ask an Agent first.`,
          tone: "warn",
        });
      else {
        const pulled = outcome.pulled ? `Pulled ${commits(outcome.pulled)}; ` : "";
        if (outcome.kind === "upToDate") setRebase(pr.number, { busy: false, text: `${pulled}${pulled ? "a" : "A"}lready up to date with origin/${pr.base}.`, tone: "ok" });
        else if (outcome.kind === "merged") setRebase(pr.number, { busy: false, text: `${pulled}${pulled ? "m" : "M"}erged ${commits(outcome.commits)} from origin/${pr.base} and pushed to ${outcome.to}.`, tone: "ok" });
        else if (outcome.kind === "mergedNotPushed") setRebase(pr.number, { busy: false, text: `${pulled}${pulled ? "m" : "M"}erged ${commits(outcome.commits)} from origin/${pr.base}, but not pushed: ${outcome.reason}`, tone: "warn" });
        else
          setRebase(pr.number, {
            busy: false,
            text: `${pulled}${pulled ? "t" : "T"}he merge stopped on conflicts in ${plural(outcome.files.length, "file")} (${outcome.files.join(", ")}): resolve them in its Worktree, or abort the merge from the Git drawer.`,
            tone: "warn",
          });
      }
    } catch (e) {
      setRebase(pr.number, { busy: false, text: String(e), tone: "error" });
    }
  };

  /** Each Worktree row's "Pull", by path (kept here, as a change in the list makes its rows anew). */
  const [pulls, setPulls] = createSignal<Record<string, WorktreePull | undefined>>({});
  const setPull = (path: string, p: WorktreePull) => setPulls((all) => ({ ...all, [path]: p }));
  const [pullingAll, setPullingAll] = createSignal(false);
  const pull = async (w: WorktreeAttention, evenIfWorking = false) => {
    if (pulls()[w.path]?.busy) return;
    setPull(w.path, { busy: true, text: "", tone: "ok" });
    try {
      const outcome = await core.gitPull(w.path, evenIfWorking);
      if (outcome.kind === "sessionsWorking")
        setPull(w.path, { busy: false, text: `${outcome.sessions.join(", ")} ${outcome.sessions.length === 1 ? "is" : "are"} working there: the pull would change files under ${outcome.sessions.length === 1 ? "it" : "them"}.`, tone: "warn", working: outcome.sessions });
      else if (outcome.kind === "upToDate") setPull(w.path, { busy: false, text: "Already up to date.", tone: "ok" });
      else if (outcome.kind === "fastForwarded") setPull(w.path, { busy: false, text: `Pulled ${commits(outcome.commits)}.`, tone: "ok" });
      else
        setPull(w.path, {
          busy: false,
          text: `${w.branch} and its upstream have diverged (${commits(outcome.ahead)} here, ${commits(outcome.behind)} there), so nothing was pulled: ask an Agent to merge or rebase, or do it in a terminal.`,
          tone: "warn",
        });
    } catch (e) {
      setPull(w.path, { busy: false, text: String(e), tone: "error" });
    }
  };
  // (The core pulls one Worktree at a time; a session mid-turn is never pulled under here, only asked about on its row.)
  const pullAll = async () => {
    setPullingAll(true);
    await Promise.all(attention.list().filter(pullable).map((w) => pull(w)));
    setPullingAll(false);
  };

  // Typing goes here once it's shown, not to the composer hidden under it.
  let root!: HTMLElement;
  onMount(() => root.focus());

  return (
    <section ref={root} class="board dashboard" tabindex={-1} style={{ top: `${props.top}px` }}>
      {props.banners}
      <div class="board-head">
        <span class="pr-board-title">Dashboard</span>
        <span class="hint">Ctrl+D for the view you were in</span>
      </div>
      <div class="dashboard-sections">
        <div class="dashboard-column dashboard-now-column">
          <Section icon={<Bell />} title="Needs you" count={needYou().length} needs empty="No sessions need you">
            <For each={needYou()}>
              {(s) => (
                <Row colour={worktreeColour(s.worktree)} onOpen={() => props.onSession(s.id)} title="Open its Tab">
                  <StateDot state={s.state} />
                  <span class="dashboard-row-title">{s.name}</span>
                  <span class="dashboard-row-wt">{label(s.worktree, null)}</span>
                </Row>
              )}
            </For>
          </Section>

          <Section
            icon={<MessageSquareCode />}
            title="Reviews requested"
            count={reviewRequests.list().length}
            empty="No reviews requested"
            github={{ refreshed: since(reviewRequests.refreshedAt()), loading: reviewRequests.loading(), error: reviewRequests.error(), onRefresh: reviewRequests.refresh }}
          >
            <For each={reviewRequests.list()}>
              {(r) => (
                <Row colour={worktreeOn(r.head) ? worktreeColour(worktreeOn(r.head)!.path) : undefined} onOpen={() => props.onReviewRequest(r)} title={`#${r.number} ${r.title}`}>
                  <GitPullRequestArrow />
                  <span class="dashboard-row-title">{r.title}</span>
                  <span class="pr-number">#{r.number}</span>
                  <span class="dashboard-row-meta">
                    {r.author}
                    <Show when={r.requestedAt}>
                      {(at) => (
                        <>
                          {" · asked "}
                          {(now(), ago(at()))}
                        </>
                      )}
                    </Show>
                  </span>
                  <Show when={r.reRequested}>
                    <span class="dashboard-tag">re-requested</span>
                  </Show>
                  <ChecksSummary checks={r.checks} />
                </Row>
              )}
            </For>
          </Section>

          <Section
            icon={<GitPullRequestArrow />}
            title="Your PRs"
            count={openPrs().length}
            empty="No open PRs"
            github={{ refreshed: since(myPrs.refreshedAt()), loading: myPrs.loading(), error: myPrs.error().replace(PR_HINT, GH_HINT), onRefresh: myPrs.refresh }}
            action={
              <button class="link" onClick={() => props.onAllPrs()} title="Every PR of yours, merged and closed ones too, on the PR board">
                All PRs →
              </button>
            }
          >
            <For each={STAGES}>
              {(group) => {
                const here = () => openPrs().filter((p) => p.stage === group.stage);
                return (
                  <Show when={here().length}>
                    <div class={`dashboard-group pr-stage-${group.stage}`}>
                      {group.icon()}
                      {group.title}
                      <span class="badge">{here().length}</span>
                    </div>
                    <For each={here()}>{(pr) => <PrRow pr={pr} worktree={worktreeOn(pr.head)} start={props.starts[pr.number]} rebase={rebases()[pr.number]} onRebase={(evenIfWorking) => { const w = worktreeOn(pr.head); if (w) void rebase(pr, w, evenIfWorking); }} onOpen={() => props.onPr(pr)} onStartSession={() => props.onStartSession(pr)} onCodeRabbit={() => setCodeRabbitOf(pr)} onClaude={() => setClaudeOf(pr)} onConflicts={() => setConflictsOf(pr)} />}</For>
                  </Show>
                );
              }}
            </For>
          </Section>

        </div>
        <div class="dashboard-column dashboard-local-column">
          <Reminders label={(path) => label(path, null)} since={(at) => since(at)} now={now} onWorktree={props.onWorktree} />

          <Section
            icon={<GitBranch />}
            title="Worktrees that need attention"
            count={attention.list().length}
            empty="No Worktrees need attention"
            error={attention.error()}
            action={
              <Show when={attention.list().some(pullable)}>
                <button class="link" onClick={() => void pullAll()} disabled={pullingAll()} title="Fetches each Worktree below and fast-forwards its branch to its upstream (never merges or rebases)">
                  <Show when={pullingAll()} fallback={<ArrowDown />}>
                    <Loader class="spin" />
                  </Show>
                  Pull all
                </button>
              </Show>
            }
          >
            <For each={attention.list()}>
              {(w: WorktreeAttention) => (
                <Row
                  colour={worktreeColour(w.path)}
                  onOpen={() => props.onWorktree(w.path)}
                  title={`${w.path}: switch to it, with its changes`}
                  end={
                    <Show when={pullable(w)}>
                      <button
                        onClick={() => void pull(w, !!pulls()[w.path]?.working)}
                        disabled={!!pulls()[w.path]?.busy}
                        title={`Fetches and fast-forwards ${w.branch} to its upstream (never merges or rebases)`}
                      >
                        <Show when={pulls()[w.path]?.busy} fallback={<ArrowDown />}>
                          <Loader class="spin" />
                        </Show>
                        {pulls()[w.path]?.working ? "Pull anyway" : "Pull"}
                      </button>
                    </Show>
                  }
                  below={
                    <Show when={pullable(w) && pulls()[w.path]?.text}>
                      <div class="dashboard-row-actions" onClick={(e) => e.stopPropagation()}>
                        <p class="small" classList={{ error: pulls()[w.path]!.tone === "error", muted: pulls()[w.path]!.tone === "ok", warning: pulls()[w.path]!.tone === "warn" }}>
                          {pulls()[w.path]!.text}
                        </p>
                      </div>
                    </Show>
                  }
                >
                  <GitBranch />
                  <span class="dashboard-row-title mono">{label(w.path, w.branch)}</span>
                  <span class="dashboard-row-meta">{w.reasons.map(reasonText).join(" · ")}</span>
                </Row>
              )}
            </For>
          </Section>

          <Section icon={<Eraser />} title="Ready to clean up" count={cleanUp.list().length} empty="Nothing to clean up" error={cleanUp.error()} onHead={() => props.onCleanUp()}>
            <For each={cleanUp.list()}>
              {(w: WorktreeMerge) => (
                <Row colour={worktreeColour(w.path)} onOpen={() => props.onCleanUp()} title="Open the Worktrees overview">
                  <GitBranch />
                  <span class="dashboard-row-title mono">{label(w.path, w.branch)}</span>
                  <span class="dashboard-row-meta">{mergeText(w.merge)}</span>
                </Row>
              )}
            </For>
          </Section>

          <Section icon={<Sparkles />} title="Sessions">
            <p class="dashboard-line">
              <span class="dashboard-count">
                <StateDot state="working" still />
                {count("working")} Working
              </span>
              <span class="dashboard-count">
                <StateDot state="idle" />
                {count("idle", "suspended")} Idle
              </span>
            </p>
          </Section>
        </div>
      </div>
      <Show when={codeRabbitOf()}>
        {(pr) => (
          <CodeRabbitComments reviewer="CodeRabbit" pr={pr()} load={() => props.codeRabbitComments(pr())} onStart={(prompt) => props.onStartSession(pr(), prompt)} onClose={() => setCodeRabbitOf(null)} />
        )}
      </Show>
      <Show when={claudeOf()}>
        {(pr) => (
          <CodeRabbitComments reviewer="Claude" pr={pr()} load={() => props.claudeComments(pr())} onStart={(prompt) => props.onStartSession(pr(), prompt)} onClose={() => setClaudeOf(null)} />
        )}
      </Show>
      <Show when={conflictsOf()}>
        {(pr) => <MergeConflictsDialog pr={pr()} load={() => props.mergeConflicts(pr())} onStart={(prompt) => props.onStartSession(pr(), prompt)} onClose={() => setConflictsOf(null)} />}
      </Show>
    </section>
  );
}

/** When a reminder is due, as chosen: none, a few common times from now, or one picked. */
type DueChoice = "" | "15m" | "1h" | "3h" | "tomorrow" | "custom";
const DUE_PRESETS: { value: DueChoice; label: string }[] = [
  { value: "15m", label: "In 15 min" },
  { value: "1h", label: "In 1 hour" },
  { value: "3h", label: "In 3 hours" },
  { value: "tomorrow", label: "Tomorrow 9:00" },
];

/** The time a choice means now (ms since the epoch); null for none, or a picked time that isn't one. */
function dueOf(choice: DueChoice, picked: string): number | null {
  const now = Date.now();
  switch (choice) {
    case "":
      return null;
    case "15m":
      return now + 15 * 60_000;
    case "1h":
      return now + 60 * 60_000;
    case "3h":
      return now + 3 * 60 * 60_000;
    case "tomorrow": {
      const d = new Date(now);
      d.setDate(d.getDate() + 1);
      d.setHours(9, 0, 0, 0);
      return d.getTime();
    }
    case "custom": {
      const at = new Date(picked).getTime();
      return Number.isNaN(at) ? null : at;
    }
  }
}

/** `ms` as a `datetime-local` input's value (local time, to the minute). */
function localInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** When a reminder is due, as its row says it: "in 40 min", "overdue 5 min", "Fri 09:00". */
function dueText(due: number, now: number): string {
  const minutes = Math.round((due - now) / 60_000);
  const span = (m: number) => (m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`);
  if (minutes < 0) return `overdue ${span(-minutes)}`;
  if (minutes < 12 * 60) return `in ${span(minutes)}`;
  const far = minutes > 6 * 24 * 60;
  return new Date(due).toLocaleString([], far ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** Chooses when a reminder is due: `none` names the first option (no time, or keep it as it is). */
function DueSelect(props: { choice: DueChoice; picked: string; none: string; onChoice: (c: DueChoice) => void; onPicked: (p: string) => void }) {
  return (
    <>
      <select
        value={props.choice}
        onChange={(e) => {
          const choice = e.currentTarget.value as DueChoice;
          if (choice === "custom" && !props.picked) props.onPicked(localInput(Date.now() + 60 * 60_000));
          props.onChoice(choice);
        }}
        title="When to notify you"
        aria-label="When to notify you"
      >
        <option value="">{props.none}</option>
        <For each={DUE_PRESETS}>{(p) => <option value={p.value}>{p.label}</option>}</For>
        <option value="custom">Pick a time…</option>
      </select>
      <Show when={props.choice === "custom"}>
        <input type="datetime-local" value={props.picked} onInput={(e) => props.onPicked(e.currentTarget.value)} aria-label="The time to notify you" />
      </Show>
    </>
  );
}

/** Changing a reminder's time in its row: a common time applies at once, a picked one with Set. */
function DueEditor(props: { reminder: Reminder; onSet: (due: number | null) => void; onCancel: () => void }) {
  const [choice, setChoice] = createSignal<DueChoice>(props.reminder.due ? "custom" : "");
  const [picked, setPicked] = createSignal(props.reminder.due ? localInput(props.reminder.due) : "");
  const choose = (c: DueChoice) => {
    setChoice(c);
    if (c !== "custom") props.onSet(dueOf(c, ""));
  };
  return (
    <span class="reminder-due-edit" onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), props.onCancel())}>
      <DueSelect choice={choice()} picked={picked()} none="No time" onChoice={choose} onPicked={setPicked} />
      <Show when={choice() === "custom"}>
        <button onClick={() => props.onSet(dueOf("custom", picked()))} disabled={dueOf("custom", picked()) === null}>
          Set
        </button>
      </Show>
      <button class="ghost icon" onClick={() => props.onCancel()} title="Keep the time as it is" aria-label="Cancel">
        <X />
      </button>
    </span>
  );
}

/** The Workspace's Reminders: added here or by an Agent session (through the editor's MCP server),
 *  ticked off, removed, and the ticked-off ones cleared. One with a time notifies the user then (the
 *  core says when); one an Agent added names its Worktree, which leads there. */
function Reminders(props: { label: (path: string) => string; since: (at: number) => string; now: () => number; onWorktree: (path: string) => void }) {
  const [list, setList] = createSignal<Reminder[]>([]);
  const [error, setError] = createSignal("");
  const [text, setText] = createSignal("");
  const [choice, setChoice] = createSignal<DueChoice>("");
  const [picked, setPicked] = createSignal("");
  /** The reminder whose time is being changed. */
  const [editing, setEditing] = createSignal<number | null>(null);
  const open = () => list().filter((r) => !r.done);
  const done = () => list().filter((r) => r.done);
  const unlisten = core.onEvent((e) => e.kind === "remindersChanged" && setList(e.reminders));
  onCleanup(() => void unlisten.then((stop) => stop()));
  void core.reminders().then(setList, (e) => setError(String(e)));
  // The list itself comes back as an event.
  const run = (change: Promise<unknown>) => change.then(() => setError(""), (e) => setError(String(e)));
  const add = (e: SubmitEvent) => {
    e.preventDefault();
    if (!text().trim()) return;
    const due = dueOf(choice(), picked());
    if (choice() === "custom" && due === null) return void setError("Pick a time to be reminded at, or choose No time.");
    void run(
      core.addReminder(text(), due).then(() => {
        setText("");
        setChoice("");
      }),
    );
  };
  const setDue = (r: Reminder, due: number | null) => {
    setEditing(null);
    void run(core.setReminderDue(r.id, due));
  };
  const item = (r: Reminder) => (
    <div class="dashboard-row reminder-row" classList={{ done: r.done }} style={{ "--c": r.worktree ? worktreeColour(r.worktree) : "var(--line-strong)" }}>
      <button class="ghost icon reminder-tick" onClick={() => void run(core.setReminderDone(r.id, !r.done))} title={r.done ? "Not done after all" : "Done"} aria-label={r.done ? "Mark as not done" : "Mark as done"}>
        <Show when={r.done} fallback={<Circle />}>
          <CircleCheck />
        </Show>
      </button>
      <span class="reminder-text">{r.text}</span>
      <Show
        when={editing() === r.id}
        fallback={
          <span class="dashboard-row-meta">
            <Show when={r.due && !r.done}>
              <button class="link reminder-due" classList={{ overdue: r.due! <= props.now() }} onClick={() => setEditing(r.id)} title={`Notifies you ${new Date(r.due!).toLocaleString()}: change the time`}>
                <Clock />
                {dueText(r.due!, props.now())}
              </button>
              {" · "}
            </Show>
            <Show when={r.worktree}>
              {(w) => (
                <>
                  <button class="link" onClick={() => props.onWorktree(w())} title={`Added by an Agent session in ${w()}: switch to it`}>
                    <Bot />
                    {props.label(w())}
                  </button>
                  {" · "}
                </>
              )}
            </Show>
            {props.since(r.created)}
          </span>
        }
      >
        <DueEditor reminder={r} onSet={(due) => setDue(r, due)} onCancel={() => setEditing(null)} />
      </Show>
      <Show when={!r.done && !r.due && editing() !== r.id}>
        <button class="ghost icon reminder-hover" onClick={() => setEditing(r.id)} title="Notify me at a time" aria-label="Give the reminder a time">
          <Clock />
        </button>
      </Show>
      <button class="ghost icon reminder-hover" onClick={() => void run(core.removeReminder(r.id))} title="Remove" aria-label="Remove the reminder">
        <X />
      </button>
    </div>
  );
  return (
    <Section
      icon={<ListTodo />}
      title="Reminders"
      count={open().length}
      always
      error={error()}
      action={
        <Show when={done().length}>
          <button class="link" onClick={() => void run(core.clearDoneReminders())} title="Remove the reminders ticked off">
            Clear done ({done().length})
          </button>
        </Show>
      }
    >
      <form class="reminder-add" onSubmit={add}>
        <input value={text()} onInput={(e) => setText(e.currentTarget.value)} placeholder="Remind me to…" aria-label="New reminder" />
        <DueSelect choice={choice()} picked={picked()} none="No time" onChoice={setChoice} onPicked={setPicked} />
        <button type="submit" disabled={!text().trim()} title="Add it to the list (Enter)">
          <Plus />
          Add
        </button>
      </form>
      <Show when={list().length} fallback={<p class="dashboard-line muted">No reminders. Agent sessions can add some too: ask Claude to remind you of something.</p>}>
        <For each={open()}>{item}</For>
        <For each={done()}>{item}</For>
      </Show>
    </Section>
  );
}

/** A section: its head (and, for a GitHub one, when it was read and a refresh button), then its
 *  items, or a single line when it has none. */
function Section(props: {
  icon: JSX.Element;
  title: string;
  /** Leave it out for a section that's always one line. */
  count?: number;
  needs?: boolean;
  empty?: string;
  error?: string;
  github?: { refreshed: string; loading: boolean; error: string; onRefresh: () => void };
  /** The head opens somewhere too. */
  onHead?: () => void;
  /** Its items show even when there are none (they include a way to add one). */
  always?: boolean;
  action?: JSX.Element;
  children: JSX.Element;
}) {
  const error = () => (props.github?.error ? withCountdown(props.github.error) : props.error) || "";
  const asking = () => !!props.github?.loading && !props.github.refreshed;
  return (
    <div class="dashboard-section">
      <div class="dashboard-section-head">
        {props.icon}
        <Show when={props.onHead} fallback={<span>{props.title}</span>}>
          <button class="link dashboard-head-link" onClick={() => props.onHead!()}>
            {props.title}
            <ChevronRight />
          </button>
        </Show>
        <Show when={props.count !== undefined}>
          <span class="badge" classList={{ needs: props.needs && props.count! > 0 }}>
            {props.count}
          </span>
        </Show>
        <span class="grow" />
        {props.action}
        <Show when={props.github}>
          {(gh) => (
            <>
              <Show when={gh().refreshed}>
                <span class="dashboard-refreshed">refreshed {gh().refreshed}</span>
              </Show>
              <button class="ghost icon" onClick={() => gh().onRefresh()} disabled={gh().loading} title="Ask GitHub again" aria-label={`Refresh ${props.title}`}>
                <RefreshCw classList={{ spin: gh().loading }} />
              </button>
            </>
          )}
        </Show>
      </div>
      <Show when={error()}>
        <p class="error small dashboard-error">{error()}</p>
      </Show>
      <Show
        when={props.always || props.count === undefined || props.count > 0}
        fallback={
          <Show when={!error()}>
            <p class="dashboard-line muted">
              <Show when={asking()} fallback={props.empty}>
                <Loader class="spin" />
                Asking GitHub…
              </Show>
            </p>
          </Show>
        }
      >
        {props.children}
      </Show>
    </div>
  );
}

/** One item: the whole row opens where it lives (its title is the button for the keyboard). `end`
 *  sits at its right, beside that button rather than in it. */
function Row(props: { colour?: string; title: string; onOpen: () => void; children: JSX.Element; end?: JSX.Element; below?: JSX.Element }) {
  return (
    <div class="dashboard-row" style={{ "--c": props.colour ?? "var(--line-strong)" }} onClick={() => props.onOpen()}>
      <div class="dashboard-row-line">
        <button
          class="dashboard-row-open"
          onClick={(e) => {
            e.stopPropagation();
            props.onOpen();
          }}
          title={props.title}
        >
          {props.children}
        </button>
        <Show when={props.end}>
          <div class="dashboard-row-end" onClick={(e) => e.stopPropagation()}>
            {props.end}
          </div>
        </Show>
      </div>
      {props.below}
    </div>
  );
}

/** One of the user's PRs; one with failing checks or changes requested can start an Agent session on
 *  it, one CodeRabbit still asks changes of opens its comments, and one that conflicts opens where. */
function PrRow(props: { pr: MyPullRequest; worktree?: WorktreeTab; start?: PrStart; rebase?: PrRebase; onRebase: (evenIfWorking: boolean) => void; onOpen: () => void; onStartSession: () => void; onCodeRabbit: () => void; onClaude: () => void; onConflicts: () => void }) {
  const p = () => props.pr;
  const starting = () => !!props.start?.starting;
  const failed = () => props.start?.error ?? "";
  const canStart = () => p().stage === "checksFailing" || p().stage === "changesRequested";
  const rebasing = () => !!props.rebase?.busy;
  return (
    <Row
      colour={props.worktree ? worktreeColour(props.worktree.path) : undefined}
      onOpen={props.onOpen}
      title={`#${p().number} ${p().title}`}
      below={
        <Show when={props.worktree || canStart() || p().codeRabbitComments || p().claudeComments || p().conflicts || failed()}>
          <div class="dashboard-row-actions" onClick={(e) => e.stopPropagation()}>
            <Show when={p().codeRabbitComments}>
              <button onClick={() => props.onCodeRabbit()} disabled={starting()} title="What CodeRabbit still asks to change, to start an Agent session on">
                <Bot />
                CodeRabbit comments ({p().codeRabbitComments})
              </button>
            </Show>
            <Show when={p().claudeComments}>
              <button onClick={() => props.onClaude()} disabled={starting()} title="Claude's open review comments, to start an Agent session on">
                <Bot />
                Claude comments ({p().claudeComments})
              </button>
            </Show>
            <Show when={p().conflicts}>
              <button onClick={() => props.onConflicts()} disabled={starting()} title="Which files conflict with the branch it goes into, to start an Agent session resolving them">
                <GitMerge />
                Merge conflicts
              </button>
            </Show>
            <Show when={canStart()}>
              <button
                onClick={() => props.onStartSession()}
                disabled={starting()}
                title={
                  p().stage === "checksFailing"
                    ? "A session on its branch, its composer filled with the failed checks and their logs (not sent)"
                    : "A session on its branch, its composer filled with the changes asked for (not sent)"
                }
              >
                <Show when={starting()} fallback={<Sparkles />}>
                  <Loader class="spin" />
                </Show>
                Start an Agent session
              </button>
            </Show>
            <Show when={props.worktree}>
              {(w) => (
                <button
                  onClick={() => props.onRebase(!!props.rebase?.working)}
                  disabled={rebasing()}
                  title={`Pulls ${p().head}, fetches ${p().base} and merges origin/${p().base} into ${p().head} in its Worktree, ${worktreeLabel(w())} (git merge), then pushes it`}
                >
                  <Show when={rebasing()} fallback={<GitMerge />}>
                    <Loader class="spin" />
                  </Show>
                  {props.rebase?.working ? "Rebase anyway" : "Rebase"}
                </button>
              )}
            </Show>
            <Show when={failed()}>
              <p class="error small">{failed()}</p>
            </Show>
            <Show when={props.rebase?.text}>
              <p class="small" classList={{ error: props.rebase!.tone === "error", muted: props.rebase!.tone === "ok", warning: props.rebase!.tone === "warn" }}>
                {props.rebase!.text}
              </p>
            </Show>
          </div>
        </Show>
      }
    >
      <Show when={p().draft} fallback={<GitPullRequestArrow />}>
        <GitPullRequestDraft />
      </Show>
      <span class="dashboard-row-title">{p().title}</span>
      <span class="pr-number">#{p().number}</span>
      <span class="dashboard-row-wt">{p().head}</span>
      <Show when={p().codeRabbitComments}>
        <span class="dashboard-tag" title={`CodeRabbit asks for changes in ${p().codeRabbitComments === 1 ? "1 comment" : `${p().codeRabbitComments} comments`} not resolved`}>
          CodeRabbit: changes requested
        </span>
      </Show>
      <Show when={p().claudeComments}>
        <span class="dashboard-tag" title={`Claude's review has ${p().claudeComments === 1 ? "1 comment" : `${p().claudeComments} comments`} still open`}>
          Claude: open comments
        </span>
      </Show>
      <Show when={p().conflicts}>
        <span class="pr-card-line bad">
          <TriangleAlert />
          Conflicts
        </span>
      </Show>
      <ChecksSummary checks={p().checks} />
    </Row>
  );
}

/** How a PR's checks stand, as the PR board's cards say it. */
function ChecksSummary(props: { checks: Check[] }) {
  const n = (outcome: Check["outcome"]) => props.checks.filter((c) => c.outcome === outcome).length;
  return (
    <Show when={props.checks.length}>
      <span class="pr-card-line dashboard-checks" title={props.checks.map((c) => `${c.name}: ${c.outcome}`).join("\n")}>
        <Show when={n("failure")}>
          <span class="bad">
            <CircleX />
            {n("failure")} failing
          </span>
        </Show>
        <Show when={n("pending")}>
          <span class="wait">
            <Clock />
            {n("pending")} running
          </span>
        </Show>
        <Show when={n("success")}>
          <span class="ok">
            <CircleCheck />
            {n("success")} passed
          </span>
        </Show>
      </span>
    </Show>
  );
}
