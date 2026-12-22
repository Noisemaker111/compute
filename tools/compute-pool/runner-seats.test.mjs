// runner-seats.mjs: a door runner refuses compute jobs (doors only); with COMPUTE_JOBS_ON_DOOR_RUNNER=1 a job takes the
// door's seats, never the last one, and gives them back.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { remoteScript, runOverSsh } from "./remote.mjs";
import { runnerSeatSnippet } from "./runner-seats.mjs";
import { rmTree } from "./fixtures/settle.mjs";
import { premise } from "../premise.mjs";

const onLinux = premise("os=linux,cmd:flock,cmd:setsid", import.meta.url);

/** Runs the snippet as remoteScript's START does, then reports what it set. */
function seat(dir, cores, { id = "cj-test", env = {} } = {}) {
  const script = `set -u\nJ=${id}; N=n1; FLOCK=1\n${runnerSeatSnippet(cores)}\necho "RSD=$RSD RSC=$RSC"`;
  return spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, DOOR_RUNNER_DIR: dir, DOOR_UNTAGGED_CMD: "/nonexistent", COMPUTE_JOBS_ON_DOOR_RUNNER: "1", ...env } });
}
const door = (dir, i, pid) => (mkdirSync(path.join(dir, `${i}.lock`), { recursive: true }), writeFileSync(path.join(dir, `${i}.lock`, "pid"), String(pid)));

onLinux.gate(test)("a box that is no door runner (no seats file) takes no seat and changes nothing", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "seats-none-"));
  const r = seat(dir, 4);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^RSD= RSC=$/m);
  rmTree(dir);
});

onLinux.gate(test)("untagged work on the runner (the door's untagged-seats) counts as held seats, so a job that would not fit answers FULL", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "seats-untagged-"));
  writeFileSync(path.join(dir, "seats"), "3 0-1 1\n");
  const fake = path.join(dir, "fake-door.mjs");
  writeFileSync(fake, "if (process.argv[2] === 'untagged-seats') console.log(2);\n");
  const full = seat(dir, 1, { env: { DOOR_UNTAGGED_CMD: fake } });
  assert.equal(full.status, 69, full.stderr);
  assert.match(full.stdout, /door runner seats: 2 of 3 held \(2 by untagged work\)/);
  writeFileSync(fake, "if (process.argv[2] === 'untagged-seats') console.log(0);\n");
  const ok = seat(dir, 1, { env: { DOOR_UNTAGGED_CMD: fake } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^RSD=\S+job-cj-test\.lock RSC=0-1$/m);
  rmTree(dir);
});

onLinux.gate(test)("a door runner shares seats by default and refuses only when COMPUTE_JOBS_ON_DOOR_RUNNER=0", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "seats-doors-only-"));
  writeFileSync(path.join(dir, "seats"), "3 3-11 3\n");
  const shared = seat(dir, 1, { env: { COMPUTE_JOBS_ON_DOOR_RUNNER: "" } });
  assert.equal(shared.status, 0, shared.stdout + shared.stderr);
  assert.match(shared.stdout, /^RSD=\S+job-cj-test\.lock RSC=3-11$/m);
  rmTree(path.join(dir, "job-cj-test.lock"));
  const r = seat(dir, 1, { env: { COMPUTE_JOBS_ON_DOOR_RUNNER: "0" } });
  assert.equal(r.status, 69, r.stdout + r.stderr);
  assert.match(r.stdout, /__CW_n1_FULL door runner: doors only/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".lock") && f !== ".compute.lock"), [], "no seat taken");
  rmTree(dir);
});

test("a test run never takes the box's live seats: COMPUTE_ALLOW_REAL_CLOUD=0 without its own seat dir skips them", () => {
  assert.match(runnerSeatSnippet(1), /\[ -z "\$\{DOOR_RUNNER_DIR:-\}" \] && \[ "\$\{COMPUTE_ALLOW_REAL_CLOUD:-\}" = 0 \] && _rs_d=\/nonexistent/);
});

onLinux.gate(test)("a job takes seats beside a door run, pinned to the door's cpus, but never the seat a door needs", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "seats-"));
  writeFileSync(path.join(dir, "seats"), "3 3-11 3\n");
  door(dir, 1, process.pid);
  const a = seat(dir, 2, { id: "cj-a" });
  assert.equal(a.status, 0, a.stdout + a.stderr);
  assert.match(a.stdout, new RegExp(`RSD=${dir}/job-cj-a.lock RSC=3-11`));
  // the job's shell has exited, so its seat would read as dead: hold it as a live process would
  writeFileSync(path.join(dir, "job-cj-a.lock", "pid"), String(process.pid));
  assert.equal(readFileSync(path.join(dir, "job-cj-a.lock", "seats"), "utf8").trim(), "1");
  // one door + one job = 2 of 3: the third is kept for a door
  const b = seat(dir, 1, { id: "cj-b" });
  assert.equal(b.status, 69);
  assert.match(b.stdout, /__CW_n1_FULL door runner seats: 2 of 3 held \(0 by untagged work\) and this job needs 1; a door run always keeps one/);
  // a job bigger than the box can ever seat beside a door goes elsewhere at once
  rmSync(path.join(dir, "job-cj-a.lock"), { recursive: true });
  rmSync(path.join(dir, "1.lock"), { recursive: true });
  assert.equal(seat(dir, 9, { id: "cj-c" }).status, 69);
  // a dead job's seat is not counted, and is removed
  mkdirSync(path.join(dir, "job-gone.lock"));
  writeFileSync(path.join(dir, "job-gone.lock", "pid"), "999999");
  writeFileSync(path.join(dir, "job-gone.lock", "seats"), "2");
  assert.equal(seat(dir, 6, { id: "cj-d" }).status, 0);
  assert.equal(existsSync(path.join(dir, "job-gone.lock")), false);
  rmTree(dir);
});

test("the remote script takes the seat at its start, hands it to the supervisor, pins the command, and frees it when the command ends", () => {
  const s = remoteScript({ id: "cj-x", nonce: "n1", tarBytes: 0, cmd: "true", seatCores: 5 });
  const start = s.indexOf('_rs_d="${DOOR_RUNNER_DIR:-$HOME/door/.runner}"');
  assert.ok(start > 0 && start < s.indexOf("mkfifo"), "seats are taken before anything is sent or started");
  assert.match(s, /_rs_w=\$\(\( \(5 \+ _rs_per - 1\) \/ _rs_per \)\)/);
  assert.ok(s.indexOf('RUN=(taskset -c "$RSC"') > s.indexOf('RUN=(bash -o pipefail -c "$CMD")'));
  const take = s.indexOf(`printf '%s\\n' "$BASHPID" > "$RSD/pid"`);
  assert.ok(take > 0 && take < s.indexOf('setsid "${RUN[@]}"'));
  assert.ok(s.indexOf('rm -rf "$RSD"', take) > s.indexOf('reap "$pid"'));
});

onLinux.gate(test)("a real job on a door runner holds its seat (by its supervisor) while it runs and gives it back at its end", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "seats-run-"));
  const cache = mkdtempSync(path.join(os.tmpdir(), "seats-cache-"));
  writeFileSync(path.join(dir, "seats"), "3 0-1 1\n");
  const gate = path.join(cache, "go");
  const lock = path.join(dir, "job-cj-run.lock");
  let holder = null;
  const r = await runOverSsh({
    id: "cj-run", sshArgs: [], transport: ["bash", "-c"], env: { ...process.env, DOOR_RUNNER_DIR: dir, COMPUTE_JOBS_ON_DOOR_RUNNER: "1" }, err: () => {},
    out: (l) => {
      if (l !== "held") return;
      holder = Number(readFileSync(path.join(lock, "pid"), "utf8"));
      writeFileSync(gate, "");
    },
    script: remoteScript({ id: "cj-run", nonce: "s1", tarBytes: 0, seatCores: 1, base: `${cache}/jobs`, cache, cmd: `test -e '${lock}/pid' && echo held; n=0; until [ -e '${gate}' ] || [ $n -ge 600 ]; do n=$((n+1)); read -r -t 0.05 _ < /dev/zero 2>/dev/null || :; done` }),
  });
  assert.equal(r.code, 0);
  assert.ok(holder && holder !== process.pid, "a live supervisor pid held the seat");
  assert.equal(existsSync(lock), false, "the seat is back once the command ended");
  rmTree(dir);
  rmTree(cache);
});

test("seats replace the Linux throttles: a remote job sets no thread cap, no CPUQuota and no idle CPU weight", async () => {
  const { vpsLimits } = await import("./place.mjs");
  const s = remoteScript({ id: "cj-y", nonce: "n1", tarBytes: 0, cmd: "true" });
  assert.doesNotMatch(s, /CARGO_BUILD_JOBS|RAYON_NUM_THREADS|MAKEFLAGS=.*-j/);
  assert.doesNotMatch(s, /CPUQuota=\S|CPUWeight=\S/);
  const l = vpsLimits({ cores: 8 }, null);
  assert.equal(l.cpuQuotaPct, undefined);
  assert.equal(l.cpuWeight, undefined);
  const pooled = remoteScript({ id: "cj-z", nonce: "n1", tarBytes: 0, cmd: "true", limits: l });
  // the pool slice's old runtime caps are reset (an empty assignment), never set
  assert.doesNotMatch(pooled, /CPUQuota=[^' ]|CPUWeight=[^' ]/);
  assert.match(pooled, /'CPUQuota=' 'CPUWeight='/);
});
