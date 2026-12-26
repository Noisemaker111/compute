// spec.ts: every `compute` operation, defined once. A typed operation has a name (its MCP tool and `compute call` name), a
// CLI path, an input and output schema (schema.ts: JSON Schema that is also the TypeScript type), and where it runs. Its
// handler lives in handlers.ts, typed against this file (`Handlers`), the contract-then-router split of ts-rest and oRPC.
// The CLI (cli.ts), the MCP server (mcp.ts), `compute help all` and docs/cli.md are all generated from this list.
// A `legacy` entry is a verb not yet given a typed input: it is listed here (so its help has one home) and still parses its
// own argv in compute.mjs. Each one moves to typed as it is touched.
//
// This file stays cheap to import (schemas and strings, no handlers): compute.mjs reads it on every run to route argv.
// The hub's own types (compute-fleet/shared/types.ts, through tsconfig's "@fleet/types" path): types only, erased at runtime,
// so machines that run compute without the hub's source still load this file.
import type { NodeHardware, NodeLimits, RoutingPolicy } from "@fleet/types";
import { type Same, type Schema, type Static, t } from "./schema.ts";

/** Where an operation does its work. `here`: this machine. `hub`: the Fleet Hub's record (the same from any machine). `host`: the Linux box named by the input's `host` (over ssh; this machine when it is that box). */
export type RunsOn = "here" | "hub" | "host";
export type Group = "run" | "inspect" | "routing" | "machines" | "setup";

export interface OpSpec<I = any, O = any> {
  /** The MCP tool name and `compute call <name>`. */
  name: string;
  /** The CLI words: ["routing", "set"] is `compute routing set`. */
  path: string[];
  /** Other words that reach it (old verbs keep working): ["priority", "set"]. */
  aliases?: string[][];
  group: Group;
  summary: string;
  /** More help lines, shown under the summary. */
  details?: string[];
  input: Schema<I>;
  output: Schema<O>;
  /** Input fields taken by position, in order; the last may be a list (takes the rest). Every other field is a --flag. */
  args?: string[];
  /** Other flag spellings for a field: { "-n": "lines" }, or an old CLI's spelling. */
  flagAlias?: Record<string, string>;
  runsOn: RunsOn;
  /** Changes state (MCP readOnlyHint false). */
  mutates?: boolean;
  legacy?: undefined;
}

export interface LegacySpec {
  name: string;
  path: string[];
  group: Group;
  /** The help lines, each `compute ...` first line followed by indented continuation lines. */
  usage: string[];
  legacy: true;
}

export type Entry = OpSpec | LegacySpec;

const op = <const N extends string, I, O>(s: OpSpec<I, O> & { name: N }): OpSpec<I, O> & { name: N } => s;
const json = t.optional(t.boolean({ description: "Print the output as JSON (the MCP tool's structured result)" }));

// ---------- shared shapes, checked against the hub's own types ----------

export const RoutingPolicyS = t.object({
  cpuOrder: t.array(t.string(), { description: "Places ranked for CPU jobs (unranked ones follow in built-in order)" }),
  gpuOrder: t.array(t.string(), { description: "Places ranked for GPU jobs" }),
  disabled: t.array(t.string(), { description: "Places never used until switched back on" }),
  updatedAt: t.string(),
});
const _routing: Same<Static<typeof RoutingPolicyS>, RoutingPolicy> = true;

const PlaceS = t.object({
  key: t.string({ description: "vps, boat, colab, gcp, pc or fleet:<node id>" }),
  label: t.string(),
  off: t.boolean(),
  note: t.optional(t.string()),
});
export const RoutingViewS = t.object({
  policy: RoutingPolicyS,
  cpu: t.array(PlaceS, { description: "The full CPU order in effect, first place first" }),
  gpu: t.array(PlaceS, { description: "The full GPU order in effect" }),
});
const Kind = t.enum(["cpu", "gpu"] as const, { description: "Which order: cpu or gpu" });

export const NodeLimitsS = t.object({
  enabled: t.boolean(),
  maxCores: t.integer(),
  maxRamGb: t.integer(),
  explicitCores: t.optional(t.boolean()),
  explicitRamGb: t.optional(t.boolean()),
  maxDiskGb: t.integer(),
  minFreeDiskGb: t.integer(),
  gpuMode: t.enum(["off", "idle", "always"] as const),
  maxVramGb: t.integer(),
  maxGpuTempC: t.integer(),
  maxCpuPct: t.integer(),
  maxRamPct: t.optional(t.integer()),
  maxGpuPct: t.optional(t.integer()),
  profile: t.optional(t.enum(["away", "work", "gaming", "custom"] as const)),
  autoPauseOnGame: t.optional(t.boolean()),
});
const _limits: Same<Static<typeof NodeLimitsS>, NodeLimits> = true;

const HardwareS = t.object({
  hostname: t.string(),
  platform: t.string(),
  arch: t.string(),
  cores: t.integer(),
  cpuModel: t.optional(t.nullable(t.string())),
  physicalCores: t.optional(t.nullable(t.integer())),
  ramTotalGb: t.number(),
  ramModel: t.optional(t.nullable(t.string())),
  diskTotalGb: t.number(),
  diskModel: t.optional(t.nullable(t.string())),
  gpuName: t.nullable(t.string()),
  vramTotalGb: t.number(),
});
const _hw: Same<Static<typeof HardwareS>, NodeHardware> = true;

export const HostAccessS = t.object({
  enabled: t.boolean(),
  expiresAt: t.nullable(t.string()),
  autoRevoke: t.boolean(),
});

export const NodeS = t.object({
  id: t.string(),
  label: t.string(),
  online: t.boolean(),
  hardware: HardwareS,
  limits: NodeLimitsS,
  pairedFriend: t.optional(t.boolean()),
  hostAccess: t.optional(t.nullable(HostAccessS)),
});
const NodeRef = t.string({ description: "Node id or label (compute node list)", minLength: 1 });

const LimitsPatchS = t.object({
  node: NodeRef,
  dedicated: t.optional(t.boolean({ description: "Give the whole machine: every core, the RAM less the OS's share, 100% CPU" })),
  enabled: t.optional(t.boolean({ description: "Take jobs (false pauses the machine)" })),
  maxCores: t.optional(t.integer({ minimum: 0, description: "Cores a job may use" })),
  maxRamGb: t.optional(t.integer({ minimum: 0, description: "RAM a job may use, GB" })),
  maxCpuPct: t.optional(t.integer({ minimum: 0, maximum: 100, description: "Share of the whole CPU, %" })),
  maxDiskGb: t.optional(t.integer({ minimum: 0, description: "Workspace disk a job may use, GB" })),
  minFreeDiskGb: t.optional(t.integer({ minimum: 0, description: "Refuse jobs below this much free disk, GB" })),
  json,
});

const EnrolStepS = t.object({ step: t.string(), ok: t.boolean(), detail: t.string() });

const DecisionS = t.record(t.unknown(), { description: "The decision row compute logged for the job (decisions.jsonl)" });

// ---------- the typed operations ----------

export const OPS = [
  op({
    name: "routing.get", path: ["routing"], aliases: [["routing", "show"], ["priority"], ["priority", "show"], ["priority", "list"]], group: "routing", runsOn: "hub",
    summary: "The machine routing order for CPU and GPU jobs, and which places are off (also the dashboard's Routing priority)",
    input: t.object({ json }), output: RoutingViewS,
  }),
  op({
    name: "routing.set", path: ["routing", "set"], aliases: [["priority", "set"]], group: "routing", runsOn: "hub", mutates: true,
    summary: "Rank places first for cpu or gpu jobs; places not named follow in built-in order",
    details: ["Keys: vps, boat, colab, gcp, pc, fleet:<node id> (compute routing lists them)"],
    input: t.object({ kind: Kind, places: t.array(t.string(), { minItems: 1, description: "Place keys, first place first" }), json }), args: ["kind", "places"], output: RoutingViewS,
  }),
  op({
    name: "routing.move", path: ["routing", "move"], aliases: [["priority", "move"]], group: "routing", runsOn: "hub", mutates: true,
    summary: "Move one place to a position (1 = first) in the cpu or gpu order",
    input: t.object({ kind: Kind, place: t.string({ description: "Place key" }), position: t.integer({ minimum: 1, description: "1 is first" }), json }), args: ["kind", "place", "position"], output: RoutingViewS,
  }),
  op({
    name: "routing.off", path: ["routing", "off"], aliases: [["priority", "off"]], group: "routing", runsOn: "hub", mutates: true,
    summary: "Switch places off: no pool job goes there until switched back on",
    input: t.object({ places: t.array(t.string(), { minItems: 1 }), json }), args: ["places"], output: RoutingViewS,
  }),
  op({
    name: "routing.on", path: ["routing", "on"], aliases: [["priority", "on"]], group: "routing", runsOn: "hub", mutates: true,
    summary: "Switch places back on",
    input: t.object({ places: t.array(t.string(), { minItems: 1 }), json }), args: ["places"], output: RoutingViewS,
  }),
  op({
    name: "routing.reset", path: ["routing", "reset"], aliases: [["priority", "reset"]], group: "routing", runsOn: "hub", mutates: true,
    summary: "Back to the built-in order with every place on",
    input: t.object({ json }), output: RoutingViewS,
  }),

  op({
    name: "node.list", path: ["node"], aliases: [["node", "list"], ["node", "ls"]], group: "machines", runsOn: "hub",
    summary: "Every machine joined to the Fleet Hub: id, label, online, hardware and its allowance (limits)",
    input: t.object({ json }), output: t.object({ nodes: t.array(NodeS) }),
  }),
  op({
    name: "node.limits.get", path: ["node", "limits"], group: "machines", runsOn: "hub",
    summary: "One machine's allowance: cores, RAM, CPU %, disk, GPU",
    input: t.object({ node: NodeRef, json }), args: ["node"], output: NodeS,
  }),
  op({
    name: "node.limits.set", path: ["node", "limits", "set"], group: "machines", runsOn: "hub", mutates: true,
    summary: "Change a machine's allowance; it applies at once (pushed to the worker over its socket)",
    details: ["--dedicated: the whole machine (a rented server); fields given beside it win"],
    input: LimitsPatchS, args: ["node"], output: NodeS,
  }),
  op({
    name: "node.add", path: ["node", "add"], group: "machines", runsOn: "host", mutates: true,
    summary: "Join a Linux server to the fleet in one call, and give it everything the fleet's jobs need",
    details: [
      "Installs the worker as a systemd user service with linger (survives logout and reboot), named from the ssh alias,",
      "bakes the toolchains every repo declares (compute toolchains), and records the probed facts. Safe to run again.",
      "--dedicated: a server only for the fleet gets the whole machine (compute node limits set --dedicated).",
    ],
    input: t.object({
      host: t.string({ description: "ssh alias of the server (its name in the fleet unless --name)", minLength: 1 }),
      dedicated: t.optional(t.boolean({ description: "Give the fleet the whole machine" })),
      name: t.optional(t.string({ description: "Name in the fleet (default: the ssh alias)" })),
      bake: t.optional(t.boolean({ description: "Bake the fleet's toolchains there (--no-bake skips)", default: true })),
      dryRun: t.optional(t.boolean({ description: "Say what would change, change nothing" })),
      json,
    }),
    args: ["host"],
    output: t.object({ host: t.string(), node: t.nullable(NodeS), steps: t.array(EnrolStepS), facts: t.record(t.unknown()) }),
  }),
  op({
    name: "node.remove", path: ["node", "remove"], aliases: [["node", "rm"]], group: "machines", runsOn: "hub", mutates: true,
    summary: "Forget a machine on the hub (its card and allowance); a worker still running there joins again as new",
    input: t.object({ node: NodeRef, json }), args: ["node"], output: t.object({ removed: t.string() }),
  }),
  op({
    name: "node.run", path: ["node", "run"], group: "machines", runsOn: "hub", mutates: true,
    summary: "Run a command directly on one named fleet node (uses timed unsandboxed host access when active on a paired PC)",
    details: [
      "Targets one machine by id or label (`compute node` lists them). On a paired PC with an active Full PC Access timer,",
      "runs directly on the host OS unless --sandbox is passed; passes --host-access to require active host access (fails closed if expired).",
    ],
    input: t.object({
      node: NodeRef,
      cmd: t.array(t.string(), { minItems: 1, description: "Command (or script words) to run on the target machine" }),
      hostAccess: t.optional(t.boolean({ description: "Require timed unsandboxed host access (default: auto when active on target)" })),
      sandbox: t.optional(t.boolean({ description: "Force sandboxed wall even when host access is active" })),
      timeoutSec: t.optional(t.integer({ minimum: 1, maximum: 3600, default: 120, description: "Client wait timeout in seconds" })),
      json,
    }),
    args: ["node", "cmd"],
    output: t.object({
      nodeId: t.string(),
      label: t.string(),
      hostAccess: t.boolean(),
      exitCode: t.integer(),
      runMs: t.nullable(t.number()),
      stdout: t.string(),
      stderr: t.string(),
    }),
  }),
  op({
    name: "pair.mint", path: ["pair", "mint"], group: "machines", runsOn: "hub", mutates: true,
    summary: "Mint a single-use 2-minute 6-digit pairing code for Compute Give",
    input: t.object({ json }),
    output: t.object({ code: t.string(), expiresAt: t.string(), ttlSeconds: t.integer(), maxAttempts: t.integer() }),
  }),
  op({
    name: "pair.list", path: ["pair"], aliases: [["pair", "list"], ["pair", "ls"]], group: "machines", runsOn: "hub",
    summary: "List paired friend PCs, online state, and any active Full PC Access timer",
    input: t.object({ json }),
    output: t.object({
      devices: t.array(t.object({
        deviceId: t.string(),
        label: t.string(),
        createdAt: t.string(),
        online: t.boolean(),
        hostAccessExpiresAt: t.optional(t.nullable(t.string())),
        hostAccessAutoRevoke: t.optional(t.boolean()),
      })),
    }),
  }),
  op({
    name: "pair.revoke", path: ["pair", "revoke"], group: "machines", runsOn: "hub", mutates: true,
    summary: "Revoke a paired PC immediately (stops jobs, closes socket, deletes device token)",
    input: t.object({ device: NodeRef, json }), args: ["device"],
    output: t.object({ revoked: t.string() }),
  }),

  op({
    name: "credits.list", path: ["credits"], aliases: [["credits", "list"]], group: "inspect", runsOn: "here",
    summary: "Every plan, grant and paid machine: what is left, when it lapses, use-it-or-lose-it, and the cost order placement uses",
    input: t.object({ fast: t.optional(t.boolean({ description: "From the saved ledger, no live reads" })), json }),
    output: t.object({
      rows: t.array(t.record(t.unknown()), { description: "One row per plan or grant (~/.compute-fleet/capacity.json)" }),
      useItOrLoseIt: t.array(t.string()),
      placeOrder: t.object({ cpu: t.record(t.unknown()), gpu: t.record(t.unknown()) }),
      aiError: t.optional(t.string()),
    }),
  }),
  op({
    name: "credits.set", path: ["credits", "set"], group: "inspect", runsOn: "here", mutates: true,
    summary: "Save what only a person knows about one row (remaining, expiresAt, cancelAt, note ...)",
    input: t.object({ id: t.string({ minLength: 1 }), row: t.record(t.unknown(), { description: "Fields of the row, as JSON" }) }), args: ["id"],
    // The verb's first form was `compute credits set <id> --json '{...}'`.
    flagAlias: { "--json": "row" },
    output: t.object({ saved: t.integer(), rows: t.integer(), file: t.string() }),
  }),
  op({
    name: "credits.import", path: ["credits", "import"], group: "inspect", runsOn: "here", mutates: true,
    summary: "Save many rows from a JSON file (an array of rows, or { rows, gcpAnchors })",
    input: t.object({ file: t.string({ minLength: 1 }) }), args: ["file"],
    output: t.object({ saved: t.integer(), rows: t.integer(), file: t.string() }),
  }),

  op({
    name: "status", path: ["status"], group: "inspect", runsOn: "here",
    summary: "Every place, its live load, prices, 24 h / 30 d usage, and agent processes nothing owns per machine",
    input: t.object({ fast: t.optional(t.boolean({ description: "Cached answers where a live read is slow" })), local: t.optional(t.boolean({ description: "This machine only" })), json }),
    output: t.record(t.unknown(), { description: "The pool snapshot: pc, vps, fleetNodes, boat, colab, gcp, leases, elapsedMs" }),
  }),
  op({
    name: "top", path: ["top"], group: "inspect", runsOn: "host",
    summary: "What is using a Linux box: per login and systemd unit (cores, RAM, swap, IO, CPU wait) from cgroup accounting,",
    details: [
      "the busiest processes, and the last hour from compute-daemon. On the Windows PC, bare `compute top` is the PC's last",
      "hour (CPU, agent work vs the rest, top process families) from its meter (compute-daemon :3779)",
    ],
    input: t.object({
      host: t.optional(t.string({ description: "vps, pc or an ssh host (default: this machine when it is Linux, else vps)" })),
      window: t.optional(t.number({ minimum: 0.1, maximum: 60, default: 2, description: "Seconds to sample" })),
      units: t.optional(t.integer({ minimum: 1, default: 12, description: "Rows to show" })),
      check: t.optional(t.boolean({ description: "Windows PC: exit 1 when agent work past the PC's ceiling saturated it in the last 15 min while remote cores sat idle" })),
      json,
    }),
    args: ["host"], output: t.object({ host: t.string(), report: t.record(t.unknown()) }),
  }),
  op({
    name: "pick", path: ["pick"], group: "inspect", runsOn: "here",
    summary: "Where a job with that need would go now (a dry run); `thread`: where a T3 sub-thread goes",
    input: t.object({ need: t.optional(t.string({ description: "cpu (default), gpu, gpu:24g, os=windows, quiet, thread ...", default: "cpu" })), json }), args: ["need"],
    output: t.object({ need: t.string(), place: t.nullable(t.string()), ready: t.boolean(), lines: t.array(t.string()), decision: t.optional(t.record(t.unknown())) }),
  }),
  op({
    name: "why", path: ["why"], group: "inspect", runsOn: "here",
    summary: "Why a job went where it did: history, candidates, places passed over, how it ended",
    input: t.object({ job: t.optional(t.string({ description: "Job id, or last", default: "last" })), json }), args: ["job"], output: DecisionS,
  }),
  op({
    name: "ps", path: ["ps"], group: "inspect", runsOn: "hub",
    summary: "Running pool jobs (hub leases) on every machine; under each job started here, its last output line and age, CPU and RSS",
    input: t.object({ json }),
    output: t.object({ leases: t.array(t.record(t.unknown())), local: t.array(t.record(t.unknown())), hubError: t.optional(t.string()) }),
  }),
  op({
    name: "stop", path: ["stop"], group: "run", runsOn: "hub", mutates: true,
    summary: "Stop a local job and wait for exit, or request a stop through the hub",
    input: t.object({ job: t.string({ minLength: 1, description: "Job id (compute ps)" }), json }), args: ["job"],
    output: t.object({ job: t.string(), place: t.string(), code: t.optional(t.integer()) }),
  }),
  op({
    name: "collect", path: ["collect"], group: "run", runsOn: "here", mutates: true,
    summary: "A job's log, exit code and outputs from wherever they were kept (this machine, else the Fleet Hub); exits with the job's code",
    details: ["Used when the compute that started a job died or lost its connection: the owner's daemon or the place sent the run to the hub"],
    input: t.object({
      job: t.string({ minLength: 1, description: "Job id (cj-...)" }),
      to: t.optional(t.string({ description: "Unpack the job's output files here (default: ~/.compute-fleet/collected/<id>/files)" })),
      json,
    }),
    args: ["job"],
    output: t.object({
      job: t.string(),
      code: t.nullable(t.number({ description: "The job's exit code; null when it was stopped or lost before it ended" })),
      from: t.string(),
      files: t.array(t.string()),
      dest: t.nullable(t.string()),
      kept: t.nullable(t.string()),
      dir: t.string(),
      why: t.nullable(t.string({ description: "Who stopped it and why, when something did" })),
      out: t.array(t.string({ description: "out.log lines" })),
      err: t.array(t.string({ description: "err.log and pack.log lines" })),
    }),
  }),
] as const;

export type Op = (typeof OPS)[number];
export type OpName = Op["name"];
export type InputOf<N extends OpName> = Static<Extract<Op, { name: N }>["input"]>;
export type OutputOf<N extends OpName> = Static<Extract<Op, { name: N }>["output"]>;

// ---------- verbs not typed yet: one home for their help ----------

const legacy = (name: string, group: Group, usage: string[], path = [name]): LegacySpec => ({ name, path, group, usage, legacy: true });

export const LEGACY: LegacySpec[] = [
  legacy("tail", "run", ["compute tail [<job-id>|last] [-f] [-n <lines>]   A job's live output (~/.compute-fleet/jobs/<id>.log) from any shell on this machine; -f follows until it ends"]),
  legacy("cost", "inspect", ["compute cost [--fast] [--json]     Prices and balances of every provider, Cloudflare rows-read alarm, what pool jobs used (ledger ~/.compute-fleet/usage.jsonl)"]),
  legacy("usage", "inspect", ["compute usage                      The same as compute cost"]),
  legacy("init", "setup", [
    "compute init [--non-interactive] [--owner <name>] [--hub-url <url>] [--vps <alias>] [--gcp-project <id>] [--json]",
    "                                    Configure ~/.compute-fleet/config.json interactively or via flags",
  ]),
  legacy("doctor", "setup", ["compute doctor [--json]            Fast local health check (config, runtimes, execution safety, optional hub & providers)"]),
  legacy("prove-remote", "run", ["compute prove-remote <cmd...>      Run it here and in the cloud; after 2 matching proofs the PreToolUse hook moves it too"]),
  legacy("hook", "setup", ["compute hook install [--dry-run]   Add the hook (tools/compute-pool/hook.ts: heavy build/test lines -> compute --) to ~/.claude/settings.json"]),
  legacy("caps", "setup", ["compute caps                       Re-probe this machine's and the VPS's speed and toolchains (~/.compute-fleet/caps.json)"]),
  legacy("queue", "run", [
    "compute queue [ls [--kind cpu|gpu|disk] | add [--need <need>] [--priority high|normal|low] [--node <id>] [--max-retries N] -- <cmd...> | cancel <id> | promote <id> | retry <id>] [--json]",
    "                                    Universal FleetHub job queue (CPU, GPU, Disk/IO)",
  ]),
  legacy("gpu-lease", "run", [
    "compute gpu-lease [ls | start --port <localPort> [--remote-port <p>] [--vram <gb>] [--node <id>] [--ssh <host>] [--dry-run] -- <serviceCmd...> | yield <id> | stop <id>] [--json]",
    "                                    Lease a remote machine's GPU for a service port tunneled to localhost:<port> (preempts cleanly on owner games)",
  ]),
  legacy("gcp", "inspect", [
    "compute gcp [status | ps [--fast] | sync [--no-push] | guard [--vm-day <usd>] | credit <usd> [--as-of <ISO>] | prices | sweep | door [up|down|status]] [--json]   Every rented GCP VM, disk, IP and bucket with $/h and accrued $, official hub credit, prices, orphan sweep (starting VMs is switched off in code)",
    "compute gcp record --event up|down --name <vm> [--zone z --machine m --disk-gb N --gpu L4[:N] --spot|--on-demand --egress-gb N --project-tag repo] [--no-push|--dry-run] [--json]",
    "                                    A script that made or deleted a VM itself reports it: usage row, fresh gcp-status.json, hub push",
  ]),
  legacy("pick-env", "inspect", ["compute pick env [--cwd <dir>] [--json]   Pick a T3 environment using the repo target profile and live pool"], ["pick", "env"]),
  legacy("place", "inspect", ["compute place [--kind job|thread|door] [--need <need>] [--cmd <cmd>] [--cwd <dir>] [--runners a,b,c] [--json]   Single source of truth for job, T3 thread, and door runner placement from live fleet load"]),
  legacy("colab-runner", "machines", ["compute colab-runner [status]   Start whichever of the two Colab runners is missing (jobs and door do this themselves; tools/compute-pool/colab-runner.mjs)"]),
  legacy("clean", "machines", ["compute clean [<machine>] [--apply | --auto]   Full to clean on this machine, or on the Linux box <machine> (an ssh name; idle runner copies too, other users', saves, recordings and unsaved work left alone): settled landed T3 worktrees, idle build output and temp files, the Blood cache and every project's Blood store (trimmed to 2 GB), duplicate Blood objects (hardlinked), main checkouts fast-forwarded (tools/compute-pool/clean.mjs; dry run by default; --auto acts only over 80% full)"]),
  legacy("disk", "machines", ["compute disk [--dry-run | --apply] [--min-age-days 3] [--prune-releases] [--prune-unpacked] [--prune-captures] [--prune-mbx] [--prune-openark-accept] [--keep 2] [--keep-captures 3] [--unpack-age-hours 2] [--capture-age-hours 48] [--mbx-age-hours 48] [--mbx-budget-gb 10] [--accept-age-hours 48] [--json] [path ...]   Reclaimable build output, settled/ghost worktrees, stale job dirs, mbx cache, OpenARK-accept rigs, old releases, unpacked frames & raw .rdc captures (tools/compute-pool/disk-hygiene.ts; dry run by default)"]),
  legacy("pc-sandbox", "machines", ["compute pc-sandbox <start|stop|status|pair|limits|pause|resume|install|uninstall>   Windows Job Object T3 server sandbox on the local PC (tools/pc-sandbox/pc-sandbox.ts)"]),
  legacy("gpu", "machines", ["compute gpu <status|start|stop|install|uninstall|serve>   Local GPU tenant broker on 127.0.0.1:3778: owner games > GPU jobs > resident tenants (tools/gpu-broker/, native Blood binary in tools/gpu-broker-blood/)"]),
  legacy("catalog", "machines", [
    "compute catalog [list] [--bare-metal] [--dedicated] [--nvme] [--in-stock] [--max-ping <ms>] [--sort monthly|ping|ram|boost] [--json]",
    "                                    Hosting offers we researched vs the current server (also the dashboard's Servers tab, #servers)",
    "compute catalog import <file.json> [--replace]   Add/update offers from a list or { offers: [...] }; --replace drops the rest",
    "compute catalog add --provider P --plan X --kind bare-metal --region us-central --city C --cpu \"...\" --cores 8 --ram 64",
    "    --storage \"2x 1 TB NVMe\" --nvme --monthly 49 --url https://... [--ping 22 --ping-estimated --threads 16 --ghz 5.3",
    "    --setup 0 --stock in-stock --bandwidth .. --notes .. --tags a,b --ecc --term .. --checked 2026-12-09 --current]",
    "    or compute catalog add --json '{\"provider\":...}'   One offer (same provider + plan updates it); tools/compute-pool/catalog.mjs",
    "compute catalog remove <id>        Delete an offer (ids: compute catalog --json)",
  ]),
  legacy("vps-guard", "machines", ["compute vps-guard [--status | --dry-run | --apply]   Inspect or install the VPS's aggregate Linux cgroup guard"]),
  legacy("guard", "machines", [
    "compute guard [status|set|reset|sync|calibrate]    Inspect, hand-dial, sync, or hardware-calibrate host ceilings & spillover triggers",
  ]),
  legacy("top-meter", "machines", ["compute top [start|stop|status|install|uninstall]   On the Windows PC: the PC meter (compute-daemon :3779) behind bare `compute top`"], ["top", "start"]),
  legacy("migrate", "machines", [
    "compute migrate --from <ssh-host> --to <user@host> [--stage preflight|bootstrap|sync|cutover|routing|verify|<stage>+|all]",
    "    [--dry-run] [--full] [--include-caches] [--skip-steam|--no-skip-steam] [--reclone-clean|--no-reclone-clean]",
    "    [--skip-cold|--include-cold] [--skip-toolchains] [--exclude <path|glob>] [--dns-zone <domain>|--no-dns]",
    "    [--update-ssh-config|--no-ssh-config] [--catalog-offer <id>] [--probe-link|--no-probe-link] [--keep-source-running]",
    "    [--to-key <path>] [--manifest <path>] [--verify-wait <sec>]",
    "                                    Move every workload (logins, /srv, units, Docker, Caddy, UFW, packages) to a fresh Ubuntu host in one",
    "                                    resumable command, smart by default (caches stay, Steam from Steam, clean repos re-cloned, dormant",
    "                                    dirs after verify, DNS zone from the Caddyfile, ssh config from the alias, catalog marked current);",
    "                                    bootstrap overlaps the /srv copy; never deletes anything on --from (tools/compute-pool/migrate.ts)",
    "compute migrate advise [host]      Read-only: 6-bucket /srv breakdown, small-file traps, dormant dirs, projected time vs floor",
    "compute migrate perf [--last N] [--json]   Last run's stages vs their physics floor (~/.compute-fleet/migrations/perf.jsonl)",
  ]),
  legacy("host", "machines", ["compute host <list|show|add|set|mark-cancelled|init|cancel>   Rented-server registry, billing card/renewal tracking & safe cancellation (~/.compute-fleet/hosts.json, tools/compute-pool/hosts.ts)"]),
  legacy("toolchains", "machines", ["compute toolchains [status|scan|bake <vps|boat|gcp> [--host <ssh-host>] [--apply]] [--json]   Declarative repo toolchain union vs every sandbox target + idempotent pre-bake (tools/compute-pool/toolchains.ts)"]),
  legacy("worker", "machines", ["compute worker [status | up | stop | idle-check [--stop] | launch-call] [<host>] [--json]   Host-agnostic cloud T3 worker lifecycle (Boat or flat-rate Linux SSH; loopback tunnel, spend-guarded, idle-stop; docs/cloud-t3-workers.md)"]),
  legacy("fleet", "machines", ["compute fleet                      Slider UI URL, one-line Windows/Linux join, one-shot (--ephemeral) and uninstall commands"]),
];
// `compute top start|stop|...` all reach the meter entry.
for (const v of ["stop", "status", "install", "uninstall"]) LEGACY.push({ ...LEGACY.find((l) => l.name === "top-meter")!, name: `top-meter-${v}`, path: ["top", v], usage: [] });

/** The run verbs (compute.mjs runCommand): compute <cmd...>, its flags, map/each and the repo tasks. Help text only; parseRunArgs owns the flags. */
export const RUN_USAGE = [
  "compute <cmd...>                   Run it wherever is best now (history, hardware, local PC smoothness); output streams, changed files come back",
  "compute --here <cmd...>            Run it on this machine, still logged and timed; on the Windows PC a heavy build or test queues for a PC slot and runs under the Job Object ceiling",
  "compute --gpu[=<GB>|=<tier>|=3070!] <cmd...>   A GPU (any, with GB of VRAM, a Colab tier like h100); 3070! pins the local GPU",
  "compute --out <glob> <cmd...>      Also bring back files git ignores (build output), from inside the job's folder only; repeatable; compute.json `artifacts` saves typing it",
  "compute --inputs <json> <cmd...>   Cache pinned files by SHA-256 under $COMPUTE_INPUTS on a configured Linux SSH host",
  "compute --until-log <re> | --until-port <port> | --until-http <url> [--detach <log>] [--fail-on <re>] [--stall <s>] <cmd...>",
  "                                    End on the OS event, never a guessed timeout (tools/compute-pool/supervise.mjs): a local job",
  "                                    runs in a Job Object / cgroup scope and its whole tree goes the moment its command exits.",
  "                                    --until-*: exit 0 the moment the line prints / the port accepts / the URL answers 2xx-3xx",
  "                                    (then torn down, or with --detach <log> left running, Windows); --until-port/--until-http run --here.",
  "                                    --fail-on: exit 1 on a matching line. --stall <s>: exit 124 only when CPU, I/O and output of",
  "                                    the whole tree are ALL flat for s seconds (a quiet compile never trips it). A crash reporter",
  "                                    (WerFault, CrashReportClient) in the job: exit 125. Exited before the --until event: 126.",
  "                                    A failure is logged to Compute's issue ledger (~/.compute-issues.jsonl; ISSUES_OFF=1 skips it).",
  "compute --dry-run <cmd...>         Where it would go now, without running it",
  "compute --each <N|a,b,c|file> <cmd with {}>   One job per item, in parallel (compute map: the same, with --out <glob with {}>)",
  "compute check | test | build | do <task> [--list] [--dry-run]   Discover and route repo tasks (compute do --help for options)",
];
export const RUN_VERBS = ["run", "check", "test", "build", "do", "map"];

/** Everything after the command list in `compute help all`. */
export const NOTES = [
  "Hardware asks (--need, comma-separated; only when --gpu can't say it): cpu:16g (RAM) | disk:20g | gpu:24g | vram=24 | gpu:h100 | rtx3070",
  "  | os=linux|windows|darwin | gpu=cuda|vulkan|d3d12|metal|rocm | env-verified | quiet (a machine to itself, for a timed run:",
  "  a Boat or Colab VM, never the shared VPS or PC; with no route to one it fails naming what is missing). CPU is the default and a Windows caller's cargo",
  "  build cross-compiles by itself, so `--need cpu` and `--need cross=...` add nothing.",
  "Repo defaults: compute.json or package.json#compute can declare os, gpu (boolean or { api, vramGb }), envVerified,",
  "artifacts (additional --out globs, interpreted in the job's working directory), and crossTarget.",
  "Flags come before the command; the first word that is not a flag starts it (`--` still works). A subcommand name wins,",
  "so `compute -- status` runs a program called status. `compute run <...>` is the same as `compute <...>`.",
  "Money: Google Cloud VMs are switched off in code. Boat plan hours and Colab units are still spent by jobs placed there.",
  "Boat is refused past its plan end or when its plan hours run low (never the wallet); its VM is deleted when the job ends.",
  "Exit codes: the command's own; 69 = the pool could not run it (a `compute: degraded:` line says why); 130 = stopped;",
  "75 = a job on the local PC gave it back mid-run (a game started, or the GPU passed 80 C; checked every 3 s).",
  "A job is never silent: after a minute with no printed line, compute prints one heartbeat line per minute of silence",
  "(place, elapsed, the process tree's CPU % and RSS, the last output line and its age; tools/compute-pool/live.mjs).",
  "On 69, 75 or 127, compute tries up to four distinct places, then waits on a compatible FleetHub worker for capacity.",
  "A 127 for a file missing from the workspace (`bash: x.sh: No such file or directory`) stops at the first place.",
  "Every typed command is also `compute call <name> '<json>'` and an MCP tool (`compute mcp`, stdio); names: compute help api.",
];

/** CLI-only verbs that are not operations: help, the MCP server and the JSON door. */
export const META_VERBS = ["help", "mcp", "call"];

export const ENTRIES: Entry[] = [...OPS, ...LEGACY];

/** Every first word compute treats as a subcommand (the rest run as a command). */
export const SUBCOMMAND_WORDS: string[] = [...new Set([...RUN_VERBS, ...ENTRIES.flatMap((e) => [e.path[0], ...((e as OpSpec).aliases ?? []).map((a) => a[0])]), ...META_VERBS])];

/** The entry a command line names: the longest path (or alias) that its leading words match, and how many words that took. */
export function resolve(argv: string[]): { entry: Entry; used: number } | null {
  let best: { entry: Entry; used: number } | null = null;
  for (const entry of ENTRIES) {
    for (const p of [entry.path, ...((entry as OpSpec).aliases ?? [])]) {
      if (p.length <= argv.length && p.every((w, i) => argv[i] === w) && (!best || p.length > best.used)) best = { entry, used: p.length };
    }
  }
  return best;
}
