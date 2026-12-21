// box-floor — fails when a pool box or door runner sits under its disk floor.
//
//   node tools/compute-pool/box-floor.mjs [--floor GB] [--host ALIAS ...] [--door-runners] [--json]
//
// Reads every host in ~/.compute-fleet/hosts.json that has an sshHost and isn't "gone", asks it for free space on /,
// and exits 1 if any is under its floor (the host's diskFloorGb, else --floor, else 40 GB: the floor the game repo's
// parity runs refuse below, and the door's own, DOOR_DISK_FLOOR_GB). Unreachable hosts are reported, not failed.
// --host checks only the named aliases; --door-runners only the door's ssh runners (~/.door/config.json `runners`,
// Boat's `boat:` ones aside), which is what compute's check runs: a runner under the floor stops every repo's door.
// 2026-12-21: 138 GB of idle Rust target dirs left a fleet box at 36 GB and every land of the game repo waited on it
// (remote.mjs cargo_prune now evicts them); the same day the door runner fell from 31 to 12 GB free in under two hours
// on per-slot cargo targets (door prune now keeps it over the floor).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_FLOOR_GB = 40;

/** Hosts to check from a hosts.json value; `only` (aliases) narrows them, and an alias hosts.json lacks is checked over ssh by that name. */
export function floorHosts(hosts, floorGb = DEFAULT_FLOOR_GB, only = null) {
  const list = Array.isArray(hosts) ? hosts : (hosts?.hosts ?? []);
  const known = list.filter((h) => h?.sshHost && h.status !== "gone").map((h) => ({ alias: h.alias ?? h.sshHost, sshHost: h.sshHost, floorGb: Number(h.diskFloorGb) || floorGb }));
  if (!only) return known;
  return only.map((a) => known.find((h) => h.alias === a || h.sshHost === a) ?? { alias: a, sshHost: a, floorGb });
}

/** The door's runners reached over plain ssh, from a ~/.door/config.json value (`runners`, else `runner`); boat:<name> runners aside. */
export function doorRunnerAliases(config) {
  const runners = Array.isArray(config?.runners) ? config.runners : config?.runner ? [config.runner] : [];
  return [...new Set(runners.filter((r) => typeof r === "string" && r && !r.startsWith("boat:")))];
}

/** {ok, lines} from [{alias, floorGb, freeGb|null, error?}]. */
export function floorVerdict(rows) {
  const lines = rows.map((r) =>
    r.freeGb == null ? `?    ${r.alias}: unreachable (${r.error ?? "no answer"})` : `${r.freeGb < r.floorGb ? "FAIL" : "ok  "} ${r.alias}: ${r.freeGb} GB free (floor ${r.floorGb})`,
  );
  return { ok: rows.every((r) => r.freeGb == null || r.freeGb >= r.floorGb), lines };
}

function freeGb(sshHost) {
  const r = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", sshHost, "df -Pk / | awk 'NR==2 { print int($4 / 1048576) }'"], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  const n = Number((r.stdout || "").trim());
  return r.status === 0 && Number.isFinite(n) && (r.stdout || "").trim() !== "" ? { freeGb: n } : { freeGb: null, error: (r.stderr || `exit ${r.status}`).trim().split("\n")[0] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--floor");
  const floor = i >= 0 ? Number(args[i + 1]) : DEFAULT_FLOOR_GB;
  let only = args.flatMap((a, k) => (a === "--host" && args[k + 1] ? [args[k + 1]] : []));
  if (args.includes("--door-runners")) {
    const cfg = path.join(os.homedir(), ".door", "config.json");
    only = [...only, ...doorRunnerAliases(existsSync(cfg) ? JSON.parse(readFileSync(cfg, "utf8")) : {})];
    if (!only.length) console.log(`no ssh door runner in ${cfg}: nothing to check`);
  }
  const hostsFile = path.join(os.homedir(), ".compute-fleet", "hosts.json");
  const hosts = existsSync(hostsFile) ? JSON.parse(readFileSync(hostsFile, "utf8")) : [];
  const rows = floorHosts(hosts, floor, only.length || args.includes("--door-runners") ? only : null).map((h) => ({ ...h, ...freeGb(h.sshHost) }));
  const v = floorVerdict(rows);
  if (args.includes("--json")) console.log(JSON.stringify({ ...v, rows }, null, 1));
  else console.log(v.lines.join("\n"));
  process.exitCode = v.ok ? 0 : 1;
}
