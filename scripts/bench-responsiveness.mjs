// Responsiveness benchmark (.scratch/performance/spec.md). Builds the release app, runs it against
// the fake ACP agent in benchmark mode (the app drives its own scenario: runResponsiveness in
// src/benchmark.ts) and prints how smooth each phase was: frame times, hitches (frames over
// 50 ms) and IPC calls over 16 ms. The fake agent streams long markdown into each session, and
// edits a file in its Worktree every half second, for longer than a phase lasts.
//
//   pnpm bench:responsiveness                 # build, run, report
//   pnpm bench:responsiveness --skip-build    # reuse the last build
//   pnpm bench:responsiveness --json out.json # also write the phases as JSON
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;
const exe = (name) => join(root, "target", "release", process.platform === "win32" ? `${name}.exe` : name);
const run = (cmd, cmdArgs, opts = {}) => execFileSync(cmd, cmdArgs, { stdio: "inherit", shell: process.platform === "win32", ...opts });

if (!skipBuild) {
  run("pnpm", ["tauri", "build", "--no-bundle"], { cwd: root });
  run("cargo", ["build", "--release", "-p", "editor-core", "--bin", "fake-acp-agent"], { cwd: root });
}
const app = exe("orchard");
const fake = exe("fake-acp-agent");
for (const file of [app, fake]) if (!existsSync(file)) throw new Error(`missing ${file} (run without --skip-build)`);

// Turns: one streaming session, then four at once twice (the Dashboard, then the Columns view).
const TURNS = 9;
const CHUNKS = 2000;
const CHUNK_DELAY_MS = 15;
const WRITE_EVERY_MS = 500;
const reply = [
  "## What changed\n\n",
  "The Agent explains a change in a sentence or two, the way real replies read, with `inline code`, **bold** words and a [link](https://example.com). ",
  "It goes on about why the change is safe and what it leaves for later.\n\n",
  "- The first point, with a `path/to/file.rs` in it\n- A second point that runs a little longer than the first one does\n- A third\n\n",
  "```rust\nfn handle(event: &Event) -> Result<(), Error> {\n    let state = self.state.lock();\n    match event.kind {\n        Kind::Changed => state.refresh()?,\n        _ => {}\n    }\n    Ok(())\n}\n```\n\n",
  "1. Run the tests\n2. Check the Dashboard\n\n",
].join("");
// About four words a chunk, like the real adapter's token batches.
const words = reply.split(/(?<=\s)/);
const chunks = Array.from({ length: CHUNKS }, (_, i) => words.slice((i * 4) % words.length, ((i * 4) % words.length) + 4).join("") || " ");
const writes = Array.from({ length: Math.ceil((CHUNKS * CHUNK_DELAY_MS) / WRITE_EVERY_MS) }, (_, i) => ({
  path: "bench-notes.md",
  text: `edit ${i}\n`,
  afterMs: (i + 1) * WRITE_EVERY_MS,
}));
const turn = { background: true, chunks, delayMs: CHUNK_DELAY_MS, write: writes };

const work = mkdtempSync(join(tmpdir(), "orchard-bench-"));
const repo = join(work, "repo");
const markers = join(work, "markers.txt");
mkdirSync(repo);
const git = (...gitArgs) => execFileSync("git", ["-C", repo, ...gitArgs], { stdio: "ignore" });
git("init", "--quiet");
git("-c", "user.name=Bench", "-c", "user.email=bench@example.com", "commit", "--quiet", "--allow-empty", "-m", "init");
const script = join(work, "script.json");
writeFileSync(script, JSON.stringify({ turns: Array.from({ length: TURNS }, () => turn) }));

const phases = [];
let child;
try {
  child = spawn(app, [], {
    stdio: "ignore",
    env: {
      ...process.env,
      ORCHARD_BENCH: markers,
      ORCHARD_BENCH_SCENARIO: "responsiveness",
      ORCHARD_WORKSPACE: repo,
      ORCHARD_ACP_ADAPTER: fake,
      FAKE_ACP_SCRIPT: script,
    },
  });
  let exited = false;
  child.on("exit", () => (exited = true));
  const deadline = Date.now() + 5 * 60_000;
  let seen = 0;
  for (;;) {
    if (exited) throw new Error("the app exited before the scenario finished");
    if (Date.now() > deadline) throw new Error("the scenario took over 5 minutes");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const lines = existsSync(markers) ? readFileSync(markers, "utf8").split("\n").filter(Boolean) : [];
    for (const line of lines.slice(seen)) {
      if (line === "done") break;
      const phase = JSON.parse(line);
      phases.push(phase);
      console.log(`${phase.phase}: p95 ${phase.p95Ms} ms, max ${phase.maxMs} ms, ${phase.hitches} hitches`);
    }
    seen = lines.length;
    if (lines.includes("done")) break;
  }
} finally {
  child?.kill();
  await new Promise((resolve) => setTimeout(resolve, 1000)); // (let it let go of the folder)
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}

console.log("");
console.table(
  phases.map((p) => ({
    phase: p.phase,
    frames: p.frames,
    "p50 ms": p.p50Ms,
    "p95 ms": p.p95Ms,
    "p99 ms": p.p99Ms,
    "max ms": p.maxMs,
    "hitches (>50 ms)": p.hitches,
    ">100 ms": p.hitchesOver100Ms,
  })),
);
for (const p of phases) {
  if (!p.slowIpc.length) continue;
  console.log(`\nIPC calls over 16 ms in ${p.phase}:`);
  console.table(p.slowIpc.map((c) => ({ command: c.command, count: c.count, "max ms": c.maxMs })));
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(phases, null, 2));
