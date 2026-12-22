import "./test-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseRunArgs, withRepoProfile } from "../compute.mjs";
import { buildCandidates, parseNeed } from "./place.mjs";
import { enginesNodeMin, loadRepoProfile } from "./profile.mjs";
import { vpsFiles } from "./vps.mjs";

function makeWorkspace(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "compute-profile-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("loads a worktree's target profile from a nested cwd and merges artifacts into --out", (t) => {
  const root = makeWorkspace(t);
  const nested = path.join(root, "src");
  mkdirSync(nested);
  writeFileSync(path.join(root, ".git"), "gitdir: /example/worktrees/profile\n");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ compute: { os: "linux", envVerified: true, tasks: { test: "true" } } }));
  writeFileSync(path.join(root, "compute.json"), JSON.stringify({ os: "windows", gpu: { api: "vulkan", vramGb: 8 }, crossTarget: "win64-SDK", artifacts: ["out/*.zip", "out/report.json"] }));
  writeFileSync(path.join(nested, "compute.json"), JSON.stringify({ os: "linux" }));
  const profile = loadRepoProfile(nested);
  assert.deepEqual(profile, { root, os: "windows", gpu: { api: "vulkan", vramGb: 8 }, envVerified: true, crossTarget: "win64-SDK", artifacts: ["out/*.zip", "out/report.json"], needs: [] });
  const opts = withRepoProfile(parseRunArgs(["--cwd", nested, "--out", "out/report.json", "--out", "custom.txt", "--need", "gpu:4g", "true"]));
  assert.deepEqual(opts.outs, ["out/report.json", "custom.txt", "out/*.zip"]);
  assert.deepEqual([opts.need.os, opts.need.gpuApi, opts.need.vramGb, opts.need.envVerified, opts.need.crossTarget], ["windows", "vulkan", 8, true, "win64-SDK"]);
});

test("package.json engines.node becomes a node need unless the repo names one; ranges give their lowest version", (t) => {
  for (const [range, min] of [["26.14.0", "26.14.0"], [">=26.14", "26.14"], ["^26", "26"], ["26.x", "26"], [">= 20 <27", "20"], ["latest", null], [undefined, null]]) assert.equal(enginesNodeMin(range), min, String(range));
  const root = makeWorkspace(t);
  writeFileSync(path.join(root, ".git"), "gitdir: /example/worktrees/engines\n");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ engines: { node: "26.14.0" } }));
  assert.deepEqual(loadRepoProfile(root).needs, ["tool=node@26.14.0"]);
  writeFileSync(path.join(root, "compute.json"), JSON.stringify({ needs: { tools: { node: "24" } } }));
  assert.deepEqual(loadRepoProfile(root).needs.filter((n) => n.startsWith("tool=node")), ["tool=node@24"], "the repo's own node need wins");
});

test("rejects invalid profiles and installs the profile loader in the VPS bundle", (t) => {
  const root = makeWorkspace(t);
  const file = path.join(root, "compute.json");
  for (const [input, field] of [[{ os: "macos" }, "os"], [{ gpu: { vramGb: -1 } }, "gpu.vramGb"], [{ gpu: { api: "opengl" } }, "gpu.api"], [{ envVerified: 1 }, "envVerified"], [{ artifacts: "dist" }, "artifacts"], [{ crossTarget: "two words" }, "crossTarget"]]) {
    writeFileSync(file, JSON.stringify(input));
    assert.throws(() => loadRepoProfile(root), { message: new RegExp(`compute\\.json ${field} must be`) });
  }
  assert.equal(vpsFiles().filter((file) => file.includes("/profile.")).join(), "compute-pool/profile.mjs");
});

test("placement filters OS, GPU API, and live verification and allows an advertised cross target", () => {
  const fleet = (id, platform, capabilities, ok = true) => ({
    id, label: id, online: true, caps: ["workspace", "env-verified"], capabilities, envVerify: { ok },
    hardware: { platform, gpuName: "Example GPU", vramTotalGb: 16 },
    telemetry: { ramFreeGb: 10 }, limits: { maxRamGb: 10 },
  });
  const snap = {
    fleetNodes: [fleet("wrong-os", "linux", { gpuApis: ["vulkan"] }), fleet("wrong-gpu", "win32", { gpuApi: "cuda" }),
      fleet("unverified", "win32", { gpuApis: ["vulkan"] }, false), fleet("match", "win32", { gpuApis: ["vulkan", "d3d12"] })],
    colab: { available: true }, gcp: { available: true },
  };
  const r = buildCandidates(parseNeed("os=windows,gpu=vulkan,env-verified"), snap);
  assert.deepEqual(r.candidates.map((c) => c.place), ["fleet:match"]);
  for (const note of ["fleet wrong-os: runs linux, needs windows", "fleet wrong-gpu: does not advertise gpu=vulkan", "fleet unverified: environment verification has not passed", "colab: runs linux, needs windows"]) assert.ok(r.notes.includes(note));
  assert.ok(r.notes.some((n) => /^gcp: .*permanently disabled in code/i.test(n)));
  const cross = buildCandidates(parseNeed("os=windows,cross=WinSDK"), {
    fleetNodes: [fleet("cross", "linux", { crossTargets: ["WinSDK"] })], boat: { available: true },
  });
  assert.deepEqual(cross.candidates.map((c) => c.place), ["fleet:cross"]);
  assert.ok(cross.notes.includes("boat: runs linux, needs windows or cross=WinSDK"));
  const local = { pc: { local: true, platform: "win32", ramFreeGb: 30 } };
  assert.ok(buildCandidates(parseNeed("os=linux"), local).notes.includes("pc: runs windows, needs linux"));
  assert.equal(buildCandidates(parseNeed("os=linux"), { ...local, here: true }).candidates[0].place, "pc");
});
