import { POOL_BOX } from "../../shared/machine-roles";
import { useEffect, useState } from "react";
import {
  defaultGuardHostDials,
  defaultGuardPolicy,
  type GuardHostDials,
  type GuardMetricsSnapshot,
  type GuardPolicy,
  type NormalizerMode,
} from "../../shared/types";

const HOST_LABELS: Record<string, string> = {
  pc: "PC (Windows)",
  vps: "Game host",
  [POOL_BOX]: "Pool box",
  cloud: "Cloud (Boat / GCP)",
};

const MODE_LABELS: Record<NormalizerMode, { label: string; outcome: string }> = {
  off: { label: "Off", outcome: "Commands go to Linux untouched; no dry-log." },
  "log-only": { label: "Log only", outcome: "Records what would change without mutating any command." },
  active: { label: "Active", outcome: "Rewrites $env:, portable .exe, repo \\, and Select-Object before Linux." },
};

function fmtMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${(ms / 60_000).toFixed(1)} m`;
}

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    });
  } catch {
    return iso;
  }
}

interface Props {
  policy: GuardPolicy | undefined;
  metrics: GuardMetricsSnapshot | null | undefined;
  saving: boolean;
  onSave: (next: Pick<GuardPolicy, "normalizerMode" | "hosts" | "pinnedLocal">) => void;
}

export function HostGuardSection({ policy, metrics, saving, onSave }: Props) {
  const effective = policy ?? defaultGuardPolicy();
  const hostKeys = Object.keys(effective.hosts).length ? Object.keys(effective.hosts) : ["pc", "vps", POOL_BOX, "cloud"];
  const [selectedHost, setSelectedHost] = useState<string>(hostKeys[0] ?? "pc");
  const [draft, setDraft] = useState<GuardHostDials>(() => effective.hosts[selectedHost] ?? defaultGuardHostDials(selectedHost));
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    const next = effective.hosts[selectedHost] ?? defaultGuardHostDials(selectedHost);
    setDraft(next);
    setDirty(false);
  }, [selectedHost, policy?.updatedAt]);

  const load = metrics?.hostLoads?.[selectedHost];
  const cores = load?.cores ?? (selectedHost === "pc" ? 24 : selectedHost === POOL_BOX ? 12 : 8);

  const commitHost = (nextHostDials: GuardHostDials) => {
    onSave({
      normalizerMode: effective.normalizerMode,
      hosts: { ...effective.hosts, [selectedHost]: nextHostDials },
      pinnedLocal: effective.pinnedLocal,
    });
    setDirty(false);
  };

  const setMode = (mode: NormalizerMode) => {
    if (mode === effective.normalizerMode) return;
    onSave({
      normalizerMode: mode,
      hosts: effective.hosts,
      pinnedLocal: effective.pinnedLocal,
    });
  };

  const pinLocal = (cmd: string) => {
    const trimmed = cmd.trim().slice(0, 120);
    if (!trimmed || effective.pinnedLocal.includes(trimmed)) return;
    onSave({
      normalizerMode: effective.normalizerMode,
      hosts: effective.hosts,
      pinnedLocal: [...effective.pinnedLocal, trimmed],
    });
  };

  const unpinLocal = (cmd: string) => {
    onSave({
      normalizerMode: effective.normalizerMode,
      hosts: effective.hosts,
      pinnedLocal: effective.pinnedLocal.filter((c) => c !== cmd),
    });
  };

  const updateField = (key: keyof GuardHostDials, value: number) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setDirty(true);
  };

  const resetDefaults = () => {
    const def = defaultGuardPolicy();
    onSave({ normalizerMode: def.normalizerMode, hosts: def.hosts, pinnedLocal: [] });
  };

  const sliderRows: {
    key: keyof GuardHostDials;
    label: string;
    min: number;
    max: number;
    step: number;
    outcome: (v: number) => string;
  }[] = [
    {
      key: "cpuCapPct",
      label: "OS CPU hard cap",
      min: 30,
      max: 100,
      step: 5,
      outcome: (v) => (v >= 100 ? "Uncapped (100%)" : `${v}% (${((cores * v) / 100).toFixed(1)} of ${cores} cores max)`),
    },
    {
      key: "ramCapPct",
      label: "OS RAM ceiling",
      min: 30,
      max: 100,
      step: 5,
      outcome: (v) => (v >= 100 ? "Uncapped (100%)" : `${v}% of host RAM`),
    },
    {
      key: "spillCpuPct",
      label: "Spillover CPU trigger",
      min: 40,
      max: 100,
      step: 5,
      outcome: (v) => (v >= 100 ? "Disabled (never spills on CPU)" : `Spill off-host at ${v}% CPU`),
    },
    {
      key: "spillRamPct",
      label: "Spillover RAM trigger",
      min: 40,
      max: 100,
      step: 5,
      outcome: (v) => (v >= 100 ? "Disabled (never spills on RAM)" : `Spill off-host at ${v}% RAM`),
    },
    {
      key: "threadCapPct",
      label: "Compiler thread cap",
      min: 25,
      max: 100,
      step: 5,
      outcome: (v) => (v >= 100 ? "Uncapped threads" : `${v}% (CARGO_BUILD_JOBS=${Math.max(1, Math.floor((cores * v) / 100))})`),
    },
  ];

  return (
    <section aria-labelledby="host-guard-heading" className="voltage-section">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 mb-2.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <h2 id="host-guard-heading" className="font-display text-sm font-bold text-[#14161a]">
              Host guard &amp; spillover dials
            </h2>
            <p className="text-[11px] text-[#585e6c]">
              Kernel caps, spillover triggers, and measured 48 h overhead. Edits push immediately to each machine.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-medium text-[#585e6c]">OS normalizer</span>
            <div role="radiogroup" aria-label="OS normalizer mode" className="inline-flex rounded-none border border-[#c8cdd8] bg-white">
              {(["off", "log-only", "active"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={effective.normalizerMode === m}
                  disabled={saving}
                  onClick={() => setMode(m)}
                  className={`px-2 py-0.5 text-xs font-semibold rounded-none border-l first:border-l-0 border-[#c8cdd8] cursor-pointer ${
                    effective.normalizerMode === m ? "bg-[#d9480f] text-white" : "text-[#353942] hover:bg-[#f6f7f9]"
                  }`}
                >
                  {MODE_LABELS[m].label}
                </button>
              ))}
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={resetDefaults}
            className="px-2 py-0.5 text-xs font-medium text-[#585e6c] hover:text-[#14161a] disabled:text-[#c8cdd8] cursor-pointer"
          >
            Reset dials
          </button>
        </div>
      </div>

      <p className="text-[11px] text-[#585e6c] mb-3">
        {MODE_LABELS[effective.normalizerMode].outcome}
      </p>

      {/* Host tabs + hand dials */}
      <div className="border-t border-b border-[#e1e4eb] py-3 grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-6 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div role="tablist" aria-label="Host dials" className="inline-flex flex-wrap rounded-none border border-[#c8cdd8] bg-white">
              {hostKeys.map((k) => {
                const hl = metrics?.hostLoads?.[k];
                return (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={selectedHost === k}
                    onClick={() => setSelectedHost(k)}
                    className={`px-2.5 py-1 text-xs font-semibold rounded-none border-l first:border-l-0 border-[#c8cdd8] cursor-pointer ${
                      selectedHost === k ? "bg-[#14161a] text-white" : "text-[#353942] hover:bg-[#f6f7f9]"
                    }`}
                  >
                    {HOST_LABELS[k] ?? k}
                    {hl?.cpuPct != null ? <span className="ml-1.5 font-mono text-[10px] opacity-80">{hl.cpuPct}%</span> : null}
                  </button>
                );
              })}
            </div>
            {dirty && (
              <button
                type="button"
                disabled={saving}
                onClick={() => commitHost(draft)}
                className="px-2.5 py-1 text-xs font-semibold bg-[#d9480f] text-white hover:bg-[#b83b0a] disabled:opacity-50 rounded-none cursor-pointer"
              >
                {saving ? "Saving…" : "Apply dials"}
              </button>
            )}
          </div>

          {load && (
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[#353942] bg-[#f6f7f9] px-2.5 py-1.5 border border-[#e1e4eb]">
              <span>
                CPU <strong className="font-mono">{load.cpuPct ?? "—"}%</strong>
              </span>
              <span>
                RAM <strong className="font-mono">{load.ramUsedPct ?? "—"}%</strong>
              </span>
              {load.wakeP99Ms != null && (
                <span>
                  Wake p99 <strong className="font-mono">{load.wakeP99Ms.toFixed(1)} ms</strong>
                </span>
              )}
              {load.droppedFrames != null && (
                <span>
                  Dropped frames <strong className="font-mono">{load.droppedFrames}</strong>
                </span>
              )}
              <span>
                Kernel cap <strong className="font-mono">{load.enforcedCpuCapPct ?? draft.cpuCapPct}%</strong>
              </span>
            </div>
          )}

          <div className="space-y-2.5">
            {sliderRows.map((row) => {
              const val = draft[row.key];
              return (
                <div key={row.key} className="space-y-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                    <label htmlFor={`dial-${selectedHost}-${row.key}`} className="font-medium text-[#14161a]">
                      {row.label}
                    </label>
                    <span className="font-mono text-[11px] text-[#353942] tabular-nums">{row.outcome(val)}</span>
                  </div>
                  <input
                    id={`dial-${selectedHost}-${row.key}`}
                    type="range"
                    min={row.min}
                    max={row.max}
                    step={row.step}
                    value={val}
                    onChange={(e) => updateField(row.key, Number(e.target.value))}
                    className="w-full accent-[#d9480f] cursor-pointer"
                  />
                </div>
              );
            })}
          </div>
        </div>

        {/* Real 48h Measurements */}
        <div className="lg:col-span-6 space-y-3 lg:border-l lg:border-[#e1e4eb] lg:pl-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-xs font-bold text-[#14161a]">
              Measured spillover &amp; failure rates ({metrics?.windowHours ?? 48} h)
            </h3>
            {metrics?.updatedAt && (
              <span className="text-[11px] text-[#585e6c] font-mono">Updated {fmtTime(metrics.updatedAt)}</span>
            )}
          </div>

          {metrics ? (
            <>
              <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs border-b border-[#e1e4eb] pb-2">
                <span>
                  Jobs <strong className="font-mono tabular-nums">{metrics.totalJobs}</strong>
                </span>
                <span>
                  Clamped <strong className="font-mono tabular-nums">{metrics.clampedCount}</strong>
                </span>
                <span>
                  Spilled <strong className="font-mono tabular-nums">{metrics.spilledCount}</strong>
                </span>
                <span>
                  Normalizer hits <strong className="font-mono tabular-nums">{metrics.normalizedCount}</strong>
                </span>
                <span className={metrics.envFailCount > 0 ? "text-[#c81e1e]" : ""}>
                  Env failures <strong className="font-mono tabular-nums">{metrics.envFailCount}</strong>
                </span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-[11px]">
                  <thead>
                    <tr className="border-b border-[#e1e4eb] text-[#585e6c]">
                      <th className="py-1 pr-2 font-semibold">Place</th>
                      <th className="py-1 px-2 font-semibold text-right">Jobs</th>
                      <th className="py-1 px-2 font-semibold text-right">Env fail</th>
                      <th className="py-1 px-2 font-semibold text-right">Sync p50</th>
                      <th className="py-1 px-2 font-semibold text-right">Wall p50</th>
                      <th className="py-1 pl-2 font-semibold text-right">Wall p95</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#eef0f4] font-mono tabular-nums">
                    {metrics.byPlace.map((p) => (
                      <tr key={p.place} className="hover:bg-[#f6f7f9]">
                        <td className="py-1 pr-2 font-sans font-semibold text-[#14161a]">{p.place}</td>
                        <td className="py-1 px-2 text-right">{p.jobs}</td>
                        <td className={`py-1 px-2 text-right ${p.envFailed > 0 ? "text-[#c81e1e] font-semibold" : "text-[#585e6c]"}`}>
                          {p.envFailed}
                        </td>
                        <td className="py-1 px-2 text-right text-[#353942]">{fmtMs(p.syncP50Ms)}</td>
                        <td className="py-1 px-2 text-right text-[#353942]">{fmtMs(p.wallP50Ms)}</td>
                        <td className="py-1 pl-2 text-right text-[#585e6c]">{fmtMs(p.wallP95Ms)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {metrics.calibration && metrics.calibration.points.length > 0 && (
                <div className="pt-1">
                  <div className="text-[11px] font-semibold text-[#14161a] mb-1">
                    Hardware calibration ({metrics.calibration.host}, {fmtTime(metrics.calibration.at)})
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-[11px] font-mono tabular-nums">
                      <thead>
                        <tr className="border-b border-[#e1e4eb] text-[#585e6c] font-sans">
                          <th className="py-0.5 pr-2 font-semibold">Cap dial</th>
                          <th className="py-0.5 px-2 font-semibold text-right">Host CPU</th>
                          <th className="py-0.5 px-2 font-semibold text-right">Wake p99</th>
                          <th className="py-0.5 pl-2 font-semibold text-right">Drops</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#eef0f4]">
                        {metrics.calibration.points.map((pt) => (
                          <tr key={pt.capPct}>
                            <td className="py-0.5 pr-2">{pt.capPct}%</td>
                            <td className="py-0.5 px-2 text-right">{pt.actualHostCpuPct.toFixed(1)}%</td>
                            <td className="py-0.5 px-2 text-right">{pt.wakeP99Ms != null ? `${pt.wakeP99Ms.toFixed(1)} ms` : "—"}</td>
                            <td className="py-0.5 pl-2 text-right">{pt.droppedFrames ?? "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          ) : (
            <p className="text-xs text-[#585e6c] py-2">
              No guard measurements pushed yet. Run <code className="font-mono text-[#14161a]">compute guard sync</code> or start the PC daemon to populate real 48 h numbers.
            </p>
          )}
        </div>
      </div>

      {/* Pinned local commands + recent audit */}
      {(effective.pinnedLocal.length > 0 || (metrics?.recentAudit?.length ?? 0) > 0) && (
        <div className="mt-2.5 space-y-2">
          {effective.pinnedLocal.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="font-semibold text-[#585e6c]">Pinned local:</span>
              {effective.pinnedLocal.map((cmd) => (
                <span key={cmd} className="inline-flex items-center gap-1 px-1.5 py-0.5 border border-[#c8cdd8] bg-[#f6f7f9] font-mono text-[#14161a]">
                  {cmd}
                  <button
                    type="button"
                    aria-label={`Remove ${cmd}`}
                    onClick={() => unpinLocal(cmd)}
                    className="text-[#585e6c] hover:text-[#c81e1e] cursor-pointer font-sans font-bold"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          {metrics && metrics.recentAudit.length > 0 && (
            <div className="overflow-x-auto">
              <div className="text-[11px] font-semibold text-[#585e6c] mb-1">Recent guard &amp; env-failure events</div>
              <table className="w-full text-left border-collapse text-[11px]">
                <tbody className="divide-y divide-[#eef0f4]">
                  {metrics.recentAudit.slice(0, 6).map((row, idx) => (
                    <tr key={`${row.ts}-${idx}`} className="hover:bg-[#f6f7f9]">
                      <td className="py-1 pr-2 font-mono text-[#585e6c] whitespace-nowrap">{fmtTime(row.ts)}</td>
                      <td className={`py-1 px-2 font-semibold whitespace-nowrap ${row.event === "env-failure" ? "text-[#c81e1e]" : "text-[#353942]"}`}>
                        {row.event}
                      </td>
                      <td className="py-1 px-2 font-mono text-[#585e6c] whitespace-nowrap">{row.place}</td>
                      <td className="py-1 px-2 font-mono text-[#14161a] max-w-[130px] sm:max-w-[260px] truncate" title={row.cmd}>
                        {row.cmd}
                      </td>
                      <td
                        className="hidden sm:table-cell py-1 px-2 text-[#585e6c] max-w-[260px] truncate"
                        title={row.reason ?? undefined}
                      >
                        {row.reason ?? fmtMs(row.wallMs)}
                      </td>
                      <td className="py-1 pl-2 text-right whitespace-nowrap">
                        {row.place !== "pc" && (
                          <button
                            type="button"
                            onClick={() => pinLocal(row.cmd.split(/\s+/).slice(0, 3).join(" "))}
                            className="text-[11px] font-medium text-[#d9480f] hover:underline cursor-pointer"
                          >
                            Keep local
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
