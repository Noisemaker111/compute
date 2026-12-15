// Paid & On-Demand Grid (Boat.dev, Google Colab, GCP Spot): flat hairline-divided 3-column layout directly on #ffffff
// canvas (zero rounded cards), sharp 0px capacity block strips, live balances, burn rates, and rate comparison ledger.

import type { ExpiringBalance, PoolPlaceSummary, PoolRunningJob } from "../../shared/types";
import {
  formatBalanceAmount,
  formatBalanceRate,
  formatDetroitDate,
  formatDetroitTime,
  formatNumber,
  placeClassOf,
} from "../format";
import { withAlpha } from "../liveTypes";
import { GcpInventory } from "./GcpInventory";

interface OnDemandSectionProps {
  places: PoolPlaceSummary[];
  expiring: ExpiringBalance[];
  runningJobs: PoolRunningJob[];
}

interface RateRow {
  shape: string;
  spec: string;
  rate: string;
}

const BOAT_RATES: RateRow[] = [
  { shape: "small", spec: "2 vCPU · 4 GB", rate: "0.5× h/hr" },
  { shape: "default", spec: "4 vCPU · 8 GB", rate: "1× h/hr" },
  { shape: "large", spec: "8 vCPU · 16 GB", rate: "2× h/hr" },
];

const COLAB_RATES: RateRow[] = [
  { shape: "T4", spec: "15 GB VRAM", rate: "2.17 CU/hr" },
  { shape: "L4", spec: "22 GB VRAM", rate: "2.73 CU/hr" },
  { shape: "A100", spec: "40–80 GB VRAM", rate: "13.1 CU/hr" },
  { shape: "H100", spec: "80 GB VRAM", rate: "~18.0 CU/hr" },
];

const GCP_SPOT_RATES: RateRow[] = [
  { shape: "e2-std-8", spec: "8 vCPU · 32 GB", rate: "~$0.16/hr" },
  { shape: "n1 · T4", spec: "4 vCPU · 15 GB", rate: "~$0.31/hr" },
  { shape: "g2 · L4", spec: "8 vCPU · 22 GB", rate: "~$0.51/hr" },
  { shape: "a2 · A100", spec: "12 vCPU · 80 GB", rate: "~$3.02/hr" },
];

const BOAT_COLOR = "#0891B2";
const COLAB_COLOR = "#d9480f";
const GCP_SPOT_COLOR = "#0284C7";
const GCP_ONDEMAND_COLOR = "#b45309";

export interface SlotFill {
  color: string;
  title: string;
}

/** Sharp 0px unit-square capacity strip sitting directly on #ffffff with hairline separation (zero card box). */
function CapacityBlockStrip({
  label,
  detail,
  totalSlots,
  filled,
  accentColor,
  unitLabel,
  testId,
}: {
  label: string;
  detail: string;
  totalSlots: number;
  filled: SlotFill[];
  accentColor: string;
  unitLabel: string;
  testId: string;
}) {
  const count = Math.max(1, totalSlots);
  const cell = count <= 4 ? 26 : 22;
  const gap = 3;
  const pad = 1;
  const width = pad * 2 + count * cell + Math.max(0, count - 1) * gap;
  const height = pad * 2 + cell;

  return (
    <div data-testid={testId} className="mt-2 pt-1.5 border-t border-[#e1e4eb]">
      <div className="flex items-baseline justify-between gap-2 mb-1 text-[11px] tabular-nums">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[#14161a]">
          <span className="inline-block w-2 h-2 rounded-none" style={{ background: accentColor }} />
          {label}
        </span>
        <span className="font-mono text-[#585e6c]">{detail}</span>
      </div>
      <div className="flex items-center justify-between gap-2">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          style={{ maxWidth: `${width}px` }}
          className="w-full h-auto block select-none"
          role="img"
          aria-label={`${label}: ${filled.length} of ${count} ${unitLabel} active`}
        >
          {Array.from({ length: count }).map((_, idx) => {
            const slot = filled[idx];
            const x = pad + idx * (cell + gap);
            return (
              <rect
                key={idx}
                x={x}
                y={pad}
                width={cell}
                height={cell}
                rx={0}
                fill={slot ? withAlpha(slot.color, 0.72) : "#ffffff"}
                stroke={slot ? slot.color : "#c8cdd8"}
                strokeWidth={slot ? 1.4 : 1.0}
              >
                <title>{slot ? slot.title : `Open ${unitLabel} slot`}</title>
              </rect>
            );
          })}
        </svg>
        <span className="font-mono text-[10px] text-[#585e6c] tabular-nums shrink-0">1 sq = 1 {unitLabel}</span>
      </div>
    </div>
  );
}

function PaceStrip({ item, totalCap }: { item: ExpiringBalance; totalCap?: number }) {
  const daily = item.dailyActual.length > 0 ? item.dailyActual : [0, 0, 0, 0, 0, 0, 0];
  const maxVal = Math.max(item.needPerDay * 1.15, ...daily, 0.01);
  const pctPace = item.needPerDay > 0 ? Math.round((item.actualPerDay / item.needPerDay) * 100) : 100;

  const totalSquares = 10;
  const filledSquares =
    totalCap && totalCap > 0 ? Math.min(totalSquares, Math.max(0, Math.round((item.remaining / totalCap) * totalSquares))) : null;

  const w = 124;
  const h = 20;
  const padY = 2;
  const plotH = h - padY * 2;
  const barGap = 2.5;
  const barW = Math.max(8, (w - barGap * (daily.length - 1)) / daily.length);
  const targetY = padY + plotH * (1 - Math.min(1, item.needPerDay / maxVal));

  return (
    <div className="mt-1.5 space-y-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {filledSquares !== null && (
          <div className="flex items-center gap-0.5" title={`${item.remaining.toFixed(1)} of ${totalCap} h remaining`}>
            {Array.from({ length: totalSquares }).map((_, i) => (
              <span
                key={i}
                className={`inline-block w-2 h-2 rounded-none border ${
                  i < filledSquares ? "bg-[#fde9e0] border-[#d9480f]" : "bg-white border-[#c8cdd8]"
                }`}
              />
            ))}
          </div>
        )}

        <svg
          viewBox={`0 0 ${w} ${h}`}
          className="w-[112px] h-[20px] shrink-0 block"
          role="img"
          aria-label={`${item.label} 7-day burn against needed daily pace`}
        >
          <line
            x1={0}
            y1={targetY}
            x2={w}
            y2={targetY}
            stroke="#9aa0ad"
            strokeWidth={1}
            strokeDasharray="3 2"
          />
          {daily.map((val, idx) => {
            const bh = Math.max(val > 0 ? 2.5 : 1.5, (Math.min(val, maxVal) / maxVal) * plotH);
            const x = idx * (barW + barGap);
            const y = padY + (plotH - bh);
            return (
              <rect
                key={idx}
                x={x}
                y={y}
                width={barW}
                height={bh}
                rx={0}
                fill={val >= item.needPerDay * 0.75 ? "#15803d" : val > 0 ? "#d9480f" : "#e1e4eb"}
              >
                <title>
                  Day {idx + 1}: {formatBalanceRate(val, item.unit)}
                </title>
              </rect>
            );
          })}
        </svg>
      </div>

      <div className="font-mono text-[11px] text-[#585e6c] tabular-nums">
        <span>
          Needs <span className="text-[#14161a] font-medium">{formatBalanceRate(item.needPerDay, item.unit)}</span>
        </span>
        {" · "}
        <span>7d avg {formatBalanceRate(item.actualPerDay, item.unit)}</span>
        {item.underUsed && <span className="ml-1 text-[#b45309] font-medium">({pctPace}%)</span>}
      </div>
    </div>
  );
}

function RateTable({ rows }: { rows: RateRow[] }) {
  return (
    <div className="mt-2 pt-1.5 border-t border-[#e1e4eb] divide-y divide-[#e1e4eb] text-[11px] tabular-nums">
      {rows.map((r) => (
        <div key={r.shape} className="py-1 first:pt-0 last:pb-0 flex items-baseline justify-between gap-2">
          <div className="min-w-0 truncate">
            <span className="font-mono font-semibold text-[#14161a]">{r.shape}</span>{" "}
            <span className="text-[#585e6c]">{r.spec}</span>
          </div>
          <span className="shrink-0 font-mono font-semibold text-[#14161a]">{r.rate}</span>
        </div>
      ))}
    </div>
  );
}

export function OnDemandSection({ places, expiring, runningJobs }: OnDemandSectionProps) {
  const byId = new Map(expiring.map((e) => [e.id, e]));
  const placeById = new Map(places.map((p) => [p.id, p]));

  const boatExp = byId.get("boat");
  const colabExp = byId.get("colab");
  const gcpExp = byId.get("gcp");

  const boatPlace = placeById.get("boat");
  const vpsPlace = placeById.get("vps");
  const gcpLive = placeById.get("gcp")?.gcpLive;

  const boatJobs = runningJobs.filter((j) => placeClassOf(j.place) === "boat");
  const colabJobs = runningJobs.filter((j) => placeClassOf(j.place) === "colab");
  const gcpJobs = runningJobs.filter((j) => placeClassOf(j.place) === "gcp");

  const activeCounts = {
    boat: boatJobs.length,
    colab: colabJobs.length,
    gcp: gcpJobs.length,
  };

  const gcpRunningVms = gcpLive ? gcpLive.vms.filter((v) => v.running && !v.pastCap) : [];
  const gcpRunning = gcpLive ? gcpRunningVms.length : activeCounts.gcp;

  const boatFilled: SlotFill[] = boatJobs.slice(0, 8).map((j) => ({
    color: BOAT_COLOR,
    title: `${j.repo || "Boat VM"}: ${j.cmd}`,
  }));
  const colabFilled: SlotFill[] = colabJobs.slice(0, 2).map((j) => ({
    color: COLAB_COLOR,
    title: `${j.repo || "Colab GPU"}: ${j.cmd}`,
  }));
  const gcpFilled: SlotFill[] = gcpLive
    ? gcpRunningVms.slice(0, 8).map((v) => ({
        color: v.spot ? GCP_SPOT_COLOR : GCP_ONDEMAND_COLOR,
        title: `${v.name} (${v.machine} · ${v.spot ? "Spot" : "On-Demand"})`,
      }))
    : gcpJobs.slice(0, 8).map((j) => ({
        color: GCP_SPOT_COLOR,
        title: `${j.repo || "GCP VM"}: ${j.cmd}`,
      }));

  const vpsCores = vpsPlace ? Math.round(vpsPlace.cpuCoresTotal) : 12;
  const vpsRam = vpsPlace ? formatNumber(vpsPlace.ramTotalGb) : "47";

  const benchmarks = [
    {
      place: vpsPlace?.label || "Remote Linux host",
      mode: "Always-on",
      spec: `${vpsCores} vCPU · ${vpsRam} GB`,
      boot: "0 s",
      rate: vpsPlace?.billingSummary || "Flat monthly",
      bestFor: "Steady CPU, warm caches",
    },
    {
      place: "Boat.dev large",
      mode: "Prepaid plan",
      spec: "8 vCPU · 16 GB",
      boot: "~4 s",
      rate: "$0/hr extra (~$0.07/hr equiv)",
      bestFor: "Parallel CPU bursts",
    },
    {
      place: "GCP Spot e2-standard-8",
      mode: "Free credit",
      spec: "8 vCPU · 32 GB",
      boot: "~35 s",
      rate: "~$0.16/hr credit",
      bestFor: "Overflow CPU & high-RAM builds",
    },
    {
      place: "Colab L4",
      mode: "AI Ultra CU",
      spec: "22 GB VRAM",
      boot: "~20 s",
      rate: "2.73 CU/hr (included)",
      bestFor: "Burst GPU evals & inference",
    },
    {
      place: "GCP Spot g2-standard-8",
      mode: "Free credit",
      spec: "8 vCPU · 22 GB L4",
      boot: "~40 s",
      rate: "~$0.51/hr credit",
      bestFor: "Long or custom GPU runs",
    },
  ];

  return (
    <section aria-labelledby="ondemand-heading" className="voltage-section">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 mb-2">
        <h2 id="ondemand-heading" className="font-display text-sm font-bold text-[#14161a]">
          Paid &amp; on-demand
        </h2>
        <p className="text-[11px] text-[#585e6c]">
          Spun up per job from paid balances or credits — kept separate from owned hardware.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 lg:divide-x lg:divide-[#e1e4eb] border-t border-[#e1e4eb]">
        {/* 1. Boat.dev */}
        <div className="min-w-0 py-2.5 lg:pr-4 border-b lg:border-b-0 border-[#e1e4eb] flex flex-col justify-between">
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="font-display text-sm font-bold text-[#14161a]">Boat.dev</h3>
              <span
                className={`font-mono text-[11px] font-medium tabular-nums ${
                  activeCounts.boat > 0 ? "text-[#0891B2]" : "text-[#585e6c]"
                }`}
              >
                {activeCounts.boat} {activeCounts.boat === 1 ? "VM" : "VMs"} spun up
              </span>
            </div>
            <div className="mt-1 font-mono text-base font-bold text-[#14161a] tabular-nums">
              {boatExp ? formatBalanceAmount(boatExp.remaining, "plan-h") : "550.5 h"}
              <span className="ml-1.5 font-sans text-[11px] font-normal text-[#585e6c]">plan left</span>
            </div>
            <div className="mt-0.5 text-[11px] text-[#585e6c] tabular-nums">
              Expires {boatExp ? formatDetroitDate(boatExp.deadlineIso) : "Jan 7, 2027"} · ~4 s boot
            </div>

            <CapacityBlockStrip
              testId="ondemand-blocks-boat"
              label="VM slots"
              detail={`${activeCounts.boat}/8 active`}
              totalSlots={8}
              filled={boatFilled}
              accentColor={BOAT_COLOR}
              unitLabel="VM"
            />

            {boatExp && <PaceStrip item={boatExp} totalCap={555.6} />}
            {boatPlace && boatPlace.missingToolchains.length > 0 && (
              <div className="mt-1.5 text-[11px] text-[#585e6c]">
                Missing on image: {boatPlace.missingToolchains.join(", ")}
              </div>
            )}
          </div>
          <RateTable rows={BOAT_RATES} />
        </div>

        {/* 2. Google Colab */}
        <div className="min-w-0 py-2.5 lg:px-4 border-b lg:border-b-0 border-[#e1e4eb] flex flex-col justify-between">
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="font-display text-sm font-bold text-[#14161a]">Google Colab</h3>
              <span
                className={`font-mono text-[11px] font-medium tabular-nums ${
                  activeCounts.colab > 0 ? "text-[#d9480f]" : "text-[#585e6c]"
                }`}
              >
                {activeCounts.colab} {activeCounts.colab === 1 ? "session" : "sessions"} spun up
              </span>
            </div>
            <div className="mt-1 font-mono text-base font-bold text-[#14161a] tabular-nums">
              {colabExp ? formatBalanceAmount(colabExp.remaining, "CU") : "2,464.7 CU"}
              <span className="ml-1.5 font-sans text-[11px] font-normal text-[#585e6c]">remaining</span>
            </div>
            <div className="mt-0.5 text-[11px] text-[#585e6c] tabular-nums">
              90-day rolling expiry · ~20 s boot
            </div>

            <CapacityBlockStrip
              testId="ondemand-blocks-colab"
              label="GPU slots"
              detail={`${activeCounts.colab}/2 active`}
              totalSlots={2}
              filled={colabFilled}
              accentColor={COLAB_COLOR}
              unitLabel="GPU"
            />

            {colabExp && <PaceStrip item={colabExp} />}
          </div>
          <RateTable rows={COLAB_RATES} />
        </div>

        {/* 3. Google Cloud */}
        <div className="min-w-0 py-2.5 lg:pl-4 flex flex-col justify-between">
          <div>
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="font-display text-sm font-bold text-[#14161a]">Google Cloud</h3>
              <span
                className={`font-mono text-[11px] font-medium tabular-nums ${
                  gcpRunning > 0 ? "text-[#0284C7]" : "text-[#585e6c]"
                }`}
              >
                {gcpRunning} {gcpRunning === 1 ? "VM" : "VMs"} running
              </span>
            </div>
            <div className="mt-1 font-mono text-base font-bold text-[#14161a] tabular-nums">
              {gcpExp
                ? formatBalanceAmount(Math.max(0, gcpExp.remaining - (gcpExp.floor ?? 0)), "USD")
                : "$148.05"}
              <span className="ml-1.5 font-sans text-[11px] font-normal text-[#585e6c]">usable credit</span>
            </div>
            <div className="mt-0.5 text-[11px] text-[#585e6c] tabular-nums">
              ${gcpExp ? gcpExp.remaining.toFixed(2) : "153.05"} total · ${gcpExp?.floor ?? 5} floor
              {gcpLive ? ` · burning $${gcpLive.burnUsdH.toFixed(3)}/h` : " · 32 vCPU / 1 GPU"}
            </div>
            <div className="mt-0.5 text-[11px] text-[#585e6c] tabular-nums">
              {gcpLive
                ? `Read ${formatDetroitTime(gcpLive.probedAt)}, $${gcpLive.spentUsd.toFixed(2)} spent since ${formatDetroitDate(gcpLive.creditAsOf)}`
                : "No live read pushed yet"}
            </div>

            <CapacityBlockStrip
              testId="ondemand-blocks-gcp"
              label="Burst VM slots"
              detail={`${gcpRunning}/8 active`}
              totalSlots={8}
              filled={gcpFilled}
              accentColor={GCP_SPOT_COLOR}
              unitLabel="VM"
            />

            {gcpExp && <PaceStrip item={gcpExp} />}
            {gcpLive && <GcpInventory live={gcpLive} />}
          </div>
          <RateTable rows={GCP_SPOT_RATES} />
        </div>
      </div>

      {/* Compact VPS & Cloud Rate Reference */}
      <div className="mt-3 pt-2 border-t border-[#e1e4eb]">
        <div className="flex flex-wrap items-baseline justify-between gap-2 mb-1.5">
          <h3 className="text-xs font-semibold text-[#14161a]">Rate comparison: owned VPS vs on-demand</h3>
          <span className="text-[11px] text-[#585e6c]">Steady CPU on VPS/Boat · burst GPU on Colab/Spot</span>
        </div>

        <div className="divide-y divide-[#e1e4eb] text-xs tabular-nums">
          {benchmarks.map((b) => (
            <div
              key={b.place}
              className="py-1 grid grid-cols-1 sm:grid-cols-[minmax(0,1.25fr)_minmax(0,0.9fr)_56px_minmax(0,1.15fr)_minmax(0,1.2fr)] gap-x-3 gap-y-0.5 items-baseline"
            >
              <div className="flex items-baseline gap-2 min-w-0">
                <span className="font-semibold text-[#14161a] truncate">{b.place}</span>
                <span className="text-[11px] text-[#585e6c] shrink-0">{b.mode}</span>
              </div>
              <div className="font-mono text-[11px] text-[#353942]">{b.spec}</div>
              <div className="font-mono text-[11px] text-[#585e6c]">{b.boot}</div>
              <div className="font-mono text-[11px] font-semibold text-[#14161a]">{b.rate}</div>
              <div className="text-[11px] text-[#585e6c]">{b.bestFor}</div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
