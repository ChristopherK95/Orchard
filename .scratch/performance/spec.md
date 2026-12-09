# Performance: a responsive Dashboard and agent interaction

Decided in a grilling session, 2026-12-09. Project branch: `performance-minimalism-remake`.

## The problem

The interface freezes now and then, most of all on the Dashboard, and it gets worse with more
Agent sessions. It's seen on Arch Linux (WebKitGTK 2.54, Wayland, AMD); Windows is untested.

A read of the code (nothing measured yet) points at a few causes, not at the number of features:

1. **What can't be seen still renders.** The Dashboard and Board are overlays: the Tabs or Columns
   view under them stays mounted, its sessions keep streaming and re-rendering, and the core counts
   them as on screen (`App.tsx` `mainView()`; `tabs.hide()` only on a switch to Columns). In the
   Columns view, columns scrolled out of view stream too.
2. **Streaming re-parses the whole message.** The core flushes a batch every 16 ms; each one
   re-runs markdown-it over the agent message's full text and replaces its DOM (`Transcript.tsx`
   `innerHTML={renderMarkdown(item.text)}`). The work grows with the square of the message length;
   the code block being streamed is re-highlighted each batch.
3. **The Dashboard rescans git about every 0.5 s while an agent works.** `watchAttention` runs
   `git status` in every Worktree on each `gitStatusChanged`, coalesced by only 300 ms, and its
   lists are set as fresh arrays, so every row is rebuilt each time.
4. **Paint-heavy CSS.** The working composer animates a blurred multi-layer `box-shadow` forever,
   repainting each frame (once per composer in the Columns view).
5. **Typing.** The composer's markdown preview re-parses on every keystroke, and an `@mention`
   calls `findFiles` on every key.
6. **Board.** Each expanded card runs its own live transcript and composer.
7. **Possibly:** sync Tauri commands run on the main thread; one waiting on a lock held elsewhere
   would freeze the UI. Unverified.

## Approach

- Performance first; no features are cut. Visual minimalism (Dashboard layout, agent
  interaction) is a separate grilling session once this is done, with the numbers in hand.
- Incremental: one sub-PR per fix, each a branch off the project branch and merged into it, each
  measured against the baseline. Main is merged into the project branch regularly (not rebased);
  the project branch goes to main as one PR, with the before/after numbers.
- Targets (frame times, IPC times) are set from the baseline in sub-PR 1.
- Code stays platform-neutral; one Windows smoke test before the merge to main.

## Sub-PRs, in order

1. **Baseline.** A dev-only hitch logger (any frame over 50 ms, with the current view and how many
   sessions are streaming), the duration of every IPC call over 16 ms, and a repeatable scenario
   on the fake ACP agent: several sessions streaming long markdown with code blocks while the
   Dashboard is open. Builds on the existing bench mode (`src/benchmark.ts`, `ORCHARD_BENCH`).
   Results go in `docs/benchmarks/responsiveness.md`.
2. **Out of sight, not rendered.** The Tab or columns under the Dashboard or Board are hidden and
   the core told so; columns outside the viewport (IntersectionObserver) likewise. They count as
   off screen, so they raise Notifications and unread marks.
3. **Streaming markdown by block.** A message is split into finished blocks, rendered once and
   kept, and the last, growing block, the only one re-parsed per batch. Looks the same as today;
   selection in finished blocks survives.
4. **Dashboard.** Rescan only the Worktree whose files changed (the core knows the path),
   coalesce for 2 s, and `reconcile` its lists so unchanged rows stay.
5. **Composer.** A static accent border while working instead of the pulsing `box-shadow` (the
   StateDot already shows it's working); the markdown preview debounced ~150 ms, `findFiles`
   ~100 ms.
6. **Board.** One expanded card at a time.
7. **Main-thread commands.** Only if the baseline's IPC timings show it: move the commands that
   block to `async`.
