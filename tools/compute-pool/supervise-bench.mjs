// What a job that runs where it was typed costs on top of the command itself: the supervisor's phases (Job Object or
// systemd scope start, root running, root exit, tree empty, settled) against the same command spawned bare, and what a
// task command's script adds (compute check/test/build/do). Same numbers on Windows and Linux, medians of real runs.
//   node tools/compute-pool/supervise-bench.mjs [--runs 15] [--json]
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { windowsBash } from "./remote.mjs";
import { supervise } from "./supervise.mjs";
import { batchShell, buildTaskPlan } from "./tasks.mjs";

const { values } = parseArgs({ options: { runs: { type: "string", default: "15" }, json: { type: "boolean" } } });
const runs = Math.max(3, Number(values.runs) || 15);
const bash = process.platform === "win32" ? windowsBash() : "bash";
if (!bash) throw new Error("Git Bash not found");
const median = (xs) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? Math.round(s[s.length >> 1] * 10) / 10 : null;
};
const bare = (cmd) => {
  const t = performance.now();
  spawnSync(bash, ["-c", cmd], { stdio: "ignore", windowsHide: true });
  return performance.now() - t;
};

async function phases(cmd) {
  const rows = [];
  for (let i = 0; i < runs + 3; i++) {
    const t = performance.now();
    const r = await supervise({ cmd });
    if (i >= 3) rows.push({ ...r.phases, total: performance.now() - t, bare: bare(cmd), survivors: r.survivors, platform: r.platform });
  }
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((k) => !["survivors", "platform"].includes(k));
  const out = Object.fromEntries(keys.map((k) => [k, median(rows.map((r) => r[k]))]));
  return { ...out, overhead: Math.round((out.total - out.bare) * 10) / 10, platform: rows[0].platform, ghosts: rows.reduce((a, r) => a + (r.survivors ?? 0), 0) };
}

function taskShells() {
  const plan = (n) => buildTaskPlan(process.cwd(), { steps: Array.from({ length: n }, () => "true") })[0].steps;
  const time = (script) => median(Array.from({ length: runs }, () => bare(script)));
  const plain = time("true");
  const one = time(batchShell(plan(1)));
  const six = time(batchShell(plan(6)));
  return { plain, oneStep: one, sixSteps: six, oneStepAdds: Math.round((one - plain) * 10) / 10, sixStepsAdd: Math.round((six - plain) * 10) / 10 };
}

const result = { platform: process.platform, runs, job: await phases("true"), task: taskShells() };
if (values.json) console.log(JSON.stringify(result));
else {
  const j = result.job;
  console.log(`local job on ${process.platform} (${j.platform}), median of ${runs} runs of \`true\`, ms from the call:`);
  for (const k of ["spawn", "started", "rootExit", "empty", "settled"]) if (j[k] != null) console.log(`  ${k.padEnd(9)} ${String(j[k]).padStart(7)}`);
  console.log(`  supervised ${j.total} vs bare ${j.bare}: supervisor adds ${j.overhead} ms; processes left behind across all runs: ${j.ghosts}`);
  const t = result.task;
  console.log(`task script: plain ${t.plain}, one step ${t.oneStep} (+${t.oneStepAdds}), six steps ${t.sixSteps} (+${t.sixStepsAdd}) ms`);
}
