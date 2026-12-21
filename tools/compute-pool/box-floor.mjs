// box-floor — fails when a pool box sits under its disk floor.
//
//   node tools/compute-pool/box-floor.mjs [--floor GB] [--json]
//
// Reads every host in ~/.compute-fleet/hosts.json that has an sshHost and isn't "gone", asks it for free space on / and on
// its compute cache, and exits 1 if any is under its floor (the host's diskFloorGb, else --floor, else 40 GB: the floor
// the game repo's parity runs refuse below). Unreachable hosts are reported, not failed. 2026-12-21: 138 GB of idle Rust target
// dirs left a fleet box at 36 GB and every land of the game repo waited on it; remote.mjs cargo_prune now evicts them.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_FLOOR_GB = 40;

/** Hosts to check from a hosts.json value. */
export function floorHosts(hosts, floorGb = DEFAULT_FLOOR_GB) {
  const list = Array.isArray(hosts) ? hosts : (hosts?.hosts ?? []);
  return list.filter((h) => h?.sshHost && h.status !== "gone").map((h) => ({ alias: h.alias ?? h.sshHost, sshHost: h.sshHost, floorGb: Number(h.diskFloorGb) || floorGb }));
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
  const hosts = JSON.parse(readFileSync(path.join(os.homedir(), ".compute-fleet", "hosts.json"), "utf8"));
  const rows = floorHosts(hosts, floor).map((h) => ({ ...h, ...freeGb(h.sshHost) }));
  const v = floorVerdict(rows);
  if (args.includes("--json")) console.log(JSON.stringify({ ...v, rows }, null, 1));
  else console.log(v.lines.join("\n"));
  process.exitCode = v.ok ? 0 : 1;
}
