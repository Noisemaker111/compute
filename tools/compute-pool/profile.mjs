// Repo target defaults for compute run, repo tasks and compute pick env.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { manifestNeedTokens } from "./needs.mjs";

export const GPU_APIS = ["cuda", "vulkan", "d3d12", "metal", "rocm"];

export function findRepoRoot(cwd) {
  const start = path.resolve(cwd);
  if (!statSync(start, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`directory not found: ${start}`);
  let manifestRoot;
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    if (!manifestRoot && ["compute.json", "package.json"].some((file) => existsSync(path.join(dir, file)))) manifestRoot = dir;
    if (dir === path.dirname(dir)) return manifestRoot ?? start;
  }
}

export function readManifest(root, name) {
  const file = path.join(root, name);
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`${file}: ${error.message}`);
  }
}

export const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);

export function loadRepoProfile(cwd) {
  const root = findRepoRoot(cwd);
  const profile = { root, os: "any", gpu: false, envVerified: false, artifacts: [], crossTarget: null, needs: [] };
  const pkg = readManifest(root, "package.json");
  for (const [source, config] of [["package.json#compute", pkg?.compute ?? {}], ["compute.json", readManifest(root, "compute.json")]]) {
    const fail = (field, expected) => { throw new Error(`${path.join(root, source)} ${field} must be ${expected}`); };
    if (!isObject(config)) fail("profile", "an object");
    const { os, gpu, envVerified, artifacts, crossTarget, needs } = config;
    if (os !== undefined) {
      if (!["linux", "windows", "any"].includes(os)) fail("os", "linux, windows or any");
      profile.os = os;
    }
    if (gpu !== undefined) {
      if (typeof gpu !== "boolean" && !isObject(gpu)) fail("gpu", "a boolean or an object");
      if (gpu.api !== undefined && !GPU_APIS.includes(gpu.api)) fail("gpu.api", GPU_APIS.join(", "));
      if (gpu.vramGb !== undefined && (!Number.isFinite(gpu.vramGb) || gpu.vramGb < 0)) fail("gpu.vramGb", "a nonnegative number");
      profile.gpu = gpu;
    }
    if (envVerified !== undefined) {
      if (typeof envVerified !== "boolean") fail("envVerified", "a boolean");
      profile.envVerified = envVerified;
    }
    if (artifacts !== undefined) {
      if (!Array.isArray(artifacts) || artifacts.some((glob) => typeof glob !== "string" || !glob.trim() || glob.includes("\0"))) fail("artifacts", "an array of nonempty glob strings");
      profile.artifacts = artifacts;
    }
    if (crossTarget !== undefined) {
      if (typeof crossTarget !== "string" || !/^[^,\s\0]+$/.test(crossTarget)) fail("crossTarget", "a nonempty target token");
      profile.crossTarget = crossTarget;
    }
    // Repo-wide declared needs (needs.mjs schema; a task's own `needs` add to these).
    if (needs !== undefined) profile.needs = [...profile.needs, ...manifestNeedTokens(needs, `${path.join(root, source)} needs`)];
  }
  // package.json engines.node is a need too, unless the repo names a node itself: t3code-custom declares 26.14.0 and its
  // tests call node:sqlite's StatementSync#stat, which 24.24.0 (compute's default pin) lacks, so a run on a box with the
  // default failed "statement.stat is not a function" (2026-12-21, a warm Boat VM).
  const engine = enginesNodeMin(pkg?.engines?.node);
  if (engine && !profile.needs.some((t) => /^tool=node(?:@|$)/.test(t))) profile.needs = [...profile.needs, `tool=node@${engine}`];
  return profile;
}

/** The lowest version a package.json engines.node range allows ("26.14.0", ">=26.14", "^26", "26.x"), or null. */
export function enginesNodeMin(range) {
  if (typeof range !== "string") return null;
  const m = /^\s*(?:>=|\^|~|=|v)?\s*(\d+(?:\.\d+){0,2})(?:\.[x*])?\s*(?:$|\s|<|\|\|)/.exec(range);
  return m ? m[1] : null;
}

export function profileNeedTokens(profile) {
  return [
    profile.os !== "any" && `os=${profile.os}`,
    profile.gpu && (profile.gpu.api ? `gpu=${profile.gpu.api}` : "gpu"),
    profile.gpu?.vramGb && `vram=${profile.gpu.vramGb}`,
    profile.envVerified && "env-verified",
    profile.crossTarget && `cross=${profile.crossTarget}`,
    ...(profile.needs ?? []),
  ].filter(Boolean);
}
