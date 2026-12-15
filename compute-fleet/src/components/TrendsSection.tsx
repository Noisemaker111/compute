// Below-the-fold 30-day compute trends and command p50/p90/p99 timings in crisp operational slate/blue styling.

import { useState } from "react";
import type { PoolTrendsResponse } from "../../shared/types";
import { formatDetroitShortDay, formatDurationMs } from "../format";

interface TrendsSectionProps {
  trends: PoolTrendsResponse;
}

// High-contrast neutral/operational series palette (no editorial earth/terracotta, no purple aurora)
const SERIES_COLORS = ["#d9480f", "#14161a", "#15803d", "#b45309", "#0284c7", "#9aa0ad"];

export function TrendsSection({ trends }: TrendsSectionProps) {
  const [groupBy, setGroupBy] = useState<"project" | "place">("project");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const totals =
    groupBy === "project"
      ? trends.byProjectTotals.map((x) => ({ key: x.project, hours: x.hours, jobs: x.jobs }))
      : trends.byPlaceTotals.map((x) => ({ key: x.place, hours: x.hours, jobs: x.jobs }));

  const topKeys = totals.slice(0, 5).map((t) => t.key);
  const colorOf = (key: string) => {
    const idx = topKeys.indexOf(key);
    return idx >= 0 ? SERIES_COLORS[idx] : SERIES_COLORS[5];
  };

  const maxDayHours = Math.max(0.05, ...trends.days.map((d) => d.totalHours));
  const chartW = 540;
  const chartH = 122;
  const padTop = 8;
  const padBottom = 20;
  const plotH = chartH - padTop - padBottom;
  const barStep = chartW / Math.max(1, trends.days.length);
  const barW = Math.max(6, barStep - 4);

  const hoveredDay = hoverIdx != null ? trends.days[hoverIdx] : null;
  const maxCmdMs = Math.max(1000, ...trends.topCommands.map((c) => Math.max(c.p99Ms, c.p90Ms, c.p50Ms)));

  return (
    <section aria-labelledby="trends-heading" className="voltage-section">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <div className="flex flex-wrap items-baseline gap-2.5">
          <h2 id="trends-heading" className="font-display text-sm font-bold text-[#14161a]">
            30-day trends
          </h2>
          <p className="font-mono text-[11px] text-[#585e6c] tabular-nums">
            {trends.totalJobs30d} runs · {trends.totalHours30d.toFixed(2)} compute-hours
          </p>
        </div>

        <div className="flex border border-[#c8cdd8] rounded-none overflow-hidden text-xs">
          <button
            type="button"
            onClick={() => setGroupBy("project")}
            className={`px-2.5 py-0.5 cursor-pointer ${
              groupBy === "project" ? "bg-[#d9480f] text-white font-semibold" : "bg-white text-[#353942] hover:bg-[#f6f7f9]"
            }`}
          >
            By project
          </button>
          <button
            type="button"
            onClick={() => setGroupBy("place")}
            className={`px-2.5 py-0.5 cursor-pointer border-l border-[#c8cdd8] ${
              groupBy === "place" ? "bg-[#d9480f] text-white font-semibold" : "bg-white text-[#353942] hover:bg-[#f6f7f9]"
            }`}
          >
            By place
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        {/* Stacked 30-day bar chart */}
        <div className="min-w-0">
          <div className="flex items-baseline justify-between text-xs text-slate-500 mb-1.5 tabular-nums">
            <span>Daily compute-hours ({groupBy})</span>
            <span>
              {hoveredDay
                ? `${formatDetroitShortDay(hoveredDay.day)}: ${hoveredDay.totalHours.toFixed(2)} h (${hoveredDay.jobs} runs)`
                : `Peak day: ${maxDayHours.toFixed(2)} h`}
            </span>
          </div>

          <svg
            viewBox={`0 0 ${chartW} ${chartH}`}
            className="w-full h-[126px] block"
            onMouseLeave={() => setHoverIdx(null)}
            role="img"
            aria-label="30-day compute hours stacked bar chart"
          >
            <line x1={0} y1={padTop} x2={chartW} y2={padTop} stroke="#F1F5F9" strokeWidth={1} />
            <line x1={0} y1={padTop + plotH / 2} x2={chartW} y2={padTop + plotH / 2} stroke="#F1F5F9" strokeWidth={1} />
            <line x1={0} y1={padTop + plotH} x2={chartW} y2={padTop + plotH} stroke="#CBD5E1" strokeWidth={1} />

            {trends.days.map((day, idx) => {
              const x = idx * barStep + 2;
              const breakdown = groupBy === "project" ? day.byProject : day.byPlace;
              const entries = Object.entries(breakdown).sort((a, b) => b[1] - a[1]);
              let yCursor = padTop + plotH;

              return (
                <g key={day.day} onMouseEnter={() => setHoverIdx(idx)}>
                  <rect
                    x={x - 1}
                    y={padTop}
                    width={barStep}
                    height={plotH}
                    fill={hoverIdx === idx ? "#F8FAFC" : "transparent"}
                  />
                  {entries.length === 0 ? (
                    <rect x={x} y={padTop + plotH - 1.5} width={barW} height={1.5} fill="#E2E8F0" />
                  ) : (
                    entries.map(([k, hrs]) => {
                      const segH = Math.max(1.5, (hrs / maxDayHours) * plotH);
                      yCursor -= segH;
                      return (
                        <rect
                          key={k}
                          x={x}
                          y={Math.max(padTop, yCursor)}
                          width={barW}
                          height={segH}
                          fill={colorOf(k)}
                        >
                          <title>
                            {formatDetroitShortDay(day.day)} · {k}: {hrs.toFixed(2)} h
                          </title>
                        </rect>
                      );
                    })
                  )}
                  {(idx === 0 || idx === 14 || idx === trends.days.length - 1) && (
                    <text
                      x={idx === trends.days.length - 1 ? chartW : idx === 0 ? 0 : x + barW / 2}
                      y={chartH - 4}
                      textAnchor={idx === trends.days.length - 1 ? "end" : idx === 0 ? "start" : "middle"}
                      fontSize="10"
                      fill="#64748B"
                    >
                      {formatDetroitShortDay(day.day)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>

          {totals.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1 text-xs tabular-nums">
              {totals.slice(0, 6).map((t) => (
                <span key={t.key} className="inline-flex items-center gap-1.5 text-slate-800">
                  <span className="inline-block w-2 h-2 rounded-none" style={{ backgroundColor: colorOf(t.key) }} />
                  <span>{t.key}</span>
                  <span className="text-slate-500">
                    {t.hours.toFixed(2)}h ({t.jobs})
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Top commands p50 / p90 / p99 timings */}
        <div className="min-w-0">
          <div className="flex items-baseline justify-between text-xs text-slate-500 mb-2">
            <span>Top command timings</span>
            <span>p50 / p90 / p99</span>
          </div>

          {trends.topCommands.length === 0 ? (
            <p className="text-xs text-slate-500 py-3">No command timings recorded yet.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {trends.topCommands.slice(0, 6).map((c) => {
                const p50Pct = Math.min(100, (c.p50Ms / maxCmdMs) * 100);
                const p90Pct = Math.min(100, (c.p90Ms / maxCmdMs) * 100);
                const p99Pct = Math.min(100, (c.p99Ms / maxCmdMs) * 100);
                return (
                  <div key={`${c.repo}-${c.sig}-${c.placeClass}`} className="py-2 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap sm:flex-nowrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs">
                      <div className="min-w-0 truncate">
                        <span className="font-medium text-slate-900">{c.repo}</span>{" "}
                        <code className="font-mono text-slate-700">{c.sig}</code>{" "}
                        <span className="text-slate-400">
                          · {c.placeClass} ({c.runs}×)
                        </span>
                      </div>
                      <span className="shrink-0 tabular-nums text-slate-900 whitespace-nowrap">
                        {formatDurationMs(c.p50Ms)}
                        <span className="text-slate-500">
                          {" "}
                          / {formatDurationMs(c.p90Ms)} / {formatDurationMs(c.p99Ms)}
                        </span>
                      </span>
                    </div>
                    <div className="mt-1 relative h-1.5 bg-[#edeff3] rounded-none">
                      <div
                        className="absolute top-0 bottom-0 bg-[#fde9e0] rounded-none"
                        style={{ left: `${p50Pct}%`, width: `${Math.max(1.5, p99Pct - p50Pct)}%` }}
                      />
                      <div
                        className="absolute top-0 bottom-0 bg-[#d9480f] rounded-none"
                        style={{ left: 0, width: `${Math.max(1.5, p50Pct)}%` }}
                      />
                      <div
                        className="absolute top-[-1px] bottom-[-1px] w-[2px] bg-[#14161a]"
                        style={{ left: `${p90Pct}%` }}
                        title={`p90: ${formatDurationMs(c.p90Ms)}`}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
