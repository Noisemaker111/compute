// Owned hardware grouped by physical component type:
// - Compact machine control strip with status, rate, worker capabilities, Pause/Controls, and diagnostics.
// - 4 cleanly separated hardware component sections: Processors (CPU next to CPU), Graphics (GPU next to GPU),
//   Memory (RAM next to RAM), and Storage (NVMe next to NVMe) with a crisp 1-line title above each component.
// - Entangled cross-resource workload highlighting across all 4 sections and offline machine strip at bottom.

import { useMemo, useState } from "react";
import type { NodeLimits, PoolPlaceSummary, PoolRunningJob } from "../../shared/types";
import {
  CPU_TEMP_CEILING_C,
  diskHealthLevel,
  formatAgo,
  formatLocalTime,
  formatNumber,
  isLiveMachineKind,
  placeClassOf,
  thermalLevel,
} from "../format";
import { hardwareMetaOf, isPoolJob, projectsMatch, WORKER_OS_LABEL, type FleetNode, type GpuServiceLease, type TelemetryPoint } from "../liveTypes";
import { hostLoadDetail } from "../processGroups";
import { GpuApisContext } from "./HardwareShells";
import { MachineControlDrawer } from "./MachineControlDrawer";
import {
  buildCpuCoreModel,
  buildEntangledSummary,
  buildRamMatrix,
  buildVramMatrix,
  type EntangledProjectSummary,
} from "./resourceBlocks";
import {
  CpuHardwareUnit,
  DiskHardwareUnit,
  EntangledSummaryBar,
  GpuHardwareUnit,
  RamHardwareUnit,
} from "./ServerSquareGrid";

interface LiveMachinesSectionProps {
  places: PoolPlaceSummary[];
  fleetNodes: FleetNode[];
  runningJobs: PoolRunningJob[];
  gpuLeases?: GpuServiceLease[];
  historyByPlace: Record<string, TelemetryPoint[]>;
  nowMs: number;
  togglingNodeId: string | null;
  stoppingJobId: string | null;
  onToggleNode: (nodeId: string, nextEnabled: boolean) => void;
  onPatchLimits: (nodeId: string, patch: Partial<NodeLimits>) => Promise<void>;
  onStopAll: (nodeId: string) => Promise<void>;
  onRemoveNode: (nodeId: string) => void;
  onStopJob: (job: PoolRunningJob) => void;
  highlightedProject?: string | null;
  pinnedProject?: string | null;
  onHoverProject?: (project: string | null) => void;
  onTogglePinProject?: (project: string) => void;
}

function fixedRateLabel(place: PoolPlaceSummary): string {
  if (place.kind === "pc" || place.kind === "fleet") return "Owned";
  if (place.kind === "vps") {
    const m = /\$(\d+(?:\.\d+)?)\/mo/i.exec(place.billingSummary || "");
    const mo = m ? Number(m[1]) : 30;
    return `$${mo}/mo flat`;
  }
  return place.billingSummary || "$0/hr";
}

export function jobsForPlace(place: PoolPlaceSummary, jobs: PoolRunningJob[]): PoolRunningJob[] {
  return jobs.filter((job) => {
    if (place.fleetNodeId && job.nodeId) return job.nodeId === place.fleetNodeId;
    if (place.kind === "fleet") return job.place === place.id || job.place === `fleet:${place.fleetNodeId}`;
    return placeClassOf(job.place) === place.kind;
  });
}

function activeLeaseForPlace(place: PoolPlaceSummary, leases: GpuServiceLease[]): GpuServiceLease | null {
  return (
    leases.find(
      (l) =>
        (l.status === "active" || l.status === "yielding") &&
        ((place.fleetNodeId && l.nodeId === place.fleetNodeId) || l.nodeLabel === place.label),
    ) ?? null
  );
}

function abnormalBadges(place: PoolPlaceSummary, node: FleetNode | undefined): Array<{ text: string; tone: "red" | "amber" }> {
  const out: Array<{ text: string; tone: "red" | "amber" }> = [];
  if (!place.online) return [{ text: "OFFLINE", tone: "red" }];
  if (place.status === "paused") out.push({ text: "PAUSED", tone: "amber" });
  else if (node?.telemetry?.activeGame) out.push({ text: `GAME · ${node.telemetry.activeGame}`, tone: "amber" });
  else if (place.status === "held-for-owner") out.push({ text: "RESERVED", tone: "amber" });
  const disk = diskHealthLevel(place.diskFreeGb, place.diskTotalGb);
  if (disk === "critical") out.push({ text: "DISK NEARLY FULL", tone: "red" });
  else if (disk === "low") out.push({ text: "LOW DISK", tone: "amber" });
  const gpuCap = node?.limits.maxGpuTempC ?? 75;
  if (thermalLevel(place.gpuTempC, gpuCap) === "hot") out.push({ text: `GPU HOT ${Math.round(place.gpuTempC!)}°C`, tone: "red" });
  if (thermalLevel(place.cpuTempC, CPU_TEMP_CEILING_C) === "hot") out.push({ text: `CPU HOT ${Math.round(place.cpuTempC!)}°C`, tone: "red" });
  return out;
}

const BADGE_TONE = {
  red: "bg-[#fde8e8] text-[#c81e1e] border-[#c81e1e]",
  amber: "bg-[#fdf1d6] text-[#8f4a00] border-[#b45309]",
};

function MachineCapabilityTags({ capabilities, envVerify }: Pick<FleetNode, "capabilities" | "envVerify">) {
  const os = capabilities?.os && WORKER_OS_LABEL[capabilities.os];
  const crossTargets = capabilities?.crossTargets;
  const verified = envVerify?.ok === true;
  if (!os && !verified && !crossTargets?.length) return null;

  return (
    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap border-l border-[#d9480f] pl-1 text-[10px] font-semibold text-[#14161a]">
      {os && <span>{os}</span>}
      {/* ui-audit-ok: Status reports a passed worker manifest check, with the actual check count. */}
      {verified && <span title={`Worker manifest: ${envVerify.passed}/${envVerify.total} checks passed`}>VERIFIED</span>}
      {crossTargets && crossTargets.length > 0 && (
        <span title={`Cross targets: ${crossTargets.join(", ")}`}>CROSS</span>
      )}
    </span>
  );
}

/** Minutes the sparkline actually covers (1..15), so a fresh page doesn't claim 15 minutes it hasn't seen. */
export function sparkSpanMin(history: TelemetryPoint[], nowMs: number): number {
  const first = history.find((p) => p.t >= nowMs - 15 * 60_000);
  if (!first) return 15;
  return Math.max(1, Math.min(15, Math.ceil((nowMs - first.t) / 60_000)));
}

function OfflineStrip({ places, nowMs, onRemove }: { places: PoolPlaceSummary[]; nowMs: number; onRemove: (nodeId: string) => void }) {
  if (places.length === 0) return null;
  return (
    <div className="mt-4 pt-2 border-t border-[#e1e4eb]" data-testid="offline-strip">
      <h3 className="text-xs font-semibold text-[#353942] mb-1">Offline machines ({places.length})</h3>
      <ul className="divide-y divide-[#e1e4eb]">
        {places.map((p) => (
          <li key={p.id} className="py-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
            <div className="min-w-0 flex flex-wrap items-baseline gap-x-2">
              <span className="font-semibold text-[#14161a]">{p.label}</span>
              <span className="font-mono text-[11px] text-[#585e6c] tabular-nums">
                {Math.round(p.cpuCoresTotal)}c · {formatNumber(p.ramTotalGb, 0)} GB · last seen {formatLocalTime(p.updatedAt)} ({formatAgo(p.updatedAt, nowMs)})
              </span>
            </div>
            {p.fleetNodeId && (
              <button
                type="button"
                onClick={() => onRemove(p.fleetNodeId!)}
                className="px-2 py-0.5 text-[11px] font-medium text-[#c81e1e] bg-white border border-[#c81e1e] rounded-none hover:bg-[#fde8e8] cursor-pointer"
              >
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ComponentSectionHeader({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-2 pb-1 mb-2 border-b border-[#e1e4eb]">
      <h3 className="font-display text-[13px] font-bold text-[#14161a]">{title}</h3>
      <span className="font-mono text-[10.5px] text-[#585e6c] tabular-nums">{detail}</span>
    </div>
  );
}

export function LiveMachinesSection(props: LiveMachinesSectionProps) {
  const { places, fleetNodes, runningJobs, gpuLeases = [], historyByPlace, nowMs } = props;
  const [openControls, setOpenControls] = useState<string | null>(null);
  const [localHoverProject, setLocalHoverProject] = useState<string | null>(null);
  const [localPinProject, setLocalPinProject] = useState<string | null>(null);

  const effectiveHighlight = props.highlightedProject ?? localHoverProject ?? localPinProject;
  const effectivePinned = props.pinnedProject ?? localPinProject;

  const hoverProject = (proj: string | null) => {
    if (props.onHoverProject) props.onHoverProject(proj);
    else setLocalHoverProject(proj);
  };

  const togglePinProject = (proj: string) => {
    if (props.onTogglePinProject) props.onTogglePinProject(proj);
    else setLocalPinProject((cur) => (projectsMatch(cur, proj) ? null : proj));
  };

  const live = useMemo(() => places.filter((p) => isLiveMachineKind(p.kind)), [places]);
  const online = useMemo(() => live.filter((p) => p.online), [live]);
  const offline = useMemo(() => live.filter((p) => !p.online), [live]);
  const nodeById = useMemo(
    () => new Map(fleetNodes.map(({ envVerify, ...node }) => [node.id, { node, envVerify }])),
    [fleetNodes],
  );

  // Precompute hardware models per online machine once so all 4 component groups share exact state.
  const machineModels = useMemo(() => {
    return online.map((place) => {
      const { node, envVerify } = (place.fleetNodeId && nodeById.get(place.fleetNodeId)) || {};
      const jobs = jobsForPlace(place, runningJobs);
      const processes = jobs.filter((j) => !isPoolJob(j));
      const poolJobs = jobs.filter(isPoolJob);
      const hw = hardwareMetaOf(place, node);
      const activeLease = activeLeaseForPlace(place, gpuLeases);
      const history = historyByPlace[place.id] ?? [];
      const cpuModel = buildCpuCoreModel({
        place,
        jobs,
        nowMs,
        hardwareMeta: hw,
        hostDetail: hostLoadDetail(processes),
      });
      const ramMatrix = buildRamMatrix(place, jobs);
      const vramMatrix = buildVramMatrix(place, jobs, activeLease);
      return {
        place,
        node,
        envVerify,
        jobs,
        poolJobs,
        hw,
        activeLease,
        history,
        cpuModel,
        ramMatrix,
        vramMatrix,
      };
    });
  }, [online, nodeById, runningJobs, gpuLeases, historyByPlace, nowMs]);

  const gpuMachines = useMemo(
    () => machineModels.filter((m) => m.place.vramTotalGb > 0 && m.vramMatrix != null),
    [machineModels],
  );
  const diskMachines = useMemo(
    () => machineModels.filter((m) => m.place.diskFreeGb != null),
    [machineModels],
  );

  // Aggregate entangled workload highlight across all online machines & all 4 hardware groups.
  const fleetEntangled = useMemo((): { summary: EntangledProjectSummary; machineLabels: string[]; firstNodeId?: string } | null => {
    if (!effectiveHighlight) return null;
    let project = effectiveHighlight;
    let color = "";
    let threadsCount = 0;
    let weightedUtilSum = 0;
    let ramGb = 0;
    let vramGb = 0;
    const matchingJobs: PoolRunningJob[] = [];
    const seenJobIds = new Set<string>();
    let matchingLease: GpuServiceLease | null = null;
    const machineLabels: string[] = [];
    let firstNodePlaceId: string | undefined;

    for (const m of machineModels) {
      const s = buildEntangledSummary({
        highlightedProject: effectiveHighlight,
        jobs: m.jobs,
        cpuModel: m.cpuModel,
        ramMatrix: m.ramMatrix,
        vramMatrix: m.vramMatrix,
        activeGpuLease: m.activeLease,
      });
      if (!s) continue;
      if (!color) color = s.color;
      project = s.project;
      threadsCount += s.threadsCount;
      weightedUtilSum += s.avgThreadUtilPct * s.threadsCount;
      ramGb += s.ramGb;
      vramGb += s.vramGb;
      machineLabels.push(m.place.label);
      if (!firstNodePlaceId && m.node) firstNodePlaceId = m.place.id;
      for (const j of s.matchingJobs) {
        if (!seenJobIds.has(j.id)) {
          seenJobIds.add(j.id);
          matchingJobs.push(j);
        }
      }
      if (!matchingLease && s.matchingLease) matchingLease = s.matchingLease;
    }

    if (machineLabels.length === 0) return null;
    return {
      summary: {
        project,
        color,
        threadsCount,
        avgThreadUtilPct: threadsCount > 0 ? Math.round(weightedUtilSum / threadsCount) : 0,
        ramGb: Math.round(ramGb * 10) / 10,
        vramGb: Math.round(vramGb * 10) / 10,
        matchingJobs,
        matchingLease,
      },
      machineLabels,
      firstNodeId: firstNodePlaceId,
    };
  }, [effectiveHighlight, machineModels]);

  const activeControlsMachine = useMemo(
    () => (openControls ? machineModels.find((m) => m.place.id === openControls && m.node) ?? null : null),
    [openControls, machineModels],
  );

  const totalLogicalThreads = machineModels.reduce((s, m) => s + m.cpuModel.logicalThreads, 0);
  const totalRamGb = machineModels.reduce((s, m) => s + m.place.ramTotalGb, 0);
  const totalDiskGb = diskMachines.reduce((s, m) => s + (m.place.diskTotalGb ?? 0), 0);
  const totalVramGb = gpuMachines.reduce((s, m) => s + m.place.vramTotalGb, 0);

  return (
    <section aria-labelledby="live-machines-heading" className="voltage-section">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 mb-1.5">
        <h2 id="live-machines-heading" className="font-display text-sm font-bold text-[#14161a]">
          Owned hardware
        </h2>
        <span className="text-[11px] text-[#585e6c]">
          Grouped by component · 1:1 GB squares · hover any workload to trace across CPU, RAM &amp; GPU
        </span>
      </div>

      {online.length === 0 && <p className="text-sm text-[#585e6c]">No owned machine is online right now.</p>}

      {online.length > 0 && (
        <>
          {/* Compact Machine Control Strip */}
          <div
            data-testid="machine-control-strip"
            className="border-y border-[#e1e4eb] py-1.5 flex flex-wrap items-center gap-x-5 gap-y-1.5 bg-white"
          >
            {machineModels.map(({ place, node, envVerify }) => {
              const badges = abnormalBadges(place, node);
              const toggling = Boolean(place.fleetNodeId && props.togglingNodeId === place.fleetNodeId);
              const controlsOpen = Boolean(node && openControls === place.id);
              const wake = place.wakeP99Ms ?? null;
              const drops = place.frameDrops ?? 0;
              const smoothnessIssue = (wake != null && wake >= 8) || drops > 0;
              const statusDot =
                place.status === "paused" || place.status === "held-for-owner" ? "bg-[#b45309]" : "bg-[#15803d]";

              return (
                <div
                  key={place.id}
                  data-testid={`machine-${place.id}`}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 max-w-full"
                >
                  <div className="flex min-w-0 max-w-full items-center gap-x-1 sm:gap-x-2">
                    <span className={`inline-block w-2 h-2 shrink-0 ${statusDot}`} aria-hidden="true" />
                    <span className="font-display text-[13px] font-bold text-[#14161a] truncate" title={place.label}>
                      {place.label}
                    </span>
                    <span className="font-mono text-[11px] text-[#585e6c] shrink-0 whitespace-nowrap">
                      {fixedRateLabel(place)}
                    </span>
                    <MachineCapabilityTags capabilities={node?.capabilities} envVerify={envVerify} />

                    {place.fleetNodeId && (
                      <div className="inline-flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={toggling}
                          onClick={() => props.onToggleNode(place.fleetNodeId!, !place.ownerEnabled)}
                          className={`px-2 py-0.5 text-[11px] font-medium rounded-none border cursor-pointer disabled:opacity-50 ${
                            place.ownerEnabled
                              ? "border-[#c8cdd8] text-[#353942] bg-white hover:bg-[#f6f7f9] hover:border-[#14161a]"
                              : "border-[#d9480f] bg-[#d9480f] text-white hover:bg-[#b63a0a]"
                          }`}
                        >
                          {toggling ? "Saving…" : place.ownerEnabled ? "Pause" : "Resume"}
                        </button>
                        {node && (
                          <button
                            type="button"
                            aria-expanded={controlsOpen}
                            onClick={() => setOpenControls(controlsOpen ? null : place.id)}
                            className={`px-2 py-0.5 text-[11px] font-medium rounded-none border cursor-pointer ${
                              controlsOpen
                                ? "border-[#14161a] bg-[#14161a] text-white"
                                : "border-[#c8cdd8] text-[#353942] bg-white hover:bg-[#f6f7f9] hover:border-[#14161a]"
                            }`}
                          >
                            Controls
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {badges.map((b) => (
                    <span
                      key={b.text}
                      className={`px-1.5 py-0.5 text-[10px] font-semibold rounded-none border leading-none ${BADGE_TONE[b.tone]}`}
                    >
                      {b.text}
                    </span>
                  ))}

                  {smoothnessIssue && (
                    <span
                      className="px-1.5 py-0.5 text-[10px] font-medium text-[#8f4a00] bg-[#fdf1d6] border border-[#b45309] rounded-none leading-none"
                      title="Timer wake-up delay p99 and dropped frames"
                    >
                      Stutter: {drops > 0 ? `${drops} drops` : ""}
                      {drops > 0 && wake != null ? " · " : ""}
                      {wake != null ? `${wake.toFixed(1)} ms` : ""}
                    </span>
                  )}

                  {place.missingToolchains.map((tool) => (
                    <span
                      key={tool}
                      className="px-1.5 py-0.5 text-[10px] font-medium text-[#c81e1e] bg-[#fde8e8] border border-[#c81e1e] rounded-none leading-none"
                    >
                      missing {tool}
                    </span>
                  ))}

                </div>
              );
            })}
          </div>

          {/* Expandable Machine Control Drawer right below the control strip */}
          {activeControlsMachine && activeControlsMachine.node && (
            <div className="mt-2 pb-1 border-b border-[#e1e4eb]">
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="font-display text-xs font-bold text-[#14161a]">
                  Controls · {activeControlsMachine.place.label}
                </span>
                <button
                  type="button"
                  onClick={() => setOpenControls(null)}
                  className="text-[11px] text-[#585e6c] hover:text-[#14161a] cursor-pointer"
                >
                  Close
                </button>
              </div>
              <MachineControlDrawer
                node={activeControlsMachine.node}
                poolJobCount={activeControlsMachine.poolJobs.filter((j) => j.stoppable).length}
                onPatch={props.onPatchLimits}
                onStopAll={props.onStopAll}
                onRemove={props.onRemoveNode}
              />
            </div>
          )}

          {/* Fleet-wide Entangled Workload Trace Bar */}
          {fleetEntangled && (
            <div className="mt-2.5">
              <EntangledSummaryBar
                summary={fleetEntangled.summary}
                machineLabels={fleetEntangled.machineLabels}
                nowMs={nowMs}
                stoppingJobId={props.stoppingJobId}
                pinnedProject={effectivePinned}
                onStopJob={props.onStopJob}
                onOpenControls={
                  fleetEntangled.firstNodeId ? () => setOpenControls(fleetEntangled.firstNodeId!) : undefined
                }
                onClearPin={togglePinProject}
              />
            </div>
          )}

          {/* 4 Cleanly Separated Hardware Component Groups */}
          <div className="mt-3.5 space-y-5">
            {/* 1. Processors (CPU next to CPU) */}
            <div data-testid="hardware-group-cpu">
              <ComponentSectionHeader
                title="Processors"
                detail={`${machineModels.length} ${machineModels.length === 1 ? "CPU" : "CPUs"} · ${totalLogicalThreads} threads`}
              />
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-5 gap-y-4 items-stretch">
                {machineModels.map(({ place, node, cpuModel, hw, history }) => (
                  <CpuHardwareUnit
                    key={place.id}
                    place={place}
                    node={node}
                    cpuModel={cpuModel}
                    cpuModelName={hw.cpuModel}
                    history={history}
                    nowMs={nowMs}
                    sparkSpanMinutes={sparkSpanMin(history, nowMs)}
                    showMachinePrefix={true}
                    highlightedProject={effectiveHighlight}
                    onHoverProject={hoverProject}
                    onTogglePinProject={togglePinProject}
                  />
                ))}
              </div>
            </div>

            {/* 2. Graphics (GPU next to GPU — omitted if 0 GPUs) */}
            {gpuMachines.length > 0 && (
              <div data-testid="hardware-group-gpu">
                <ComponentSectionHeader
                  title="Graphics"
                  detail={`${gpuMachines.length} ${gpuMachines.length === 1 ? "GPU" : "GPUs"} · ${formatNumber(totalVramGb, 0)} GB VRAM · 1 sq = 1 GB`}
                />
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-5 gap-y-4 items-stretch">
                  {gpuMachines.map(({ place, node, vramMatrix, activeLease }) => (
                    <GpuApisContext key={place.id} value={node?.capabilities?.gpuApis}>
                      <GpuHardwareUnit
                        place={place}
                        node={node}
                        vramMatrix={vramMatrix!}
                        activeGpuLease={activeLease}
                        showMachinePrefix={true}
                        highlightedProject={effectiveHighlight}
                        onHoverProject={hoverProject}
                        onTogglePinProject={togglePinProject}
                      />
                    </GpuApisContext>
                  ))}
                </div>
              </div>
            )}

            {/* 3. Memory (RAM directly next to RAM) */}
            <div data-testid="hardware-group-ram">
              <ComponentSectionHeader
                title="Memory"
                detail={`${machineModels.length} ${machineModels.length === 1 ? "DIMM bank" : "DIMM banks"} · ${formatNumber(totalRamGb, 0)} GB · 1 sq = 1 GB`}
              />
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-5 gap-y-4 items-stretch">
                {machineModels.map(({ place, ramMatrix, hw }) => (
                  <RamHardwareUnit
                    key={place.id}
                    place={place}
                    ramMatrix={ramMatrix}
                    ramModelName={hw.ramModel}
                    showMachinePrefix={true}
                    highlightedProject={effectiveHighlight}
                    onHoverProject={hoverProject}
                    onTogglePinProject={togglePinProject}
                  />
                ))}
              </div>
            </div>

            {/* 4. Storage (NVMe directly next to NVMe) */}
            {diskMachines.length > 0 && (
              <div data-testid="hardware-group-disk">
                <ComponentSectionHeader
                  title="Storage"
                  detail={`${diskMachines.length} ${diskMachines.length === 1 ? "NVMe drive" : "NVMe drives"} · ${formatNumber(Math.round(totalDiskGb), 0)} GB · 1 sq = 1 GB`}
                />
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-5 gap-y-4 items-stretch">
                  {diskMachines.map(({ place, hw }) => (
                    <DiskHardwareUnit
                      key={place.id}
                      place={place}
                      diskModelName={hw.diskModel}
                      showMachinePrefix={true}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        </>
      )}

      <OfflineStrip places={offline} nowMs={nowMs} onRemove={props.onRemoveNode} />
    </section>
  );
}
