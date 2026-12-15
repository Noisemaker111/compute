import { useEffect, useRef, useState } from "react";
import {
  CPU_PCT_RANGE,
  GPU_TEMP_RANGE,
  effectiveCpuPct,
  type FleetNode,
  type GpuMode,
  type NodeLimits,
} from "../shared/types";
import { formatDetroitTime } from "./format";

interface NodePanelProps {
  node: FleetNode;
  isAdmin: boolean;
  onUpdateLimits: (nodeId: string, patch: Partial<NodeLimits>) => void;
  onCancelJob: (nodeId: string, jobId: string) => void;
  onRemoveNode?: (nodeId: string) => void;
}

function SliderRow(props: {
  label: string;
  valueText: string;
  subText: string;
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  onChange: (val: number) => void;
}) {
  const pct = props.max > props.min ? Math.round(((props.value - props.min) / (props.max - props.min)) * 100) : 0;
  return (
    <div className="py-3.5 border-t border-slate-200 first:border-t-0">
      <div className="flex items-baseline justify-between gap-3 mb-2">
        <span className="text-sm font-medium text-slate-900">{props.label}</span>
        <span className="text-sm font-semibold tabular-nums text-slate-900">{props.valueText}</span>
      </div>
      <div className="flex items-center gap-3">
        <input
          type="range"
          min={props.min}
          max={props.max}
          step={1}
          value={props.value}
          disabled={props.disabled}
          onChange={(e) => props.onChange(Number(e.target.value))}
          className="w-full"
          aria-label={props.label}
        />
        <span className="w-10 text-right text-xs tabular-nums text-slate-500">{pct}%</span>
      </div>
      <div className="mt-1 text-xs text-slate-500">{props.subText}</div>
    </div>
  );
}

export function NodePanel({ node, isAdmin, onUpdateLimits, onCancelJob, onRemoveNode }: NodePanelProps) {
  const [draft, setDraft] = useState<NodeLimits>(node.limits);
  const [copiedOwner, setCopiedOwner] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setDraft(node.limits);
  }, [
    node.id,
    node.limits.enabled,
    node.limits.maxCores,
    node.limits.maxRamGb,
    node.limits.maxDiskGb,
    node.limits.minFreeDiskGb,
    node.limits.gpuMode,
    node.limits.maxVramGb,
    node.limits.maxGpuTempC,
    node.limits.maxCpuPct,
  ]);

  const commit = (patch: Partial<NodeLimits>, immediate = false) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    if (immediate) {
      onUpdateLimits(node.id, patch);
    } else {
      timerRef.current = window.setTimeout(() => {
        onUpdateLimits(node.id, patch);
      }, 140);
    }
  };

  const hw = node.hardware;
  const t = node.telemetry;
  const hasGpu = Boolean(hw.gpuName && hw.vramTotalGb > 0);
  const osLabel = hw.platform === "win32" ? "Windows" : hw.platform === "linux" ? "Linux" : hw.platform;
  const ramMax = Math.max(1, Math.floor(hw.ramTotalGb));
  const diskMax = Math.max(5, Math.floor(hw.diskTotalGb));
  const vramMax = Math.max(1, Math.floor(hw.vramTotalGb));
  const cpuPct = draft.maxCpuPct ?? CPU_PCT_RANGE.default;
  const tempMax = draft.maxGpuTempC ?? GPU_TEMP_RANGE.default;

  const copyOwnerLink = () => {
    if (!node.ownerUrl) return;
    navigator.clipboard?.writeText(node.ownerUrl);
    setCopiedOwner(true);
    window.setTimeout(() => setCopiedOwner(false), 1800);
  };

  const abnormalBadge = !node.online
    ? { text: "OFFLINE", cls: "bg-red-100 text-red-700 border-red-200" }
    : !draft.enabled
      ? { text: "PAUSED", cls: "bg-amber-100 text-amber-800 border-amber-200" }
      : t?.activeGame
        ? { text: `GAME RUNNING · ${t.activeGame}`, cls: "bg-amber-100 text-amber-800 border-amber-200" }
        : null;

  return (
    <section className="bg-white border-t border-b border-[#e1e4eb] py-3">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#e1e4eb]">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-display text-base font-bold text-[#14161a]">{node.label}</h2>
            <span className="font-mono text-xs text-[#585e6c]">
              {osLabel} · {hw.arch}
            </span>
            {abnormalBadge && (
              <span className={`px-1.5 py-0.5 text-[10px] font-semibold rounded-none border ${abnormalBadge.cls}`}>
                {abnormalBadge.text}
              </span>
            )}
          </div>
          <div className="mt-0.5 font-mono text-xs text-[#585e6c] tabular-nums">
            {node.online
              ? `Updated ${formatDetroitTime(t?.updatedAt || node.lastSeenAt)}`
              : `Last seen ${formatDetroitTime(node.lastSeenAt)}`}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {isAdmin && node.ownerUrl && (
            <button
              type="button"
              onClick={copyOwnerLink}
              className="px-2.5 py-1 text-xs font-medium text-[#353942] border border-[#c8cdd8] rounded-none hover:border-[#14161a] hover:bg-[#f6f7f9] cursor-pointer"
            >
              {copiedOwner ? "Copied owner link" : "Copy slider link"}
            </button>
          )}
          <button
            type="button"
            onClick={() => commit({ enabled: !draft.enabled }, true)}
            className={`px-3 py-1 text-xs font-semibold rounded-none cursor-pointer ${
              draft.enabled
                ? "bg-[#14161a] text-white hover:bg-[#353942]"
                : "bg-[#d9480f] text-white hover:bg-[#b63a0a]"
            }`}
          >
            {draft.enabled ? "Pause machine" : "Resume machine"}
          </button>
          {isAdmin && !node.online && onRemoveNode && (
            <button
              type="button"
              onClick={() => onRemoveNode(node.id)}
              className="px-2.5 py-1 text-xs font-medium text-[#c81e1e] border border-[#c81e1e] rounded-none hover:bg-[#fde8e8] cursor-pointer"
            >
              Remove
            </button>
          )}
        </div>
      </div>

      <div className="mt-1">
        <SliderRow
          label="CPU cores allowed"
          valueText={`${draft.maxCores} / ${hw.cores} cores`}
          subText={
            t
              ? `Live CPU use: ${t.cpuPct}% · enforced at OS level (${hw.platform === "win32" ? "Windows Job hard cap" : "Linux cgroup CPUQuota"})`
              : `Total hardware: ${hw.cores} cores`
          }
          value={draft.maxCores}
          min={0}
          max={hw.cores}
          disabled={!draft.enabled}
          onChange={(v) => commit({ maxCores: v })}
        />

        <SliderRow
          label="CPU use cap"
          valueText={`${cpuPct}% of the whole CPU`}
          subText={`Jobs get at most ${effectiveCpuPct({ maxCores: draft.maxCores, maxCpuPct: cpuPct }, hw.cores)}% (the stricter of this and the cores above), at normal priority${hw.platform === "win32" ? ", hard-capped by Windows" : ""}`}
          value={cpuPct}
          min={CPU_PCT_RANGE.min}
          max={CPU_PCT_RANGE.max}
          disabled={!draft.enabled}
          onChange={(v) => commit({ maxCpuPct: v })}
        />

        <SliderRow
          label="RAM allowed"
          valueText={`${draft.maxRamGb} / ${ramMax} GB`}
          subText={
            t
              ? `Live RAM free: ${t.ramFreeGb} GB of ${hw.ramTotalGb} GB · hard memory limit per job`
              : `Total hardware: ${hw.ramTotalGb} GB RAM`
          }
          value={draft.maxRamGb}
          min={0}
          max={ramMax}
          disabled={!draft.enabled}
          onChange={(v) => commit({ maxRamGb: v })}
        />

        <div className="py-3.5 border-t border-slate-200">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <span className="text-sm font-medium text-slate-900">
              GPU {hasGpu ? `(${hw.gpuName})` : "(none detected)"}
            </span>
            {hasGpu && (
              <div className="flex border border-[#c8cdd8] rounded-none overflow-hidden text-xs">
                {(["off", "idle", "always"] as GpuMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={!draft.enabled}
                    onClick={() => commit({ gpuMode: mode }, true)}
                    className={`px-2.5 py-0.5 cursor-pointer border-l first:border-l-0 border-[#c8cdd8] ${
                      draft.gpuMode === mode
                        ? "bg-[#d9480f] text-white font-semibold"
                        : "bg-white text-[#353942] hover:bg-[#f6f7f9]"
                    }`}
                  >
                    {mode === "off" ? "Off" : mode === "idle" ? "Idle only" : "Always"}
                  </button>
                ))}
              </div>
            )}
          </div>
          {hasGpu ? (
            <>
              <div className="flex items-center gap-3">
                <input
                  type="range"
                  min={0}
                  max={vramMax}
                  step={1}
                  value={draft.gpuMode === "off" ? 0 : draft.maxVramGb}
                  disabled={!draft.enabled || draft.gpuMode === "off"}
                  onChange={(e) => commit({ maxVramGb: Number(e.target.value) })}
                  className="w-full"
                  aria-label="GPU VRAM allowed"
                />
                <span className="w-20 text-right text-xs font-semibold tabular-nums text-slate-900">
                  {draft.gpuMode === "off" ? "0" : draft.maxVramGb} / {vramMax} GB
                </span>
              </div>
              <div className="mt-1 text-xs text-slate-500">
                {t
                  ? `Live GPU: ${t.gpuUtilPct}% · ${t.vramUsedGb}/${hw.vramTotalGb} GB VRAM${t.gpuTempC != null ? ` · ${t.gpuTempC}°C` : ""}${draft.gpuMode === "idle" ? " · yields automatically when a game is open" : ""}`
                  : `${hw.vramTotalGb} GB VRAM total`}
              </div>
              <div className="mt-3 flex items-baseline justify-between gap-3">
                <span className="text-sm font-medium text-slate-900">GPU temperature limit</span>
                <span className="text-sm font-semibold tabular-nums text-slate-900">{tempMax} °C</span>
              </div>
              <input
                type="range"
                min={GPU_TEMP_RANGE.min}
                max={GPU_TEMP_RANGE.max}
                step={1}
                value={tempMax}
                disabled={!draft.enabled || draft.gpuMode === "off"}
                onChange={(e) => commit({ maxGpuTempC: Number(e.target.value) })}
                className="w-full mt-2"
                aria-label="GPU temperature limit"
              />
              <div className="mt-1 text-xs text-slate-500">
                A GPU job is stopped the moment the card passes this, and none start until it cools.
              </div>
            </>
          ) : (
            <div className="text-xs text-slate-500">CPU-only machine — GPU jobs will not route here.</div>
          )}
        </div>

        <SliderRow
          label="Disk workspace allowed"
          valueText={`${draft.maxDiskGb} GB max · keep ${draft.minFreeDiskGb} GB free`}
          subText={t ? `Live free disk: ${t.diskFreeGb} GB of ${hw.diskTotalGb} GB` : `Total disk: ${hw.diskTotalGb} GB`}
          value={draft.maxDiskGb}
          min={0}
          max={diskMax}
          disabled={!draft.enabled}
          onChange={(v) => commit({ maxDiskGb: v })}
        />
      </div>

      {t && t.activeJobs.length > 0 && (
        <div className="mt-3 pt-3 border-t border-slate-200">
          <div className="text-xs font-medium text-slate-600 mb-2">Running now ({t.activeJobs.length})</div>
          <div className="space-y-1.5">
            {t.activeJobs.map((job) => (
              <div
                key={job.jobId}
                className="flex items-center justify-between gap-3 text-xs bg-[#f6f7f9] border-l-2 border-[#d9480f] px-2.5 py-1.5 rounded-none"
              >
                <div className="min-w-0 truncate">
                  <span className="font-semibold text-slate-900">{job.name}</span>
                  <span className="text-slate-600">
                    {" "}
                    · {job.kind.toUpperCase()} · {job.cmd}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onCancelJob(node.id, job.jobId)}
                  className="shrink-0 text-red-700 font-medium hover:underline cursor-pointer"
                >
                  Stop
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
