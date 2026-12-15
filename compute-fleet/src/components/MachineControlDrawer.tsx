// Inline fine-grained machine controls: Fluid/Away/Work/Gaming presets, 1-unit stepped sliders + direct numeric inputs,
// auto-pause-on-game toggle, live sandbox scope notice, Pause/Resume, Stop all pool jobs, Copy owner link, and Remove.

import { useEffect, useRef, useState } from "react";
import {
  CPU_PCT_RANGE,
  effectiveCpuPct,
  GPU_TEMP_RANGE,
  type FleetNode,
  type GpuMode,
  type LimitProfile,
  type NodeLimits,
} from "../../shared/types";

export type SaveState = "idle" | "saving" | "saved" | "error";

interface MachineControlDrawerProps {
  node: FleetNode;
  /** Pool jobs (not machine processes) running on this node right now. */
  poolJobCount: number;
  onPatch: (nodeId: string, patch: Partial<NodeLimits>) => Promise<void>;
  onStopAll: (nodeId: string) => Promise<void>;
  onRemove: (nodeId: string) => void;
}

export const QUICK_PROFILES: Array<{ profile: Exclude<LimitProfile, "custom">; label: string; detail: string }> = [
  { profile: "away", label: "Max / Away", detail: "90% CPU · 75% RAM · GPU on" },
  { profile: "work", label: "Balanced / Work", detail: "40% CPU · 40% RAM · GPU off" },
  { profile: "gaming", label: "Quiet / Gaming", detail: "10% CPU · 15% RAM · GPU off" },
];

const SAVE_DEBOUNCE_MS = 250;

function clampInt(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function FineSlider(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  valueText?: string;
  hint?: string;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const step = (delta: number) => props.onChange(clampInt(props.value + delta, props.min, props.max));
  return (
    <div className="min-w-0">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-[#14161a] truncate">{props.label}</span>
        <div className="flex items-center gap-1 shrink-0">
          {props.valueText && (
            <span className="font-mono text-[11px] text-[#585e6c] tabular-nums hidden sm:inline">
              {props.valueText}
            </span>
          )}
          <div className="inline-flex items-center border border-[#c8cdd8] bg-white rounded-none">
            <button
              type="button"
              disabled={props.disabled || props.value <= props.min}
              onClick={() => step(-1)}
              aria-label={`Decrease ${props.label}`}
              className="px-1.5 py-0.5 font-mono text-xs text-[#353942] hover:bg-[#f6f7f9] hover:text-[#14161a] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
            >
              −
            </button>
            <input
              type="number"
              min={props.min}
              max={props.max}
              step={1}
              value={props.value}
              disabled={props.disabled}
              aria-label={`${props.label} value`}
              onChange={(e) => {
                if (e.target.value === "") return;
                props.onChange(clampInt(Number(e.target.value), props.min, props.max));
              }}
              className="w-12 px-1 py-0.5 text-center font-mono text-xs font-semibold text-[#14161a] tabular-nums border-x border-[#e1e4eb] bg-white focus:outline-none focus:bg-[#fde9e0]/40 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
            />
            <span className="px-1 font-mono text-[10px] text-[#585e6c] select-none">{props.unit}</span>
            <button
              type="button"
              disabled={props.disabled || props.value >= props.max}
              onClick={() => step(1)}
              aria-label={`Increase ${props.label}`}
              className="px-1.5 py-0.5 font-mono text-xs text-[#353942] border-l border-[#e1e4eb] hover:bg-[#f6f7f9] hover:text-[#14161a] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
            >
              +
            </button>
          </div>
        </div>
      </div>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={1}
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => props.onChange(Number(e.target.value))}
        className="w-full mt-1"
        aria-label={props.label}
      />
      {props.hint && <div className="mt-0.5 text-[11px] text-[#585e6c]">{props.hint}</div>}
    </div>
  );
}

export function MachineControlDrawer({ node, poolJobCount, onPatch, onStopAll, onRemove }: MachineControlDrawerProps) {
  const [draft, setDraft] = useState<NodeLimits>(node.limits);
  const [save, setSave] = useState<SaveState>("idle");
  const [stopping, setStopping] = useState(false);
  const [copied, setCopied] = useState(false);
  const pending = useRef<Partial<NodeLimits>>({});
  const timer = useRef<number | null>(null);
  const editing = useRef(false);

  // Follow the hub's limits unless the user is mid-drag.
  useEffect(() => {
    if (!editing.current) setDraft(node.limits);
  }, [node.limits]);

  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    [],
  );

  const flush = async () => {
    const patch = pending.current;
    pending.current = {};
    timer.current = null;
    if (Object.keys(patch).length === 0) return;
    setSave("saving");
    try {
      await onPatch(node.id, patch);
      setSave("saved");
    } catch {
      setSave("error");
    } finally {
      editing.current = false;
    }
  };

  const change = (patch: Partial<NodeLimits>, immediate = false) => {
    editing.current = true;
    setDraft((d) => ({ ...d, ...patch }));
    pending.current = { ...pending.current, ...patch };
    setSave("saving");
    if (timer.current) window.clearTimeout(timer.current);
    if (immediate) void flush();
    else timer.current = window.setTimeout(() => void flush(), SAVE_DEBOUNCE_MS);
  };

  const hw = node.hardware;
  const hasGpu = Boolean(hw.gpuName && hw.vramTotalGb > 0);
  const cpuPct = draft.maxCpuPct ?? CPU_PCT_RANGE.default;
  const tempMax = draft.maxGpuTempC ?? GPU_TEMP_RANGE.default;
  const off = !draft.enabled;
  const isFluid = draft.enabled && cpuPct >= 100 && draft.maxCores >= hw.cores && draft.profile !== "away" && draft.profile !== "work" && draft.profile !== "gaming";
  const isSandbox = (node.caps ?? []).includes("pc-sandbox") || node.id === "pc-sandbox";
  const activeGame = node.telemetry?.activeGame ?? null;

  const applyFluid = () => {
    change(
      {
        enabled: true,
        profile: "custom",
        maxCores: hw.cores,
        maxCpuPct: 100,
        maxRamGb: Math.max(1, Math.floor(hw.ramTotalGb * 0.75)),
        autoPauseOnGame: true,
      },
      true,
    );
  };

  const stopAll = async () => {
    setStopping(true);
    try {
      await onStopAll(node.id);
    } finally {
      setStopping(false);
    }
  };

  const copyOwner = () => {
    if (!node.ownerUrl) return;
    void navigator.clipboard?.writeText(node.ownerUrl);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="mt-2 pt-2 border-t border-[#14161a]" data-testid="control-drawer">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <div className="font-display text-xs font-bold text-[#14161a]">Limits for jobs on {node.label}</div>
          <span className="font-mono text-[11px] text-[#585e6c] tabular-nums">
            Effective CPU cap: {off ? "0%" : `${effectiveCpuPct({ maxCores: draft.maxCores, maxCpuPct: cpuPct }, hw.cores)}%`}
            {activeGame ? ` · Game active (${activeGame})` : ""}
          </span>
        </div>
        <div className="text-xs tabular-nums" role="status" aria-live="polite">
          {save === "saving" && <span className="text-[#585e6c]">Saving…</span>}
          {save === "saved" && <span className="text-[#15803d] font-semibold">Saved</span>}
          {save === "error" && <span className="text-[#c81e1e] font-semibold">Could not save</span>}
        </div>
      </div>

      {isSandbox && (
        <div className="mt-1.5 pl-2 py-1 border-l-2 border-[#d9480f] bg-[#f6f7f9] text-[11px] text-[#353942]" data-testid="sandbox-scope-note">
          Controls apply to processes inside <span className="font-mono font-semibold text-[#14161a]">pc-sandbox</span> (Windows Job Object, automatic yield when gaming). Bare host apps and desktop threads outside the sandbox are not capped by these sliders.
        </div>
      )}

      <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-1">
        <button
          type="button"
          disabled={off}
          onClick={applyFluid}
          aria-pressed={isFluid}
          className={`text-left px-2 py-1.5 rounded-none border text-xs cursor-pointer disabled:opacity-50 ${
            isFluid ? "border-[#d9480f] bg-[#d9480f] text-white" : "border-[#c8cdd8] bg-white text-[#14161a] hover:bg-[#f6f7f9]"
          }`}
        >
          <span className="block font-semibold">Fluid / Auto</span>
          <span className={`block font-mono text-[10px] ${isFluid ? "text-white/85" : "text-[#585e6c]"}`}>100% idle · yields on game</span>
        </button>
        {QUICK_PROFILES.map((p) => {
          const on = !isFluid && draft.profile === p.profile;
          return (
            <button
              key={p.profile}
              type="button"
              disabled={off}
              onClick={() => change({ profile: p.profile }, true)}
              aria-pressed={on}
              className={`text-left px-2 py-1.5 rounded-none border text-xs cursor-pointer disabled:opacity-50 ${
                on ? "border-[#d9480f] bg-[#d9480f] text-white" : "border-[#c8cdd8] bg-white text-[#14161a] hover:bg-[#f6f7f9]"
              }`}
            >
              <span className="block font-semibold">{p.label}</span>
              <span className={`block font-mono text-[10px] ${on ? "text-white/85" : "text-[#585e6c]"}`}>{p.detail}</span>
            </button>
          );
        })}
      </div>

      <div className="mt-2.5 grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-2.5">
        <FineSlider
          label="CPU cap"
          value={cpuPct}
          min={CPU_PCT_RANGE.min}
          max={CPU_PCT_RANGE.max}
          unit="%"
          hint={`Effective max ${effectiveCpuPct({ maxCores: draft.maxCores, maxCpuPct: cpuPct }, hw.cores)}% of ${hw.cores} threads (1% precision)`}
          disabled={off}
          onChange={(v) => change({ maxCpuPct: v, profile: "custom" })}
        />
        <FineSlider
          label="CPU threads"
          value={draft.maxCores}
          min={0}
          max={hw.cores}
          unit="t"
          valueText={`of ${hw.cores}`}
          disabled={off}
          onChange={(v) => change({ maxCores: v, profile: "custom" })}
        />
        <FineSlider
          label="RAM limit"
          value={draft.maxRamGb}
          min={0}
          max={Math.max(1, Math.floor(hw.ramTotalGb))}
          unit="GB"
          valueText={`of ${Math.floor(hw.ramTotalGb)}`}
          disabled={off}
          onChange={(v) => change({ maxRamGb: v, profile: "custom" })}
        />
        <FineSlider
          label="Disk workspace"
          value={draft.maxDiskGb}
          min={0}
          max={Math.max(5, Math.floor(hw.diskTotalGb))}
          unit="GB"
          hint={`Keeps at least ${draft.minFreeDiskGb} GB free on drive`}
          disabled={off}
          onChange={(v) => change({ maxDiskGb: v, profile: "custom" })}
        />
        <FineSlider
          label="Keep disk free"
          value={draft.minFreeDiskGb}
          min={5}
          max={Math.max(20, Math.floor(hw.diskTotalGb * 0.8))}
          unit="GB"
          hint="Refuses jobs once free space falls below this floor"
          disabled={off}
          onChange={(v) => change({ minFreeDiskGb: v, profile: "custom" })}
        />
        <label className="flex items-center justify-between gap-2 pt-1 text-xs cursor-pointer select-none">
          <div>
            <div className="font-medium text-[#14161a]">Auto-yield when gaming</div>
            <div className="text-[11px] text-[#585e6c]">Drops sandbox CPU &amp; releases GPU the instant a game starts</div>
          </div>
          <input
            type="checkbox"
            checked={draft.autoPauseOnGame !== false}
            disabled={off}
            onChange={(e) => change({ autoPauseOnGame: e.target.checked }, true)}
            className="w-4 h-4 shrink-0 cursor-pointer"
          />
        </label>
        {hasGpu && (
          <>
            <div className="min-w-0">
              <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="font-medium text-[#14161a]">GPU mode</span>
                <span className="font-mono text-[11px] text-[#585e6c] truncate">{hw.gpuName}</span>
              </div>
              <div className="mt-1 flex border border-[#c8cdd8] rounded-none overflow-hidden text-xs" role="group" aria-label="GPU mode">
                {(["off", "idle", "always"] as GpuMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={off}
                    aria-pressed={draft.gpuMode === mode}
                    onClick={() => change({ gpuMode: mode, profile: "custom" }, true)}
                    className={`flex-1 px-2 py-1 cursor-pointer border-l first:border-l-0 border-[#c8cdd8] disabled:opacity-50 ${
                      draft.gpuMode === mode ? "bg-[#d9480f] text-white font-semibold" : "bg-white text-[#353942] hover:bg-[#f6f7f9]"
                    }`}
                  >
                    {mode === "off" ? "Off" : mode === "idle" ? "Idle only" : "Always"}
                  </button>
                ))}
              </div>
            </div>
            <FineSlider
              label="VRAM limit"
              value={draft.gpuMode === "off" ? 0 : draft.maxVramGb}
              min={0}
              max={Math.max(1, Math.floor(hw.vramTotalGb))}
              unit="GB"
              valueText={`of ${Math.floor(hw.vramTotalGb)}`}
              disabled={off || draft.gpuMode === "off"}
              onChange={(v) => change({ maxVramGb: v, profile: "custom" })}
            />
            <FineSlider
              label="GPU temp cap"
              value={tempMax}
              min={GPU_TEMP_RANGE.min}
              max={GPU_TEMP_RANGE.max}
              unit="°C"
              hint="GPU jobs yield above this and wait until the card cools"
              disabled={off || draft.gpuMode === "off"}
              onChange={(v) => change({ maxGpuTempC: v, profile: "custom" })}
            />
          </>
        )}
      </div>

      <div className="mt-3 pt-2 border-t border-[#e1e4eb] flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => change({ enabled: !draft.enabled }, true)}
          className={`px-2.5 py-1 text-xs font-semibold rounded-none cursor-pointer ${
            draft.enabled ? "bg-white border border-[#c8cdd8] text-[#14161a] hover:border-[#14161a] hover:bg-[#f6f7f9]" : "bg-[#d9480f] text-white hover:bg-[#b63a0a]"
          }`}
        >
          {draft.enabled ? "Pause machine" : "Resume machine"}
        </button>
        <button
          type="button"
          disabled={stopping || poolJobCount === 0}
          onClick={() => void stopAll()}
          className="px-2.5 py-1 text-xs font-medium text-[#c81e1e] bg-white border border-[#c81e1e] rounded-none hover:bg-[#fde8e8] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
        >
          {stopping ? "Stopping…" : poolJobCount > 0 ? `Stop all jobs (${poolJobCount})` : "No jobs to stop"}
        </button>
        {node.ownerUrl && (
          <button
            type="button"
            onClick={copyOwner}
            className="px-2.5 py-1 text-xs font-medium text-[#353942] bg-white border border-[#c8cdd8] rounded-none hover:border-[#14161a] hover:bg-[#f6f7f9] cursor-pointer"
          >
            {copied ? "Copied" : "Copy owner link"}
          </button>
        )}
        {(!node.online || node.pairedFriend) && (
          <button
            type="button"
            onClick={() => onRemove(node.id)}
            className="ml-auto px-2.5 py-1 text-xs font-medium text-[#c81e1e] bg-white border border-[#c81e1e] rounded-none hover:bg-[#fde8e8] cursor-pointer"
          >
            Remove machine
          </button>
        )}
      </div>
    </div>
  );
}
