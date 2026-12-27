// Routing priority (admin only): flat hairline-divided order of places for CPU and GPU pool jobs,
// with sharp industrial toggle switches, Signal Orange active tab, and inline plain-text status (no fake green pills).

import { GAME_HOST, mentionsRole } from "../../shared/machine-roles";
import { useState } from "react";
import {
  defaultRoutingKeys,
  mergeRoutingOrder,
  type FleetNode,
  type PoolPlaceSummary,
  type RoutingPolicy,
} from "../../shared/types";

export type RoutingKind = "cpu" | "gpu";
type Tone = "ok" | "warn" | "off" | "muted";

export interface RoutingRow {
  key: string;
  label: string;
  detail: string;
  status: string;
  tone: Tone;
  enabled: boolean;
}

const FIXED: Record<string, { label: string; detail: string }> = {
  vps: { label: "Remote Linux host", detail: "Always-on Linux server, flat monthly" },
  boat: { label: "Boat.dev", detail: "VMs from paid plan hours" },
  instabox: { label: "InstaBox", detail: "Warm-snapshot sandboxes, auto-pause $0/h idle" },
  colab: { label: "Google Colab", detail: "Colab sessions, compute units" },
  gcp: { label: "GCP Spot", detail: "Spot VMs from free credit" },
  pc: { label: "Owner's PC", detail: "Only when idle, never while gaming" },
};

const PROFILE_LABEL: Record<string, string> = { gaming: "Gaming / Off", work: "Light Work", away: "Away / Max" };

function isVpsNode(n: FleetNode): boolean {
  if (n.role) return n.role === GAME_HOST;
  return mentionsRole(`${n.id} ${n.label} ${n.hardware.hostname}`, GAME_HOST);
}

/** Fleet machines the router can use: not the VPS's own node, not the PC's T3 sandbox (same filter as place.mjs). */
export function routableFleet(nodes: FleetNode[]): FleetNode[] {
  return nodes
    .filter((n) => !isVpsNode(n) && n.id !== "pc-sandbox" && !n.caps?.includes("t3-sandbox") && !n.caps?.includes("pc-sandbox"))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function fleetStatus(n: FleetNode, kind: RoutingKind): { status: string; tone: Tone } {
  const lim = n.limits;
  const t = n.telemetry;
  if (!n.online) return { status: "Offline", tone: "off" };
  if (!lim.enabled) return { status: `Paused (${PROFILE_LABEL[lim.profile ?? ""] ?? "by owner"})`, tone: "warn" };
  if (lim.autoPauseOnGame !== false && t?.activeGame) return { status: `Auto-paused: ${t.activeGame}`, tone: "warn" };
  if (kind === "cpu") {
    if (lim.maxCpuPct === 0) return { status: "CPU 0%", tone: "warn" };
    return { status: "Ready", tone: "ok" };
  }
  if (!n.hardware.gpuName || !(n.hardware.vramTotalGb > 0)) return { status: "No GPU", tone: "muted" };
  if ((lim.maxGpuPct ?? 100) <= 0 || lim.gpuMode === "off") return { status: "GPU 0%", tone: "warn" };
  const maxT = lim.maxGpuTempC ?? 75;
  if (t?.gpuTempC != null && t.gpuTempC >= maxT) return { status: `GPU ${Math.round(t.gpuTempC)} °C`, tone: "warn" };
  return { status: "Ready", tone: "ok" };
}

/** A place's live state; the pool's placeholder rows (never reported, updatedAt null) say so instead of claiming Ready. */
function placeStatus(p: PoolPlaceSummary | undefined): { status: string; tone: Tone } {
  if (!p || !p.updatedAt) return { status: "No report yet", tone: "muted" };
  if (!p.online || p.status === "offline") return { status: "Offline", tone: "off" };
  if (p.status === "paused") return { status: "Paused", tone: "warn" };
  if (p.status === "held-for-owner") return { status: "Reserved for owner", tone: "warn" };
  if (p.status === "busy") return { status: "Busy", tone: "ok" };
  return { status: "Ready", tone: "ok" };
}

function hardwareOf(n: FleetNode): string {
  const hw = n.hardware;
  return [`${hw.cores} cores`, `${Math.round(hw.ramTotalGb)} GB RAM`, hw.gpuName ? `${hw.gpuName} ${Math.round(hw.vramTotalGb)} GB` : null]
    .filter(Boolean)
    .join(" · ");
}

/** The rows for one list, in the order the router uses (shared mergeRoutingOrder over the built-in order). */
export function routingRows(kind: RoutingKind, policy: RoutingPolicy | undefined, nodes: FleetNode[], places: PoolPlaceSummary[]): RoutingRow[] {
  const fleet = routableFleet(nodes);
  const byKey = new Map(fleet.map((n) => [`fleet:${n.id}`, n]));
  const placeById = new Map(places.map((p) => [p.id, p]));
  const off = new Set(policy?.disabled ?? []);
  const order = mergeRoutingOrder(defaultRoutingKeys(kind, [...byKey.keys()]), (kind === "gpu" ? policy?.gpuOrder : policy?.cpuOrder) ?? []);
  return order.map((key) => {
    const node = byKey.get(key);
    let label: string;
    let detail: string;
    let st: { status: string; tone: Tone };
    if (node) {
      label = node.label;
      detail = hardwareOf(node);
      st = fleetStatus(node, kind);
    } else {
      label = FIXED[key]?.label ?? key;
      const p = placeById.get(key);
      detail = key === "pc" && kind === "gpu" ? "Local GPU only for jobs that ask for it" : FIXED[key]?.detail ?? "";
      st = key === "pc" ? (p?.status === "held-for-owner" ? { status: "Reserved for owner", tone: "warn" } : { status: kind === "gpu" ? "Only when asked" : "When idle", tone: "muted" }) : placeStatus(p);
    }
    if (off.has(key)) st = { status: "Switched off", tone: "off" };
    return { key, label, detail, enabled: !off.has(key), ...st };
  });
}

function RowStatus({ status, tone }: { status: string; tone: Tone }) {
  if (tone === "warn") {
    return (
      <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-none border bg-[#fdf1d6] text-[#8f4a00] border-[#b45309] whitespace-nowrap">
        {status}
      </span>
    );
  }
  if (tone === "ok") {
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#15803d] whitespace-nowrap">
        <span className="inline-block w-1.5 h-1.5 rounded-none bg-[#15803d]" aria-hidden="true" />
        {status}
      </span>
    );
  }
  if (tone === "off") {
    return <span className="text-[11px] font-medium text-[#585e6c] whitespace-nowrap">{status}</span>;
  }
  return <span className="text-[11px] text-[#585e6c] whitespace-nowrap">{status}</span>;
}

interface Props {
  policy: RoutingPolicy | undefined;
  fleetNodes: FleetNode[];
  places: PoolPlaceSummary[];
  saving: boolean;
  onSave: (next: Pick<RoutingPolicy, "cpuOrder" | "gpuOrder" | "disabled">) => void;
}

export function RoutingPrioritySection({ policy, fleetNodes, places, saving, onSave }: Props) {
  const [kind, setKind] = useState<RoutingKind>("cpu");
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);
  const rows = routingRows(kind, policy, fleetNodes, places);
  const current = { cpuOrder: policy?.cpuOrder ?? [], gpuOrder: policy?.gpuOrder ?? [], disabled: policy?.disabled ?? [] };
  const isDefault = !current.cpuOrder.length && !current.gpuOrder.length && !current.disabled.length;

  const saveOrder = (keys: string[]) => onSave({ ...current, [kind === "gpu" ? "gpuOrder" : "cpuOrder"]: keys });
  const move = (from: number, to: number) => {
    if (to < 0 || to >= rows.length || from === to) return;
    const keys = rows.map((r) => r.key);
    const [k] = keys.splice(from, 1);
    keys.splice(to, 0, k);
    saveOrder(keys);
  };
  const toggle = (key: string, enabled: boolean) =>
    onSave({ ...current, disabled: enabled ? current.disabled.filter((k) => k !== key) : [...new Set([...current.disabled, key])] });

  return (
    <section aria-labelledby="routing-heading" className="voltage-section">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 mb-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <h2 id="routing-heading" className="font-display text-sm font-bold text-[#14161a]">
              Routing priority
            </h2>
            <p className="text-[11px] text-[#585e6c]">
              Where <code className="font-mono text-[#14161a]">compute run</code> tries first. A machine its owner paused or is gaming on is skipped.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div role="tablist" aria-label="Job kind" className="inline-flex rounded-none border border-[#c8cdd8] bg-white">
            {(["cpu", "gpu"] as const).map((k) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={kind === k}
                aria-controls="routing-list"
                onClick={() => setKind(k)}
                className={`px-2.5 py-0.5 text-xs font-semibold rounded-none border-l first:border-l-0 border-[#c8cdd8] cursor-pointer ${
                  kind === k ? "bg-[#d9480f] text-white" : "text-[#353942] hover:bg-[#f6f7f9]"
                }`}
              >
                {k === "cpu" ? "CPU jobs" : "GPU jobs"}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={isDefault || saving}
            onClick={() => onSave({ cpuOrder: [], gpuOrder: [], disabled: [] })}
            className="px-2 py-0.5 text-xs font-medium text-[#585e6c] hover:text-[#14161a] disabled:text-[#c8cdd8] disabled:cursor-default cursor-pointer"
          >
            Reset to defaults
          </button>
        </div>
      </div>

      <ol
        id="routing-list"
        role="tabpanel"
        aria-label={kind === "cpu" ? "CPU job order" : "GPU job order"}
        className="border-t border-b border-[#e1e4eb] divide-y divide-[#e1e4eb]"
      >
        {rows.map((r, i) => (
          <li
            key={r.key}
            data-key={r.key}
            onDragOver={(e) => {
              if (!dragKey) return;
              e.preventDefault();
              setOverKey(r.key);
            }}
            onDragLeave={() => setOverKey((cur) => (cur === r.key ? null : cur))}
            onDrop={(e) => {
              e.preventDefault();
              const from = rows.findIndex((x) => x.key === dragKey);
              setDragKey(null);
              setOverKey(null);
              if (from >= 0) move(from, i);
            }}
            className={`flex items-center gap-2 sm:gap-2.5 px-1 py-1.5 hover:bg-[#f6f7f9] ${
              overKey === r.key && dragKey !== r.key ? "bg-[#fde9e0]" : ""
            } ${dragKey === r.key ? "opacity-50" : ""}`}
          >
            <span
              draggable
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", r.key);
                setDragKey(r.key);
              }}
              onDragEnd={() => {
                setDragKey(null);
                setOverKey(null);
              }}
              aria-hidden="true"
              title="Drag to reorder"
              className="hidden sm:inline-flex w-4 justify-center text-[#9aa0ad] cursor-grab select-none"
            >
              ⋮⋮
            </span>
            <span className="w-6 shrink-0 font-mono text-[11px] font-semibold tabular-nums text-[#585e6c]">#{i + 1}</span>
            <div className={`min-w-0 flex-1 ${r.enabled ? "" : "opacity-55"}`}>
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="text-[13px] font-semibold text-[#14161a] truncate">{r.label}</span>
                <RowStatus status={r.status} tone={r.tone} />
                <span className="hidden md:inline text-[11px] text-[#585e6c] truncate">· {r.detail}</span>
              </div>
              <p className="md:hidden text-[11px] text-[#585e6c] truncate">{r.detail}</p>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                aria-label={`Move ${r.label} up`}
                disabled={i === 0 || saving}
                onClick={() => move(i, i - 1)}
                className="w-6 h-6 inline-flex items-center justify-center rounded-none border border-[#c8cdd8] text-[#353942] bg-white hover:border-[#14161a] hover:bg-[#f6f7f9] disabled:text-[#c8cdd8] disabled:border-[#e1e4eb] disabled:hover:bg-white cursor-pointer disabled:cursor-default text-xs"
              >
                ↑
              </button>
              <button
                type="button"
                aria-label={`Move ${r.label} down`}
                disabled={i === rows.length - 1 || saving}
                onClick={() => move(i, i + 1)}
                className="w-6 h-6 inline-flex items-center justify-center rounded-none border border-[#c8cdd8] text-[#353942] bg-white hover:border-[#14161a] hover:bg-[#f6f7f9] disabled:text-[#c8cdd8] disabled:border-[#e1e4eb] disabled:hover:bg-white cursor-pointer disabled:cursor-default text-xs"
              >
                ↓
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={r.enabled}
                aria-label={`Use ${r.label} for pool jobs`}
                disabled={saving}
                onClick={() => toggle(r.key, !r.enabled)}
                className={`ml-1 relative w-9 h-5 rounded-none transition-colors cursor-pointer disabled:cursor-default ${
                  r.enabled ? "bg-[#d9480f]" : "bg-[#c8cdd8]"
                }`}
              >
                <span
                  className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-none bg-white transition-transform ${
                    r.enabled ? "translate-x-4" : ""
                  }`}
                />
              </button>
            </div>
          </li>
        ))}
      </ol>
      <p className="mt-1.5 text-[11px] text-[#585e6c]">
        Switching a place off applies to CPU and GPU jobs. Also from a terminal: <code className="font-mono text-[#14161a]">compute priority</code>.
      </p>
    </section>
  );
}
