// Read-only page for someone who redeemed a View code: only the machines and sections Jon chose (the hub strips the rest).
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { ViewMachine, ViewStateResponse } from "../../shared/types";
import { formatBalanceAmount, formatDetroitDateTime, formatDetroitTime, formatDurationMs, formatNumber } from "../format";

export function ViewerDashboard({ onEnded }: { onEnded: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const state = useQuery<ViewStateResponse, Error>({
    queryKey: ["view-state"],
    refetchInterval: 5000,
    retry: false,
    queryFn: async () => {
      const res = await fetch("/api/view/state");
      if (res.status === 401) {
        onEnded();
        throw new Error("This view has ended");
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
  });

  const leave = async () => {
    setLeaving(true);
    try {
      await fetch("/api/view/logout", { method: "POST" });
    } finally {
      onEnded();
    }
  };

  const data = state.data;
  return (
    <main className="max-w-5xl mx-auto px-3 sm:px-5 py-4 space-y-4">
      <header className="flex flex-wrap items-baseline justify-between gap-3 pb-2.5 border-b-2 border-[#14161a]">
        <div className="min-w-0">
          <h1 className="font-display text-lg font-bold text-[#14161a]">Shared view</h1>
          <p className="font-mono text-xs text-[#585e6c] mt-0.5 tabular-nums">
            {data
              ? `Read-only · updated ${formatDetroitTime(data.generatedAt)} · ends ${formatDetroitDateTime(data.expiresAt)}`
              : "Loading…"}
          </p>
        </div>
        <button
          type="button"
          onClick={leave}
          disabled={leaving}
          className="px-2.5 py-1 text-xs font-medium text-[#353942] bg-white border border-[#c8cdd8] rounded-none hover:border-[#14161a] cursor-pointer disabled:opacity-50"
        >
          Leave view
        </button>
      </header>

      {state.error && !data && <p className="text-sm text-red-700">Could not load the view ({state.error.message}).</p>}

      {data && data.machines.length === 0 && <p className="text-sm text-slate-500">No machines are shared in this view right now.</p>}

      {data && data.machines.length > 0 && (
        <section aria-label="Machines" className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {data.machines.map((m) => (
            <MachineCard key={m.id} m={m} />
          ))}
        </section>
      )}

      {data?.balances && data.balances.length > 0 && (
        <section aria-labelledby="balances-h">
          <h2 id="balances-h" className="text-sm font-semibold text-slate-900">
            Paid credits
          </h2>
          <ul className="mt-2 divide-y divide-slate-200 border-y border-slate-200">
            {data.balances.map((b) => (
              <li key={`${b.label}-${b.deadlineIso}`} className="py-2 flex flex-wrap justify-between gap-2 text-sm">
                <span className="text-slate-900">{b.label}</span>
                <span className="text-slate-600 tabular-nums">
                  {formatBalanceAmount(b.remaining, b.unit)} left · {b.daysLeft} {b.daysLeft === 1 ? "day" : "days"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

function pct(v: number | null | undefined): string {
  return v == null ? "—" : `${Math.round(v)}%`;
}

function MachineCard({ m }: { m: ViewMachine }) {
  const live = m.live;
  return (
    <article className="py-3 border-t border-[#e1e4eb] bg-white">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-display text-sm font-bold text-[#14161a] truncate">{m.label}</h3>
        {!m.online && <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-[#fde8e8] text-[#c81e1e] border border-[#c81e1e] rounded-none">OFFLINE</span>}
      </div>
      {m.hardware && (
        <p className="mt-1 text-xs text-slate-500">
          {m.hardware.cores} cores · {formatNumber(m.hardware.ramTotalGb, 0)} GB RAM
          {m.hardware.gpuName ? ` · ${m.hardware.gpuName} (${formatNumber(m.hardware.vramTotalGb, 0)} GB)` : ""}
          {m.hardware.diskTotalGb ? ` · ${formatNumber(m.hardware.diskTotalGb, 0)} GB disk` : ""}
        </p>
      )}
      {live && (
        <dl className="mt-3 grid grid-cols-3 gap-2 text-sm tabular-nums">
          <div>
            <dt className="text-xs text-slate-500">CPU</dt>
            <dd className="text-slate-900">{pct(live.cpuPct)}</dd>
          </div>
          <div>
            <dt className="text-xs text-slate-500">Free RAM</dt>
            <dd className="text-slate-900">{formatNumber(live.ramFreeGb)} GB</dd>
          </div>
          <div>
            <dt className="text-xs text-slate-500">GPU</dt>
            <dd className="text-slate-900">
              {pct(live.gpuUtilPct)}
              {live.gpuTempC != null ? ` · ${Math.round(live.gpuTempC)}°C` : ""}
            </dd>
          </div>
          {live.statusDetail && <p className="col-span-3 text-xs text-slate-500 truncate">{live.statusDetail}</p>}
        </dl>
      )}
      {m.cost && <p className="mt-2 text-xs text-slate-600">Cost: {m.cost}</p>}
      {m.running && m.running.length > 0 && (
        <div className="mt-3">
          <h4 className="text-xs font-medium text-slate-700">Running now</h4>
          <ul className="mt-1 space-y-1 text-xs text-slate-600">
            {m.running.map((j, i) => (
              <li key={`${j.startedAt}-${i}`} className="truncate">
                {j.name} · since {formatDetroitTime(j.startedAt)}
                {j.cmd ? <span className="font-mono"> · {j.cmd}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      )}
      {m.activity && m.activity.length > 0 && (
        <div className="mt-3">
          <h4 className="text-xs font-medium text-slate-700">Recent activity</h4>
          <ul className="mt-1 space-y-1 text-xs text-slate-600">
            {m.activity
              .slice(-5)
              .reverse()
              .map((ev, i) => (
                <li key={`${ev.ts}-${i}`} className="truncate tabular-nums">
                  {formatDetroitTime(ev.ts)} · {ev.kind} {ev.phase}
                  {ev.durationMs != null ? ` · ${formatDurationMs(ev.durationMs)}` : ""}
                  {ev.exitCode != null && ev.exitCode !== 0 ? ` · exit ${ev.exitCode}` : ""}
                  {ev.cmd ? <span className="font-mono"> · {ev.cmd}</span> : null}
                </li>
              ))}
          </ul>
        </div>
      )}
    </article>
  );
}
