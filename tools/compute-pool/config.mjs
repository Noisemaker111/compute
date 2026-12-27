// Canonical user configuration for Compute (~/.compute-fleet/config.json, respecting COMPUTE_STATE_DIR) with env-var overrides and 100% generic defaults.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { computeStateDir } from "./state-dir.mjs";

export const DEFAULT_CONFIG = Object.freeze({
  ownerName: "Owner",
  hubUrl: "",
  hubDomain: "",
  vps: Object.freeze({
    alias: "vps",
    login: "",
    jobAlias: "",
    hostname: "",
    label: "Remote Linux host",
    monthlyUsd: null,
    cores: null,
    ramGb: null,
    t3EnvironmentId: "",
    t3WorkspaceProjectId: "",
  }),
  gcp: Object.freeze({
    project: "",
    watchedProjects: Object.freeze([]),
    creditUsd: 0,
    floorUsd: 5,
  }),
  boat: Object.freeze({
    snapshot: "",
  }),
  instabox: Object.freeze({
    snapshot: "t3os-base",
    autoSuspend: "10m",
  }),
  cloudflare: Object.freeze({
    teamDomain: "",
    allowedEmails: Object.freeze([]),
    googleIdpId: "",
    ownerPolicyId: "",
    automationPolicyId: "",
    publicBypassPolicyId: "",
    automationClientId: "",
  }),
});

/** Path to the canonical user config file (evaluated dynamically per call). */
export function configPath(env = process.env) {
  return path.join(computeStateDir(env), "config.json");
}

function cleanStr(v, fallback = "") {
  return typeof v === "string" ? v.trim() : fallback;
}

function cleanUrl(v) {
  return cleanStr(v).replace(/\/+$/, "");
}

function cleanNumOrNull(v, fallback = null) {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function cleanStrList(v, fallback = []) {
  if (Array.isArray(v)) {
    return [...new Set(v.map((x) => String(x ?? "").trim()).filter(Boolean))];
  }
  if (typeof v === "string") {
    return [...new Set(v.split(",").map((x) => x.trim()).filter(Boolean))];
  }
  return [...fallback];
}

function mergeConfigShape(base, patch = {}) {
  const b = base && typeof base === "object" ? base : DEFAULT_CONFIG;
  const p = patch && typeof patch === "object" ? patch : {};
  const bv = b.vps && typeof b.vps === "object" ? b.vps : DEFAULT_CONFIG.vps;
  const pv = p.vps && typeof p.vps === "object" ? p.vps : {};
  const bg = b.gcp && typeof b.gcp === "object" ? b.gcp : DEFAULT_CONFIG.gcp;
  const pg = p.gcp && typeof p.gcp === "object" ? p.gcp : {};
  const bb = b.boat && typeof b.boat === "object" ? b.boat : DEFAULT_CONFIG.boat;
  const pb = p.boat && typeof p.boat === "object" ? p.boat : {};
  const bi = b.instabox && typeof b.instabox === "object" ? b.instabox : DEFAULT_CONFIG.instabox;
  const pi = p.instabox && typeof p.instabox === "object" ? p.instabox : {};
  const bc = b.cloudflare && typeof b.cloudflare === "object" ? b.cloudflare : DEFAULT_CONFIG.cloudflare;
  const pc = p.cloudflare && typeof p.cloudflare === "object" ? p.cloudflare : {};

  return {
    ownerName: cleanStr(p.ownerName !== undefined ? p.ownerName : b.ownerName, DEFAULT_CONFIG.ownerName) || DEFAULT_CONFIG.ownerName,
    hubUrl: cleanUrl(p.hubUrl !== undefined ? p.hubUrl : b.hubUrl),
    hubDomain: cleanStr(p.hubDomain !== undefined ? p.hubDomain : b.hubDomain).replace(/^https?:\/\//i, "").replace(/\/.*$/, ""),
    vps: {
      alias: cleanStr(pv.alias !== undefined ? pv.alias : bv.alias, DEFAULT_CONFIG.vps.alias) || DEFAULT_CONFIG.vps.alias,
      jobAlias: cleanStr(pv.jobAlias ?? bv.jobAlias),
      hostname: cleanStr(pv.hostname ?? bv.hostname),
      login: cleanStr(pv.login !== undefined ? pv.login : bv.login, DEFAULT_CONFIG.vps.login),
      label: cleanStr(pv.label !== undefined ? pv.label : bv.label, DEFAULT_CONFIG.vps.label) || DEFAULT_CONFIG.vps.label,
      monthlyUsd: cleanNumOrNull(pv.monthlyUsd !== undefined ? pv.monthlyUsd : bv.monthlyUsd, DEFAULT_CONFIG.vps.monthlyUsd),
      cores: cleanNumOrNull(pv.cores !== undefined ? pv.cores : bv.cores, DEFAULT_CONFIG.vps.cores),
      ramGb: cleanNumOrNull(pv.ramGb !== undefined ? pv.ramGb : bv.ramGb, DEFAULT_CONFIG.vps.ramGb),
      t3EnvironmentId: cleanStr(pv.t3EnvironmentId !== undefined ? pv.t3EnvironmentId : bv.t3EnvironmentId),
      t3WorkspaceProjectId: cleanStr(pv.t3WorkspaceProjectId !== undefined ? pv.t3WorkspaceProjectId : bv.t3WorkspaceProjectId),
    },
    gcp: {
      project: cleanStr(pg.project !== undefined ? pg.project : bg.project, DEFAULT_CONFIG.gcp.project),
      watchedProjects: cleanStrList(pg.watchedProjects !== undefined ? pg.watchedProjects : bg.watchedProjects, DEFAULT_CONFIG.gcp.watchedProjects),
      creditUsd: cleanNumOrNull(pg.creditUsd !== undefined ? pg.creditUsd : bg.creditUsd, DEFAULT_CONFIG.gcp.creditUsd) ?? 0,
      floorUsd: cleanNumOrNull(pg.floorUsd !== undefined ? pg.floorUsd : bg.floorUsd, DEFAULT_CONFIG.gcp.floorUsd) ?? 5,
    },
    boat: {
      snapshot: cleanStr(pb.snapshot !== undefined ? pb.snapshot : bb.snapshot, DEFAULT_CONFIG.boat.snapshot),
    },
    instabox: {
      snapshot: cleanStr(pi.snapshot !== undefined ? pi.snapshot : bi.snapshot, DEFAULT_CONFIG.instabox.snapshot),
      autoSuspend: cleanStr(pi.autoSuspend !== undefined ? pi.autoSuspend : bi.autoSuspend, DEFAULT_CONFIG.instabox.autoSuspend) || DEFAULT_CONFIG.instabox.autoSuspend,
    },
    cloudflare: {
      teamDomain: cleanUrl(pc.teamDomain !== undefined ? pc.teamDomain : bc.teamDomain),
      allowedEmails: cleanStrList(pc.allowedEmails !== undefined ? pc.allowedEmails : bc.allowedEmails, DEFAULT_CONFIG.cloudflare.allowedEmails),
      googleIdpId: cleanStr(pc.googleIdpId !== undefined ? pc.googleIdpId : bc.googleIdpId),
      ownerPolicyId: cleanStr(pc.ownerPolicyId !== undefined ? pc.ownerPolicyId : bc.ownerPolicyId),
      automationPolicyId: cleanStr(pc.automationPolicyId !== undefined ? pc.automationPolicyId : bc.automationPolicyId),
      publicBypassPolicyId: cleanStr(pc.publicBypassPolicyId !== undefined ? pc.publicBypassPolicyId : bc.publicBypassPolicyId),
      automationClientId: cleanStr(pc.automationClientId !== undefined ? pc.automationClientId : bc.automationClientId),
    },
  };
}

/** Read raw on-disk config merged with defaults (no env overrides). */
export function readStoredConfig(env = process.env) {
  const file = configPath(env);
  if (!existsSync(file)) return mergeConfigShape(DEFAULT_CONFIG);
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return mergeConfigShape(DEFAULT_CONFIG, raw);
  } catch {
    return mergeConfigShape(DEFAULT_CONFIG);
  }
}

/** Read canonical user configuration with env-var overrides applied on top of config.json. */
export function readConfig(env = process.env) {
  const stored = readStoredConfig(env);
  const envPatch = {
    ...(env?.COMPUTE_OWNER_NAME ? { ownerName: env.COMPUTE_OWNER_NAME } : {}),
    ...(env?.COMPUTE_HUB_URL ? { hubUrl: env.COMPUTE_HUB_URL } : {}),
    ...(env?.COMPUTE_HUB_DOMAIN ? { hubDomain: env.COMPUTE_HUB_DOMAIN } : {}),
    vps: {
      ...(env?.COMPUTE_VPS_ALIAS ? { alias: env.COMPUTE_VPS_ALIAS } : {}),
      ...(env?.COMPUTE_VPS_JOB_ALIAS ? { jobAlias: env.COMPUTE_VPS_JOB_ALIAS } : {}),
      ...(env?.COMPUTE_VPS_HOSTNAME ? { hostname: env.COMPUTE_VPS_HOSTNAME } : {}),
      ...(env?.COMPUTE_VPS_LOGIN ? { login: env.COMPUTE_VPS_LOGIN } : {}),
      ...(env?.COMPUTE_VPS_LABEL ? { label: env.COMPUTE_VPS_LABEL } : {}),
      ...(env?.COMPUTE_VPS_T3_ENV_ID ? { t3EnvironmentId: env.COMPUTE_VPS_T3_ENV_ID } : {}),
      ...(env?.COMPUTE_VPS_T3_PROJECT_ID ? { t3WorkspaceProjectId: env.COMPUTE_VPS_T3_PROJECT_ID } : {}),
    },
    gcp: {
      ...(env?.COMPUTE_GCP_PROJECT ? { project: env.COMPUTE_GCP_PROJECT } : {}),
    },
    boat: {
      ...(env?.COMPUTE_BOAT_SNAPSHOT ? { snapshot: env.COMPUTE_BOAT_SNAPSHOT } : {}),
    },
    instabox: {
      ...(env?.COMPUTE_INSTABOX_SNAPSHOT ? { snapshot: env.COMPUTE_INSTABOX_SNAPSHOT } : {}),
      ...(env?.COMPUTE_INSTABOX_AUTO_SUSPEND ? { autoSuspend: env.COMPUTE_INSTABOX_AUTO_SUSPEND } : {}),
    },
    cloudflare: {
      ...(env?.CF_ACCESS_TEAM_DOMAIN ? { teamDomain: env.CF_ACCESS_TEAM_DOMAIN } : {}),
      ...(env?.CF_ACCESS_ALLOWED_EMAILS ? { allowedEmails: env.CF_ACCESS_ALLOWED_EMAILS } : {}),
      ...(env?.CF_ACCESS_IDP_ID ? { googleIdpId: env.CF_ACCESS_IDP_ID } : {}),
      ...(env?.CF_ACCESS_OWNER_POLICY_ID ? { ownerPolicyId: env.CF_ACCESS_OWNER_POLICY_ID } : {}),
      ...(env?.CF_ACCESS_AUTOMATION_POLICY_ID ? { automationPolicyId: env.CF_ACCESS_AUTOMATION_POLICY_ID } : {}),
      ...(env?.CF_ACCESS_PUBLIC_BYPASS_POLICY_ID ? { publicBypassPolicyId: env.CF_ACCESS_PUBLIC_BYPASS_POLICY_ID } : {}),
      ...(env?.CF_ACCESS_AUTOMATION_CLIENT_ID ? { automationClientId: env.CF_ACCESS_AUTOMATION_CLIENT_ID } : {}),
    },
  };
  return mergeConfigShape(stored, envPatch);
}

/** Atomically merge and persist `patch` to config.json, preserving untouched fields. */
export function writeConfig(patch = {}, env = process.env) {
  const file = configPath(env);
  const current = readStoredConfig(env);
  const next = mergeConfigShape(current, patch);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return next;
}

/** Human-friendly label for the local workstation (e.g. "Owner's PC" or "<ownerName>'s PC"). */
export function ownerLabel(env = process.env) {
  const name = readConfig(env).ownerName || DEFAULT_CONFIG.ownerName;
  return `${name}'s PC`;
}

/** Configured Fleet Hub URL (env -> config.json -> hub.json -> ""). */
export function configuredHubUrl(env = process.env) {
  const cfg = readConfig(env);
  if (cfg.hubUrl) return cfg.hubUrl;
  const hubFile = env?.COMPUTE_HUB_CONFIG || path.join(computeStateDir(env), "hub.json");
  if (existsSync(hubFile)) {
    try {
      const parsed = JSON.parse(readFileSync(hubFile, "utf8"));
      if (typeof parsed?.hubUrl === "string" && parsed.hubUrl.trim()) {
        return cleanUrl(parsed.hubUrl);
      }
    } catch {}
  }
  return "";
}

/** Configured GCP project ID (env -> config.json -> gcp.json -> ""). */
export function configuredGcpProject(env = process.env) {
  const cfg = readConfig(env);
  if (cfg.gcp.project) return cfg.gcp.project;
  const gcpFile = path.join(computeStateDir(env), "gcp.json");
  if (existsSync(gcpFile)) {
    try {
      const parsed = JSON.parse(readFileSync(gcpFile, "utf8"));
      if (typeof parsed?.project === "string" && parsed.project.trim()) return parsed.project.trim();
    } catch {}
  }
  return "";
}

/** Configured SSH alias for the remote Linux host (default "vps"). */
export function configuredVpsAlias(env = process.env) {
  return readConfig(env).vps.alias || DEFAULT_CONFIG.vps.alias;
}

/** Configured Boat.dev base snapshot name (default ""). */
export function configuredBoatSnapshot(env = process.env) {
  return readConfig(env).boat.snapshot || "";
}

/** Configured InstaBox base snapshot name (default "t3os-base"). */
export function configuredInstaboxSnapshot(env = process.env) {
  return readConfig(env).instabox.snapshot || DEFAULT_CONFIG.instabox.snapshot;
}

/** Configured InstaBox idle auto-suspend duration (default "10m"). */
export function configuredInstaboxAutoSuspend(env = process.env) {
  return readConfig(env).instabox.autoSuspend || DEFAULT_CONFIG.instabox.autoSuspend;
}

/** The job account can use a separate SSH alias from the administrative account. */
export function configuredVpsLogin(env = process.env) {
  const { login, alias, jobAlias } = readConfig(env).vps;
  if (login && !/^[a-z_][a-z0-9_.-]*[$]?$/i.test(login)) throw new Error("Invalid VPS login");
  const host = jobAlias || (login && !alias.includes("@") ? login + "@" + alias : alias);
  if (!host || /^-|\s/.test(host)) throw new Error("Invalid VPS SSH target");
  return host;
}
