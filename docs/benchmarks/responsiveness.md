# Responsiveness results

The benchmark is `pnpm bench:responsiveness` (`scripts/bench-responsiveness.mjs`; the scenario is
`runResponsiveness` in `src/benchmark.ts`; the plan is `.scratch/performance/spec.md`). It runs the
release app against the fake ACP agent: 10 Worktrees, 4 with an Agent session whose turns stream
long markdown (headings, lists, a code block; about four words every 15 ms) and edit a file in the
Worktree every half second. Each phase settles for 3 s, then is measured for 20 s.

- **Frame times** come from a `requestAnimationFrame` loop, so they include rendering and painting.
  The display's refresh rate sets the floor (10 ms at 100 Hz). A **hitch** is a frame over 50 ms.
- **Slow IPC** is any `invoke` round trip over 16 ms. An `async` command that is slow (such as
  `memory_usage`) doesn't block the UI; a sync one would.

In a dev build (`pnpm dev`) each hitch is logged to the webview console with the view and how many
sessions were Working.

## Baseline

2026-12-09, Arch Linux (Wayland, Hyprland), WebKitGTK 2.54.4, AMD Radeon RX 6600, 100 Hz display.
Release build of the project branch before any fix.

| Phase | Frames | p50 ms | p95 ms | p99 ms | Max ms | Hitches | > 100 ms |
|---|---|---|---|---|---|---|---|
| Tabs view, idle | 2000 | 10 | 10 | 11 | 11 | 0 | 0 |
| Tabs view, 1 session streaming | 1028 | 18 | 31 | 32 | 35 | 0 | 0 |
| Dashboard, idle | 1200 | 17 | 18 | 18 | 23 | 0 | 0 |
| Dashboard, 4 sessions streaming | 985 | 20 | 32 | 34 | 41 | 0 | 0 |
| Columns view, 4 columns streaming | 204 | 79 | 211 | 249 | 292 | 160 | 72 |

The only IPC call over 16 ms was `memory_usage` (every 10 s, up to 382 ms; async, so not a freeze).

- **Columns view:** four streaming columns bring the app down to about 10 frames a second.
- **One streaming Tab:** about 50 frames a second instead of 100.
- **Dashboard, idle:** 60 frames a second instead of 100, so something on it repaints all the time.
- **Dashboard, 4 streaming:** the same as one streaming Tab, since the Tab under it keeps rendering.
- **Not reproduced:** the Dashboard's own freezes. The scenario has no GitHub (no PRs or review
  requests) and its Worktrees are small, so git is fast.
