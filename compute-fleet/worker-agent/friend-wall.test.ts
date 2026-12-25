// Friend PCs (paired cg_ device token): every job runs behind worker-exec.exe --wall with no opt-out, and without the
// wall the job is refused before anything starts (fail closed). On Windows a real job is walled off from the owner's files.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { premise } from "../../tools/premise.mjs";
// Test timeouts in this file are hang backstops only: every wait inside ends on an event (exit, line, port, file), and pass/fail comes from those events, never from the clock.

// The worker keeps its state under COMPUTE_WORKER_DIR; set before import so the test never touches ~/.compute-worker.
const stateDir = mkdtempSync(path.join(os.tmpdir(), "friend-wall-state-"));
process.env.COMPUTE_WORKER_DIR = stateDir;
// @ts-expect-error plain-JS worker module, no types
const W = await import("./compute-worker.mjs");

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const CSC = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const LIMITS = { enabled: true, maxCores: 2, maxRamGb: 2, gpuMode: "off", maxVramGb: 0, maxDiskGb: 10, minFreeDiskGb: 0, maxCpuPct: 100 };

type Msg = { type: string; message?: string; code?: number; data?: string; jobId?: string };
function fakeHub() {
  const sent: Msg[] = [];
  (globalThis as Record<string, unknown>).WebSocket ??= { OPEN: 1 };
  return { sent, ws: { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) } };
}

afterAll(() => rmSync(stateDir, { recursive: true, force: true }));

describe("friend mode", () => {
  it("is on for a cg_ device token or COMPUTE_FRIEND_WALL=1, off for the fleet join token", () => {
    expect(W.isFriendMode({ token: "cg_" + "a".repeat(43), env: {} })).toBe(true);
    expect(W.isFriendMode({ token: "join-secret", env: {} })).toBe(false);
    expect(W.isFriendMode({ token: "join-secret", env: { COMPUTE_FRIEND_WALL: "1" } })).toBe(true);
  });

  it("plans every friend job behind the wall and refuses it wherever the wall cannot exist", () => {
    const exe = "C:\\w\\worker-exec.exe";
    expect(W.jobSandboxPlan({ requireWall: true, isWin: true, winExecExe: exe, wallOk: true })).toEqual({ ok: true, wall: true });
    // Not yet self-tested still means "use the wall" (worker-exec itself exits 6 rather than run outside it).
    expect(W.jobSandboxPlan({ requireWall: true, isWin: true, winExecExe: exe, wallOk: null })).toEqual({ ok: true, wall: true });
    expect(W.jobSandboxPlan({ requireWall: true, isWin: true, winExecExe: exe, wallOk: false })).toMatchObject({ ok: false, reason: expect.stringContaining("self-test") });
    expect(W.jobSandboxPlan({ requireWall: true, isWin: true, winExecExe: null })).toMatchObject({ ok: false, reason: expect.stringContaining("worker-exec.exe") });
    expect(W.jobSandboxPlan({ requireWall: true, isWin: false, winExecExe: null })).toMatchObject({ ok: false, reason: expect.stringContaining("Windows") });
    // --no-wall only ever reaches the non-friend path: a friend job's plan has no wantWall input to turn off.
    expect(W.jobSandboxPlan({ requireWall: true, wantWall: false, isWin: true, winExecExe: exe, wallOk: true }).wall).toBe(true);
    // the owner's own machines keep the old rule.
    expect(W.jobSandboxPlan({ wantWall: false, isWin: true, winExecExe: exe })).toEqual({ ok: true, wall: false });
    expect(W.jobSandboxPlan({ wantWall: true, isWin: false, winExecExe: null })).toEqual({ ok: true, wall: false });
  });

  it("puts --wall first in worker-exec's argv for a walled job", () => {
    const a = W.winExecArgs({ wall: true, nodeDir: "C:\\node", cpuPct: 40, ramMb: 2048, cores: 2, cwd: "C:\\job", cmd: "echo hi" });
    expect(a).toEqual(["--wall", "--ro", "C:\\node", "--cpu-pct", "40", "--ram-mb", "2048", "--cores", "2", "--cwd", "C:\\job", "--", "echo hi"]);
    expect(W.winExecArgs({ wall: false, cpuPct: 40, ramMb: 2048, cores: 2, cwd: "C:\\job", cmd: "x" })).not.toContain("--wall");
  });

  it("fails closed: no worker-exec.exe (or a hub-marked wall job) means job_error + exit 126 and nothing runs", async () => {
    W.setLimits(LIMITS);
    for (const [msg, opts] of [
      [{ jobId: "f1", cmd: "echo should-not-run" }, { requireWall: true, wall: true }],
      [{ jobId: "f2", cmd: "echo should-not-run", wall: true }, {}],
    ] as const) {
      const { sent, ws } = fakeHub();
      await W.runWorkerJob(msg, ws, null, null, opts);
      expect(sent).toEqual([
        { type: "job_error", jobId: msg.jobId, message: expect.stringMatching(/^Refused: .*nothing ran/) },
        { type: "job_exit", jobId: msg.jobId, code: 126, poolFailure: true },
      ]);
    }
    W.setWallReady(false);
    const { sent, ws } = fakeHub();
    await W.runWorkerJob({ jobId: "f3", cmd: "echo should-not-run" }, ws, "C:\\does-not-matter.exe", null, { requireWall: true });
    expect(sent.map((m) => m.type)).toEqual(["job_error", "job_exit"]);
    expect(sent[0].message).toContain(process.platform === "win32" ? "self-test" : "does not have");
    W.setWallReady(null);
    W.setLimits(null);
  });
});

// Job Objects, AppContainers and csc.exe are Windows (premise.mjs reports this not run elsewhere).
premise("os=windows", import.meta.url).gate(describe)("a real friend job on Windows", () => {
  let root = "";
  let exe = "";
  let canary = "";
  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "friend-wall-"));
    exe = path.join(root, "worker-exec.exe");
    execFileSync(CSC, ["/nologo", "/optimize+", "/target:exe", "/platform:x64", `/out:${exe}`, path.join(here, "worker-exec.cs")], { stdio: "ignore", windowsHide: true });
    canary = path.join(root, "canary.txt"); // the owner's file, outside the job dir
    writeFileSync(canary, "owner-secret");
  }, 60_000);
  afterAll(() => {
    W.setLimits(null);
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function runOne(jobId: string, opts: Record<string, unknown>) {
    W.setLimits(LIMITS);
    const { sent, ws } = fakeHub();
    const entry = await W.runWorkerJob({ jobId, cmd: `type "${canary}"` }, ws, exe, null, opts);
    await entry?.done;
    return { out: sent.filter((m) => m.type === "job_chunk").map((m) => m.data).join(""), exit: sent.find((m) => m.type === "job_exit")?.code };
  }

  it("cannot read the owner's file inside the wall; the same job outside the wall can (control)", async () => {
    const open = await runOne("ctl", { wall: false });
    expect(open.out).toContain("owner-secret");
    const walled = await runOne("friend", { requireWall: true, wall: false });
    expect(walled.out).not.toContain("owner-secret");
    expect(walled.out.toLowerCase()).toContain("access is denied");
    expect(walled.exit).not.toBe(0);
  }, 60_000);

  it("timed host access: allows hostAccess job only while timer is active and refuses fail-closed when expired", async () => {
    const exe_ = exe;
    // Active host access plan
    expect(W.jobSandboxPlan({ requireWall: true, requestHostAccess: true, hostAccessAllowed: true, isWin: true, winExecExe: exe_, wallOk: true })).toEqual({ ok: true, wall: false });
    // Expired / disabled host access fails closed
    expect(W.jobSandboxPlan({ requireWall: true, requestHostAccess: true, hostAccessAllowed: false, isWin: true, winExecExe: exe_, wallOk: true })).toMatchObject({ ok: false });

    // Real execution: with hostAccessAllowed=true and msg.hostAccess=true, can read host file; once false, refused with exit 126.
    W.setLimits(LIMITS);
    const activeHub = fakeHub();
    const entry = await W.runWorkerJob(
      { jobId: "host-ok", cmd: `type "${canary}"`, hostAccess: true },
      activeHub.ws,
      exe_,
      null,
      { requireWall: true, wall: true, hostAccessAllowed: () => true },
    );
    await entry?.done;
    expect(activeHub.sent.filter((m) => m.type === "job_chunk").map((m) => m.data).join("")).toContain("owner-secret");

    const expiredHub = fakeHub();
    await W.runWorkerJob(
      { jobId: "host-exp", cmd: `type "${canary}"`, hostAccess: true },
      expiredHub.ws,
      exe_,
      null,
      { requireWall: true, wall: true, hostAccessAllowed: () => false },
    );
    expect(expiredHub.sent).toEqual([
      { type: "job_error", jobId: "host-exp", message: expect.stringMatching(/^Refused: .*nothing ran/) },
      { type: "job_exit", jobId: "host-exp", code: 126, poolFailure: true },
    ]);

    // The owner ends full access while the job is still being set up: it never starts.
    const endedHub = fakeHub();
    let asked = 0;
    const late = await W.runWorkerJob(
      { jobId: "host-late", cmd: `type "${canary}"`, hostAccess: true },
      endedHub.ws,
      exe_,
      null,
      { requireWall: true, wall: true, hostAccessAllowed: () => asked++ === 0 },
    );
    await late?.done;
    expect(endedHub.sent.map((m) => [m.type, m.code])).toEqual([["job_error", undefined], ["job_exit", 126]]);

    // Env parser strictly clamps absurdly long durations to HOST_ACCESS_MAX_SEC (8 hours).
    const now = 1_700_000_000_000;
    const clamped = W.parseHostAccessEnv(
      { COMPUTE_HOST_ACCESS_UNTIL_MS: String(now + 999_999_999_000), COMPUTE_HOST_ACCESS_DURATION_MS: String(999_999_999_000), COMPUTE_HOST_ACCESS_AUTO_REVOKE: "1" },
      now,
      1000,
    );
    expect(clamped.enabled).toBe(true);
    expect(clamped.expiresAtMs - now).toBeLessThanOrEqual(W.HOST_ACCESS_MAX_SEC * 1000);
    expect(W.parseHostAccessEnv({ COMPUTE_HOST_ACCESS_UNTIL_MS: String(now - 1000), COMPUTE_HOST_ACCESS_AUTO_REVOKE: "1" }, now, 1000)).toMatchObject({
      enabled: false,
      expiredOnBoot: true,
      autoRevoke: true,
    });
  }, 60_000);
});
