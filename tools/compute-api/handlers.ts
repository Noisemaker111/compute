// handlers.ts: the implementation of every typed operation in spec.ts. `Handlers` makes the compiler hold each one to its
// spec: it takes that operation's input type and must return its output type. A handler returns data and never prints;
// `print` (optional) turns the output into lines for a person, and the CLI prints JSON when there is none or --json.
// Handlers reach the pool through compute.mjs and tools/compute-pool, already loaded by the time one runs.
import type { InputOf, OpName, OutputOf } from "./spec.ts";

export class ApiError extends Error {
  code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

/** What a handler may use besides its input: a line to the person (stderr in the CLI, the server log under MCP). */
export interface Ctx {
  say(line: string): void;
}

type Handler<N extends OpName> = {
  run(input: InputOf<N>, ctx: Ctx): Promise<OutputOf<N>>;
  /** Lines for a person; may print itself and return nothing. */
  print?(out: OutputOf<N>, input: InputOf<N>): string[] | void | Promise<void>;
  /** The CLI's exit code for a successful run (default 0). */
  exit?(out: OutputOf<N>): number;
};
export type Handlers = { [N in OpName]: Handler<N> };

// Plain-JS modules without declarations: typed as any at this seam.
const cli = (): Promise<any> => import("../compute.mjs" as string);
const pool = (m: string): Promise<any> => import(`../compute-pool/${m}` as string);

/** A single word can be a complete shell line. Multiple words are arguments,
 * including spaces and operators. Windows fleet workers run through cmd.exe. */
export async function nodeCommand(cmd: string[], windows: boolean): Promise<string> {
  if (cmd.length === 1) return cmd[0];
  if (!windows) return (await pool("remote.mjs")).commandLine(cmd);
  const { windowsCommandLine } = await pool("supervise.mjs");
  try {
    return windowsCommandLine(cmd);
  } catch (e) {
    throw new ApiError((e as Error).message, 2);
  }
}

async function hub() {
  const h = await pool("hub.mjs");
  const cfg = h.loadHubConfig();
  if (!cfg) throw new ApiError(`no fleet hub configured (${h.hubConfigFile()} missing)`, 69);
  return { h, cfg };
}

// ---------- routing ----------

async function routingState() {
  const { h, cfg } = await hub();
  const [fleet, policy] = await Promise.all([h.hubFetch(cfg, "/api/fleet"), h.getRouting(cfg)]);
  if (policy === null) throw new ApiError("this hub is older than routing priority; deploy compute-fleet first");
  return { h, cfg, policy, nodes: Array.isArray(fleet.nodes) ? fleet.nodes : [] };
}

/** The policy plus the full order in effect, with each place's label: what `compute routing` shows and MCP returns. */
async function routingView(policy: any, nodes: any[]): Promise<OutputOf<"routing.get">> {
  const c = await cli();
  const { mergeRoutingOrder } = await pool("place.mjs");
  const byId = new Map(nodes.map((n: any) => [`fleet:${n.id}`, n]));
  const off = new Set<string>(policy?.disabled ?? []);
  const places = (kind: "cpu" | "gpu") =>
    (mergeRoutingOrder(c.routingKeys(kind, nodes), kind === "gpu" ? policy?.gpuOrder : policy?.cpuOrder) as string[]).map((key) => {
      const n = byId.get(key);
      const note = kind === "gpu" && key === "pc" ? "only jobs that ask for the RTX 3070" : n && !n.online ? "offline" : undefined;
      return { key, label: n ? String(n.label) : String(c.placeLabel(key)), off: off.has(key), ...(note ? { note } : {}) };
    });
  const p = { cpuOrder: policy?.cpuOrder ?? [], gpuOrder: policy?.gpuOrder ?? [], disabled: policy?.disabled ?? [], updatedAt: policy?.updatedAt ?? new Date(0).toISOString() };
  return { policy: p, cpu: places("cpu"), gpu: places("gpu") };
}

function routingLines(v: OutputOf<"routing.get">): string[] {
  const lines: string[] = [];
  for (const kind of ["cpu", "gpu"] as const) {
    const ranked = kind === "gpu" ? v.policy.gpuOrder : v.policy.cpuOrder;
    lines.push(`${kind.toUpperCase()} priority${ranked.length ? "" : " (built-in order)"}:`);
    v[kind].forEach((p, i) => lines.push(`  #${i + 1}  ${p.key.padEnd(28)} ${p.label}${p.off ? "  OFF" : p.note ? `  (${p.note})` : ""}`));
  }
  if (Date.parse(v.policy.updatedAt) > 0) lines.push(`Saved ${new Date(v.policy.updatedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })} (local time)`);
  return lines;
}

/** One routing edit, through the same priorityEdit the old verb used, saved with one PUT. */
async function routingEdit(args: string[]) {
  const { h, cfg, policy, nodes } = await routingState();
  const c = await cli();
  let edit;
  try {
    edit = c.priorityEdit(args, policy, nodes);
  } catch (e) {
    throw new ApiError((e as Error).message, 2);
  }
  return routingView(await h.putRouting(cfg, edit), nodes);
}

// ---------- nodes ----------

const nodeOut = (n: any): OutputOf<"node.limits.get"> => ({
  id: n.id,
  label: n.label,
  online: Boolean(n.online),
  hardware: n.hardware,
  limits: n.limits,
  ...(n.pairedFriend ? { pairedFriend: true } : {}),
  ...(n.hostAccess ? { hostAccess: n.hostAccess } : {}),
});

async function fleetNodes() {
  const { h, cfg } = await hub();
  const fleet = await h.hubFetch(cfg, "/api/fleet");
  return { h, cfg, nodes: (fleet.nodes ?? []) as any[] };
}

/** A node by id, else by label (case-insensitive); an unknown or ambiguous name is an error naming the choices. */
export function findNode(nodes: any[], ref: string) {
  const byId = nodes.find((n) => n.id === ref);
  if (byId) return byId;
  const byLabel = nodes.filter((n) => String(n.label).toLowerCase() === ref.toLowerCase());
  if (byLabel.length === 1) return byLabel[0];
  const known = nodes.map((n) => `${n.id} (${n.label})`).join(", ") || "none";
  throw new ApiError(byLabel.length ? `"${ref}" names ${byLabel.length} machines; use an id: ${known}` : `no machine "${ref}"; known: ${known}`, 2);
}

function nodeLines(n: OutputOf<"node.limits.get">): string[] {
  const hw = n.hardware;
  const l = n.limits;
  const hostTag =
    n.hostAccess?.enabled && n.hostAccess.expiresAt
      ? (() => {
          const leftMin = Math.max(0, Math.ceil((Date.parse(n.hostAccess.expiresAt) - Date.now()) / 60_000));
          return `  [FULL PC ACCESS: ${leftMin}m left${n.hostAccess.autoRevoke ? ", auto-revoke" : ""}]`;
        })()
      : n.pairedFriend
        ? "  [sandboxed]"
        : "";
  return [
    `${n.label}  ${n.id}  ${n.online ? "online" : "offline"}${hostTag}  ${hw.cores} cores, ${hw.ramTotalGb} GB RAM, ${hw.diskTotalGb} GB disk${hw.gpuName ? `, ${hw.gpuName}` : ""}`,
    `  allowance: ${l.enabled ? "on" : "PAUSED"}, ${l.maxCores} cores, ${l.maxRamGb} GB RAM, ${l.maxCpuPct}% CPU, ${l.maxDiskGb} GB disk (keeps ${l.minFreeDiskGb} GB free), GPU ${l.gpuMode}`,
  ];
}

async function patchLimits(h: any, cfg: any, id: string, patch: Record<string, unknown>) {
  const r = await h.hubFetch(cfg, `/api/nodes/${encodeURIComponent(id)}/limits`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) });
  if (!r?.node) throw new ApiError(`hub did not take the limits: ${JSON.stringify(r).slice(0, 200)}`);
  return nodeOut(r.node);
}

// ---------- the table ----------

export const handlers: Handlers = {
  "routing.get": {
    async run() {
      const { policy, nodes } = await routingState();
      return routingView(policy, nodes);
    },
    print: routingLines,
  },
  "routing.set": { run: (i) => routingEdit(["set", i.kind, ...i.places]), print: routingLines },
  "routing.move": { run: (i) => routingEdit(["move", i.kind, i.place, String(i.position)]), print: routingLines },
  "routing.off": { run: (i) => routingEdit(["off", ...i.places]), print: routingLines },
  "routing.on": { run: (i) => routingEdit(["on", ...i.places]), print: routingLines },
  "routing.reset": { run: () => routingEdit(["reset"]), print: routingLines },

  "node.list": {
    async run() {
      const { nodes } = await fleetNodes();
      return { nodes: nodes.map(nodeOut) };
    },
    print: (o) => (o.nodes.length ? o.nodes.flatMap(nodeLines) : ["No machines joined (compute node add <ssh-host>)."]),
  },
  "node.limits.get": {
    async run(i) {
      const { nodes } = await fleetNodes();
      return nodeOut(findNode(nodes, i.node));
    },
    print: nodeLines,
  },
  "node.limits.set": {
    async run(i) {
      const { h, cfg, nodes } = await fleetNodes();
      const n = findNode(nodes, i.node);
      const { node: _n, json: _j, ...patch } = i;
      if (!Object.keys(patch).length) throw new ApiError("say what to change: --dedicated, --max-cores, --max-ram-gb, --max-cpu-pct, --enabled ...", 2);
      return patchLimits(h, cfg, n.id, patch);
    },
    print: nodeLines,
  },
  "node.add": {
    async run(i, ctx) {
      const { enrol } = await import("./enrol.ts");
      return enrol(i, ctx);
    },
    print: (o) => [
      ...o.steps.map((s) => `${s.ok ? "ok  " : "FAIL"} ${s.step.padEnd(10)} ${s.detail}`),
      ...(o.node ? nodeLines(o.node) : []),
    ],
    exit: (o) => (o.steps.every((s) => s.ok) ? 0 : 1),
  },
  "node.remove": {
    async run(i) {
      const { h, cfg, nodes } = await fleetNodes();
      const n = findNode(nodes, i.node);
      await h.hubFetch(cfg, `/api/nodes/${encodeURIComponent(n.id)}`, { method: "DELETE" });
      return { removed: n.id };
    },
    print: (o) => [`Removed ${o.removed} from the fleet (a worker still running there joins again as a new machine).`],
  },
  "node.run": {
    async run(i, ctx) {
      const { cfg, nodes } = await fleetNodes();
      const n = findNode(nodes, i.node);
      if (!n.online) throw new ApiError(`machine "${n.label}" (${n.id}) is offline`, 69);
      const activeHost = Boolean(n.hostAccess?.enabled && n.hostAccess.expiresAt && Date.parse(n.hostAccess.expiresAt) > Date.now());
      const useHostAccess = i.sandbox ? false : i.hostAccess === true ? true : activeHost;
      if (i.hostAccess === true && n.pairedFriend && !activeHost) {
        throw new ApiError(`full PC host access is not active (or timer expired) on "${n.label}" (${n.id})`, 2);
      }
      const { runOnFleetNode } = await pool("job.mjs");
      const { nodeOs } = await pool("place.mjs");
      const cmdStr = await nodeCommand(i.cmd, nodeOs(n) === "windows");
      const outLines: string[] = [];
      const errLines: string[] = [];
      const timeoutMs = Math.max(1, Number(i.timeoutSec ?? 120)) * 1000;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const res = await runOnFleetNode(
          cfg,
          n.id,
          `node-run:${n.id}`,
          cmdStr,
          {
            out: (line: string) => {
              outLines.push(line);
              if (!i.json) console.log(line);
            },
            err: (line: string) => {
              errLines.push(line);
              if (!i.json) console.error(line);
            },
            info: (line: string) => {
              errLines.push(line);
              ctx.say(line);
            },
          },
          ac.signal,
          { hostAccess: useHostAccess },
        );
        return {
          nodeId: n.id,
          label: n.label,
          hostAccess: useHostAccess,
          exitCode: Number.isInteger(res.code) ? res.code : 1,
          runMs: res.runMs != null ? Math.round(res.runMs) : null,
          stdout: outLines.join("\n"),
          stderr: errLines.join("\n"),
        };
      } finally {
        clearTimeout(timer);
      }
    },
    print: () => undefined,
    exit: (o) => o.exitCode,
  },
  "pair.mint": {
    async run() {
      const { h, cfg } = await hub();
      return await h.hubFetch(cfg, "/api/pair/mint", { method: "POST", body: "{}" });
    },
    print: (o) => [
      `Pairing code: ${o.code.slice(0, 3)} ${o.code.slice(3)}  (expires in ${o.ttlSeconds}s, single-use, ${o.maxAttempts} tries max)`,
    ],
  },
  "pair.list": {
    async run() {
      const { h, cfg } = await hub();
      const res = await h.hubFetch(cfg, "/api/pair/devices");
      const devices = Array.isArray(res?.devices) ? res.devices : [];
      return {
        devices: devices.map((d: any) => ({
          deviceId: String(d.deviceId),
          label: String(d.label),
          createdAt: String(d.createdAt),
          online: Boolean(d.online),
          ...(d.hostAccessExpiresAt ? { hostAccessExpiresAt: String(d.hostAccessExpiresAt), hostAccessAutoRevoke: Boolean(d.hostAccessAutoRevoke) } : {}),
        })),
      };
    },
    print: (o) =>
      o.devices.length
        ? o.devices.map((d) => {
            const host =
              d.hostAccessExpiresAt && Date.parse(d.hostAccessExpiresAt) > Date.now()
                ? `  FULL PC ACCESS (${Math.max(0, Math.ceil((Date.parse(d.hostAccessExpiresAt) - Date.now()) / 60_000))}m left${d.hostAccessAutoRevoke ? ", auto-revoke" : ""})`
                : "  sandboxed";
            return `${d.label}  ${d.deviceId}  ${d.online ? "online" : "offline"}${host}`;
          })
        : ["No paired PCs."],
  },
  "pair.revoke": {
    async run(i) {
      const { h, cfg } = await hub();
      const res = await h.hubFetch(cfg, "/api/pair/devices");
      const devices = Array.isArray(res?.devices) ? res.devices : [];
      const match =
        devices.find((d: any) => d.deviceId === i.device) ??
        devices.find((d: any) => String(d.label).toLowerCase() === i.device.toLowerCase());
      const deviceId = match ? String(match.deviceId) : i.device;
      await h.hubFetch(cfg, "/api/pair/revoke", { method: "POST", body: JSON.stringify({ deviceId }) });
      return { revoked: deviceId };
    },
    print: (o) => [`Revoked paired device ${o.revoked}.`],
  },

  "credits.list": {
    async run(i) {
      const c = await cli();
      const cap = await pool("capacity.mjs");
      const co = await pool("cost-order.mjs");
      let ledger;
      let enrolledHosts: Array<{ alias: string; key: string }> = [];
      if (i.fast) {
        ledger = cap.refreshCapacity({}, { save: false });
        enrolledHosts = (ledger.rows ?? []).filter((r: any) => r.kind === "flat" && r.enrolled && r.fleetNodeId).map((r: any) => ({ alias: r.alias, key: `fleet:${r.fleetNodeId}` }));
      } else {
        const st = await pool("state-dir.mjs");
        const boatM = await pool("boat.mjs");
        const cost = await pool("cost.mjs");
        const blocked = st.isRealCloudBlocked();
        const [colab, gcp, boat, cloudflare, fleet, hostsMod] = await Promise.all([
          c.probeColab({}),
          c.statusGcp(false),
          blocked ? null : boatM.probeBoat().then((b: unknown) => (c.writeBoatStatusCache(b), b)),
          cost.probeCloudflare({}),
          c.probeFleetHub(),
          import("../compute-pool/hosts.ts" as string).catch(() => null),
        ]);
        const hosts = hostsMod ? hostsMod.loadHosts() : [];
        enrolledHosts = co.enrolledHostsFrom(hosts, fleet?.nodes ?? []);
        const enrolled = new Set(enrolledHosts.map((e) => e.alias));
        const ai = blocked ? null : cap.readAiUsage();
        const usage = (await pool("cost.mjs")).readUsage();
        ledger = cap.refreshCapacity({ boat, colab, gcp, cloudflare, hosts, nextRenewal: hostsMod?.nextRenewal, enrolled: (h: any) => enrolled.has(h.alias), ai, usageRows: usage });
        if (ai?.error) ledger.aiError = ai.error;
      }
      const order = co.costOrder(ledger, { enrolledHosts });
      const cpuKeys = ["vps", "boat", ...enrolledHosts.map((e) => e.key), "colab", "pc", "gcp"];
      return {
        rows: ledger.rows,
        useItOrLoseIt: cap.warnings(ledger),
        placeOrder: { cpu: co.rankKeys(cpuKeys, order?.cpu ?? {}), gpu: co.rankKeys(["colab", "pc", "gcp"], order?.gpu ?? {}) },
        ...(ledger.aiError ? { aiError: String(ledger.aiError) } : {}),
      };
    },
    async print(o) {
      const cap = await pool("capacity.mjs");
      for (const l of cap.creditLines({ rows: o.rows })) console.log(l);
      console.log("");
      for (const kind of ["cpu", "gpu"] as const) {
        const r = o.placeOrder[kind] as { keys: string[]; why: Record<string, string> };
        console.log(`${kind.toUpperCase()} cost order (before the owner's routing priority and live load): ${r.keys.join(" > ")}`);
        for (const k of r.keys) if (r.why[k]) console.log(`  ${k}: ${r.why[k]}`);
      }
      if (o.aiError) console.log(`AI plans not refreshed: ${o.aiError}`);
    },
  },
  "credits.set": {
    async run(i) {
      const cap = await pool("capacity.mjs");
      const ledger = cap.setManualRows([{ ...i.row, id: i.id }]);
      return { saved: 1, rows: ledger.rows.length, file: cap.capacityFile() };
    },
    print: (o) => [`compute credits: ${o.saved} manual row(s) saved (${o.rows} rows in ${o.file})`],
  },
  "credits.import": {
    async run(i) {
      const { readFileSync } = await import("node:fs");
      const cap = await pool("capacity.mjs");
      let j;
      try {
        j = JSON.parse(readFileSync(i.file, "utf8"));
      } catch (e) {
        throw new ApiError(`${i.file}: ${(e as Error).message}`, 2);
      }
      const rows = Array.isArray(j) ? j : j.rows;
      if (!Array.isArray(rows)) throw new ApiError(`${i.file}: an array of rows, or { rows: [...] }`, 2);
      if (Array.isArray(j?.gcpAnchors)) for (const a of j.gcpAnchors) cap.recordGcpAnchor(a);
      const ledger = cap.setManualRows(rows);
      return { saved: rows.length, rows: ledger.rows.length, file: cap.capacityFile() };
    },
    print: (o) => [`compute credits: ${o.saved} manual row(s) saved (${o.rows} rows in ${o.file})`],
  },

  status: {
    async run(i) {
      const t0 = performance.now();
      const snap = await (await cli()).gatherSnapshot({ fast: Boolean(i.fast), localOnly: Boolean(i.local) });
      return { elapsedMs: Math.round(performance.now() - t0), ...snap };
    },
    async print(o) {
      (await cli()).printStatus(o, o.elapsedMs);
    },
  },
  top: {
    async run(i) {
      const top = await pool("top.mjs");
      const local = process.platform === "linux" && (i.host === undefined || i.host === "here");
      if (process.platform === "win32" && (i.host === undefined || i.host === "pc")) {
        const pc = await pool("pc-top.mjs");
        const hist = await pc.fetchPcHistory({});
        if (!hist) throw new ApiError("the PC meter is not running; `compute top start` starts it (`compute top install` also at logon); `compute top vps` shows the VPS.", 3);
        if (i.check) {
          const ceilingPct = (await pool("host-guard.mjs")).winJobLimits()?.cpuPct ?? 35;
          const verdict = pc.saturationVerdict(pc.pcHourReport(hist), { remoteIdleCores: await (await cli()).remoteIdleCores(), ceilingPct });
          if (!verdict) throw new ApiError("the PC meter has no full minute yet; NOT RUN", 3);
          return { host: "pc", report: { check: verdict } };
        }
        return { host: "pc", report: { pc: true, ...(pc.pcHourReport(hist, { top: i.units ?? 12 }) ?? {}), probe: hist.probe } };
      }
      if (local) return { host: "here", report: await top.localReport({ window: i.window ?? 2 }) };
      const c = await cli();
      const host = i.host === undefined || i.host === "vps" ? (await pool("place.mjs")).VPS_SSH : i.host;
      (await pool("state-dir.mjs")).assertCloudAllowed("ssh", `compute top ${host}`);
      const { spawnSync } = await import("node:child_process");
      const r = spawnSync("ssh", ["-o", "BatchMode=yes", host, `compute top --json --window ${i.window ?? 2}`], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
      if (r.status !== 0) throw new ApiError(`ssh ${host} failed (exit ${r.status}): ${(r.stderr || "").trim().split("\n").pop()}`);
      void c;
      const parsed = JSON.parse(r.stdout);
      // A box running this API answers { host, report }; an older one answers the bare report.
      return { host: i.host ?? "vps", report: parsed.report ?? parsed };
    },
    exit: (o) => ((o.report as any).check?.ok === false ? 1 : 0),
    async print(o, i) {
      if ((o.report as any).check) {
        console.log((o.report as any).check.lines.join("\n"));
        return;
      }
      if ((o.report as any).pc) {
        const pc = await pool("pc-top.mjs");
        console.log(pc.formatPcHour(o.report));
        return;
      }
      const top = await pool("top.mjs");
      console.log(top.formatReport(o.report, { units: i.units ?? 12, label: o.host === "here" ? "" : o.host }));
    },
  },
  pick: {
    async run(i) {
      const c = await cli();
      const need = i.need ?? "cpu";
      if (need === "thread") {
        const { placeThread, readT3EnvironmentLinks } = await pool("place-unified.mjs");
        const snap = await c.gatherSnapshot({ fast: true });
        const d = placeThread("cpu", {
          ...snap,
          fleetNodes: snap.fleet?.nodes ?? snap.fleetNodes ?? [],
          vpsNode: c.findVpsNode(snap.fleet?.nodes ?? snap.fleetNodes ?? []),
          t3Links: readT3EnvironmentLinks(),
        });
        return { need, place: String(d.target ?? "none"), ready: Boolean(d.ready), lines: [`Why: ${d.reason}`, `How: ${d.how}`], decision: d };
      }
      const legacy: Record<string, string> = { "local-gpu": "rtx3070" };
      const lines: string[] = [];
      const o = c.withRepoProfile(c.parseRunArgs(["--dry-run", "--need", legacy[need] || need, "--", "true"]));
      const { loadHubConfig } = await pool("hub.mjs");
      const r = await c.runWithRetry(o, { signal: c.installSignalHandlers(), hubCfg: loadHubConfig(), sink: { err: (s: string) => lines.push(s.replace(/\n$/, "")), out: () => {} } });
      return { need, place: r.place ?? null, ready: r.code === 0, lines: lines.map((l) => l.replace(/^(\[[^\]]*\]|\S+)\s*compute: /, "")) };
    },
    print: (o) => (o.need === "thread" ? [`PICK [thread] -> ${String(o.place).toUpperCase()} (${o.ready ? "READY" : "HOLD"})`, ...o.lines.map((l) => `  ${l}`)] : o.lines),
    exit: (o) => (o.ready ? 0 : o.need === "thread" ? 2 : 69),
  },
  why: {
    async run(i) {
      const { findDecision } = await pool("decisions.mjs");
      const d = findDecision(i.job ?? "last");
      if (!d) throw new ApiError(`no decision logged for ${i.job && i.job !== "last" ? i.job : "any job"} yet (jobs log one each to ~/.compute-fleet/decisions.jsonl)`);
      return d;
    },
    async print(d) {
      const { formatWhy } = await pool("decisions.mjs");
      for (const l of formatWhy(d)) console.log(l);
    },
  },
  ps: {
    async run() {
      const h = await pool("hub.mjs");
      const { readLiveJobs } = await pool("live.mjs");
      const cfg = h.loadHubConfig();
      const live = readLiveJobs();
      let hubError: string | undefined = cfg ? undefined : `fleet hub not configured (${h.hubConfigFile()} missing)`;
      const leases = cfg ? await h.listLeases(cfg).catch((e: Error) => ((hubError = `lease registry unreachable (${e.message})`), [])) : [];
      const running = live.filter((j: any) => j.status === "running");
      return {
        leases: leases.map((l: any) => ({ ...l, live: live.find((j: any) => j.id === l.id) ?? null })),
        local: running.filter((j: any) => !leases.some((l: any) => l.id === j.id)),
        ...(hubError ? { hubError } : {}),
      };
    },
    async print(o) {
      const { psLines } = await pool("live.mjs");
      if (o.hubError) console.error(`compute ps: ${o.hubError}; showing jobs started on this machine only`);
      const lines = psLines(o.leases, [...o.leases.map((l) => l.live).filter(Boolean), ...o.local]);
      console.log(lines.length ? lines.join("\n") : "No pool jobs running.");
    },
  },
  stop: {
    async run(i) {
      const { stopLocalJob } = await pool("live.mjs");
      const local = await stopLocalJob(i.job).catch((e: Error) => { throw new ApiError(e.message); });
      if (local) return local;
      const { h, cfg } = await hub();
      try {
        const r = await h.stopLease(cfg, i.job);
        return { job: i.job, place: String(r.lease.place) };
      } catch (e) {
        throw new ApiError((e as Error).message);
      }
    },
    print: (o) => [o.code != null
      ? `${o.job} exited on ${o.place} with code ${o.code}.`
      : `Asked ${o.job} on ${o.place} to stop. Exit is not yet confirmed.`],
  },
  collect: {
    async run(i) {
      const { collectRun } = await pool("runs.mjs");
      const { loadHubConfig } = await pool("hub.mjs");
      const path = await import("node:path");
      const out: string[] = [];
      const err: string[] = [];
      let r: any;
      try {
        r = await collectRun(i.job, { to: i.to ? path.resolve(i.to) : null, cfg: loadHubConfig(), out: (l: string) => out.push(l), err: (l: string) => err.push(l) });
      } catch (e) {
        throw new ApiError((e as Error).message);
      }
      if (r.missing) throw new ApiError(`${i.job}: ${r.missing}`);
      const why = r.meta?.why ? `${r.meta.by}: ${r.meta.why}` : null;
      return { job: i.job, code: r.code ?? null, from: r.from, files: r.files, dest: r.dest, kept: r.kept, dir: r.dir, why, out, err };
    },
    print(o) {
      for (const l of o.out) process.stdout.write(`${l}\n`);
      for (const l of o.err) process.stderr.write(`${l}\n`);
      const say = (l: string) => process.stderr.write(`compute: ${l}\n`);
      say(`${o.job} from ${o.from}${o.why ? ` (${o.why})` : ""}: ${o.code == null ? "no exit record (it was stopped or lost before it ended)" : `exit ${o.code}`}`);
      if (o.files.length) say(`${o.files.length} output file(s) in ${o.dest}: ${o.files.slice(0, 8).join(", ")}${o.files.length > 8 ? ", ..." : ""}`);
      if (o.kept) say(`paths auto-back left were kept on the place in ${o.kept}`);
    },
    exit: (o) => o.code ?? 1,
  },
};
