// The GCP card's live list: every VM (machine, Spot/On-Demand, zone, uptime, $/h, $ so far, when it deletes itself),
// disks, static IPs and buckets, from the inventory `compute gcp sync|record` pushes (hub rolls it forward to now).

import type { ReactNode } from "react";
import type { GcpLive, GcpLiveVm } from "../../shared/types";
import { formatDetroitTime, formatDurationMs } from "../format";

function usd(n: number): string {
  return `$${n < 1 ? n.toFixed(3) : n.toFixed(2)}`;
}

function sizeOf(bytes: number): string {
  const gb = bytes / 2 ** 30;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${(bytes / 2 ** 20).toFixed(0)} MB`;
}

/**
 * Seconds a running VM has been up at `now`: the hub's rolled uptimeS when it set one, else from lastStart up to now
 * or its cap (endsAt), so a frame that was not rolled forward never reads "up 0 ms".
 */
export function vmUptimeS(v: GcpLiveVm, now: number): number {
  if (v.uptimeS != null && v.uptimeS > 0) return v.uptimeS;
  const start = v.lastStart ? Date.parse(v.lastStart) : Number.NaN;
  if (!Number.isFinite(start)) return v.uptimeS ?? 0;
  const cap = v.endsAt ? Date.parse(v.endsAt) : Number.NaN;
  return Math.max(0, Math.round((Math.min(now, Number.isFinite(cap) ? cap : now) - start) / 1000));
}

function vmLine(v: GcpLiveVm, now: number): string {
  if (!v.running) return `${v.status.toLowerCase()} · not billing compute`;
  const pastCap = v.pastCap ?? (v.endsAt ? now >= Date.parse(v.endsAt) : false);
  const parts = [`up ${formatDurationMs(vmUptimeS(v, now) * 1000)}`, `${usd(v.accruedUsd)} so far`];
  if (v.endsAt) parts.push(pastCap ? `past its ${formatDetroitTime(v.endsAt)} cap` : `deletes itself ${formatDetroitTime(v.endsAt)}`);
  return parts.join(" · ");
}

function Row({ name, detail, sub, right, warn }: { name: string; detail: string; sub?: string; right: string; warn?: boolean }) {
  return (
    <div className="py-1.5 first:pt-0 last:pb-0 flex items-baseline justify-between gap-2">
      <div className="min-w-0 break-words">
        <div className="font-medium text-[#14161a]">{name}</div>
        <div className="text-[#585e6c]">{detail}</div>
        {sub && <div className={warn ? "text-[#b45309]" : "text-[#585e6c]"}>{sub}</div>}
      </div>
      <span className="shrink-0 font-mono font-semibold text-[#14161a]">{right}</span>
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-2 pt-2 border-t border-[#e1e4eb]">
      <div className="mb-1 text-xs font-semibold text-[#14161a]">{title}</div>
      <div className="divide-y divide-[#e1e4eb]">{children}</div>
    </div>
  );
}

export function GcpInventory({ live, now = Date.now() }: { live: GcpLive; now?: number }) {
  const empty = live.vms.length + live.disks.length + live.addresses.length + live.buckets.length === 0;
  // Rows from an older project the pool still reads name it; rows in the pool's own project don't.
  const from = (p?: string) => (p && p !== live.project ? ` · ${p}` : "");
  const projects = [live.project, ...(live.watchedProjects ?? [])].join(" or ");
  const probedMs = Date.parse(live.probedAt);
  const ageMs = Number.isFinite(probedMs) ? Math.max(0, now - probedMs) : (live.ageS ?? 0) * 1000;
  const stale = ageMs >= 30 * 60_000;
  return (
    <div className="text-xs tabular-nums">
      {stale && (
        <div className="mt-2 pt-1.5 border-t border-[#e1e4eb] text-[11px] font-mono text-[#b45309]" data-testid="gcp-stale-notice">
          Snapshot is {formatDurationMs(ageMs)} old — run <code>compute gcp sync</code> to refresh live VMs.
        </div>
      )}
      {empty && <div className="mt-2 pt-2 border-t border-[#e1e4eb] text-[#585e6c]">Nothing rented in {projects} right now.</div>}
      {live.vms.length > 0 && (
        <Group title={`VMs (${live.vms.length})`}>
          {live.vms.map((v) => (
            <Row
              key={`${v.project ?? live.project}/${v.name}`}
              name={v.name}
              detail={`${v.machine}${v.gpus.length > 0 ? ` · ${v.gpus.map((g) => `${g.count}× ${g.tier}`).join(", ")}` : ""} · ${v.spot ? "Spot" : "On-Demand"} · ${v.zone}${from(v.project)}`}
              sub={vmLine(v, now)}
              warn={v.pastCap || (!v.spot && v.running)}
              right={v.running && !v.pastCap ? `${usd(v.usdH)}/h` : "$0/h"}
            />
          ))}
        </Group>
      )}
      {live.disks.length > 0 && (
        <Group title={`Disks (${live.disks.length})`}>
          {live.disks.map((d) => (
            <Row
              key={`${d.project ?? live.project}/${d.zone}/${d.name}`}
              name={d.name}
              detail={`${d.type} ${d.sizeGb} GB${from(d.project)}`}
              sub={d.billedOn === "vm" ? `in ${d.attachedTo}'s $/h` : d.attachedTo ? `on stopped ${d.attachedTo}, billing on its own` : "not attached, billing on its own"}
              warn={d.billedOn !== "vm"}
              right={`$${d.usdMonth.toFixed(2)}/mo`}
            />
          ))}
        </Group>
      )}
      {live.addresses.length > 0 && (
        <Group title={`Static IPs (${live.addresses.length})`}>
          {live.addresses.map((a) => (
            <Row key={`${a.project ?? live.project}/${a.region}/${a.name}`} name={a.name} detail={`${a.address ?? ""} · ${a.region}${from(a.project)}`} sub={a.note} warn={a.usdH > 0} right={`${usd(a.usdH)}/h`} />
          ))}
        </Group>
      )}
      {live.buckets.length > 0 && (
        <Group title={`Buckets (${live.buckets.length})`}>
          {live.buckets.map((b) => (
            <Row key={`${b.project ?? live.project}/${b.name}`} name={b.name} detail={`${sizeOf(b.sizeBytes)} · ${b.location}${from(b.project)}`} right={`$${b.usdMonth.toFixed(2)}/mo`} />
          ))}
        </Group>
      )}
      {live.snapshots + live.images > 0 && (
        <div className="mt-2 text-slate-500">
          Plus {live.snapshots} snapshot{live.snapshots === 1 ? "" : "s"} and {live.images} image{live.images === 1 ? "" : "s"}, counted in the burn.
        </div>
      )}
    </div>
  );
}
