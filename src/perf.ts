// Responsiveness measurement (.scratch/performance/spec.md): long frames and slow IPC calls. On
// only in a dev build (where each long frame is logged with what was going on) and in the
// responsiveness benchmark (which reads a summary per phase), since watching every frame keeps the
// webview from idling.
import { invoke } from "@tauri-apps/api/core";

/** A frame longer than this is a hitch (three missed frames at 60 Hz). */
const HITCH_MS = 50;
/** An IPC call longer than this missed a frame. */
const SLOW_IPC_MS = 16;
/** A dev build logs IPC calls longer than this (most async ones take a few frames). */
const LOG_IPC_MS = 100;

/** To the webview console and, so it's at hand without the inspector, the terminal of `pnpm dev`. */
function report(line: string, details: Record<string, unknown>) {
  console.warn(`[perf] ${line}`, details);
  void invoke("perf_log", { line: `${new Date().toISOString().slice(11, 23)} ${line} ${JSON.stringify(details)}` }).catch(() => {});
}

let on = false;
let log = false;
let context: () => Record<string, unknown> = () => ({});
let frames: number[] = [];
let ipc = new Map<string, number[]>();

/** Starts watching frames; with `logHitches`, each long one goes to the console with `describe()`. */
export function startPerf(opts: { logHitches: boolean; describe?: () => Record<string, unknown> }) {
  if (on) return;
  on = true;
  log = opts.logHitches;
  if (opts.describe) context = opts.describe;
  let last = performance.now();
  const tick = (now: number) => {
    // A hidden window gets no frames at all, which isn't a hitch.
    if (!document.hidden) {
      const ms = now - last;
      // A dev build only logs: nothing takes its summary, so it mustn't pile up.
      if (!log) frames.push(ms);
      else if (ms > HITCH_MS) report(`${Math.round(ms)} ms frame`, context());
    }
    last = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** Times an IPC call (a no-op until `startPerf`). */
export function timeIpc<T>(command: string, call: Promise<T>): Promise<T> {
  if (!on) return call;
  const start = performance.now();
  const done = () => {
    const ms = performance.now() - start;
    if (log) {
      if (ms > LOG_IPC_MS) report(`${Math.round(ms)} ms ${command}`, context());
      return;
    }
    if (ms <= SLOW_IPC_MS) return;
    const times = ipc.get(command) ?? [];
    times.push(ms);
    ipc.set(command, times);
  };
  call.then(done, done);
  return call;
}

const percentile = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
const round = (ms: number) => Math.round(ms * 10) / 10;

/** What was measured since the last call (or `startPerf`), and starts over. */
export function takePerf() {
  const sorted = [...frames].sort((a, b) => a - b);
  const slowIpc = [...ipc]
    .map(([command, times]) => ({ command, count: times.length, maxMs: round(Math.max(...times)) }))
    .sort((a, b) => b.maxMs - a.maxMs);
  const summary = {
    frames: sorted.length,
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    p99Ms: round(percentile(sorted, 0.99)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
    hitches: sorted.filter((ms) => ms > HITCH_MS).length,
    hitchesOver100Ms: sorted.filter((ms) => ms > 100).length,
    slowIpc,
  };
  frames = [];
  ipc = new Map();
  return summary;
}
