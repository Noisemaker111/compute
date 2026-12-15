// enrol.ts: `compute node add <ssh-host> [--dedicated]`, a Linux server joined to the fleet with nothing done by hand.
// Steps, each safe to repeat: probe the box over ssh; bake the toolchains every repo declares (toolchains.ts, the same
// union `compute toolchains` shows), so Node is there before the worker needs it; run the hub's own install.sh there
// (a systemd user service with linger, named from the ssh alias); give a dedicated server the whole machine through the
// hub's limits route; save the probed facts (facts.mjs, when this checkout has it).
import { spawn } from "node:child_process";
import path from "node:path";
import { ApiError, type Ctx, findNode } from "./handlers.ts";
import type { InputOf, OutputOf } from "./spec.ts";

type Step = { step: string; ok: boolean; detail: string };
export type Exec = (host: string, script: string, env?: Record<string, string>) => Promise<{ code: number; out: string; err: string }>;

/** `ssh -o BatchMode=yes <host> bash -s` with the script (and any secrets, as exports) on stdin, never on a command line. */
export const sshExec: Exec = async (host, script, env = {}) => {
  const st: any = await import("../compute-pool/state-dir.mjs" as string);
  st.assertCloudAllowed("ssh", `compute node add ${host}`);
  return new Promise((resolve) => {
    const c = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host, "bash -s"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("error", (e) => resolve({ code: 127, out, err: e.message }));
    c.on("close", (code) => resolve({ code: code ?? 1, out, err }));
    const exports = Object.entries(env).map(([k, v]) => `export ${k}=${JSON.stringify(v)}`).join("\n");
    c.stdin.end(`${exports}\n${script}\n`);
  });
};

/** Facts the enrol needs before it changes anything. Exported for tests. */
export const PROBE = `set +e
echo "user=$(id -un)"
echo "hostname=$(hostname)"
echo "threads=$(nproc 2>/dev/null)"
echo "node=$(node --version 2>/dev/null)"
echo "systemd_user=$(systemctl --user show-environment >/dev/null 2>&1 && echo yes || echo no)"
echo "linger=$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)"
echo "sudo=$(sudo -n true 2>/dev/null && echo yes || echo no)"
echo "worker_id=$(node -e 'try{process.stdout.write(require(process.argv[1]).nodeId||"")}catch{}' "$HOME/.compute-worker/config.json" 2>/dev/null)"
echo "service=$(systemctl --user is-active compute-worker.service 2>/dev/null)"`;

export function parseKv(text: string): Record<string, string> {
  return Object.fromEntries(text.split(/\r?\n/).map((l) => /^(\w+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m![1], m![2].trim()]));
}

export async function enrol(i: InputOf<"node.add">, ctx: Ctx, { exec = sshExec, bake = runBake }: { exec?: Exec; bake?: typeof runBake } = {}): Promise<OutputOf<"node.add">> {
  const steps: Step[] = [];
  const add = (step: string, ok: boolean, detail: string) => (steps.push({ step, ok, detail }), ctx.say(`${step}: ${detail}`), ok);
  const name = i.name || i.host;
  const h: any = await import("../compute-pool/hub.mjs" as string);
  const cfg = h.loadHubConfig();
  if (!cfg?.joinToken) throw new ApiError(`no fleet hub with a join token configured (${h.hubConfigFile()})`, 69);

  // 1. What the box is now.
  const p = await exec(i.host, PROBE);
  const facts = parseKv(p.out);
  if (p.code !== 0 || !facts.user) {
    add("probe", false, `ssh ${i.host} failed (exit ${p.code}): ${p.err.trim().split("\n").pop() ?? ""}`);
    return { host: i.host, node: null, steps, facts };
  }
  add("probe", true, `${facts.user}@${facts.hostname}, ${facts.threads} threads, node ${facts.node || "missing"}, user systemd ${facts.systemd_user}, linger ${facts.linger || "no"}${facts.worker_id ? `, worker ${facts.worker_id} (${facts.service || "not a service"})` : ", no worker yet"}`);

  // 2. Toolchains first: the worker itself needs Node, and every job needs what the repos declare.
  if (i.bake === false) add("bake", true, "skipped (--no-bake)");
  else {
    const b = await bake(i.host, { apply: !i.dryRun });
    add("bake", b.ok, b.detail);
    // Only the worker's own runtime blocks enrolment. A tool still missing is in the box's probed facts, so placement
    // sends jobs that need it elsewhere (or provisions it) instead of the box sitting idle outside the pool.
    if (!b.ok && !i.dryRun && !facts.node) return { host: i.host, node: null, steps, facts };
  }

  // 3. The worker, as a service, through the hub's own install.sh (the same script a person's curl | bash runs).
  let nodeId = facts.worker_id || "";
  if (i.dryRun) add("worker", true, `would run ${cfg.hubUrl}/install.sh as ${facts.user} (name ${name}${i.dedicated ? ", dedicated" : ""})`);
  else {
    const env: Record<string, string> = { COMPUTE_TOKEN: cfg.joinToken, COMPUTE_HUB: cfg.hubUrl, COMPUTE_NODE_NAME: name, ...(i.dedicated ? { COMPUTE_DEDICATED: "1" } : {}) };
    const r = await exec(i.host, `set -o pipefail\ncurl -fsSL "$COMPUTE_HUB/install.sh" | bash`, env);
    const id = /^NODE_ID=(\S+)/m.exec(r.out)?.[1];
    if (r.code !== 0 || !id) {
      add("worker", false, `install.sh exit ${r.code}: ${(r.err || r.out).trim().split("\n").slice(-3).join(" | ")}`);
      return { host: i.host, node: null, steps, facts };
    }
    nodeId = id;
    add("worker", true, `${id} runs as a user service${/Replaced older unit|Stopped a worker/.test(r.out) ? " (replaced an older worker setup)" : ""}`);
  }

  // 4. The hub's record: same node, its name, and for a dedicated server the whole machine.
  let node: OutputOf<"node.add">["node"] = null;
  const fleet = await h.hubFetch(cfg, "/api/fleet");
  const known = nodeId ? (fleet.nodes ?? []).find((n: any) => n.id === nodeId) : null;
  if (!known) add("hub", Boolean(i.dryRun), i.dryRun ? "a new machine (no worker yet)" : `${nodeId} is not on the hub yet`);
  else if (i.dryRun) {
    node = { id: known.id, label: known.label, online: Boolean(known.online), hardware: known.hardware, limits: known.limits };
    add("hub", true, `${known.id} (${known.label})${i.dedicated ? ", would get the whole machine" : ""}`);
  } else {
    const r = await h.hubFetch(cfg, `/api/nodes/${encodeURIComponent(known.id)}/limits`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(i.dedicated ? { dedicated: true } : {}),
    });
    const n = r?.node ?? findNode(fleet.nodes, known.id);
    node = { id: n.id, label: n.label, online: Boolean(n.online), hardware: n.hardware, limits: n.limits };
    const l = n.limits;
    add("hub", n.label === name && (!i.dedicated || l.maxCores === n.hardware.cores), `${n.id} "${n.label}", ${l.maxCores}/${n.hardware.cores} cores, ${l.maxRamGb}/${n.hardware.ramTotalGb} GB RAM, ${l.maxCpuPct}% CPU`);
  }

  // 5. Probed facts, keyed by the fleet id, for placement (facts.mjs; absent in a checkout from before it).
  // An optional import by URL: facts.mjs is S3's and may not be in this checkout yet; once it is, vpsFiles ships it with
  // every other compute-pool/*.mjs.
  const fm: any = await import(new URL("../compute-pool/facts.mjs", import.meta.url).href).catch(() => null);
  if (!fm) add("facts", true, "skipped: this checkout has no facts.mjs yet");
  else if (!nodeId) add("facts", true, "skipped: no node id yet");
  else {
    const fp = await exec(i.host, fm.PROBE_SH);
    if (fp.code !== 0) add("facts", false, `probe exit ${fp.code}`);
    else {
      const f = fm.parseProbe(fp.out, { persists: true, source: `compute node add ${i.host}`, key: `fleet:${nodeId}` });
      const file = i.dryRun ? "(dry run, not saved)" : fm.saveProbe(`fleet:${nodeId}`, f);
      add("facts", true, `${fm.describeFacts(f)} -> ${file}`);
    }
  }
  return { host: i.host, node, steps, facts };
}

/** `compute toolchains bake vps --host <host> [--apply]`: the fleet union baked as that host's own login. */
export async function runBake(host: string, { apply }: { apply: boolean }): Promise<{ ok: boolean; detail: string }> {
  const script = path.join(import.meta.dirname, "..", "compute-pool", "toolchains.ts");
  return new Promise((resolve) => {
    const c = spawn(process.platform === "win32" ? "bun.exe" : "bun", [script, "bake", "vps", "--host", host, ...(apply ? ["--apply"] : [])], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("error", (e) => resolve({ ok: false, detail: `could not start bun (${e.message})` }));
    c.on("close", (code) => {
      const last = out.trim().split("\n").filter((l) => /bake vps|missing|nothing to bake|0 missing/i.test(l)).pop() ?? out.trim().split("\n").pop() ?? "";
      resolve({ ok: code === 0, detail: `${apply ? "" : "dry run: "}${last.slice(0, 300)}` });
    });
  });
}
