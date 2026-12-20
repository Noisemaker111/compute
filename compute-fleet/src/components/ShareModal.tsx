// the owner's "Share (6-digit code)" dialog: Allow a PC (2-minute pairing code for the Compute Give app, paired PCs with 1-click Revoke), or a Give/View code to read out; revoke codes, machines and sessions.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  VIEW_SCOPE_FLAGS,
  type InviteCodeInfo,
  type InvitesResponse,
  type PairedDeviceInfo,
  type PairMintResponse,
  type ViewScope,
} from "../../shared/types";
import { formatLocalDateTime, formatLocalTime } from "../format";
import { BigCode } from "./CodeInput";

const FLAG_LABELS: Record<(typeof VIEW_SCOPE_FLAGS)[number], string> = {
  showHardware: "Hardware",
  showLiveUsage: "Live usage",
  showActivity: "Activity",
  showCosts: "Costs",
  showCommands: "Commands and repos",
  showPaidBalances: "Paid credit balances",
};

const TTL_CHOICES = [
  { hours: 1, label: "1 hour" },
  { hours: 8, label: "8 hours" },
  { hours: 24, label: "1 day" },
  { hours: 72, label: "3 days" },
  { hours: 168, label: "7 days" },
];

type ShareTab = "pair" | "give" | "view";
const TAB_LABELS: Record<ShareTab, string> = { pair: "Allow a PC", give: "Give script", view: "View" };

interface ShareModalProps {
  authHeaders: (json?: boolean) => Record<string, string>;
  machines: Array<{ id: string; label: string }>;
  onClose: () => void;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

function countdown(expiresAt: string, now: number): string {
  const s = Math.max(0, Math.round((Date.parse(expiresAt) - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function ShareModal({ authHeaders, machines, onClose }: ShareModalProps) {
  const qc = useQueryClient();
  const [tab, setTab] = useState<ShareTab>("pair");
  const [made, setMade] = useState<InviteCodeInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const now = useNow(true);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Mount only: the parent re-renders every second while runs are live, and refocusing would steal the cursor.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeRef.current();
    window.addEventListener("keydown", onKey);
    dialogRef.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const invites = useQuery<InvitesResponse, Error>({
    queryKey: ["invites"],
    enabled: tab !== "pair",
    refetchInterval: 5000,
    queryFn: async () => {
      const res = await fetch("/api/invites", { headers: authHeaders() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
  });

  const create = useMutation({
    mutationFn: async (body: { kind: "give" | "view"; label?: string; scope?: ViewScope }) => {
      const res = await fetch("/api/invites", { method: "POST", headers: authHeaders(true), body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as InviteCodeInfo;
    },
    onSuccess: (info) => {
      setError(null);
      setMade(info);
      qc.invalidateQueries({ queryKey: ["invites"] });
    },
    onError: (err) => setError(`Could not make a code (${err.message}).`),
  });

  const revoke = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/invites/${encodeURIComponent(id)}`, { method: "DELETE", headers: authHeaders() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    onSuccess: (_v, id) => {
      setError(null);
      setMade((cur) => (cur?.id === id ? null : cur));
      qc.invalidateQueries({ queryKey: ["invites"] });
      qc.invalidateQueries({ queryKey: ["pool"] });
    },
    onError: (err) => setError(`Could not revoke (${err.message}).`),
  });

  const data = invites.data;
  const shownCode = made && made.kind === tab && Date.parse(made.expiresAt) > now && data?.codes.some((c) => c.id === made.id) !== false ? made : null;
  const otherCodes = (data?.codes ?? []).filter((c) => c.kind === tab && c.id !== shownCode?.id);

  return (
    <div className="fixed inset-0 z-40 flex items-end sm:items-center justify-center bg-slate-900/40" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-lg max-h-[92vh] overflow-y-auto bg-white border-t-2 border-[#14161a] sm:border rounded-none p-4 focus:outline-none"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="share-title" className="font-display text-base font-bold text-[#14161a]">
            Share with a 6-digit code
          </h2>
          <button type="button" onClick={onClose} className="text-xs font-medium text-[#585e6c] hover:text-[#14161a] cursor-pointer">
            Close
          </button>
        </div>

        <div role="tablist" className="mt-3 grid grid-cols-3 border border-[#c8cdd8] rounded-none overflow-hidden text-xs">
          {(["pair", "give", "view"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={`py-1.5 px-1 font-semibold border-l first:border-l-0 border-[#c8cdd8] cursor-pointer ${tab === t ? "bg-[#d9480f] text-white" : "bg-white text-[#353942] hover:bg-[#f6f7f9]"}`}
            >
              {TAB_LABELS[t]}
            </button>
          ))}
        </div>

        {tab === "pair" ? (
          <PairPanel authHeaders={authHeaders} now={now} />
        ) : (
        <>
        <p className="mt-3 text-sm text-slate-600">
          {tab === "give"
            ? "Read this code to someone who wants to lend you their computer. It works once, for one machine."
            : "Read this code to someone who should see your pool. They see only what you tick here."}
        </p>

        {shownCode ? (
          <div className="mt-4 py-4 border-y border-slate-200">
            <BigCode code={shownCode.code} />
            <div className="mt-3 flex items-center justify-center gap-4 text-sm">
              <span className="text-slate-600 tabular-nums">Expires in {countdown(shownCode.expiresAt, now)}</span>
              <button
                type="button"
                onClick={() => revoke.mutate(shownCode.id)}
                className="text-red-700 hover:text-red-900 font-medium cursor-pointer"
              >
                Revoke
              </button>
            </div>
          </div>
        ) : tab === "give" ? (
          <GiveMaker busy={create.isPending} onMake={(label) => create.mutate({ kind: "give", ...(label ? { label } : {}) })} />
        ) : (
          <ViewMaker busy={create.isPending} machines={machines} onMake={(scope) => create.mutate({ kind: "view", scope })} />
        )}

        {error && (
          <p role="alert" className="mt-3 text-sm text-red-700">
            {error}
          </p>
        )}
        {invites.error && <p className="mt-3 text-sm text-red-700">Could not load codes ({invites.error.message}).</p>}

        {otherCodes.length > 0 && (
          <ListBlock title="Other open codes">
            {otherCodes.map((c) => (
              <Row key={c.id} onRevoke={() => revoke.mutate(c.id)} revokeLabel="Revoke">
                <span className="font-mono tabular-nums">{c.code.slice(0, 3)} {c.code.slice(3)}</span>
                <span className="text-slate-500 tabular-nums"> · {countdown(c.expiresAt, now)} left</span>
              </Row>
            ))}
          </ListBlock>
        )}

        {tab === "give" && data && data.grants.length > 0 && (
          <ListBlock title="Machines lent with a code">
            {data.grants.map((g) => (
              <Row key={g.id} onRevoke={() => revoke.mutate(g.id)} revokeLabel="Remove">
                <span className="text-slate-900">{g.label}</span>
                <span className={g.online ? "text-emerald-700" : "text-slate-400"}> · {g.online ? "online" : g.nodeId ? "offline" : "not started yet"}</span>
              </Row>
            ))}
          </ListBlock>
        )}

        {tab === "view" && data && data.sessions.length > 0 && (
          <ListBlock title="People viewing">
            {data.sessions.map((s) => (
              <Row key={s.id} onRevoke={() => revoke.mutate(s.id)} revokeLabel="Revoke">
                <span className="text-slate-900">Since {formatLocalTime(s.createdAt)}</span>
                <span className="text-slate-500"> · ends {formatLocalDateTime(s.expiresAt)} · {s.scope.machines === "all" ? "all machines" : `${s.scope.machines.length} machine${s.scope.machines.length === 1 ? "" : "s"}`}</span>
              </Row>
            ))}
          </ListBlock>
        )}
        </>
        )}
      </div>
    </div>
  );
}

function hardwareLine(d: PairedDeviceInfo): string {
  const h = d.hardware;
  if (!h) return "";
  return [h.cores ? `${h.cores} cores` : "", h.ramTotalGb ? `${h.ramTotalGb} GB RAM` : "", h.gpuName ?? ""].filter(Boolean).join(" · ");
}

/** Allow a PC: mint a 2-minute single-use code for the friend to type into Compute Give, then manage paired PCs. */
function PairPanel({ authHeaders, now }: { authHeaders: (json?: boolean) => Record<string, string>; now: number }) {
  const qc = useQueryClient();
  const [minted, setMinted] = useState<(PairMintResponse & { knownIds: string[] }) | null>(null);
  const [error, setError] = useState<string | null>(null);

  const devices = useQuery<PairedDeviceInfo[], Error>({
    queryKey: ["pair-devices"],
    refetchInterval: minted ? 2000 : 5000,
    queryFn: async () => {
      const res = await fetch("/api/pair/devices", { headers: authHeaders() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return ((await res.json()) as { devices: PairedDeviceInfo[] }).devices;
    },
  });

  const mint = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/pair/mint", { method: "POST", headers: authHeaders(true), body: "{}" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as PairMintResponse;
    },
    onSuccess: (m) => {
      setError(null);
      setPairedLabel(null);
      setMinted({ ...m, knownIds: (devices.data ?? []).map((d) => d.deviceId) });
    },
    onError: (err) => setError(`Could not make a code (${err.message}).`),
  });

  const revoke = useMutation({
    mutationFn: async (deviceId: string) => {
      const res = await fetch("/api/pair/revoke", { method: "POST", headers: authHeaders(true), body: JSON.stringify({ deviceId }) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
    onSuccess: () => {
      setError(null);
      qc.invalidateQueries({ queryKey: ["pair-devices"] });
      qc.invalidateQueries({ queryKey: ["pool"] });
    },
    onError: (err) => setError(`Could not revoke (${err.message}).`),
  });

  const list = devices.data ?? [];
  // A PC that appeared after this code was made used it (codes are single-use): the code is gone for good, even if
  // that PC is revoked a moment later.
  const justPaired = minted ? list.find((d) => !minted.knownIds.includes(d.deviceId)) : undefined;
  const [pairedLabel, setPairedLabel] = useState<string | null>(null);
  useEffect(() => {
    if (!justPaired) return;
    setPairedLabel(justPaired.label);
    setMinted(null);
  }, [justPaired]);
  const live = minted && !justPaired && Date.parse(minted.expiresAt) > now ? minted : null;

  return (
    <>
      <p className="mt-3 text-sm text-slate-600">
        Read this to a friend who opened Compute Give and clicked Allow resource usage. It works once, for 2 minutes.
      </p>

      {live ? (
        <div className="mt-4 py-4 border-y border-slate-200">
          <BigCode code={live.code} />
          <p className="mt-3 text-center text-sm text-slate-600 tabular-nums">
            Expires in {countdown(live.expiresAt, now)}
          </p>
          <p className="mt-1 text-center text-xs text-slate-500">Single-use · 3 wrong tries burns it</p>
        </div>
      ) : (
        <div className="mt-4 space-y-2">
          {pairedLabel && (
            <p role="status" className="text-sm text-emerald-700">
              {pairedLabel} is paired.
            </p>
          )}
          {minted && !justPaired && <p className="text-sm text-slate-500">That code expired unused.</p>}
          <button
            type="button"
            onClick={() => mint.mutate()}
            disabled={mint.isPending}
            className="w-full px-4 py-2 text-xs font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            {mint.isPending ? "Making code…" : "Make 2-minute code"}
          </button>
        </div>
      )}

      {error && (
        <p role="alert" className="mt-3 text-sm text-red-700">
          {error}
        </p>
      )}
      {devices.error && <p className="mt-3 text-sm text-red-700">Could not load paired PCs ({devices.error.message}).</p>}

      <ListBlock title={`Paired PCs (${list.length})`}>
        {list.length === 0 && <li className="py-2 text-sm text-slate-500">None yet.</li>}
        {list.map((d) => {
          const hostActive = Boolean(d.hostAccessExpiresAt && Date.parse(d.hostAccessExpiresAt) > now);
          return (
            <Row key={d.deviceId} onRevoke={() => revoke.mutate(d.deviceId)} revokeLabel="Revoke">
              <span className="text-slate-900">{d.label}</span>
              <span className={d.online ? "text-emerald-700" : "text-slate-400"}> · {d.online ? "online" : "offline"}</span>
              {hostActive && d.hostAccessExpiresAt && (
                <span className="ml-1.5 inline-block px-1.5 py-0.5 text-[11px] font-semibold bg-red-50 text-red-700 border border-red-200 tabular-nums">
                  Full PC · {countdown(d.hostAccessExpiresAt, now)} left
                </span>
              )}
              {hardwareLine(d) && <span className="text-slate-500"> · {hardwareLine(d)}</span>}
            </Row>
          );
        })}
      </ListBlock>
    </>
  );
}

function GiveMaker({ busy, onMake }: { busy: boolean; onMake: (label: string) => void }) {
  const [label, setLabel] = useState("");
  return (
    <form
      className="mt-4 space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        onMake(label.trim());
      }}
    >
      <div>
        <label htmlFor="give-label" className="block text-xs font-medium text-slate-700">
          Whose machine (optional)
        </label>
        <input
          id="give-label"
          value={label}
          onChange={(e) => setLabel(e.target.value.slice(0, 40))}
          placeholder="Sam's laptop"
          className="mt-1 w-full px-2 py-2 text-sm bg-white border border-slate-300 rounded-md"
        />
      </div>
      <MakeButton busy={busy} />
    </form>
  );
}

function ViewMaker({ busy, machines, onMake }: { busy: boolean; machines: Array<{ id: string; label: string }>; onMake: (scope: ViewScope) => void }) {
  const [all, setAll] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [flags, setFlags] = useState<Record<(typeof VIEW_SCOPE_FLAGS)[number], boolean>>({
    showHardware: true,
    showLiveUsage: true,
    showActivity: false,
    showCosts: false,
    showCommands: false,
    showPaidBalances: false,
  });
  const [ttl, setTtl] = useState(24);
  const none = !all && picked.length === 0;

  return (
    <form
      className="mt-4 space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (none) return;
        onMake({ machines: all ? "all" : picked, ...flags, sessionTtlHours: ttl });
      }}
    >
      <fieldset>
        <legend className="text-xs font-medium text-slate-700">Machines</legend>
        <div className="mt-1 grid grid-cols-1 sm:grid-cols-2 gap-1 text-sm">
          <label className="flex items-center gap-2 py-1 cursor-pointer">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
            All, including ones added later
          </label>
          {machines.map((m) => (
            <label key={m.id} className={`flex items-center gap-2 py-1 cursor-pointer ${all ? "opacity-40" : ""}`}>
              <input
                type="checkbox"
                disabled={all}
                checked={all || picked.includes(m.id)}
                onChange={(e) => setPicked((cur) => (e.target.checked ? [...cur, m.id] : cur.filter((x) => x !== m.id)))}
              />
              <span className="truncate">{m.label}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend className="text-xs font-medium text-slate-700">They can see</legend>
        <div className="mt-1 grid grid-cols-1 sm:grid-cols-2 gap-1 text-sm">
          {VIEW_SCOPE_FLAGS.map((f) => (
            <label key={f} className="flex items-center gap-2 py-1 cursor-pointer">
              <input type="checkbox" checked={flags[f]} onChange={(e) => setFlags((cur) => ({ ...cur, [f]: e.target.checked }))} />
              {FLAG_LABELS[f]}
            </label>
          ))}
        </div>
      </fieldset>
      <div>
        <label htmlFor="view-ttl" className="block text-xs font-medium text-slate-700">
          Their view lasts
        </label>
        <select id="view-ttl" value={ttl} onChange={(e) => setTtl(Number(e.target.value))} className="mt-1 w-full px-2 py-2 text-sm bg-white border border-slate-300 rounded-md">
          {TTL_CHOICES.map((c) => (
            <option key={c.hours} value={c.hours}>
              {c.label}
            </option>
          ))}
        </select>
      </div>
      {none && <p className="text-xs text-slate-500">Pick at least one machine.</p>}
      <MakeButton busy={busy} disabled={none} />
    </form>
  );
}

function MakeButton({ busy, disabled }: { busy: boolean; disabled?: boolean }) {
  return (
    <button
      type="submit"
      disabled={busy || disabled}
      className="w-full px-4 py-2 text-xs font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
    >
      {busy ? "Making code…" : "Make code"}
    </button>
  );
}

function ListBlock({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-5">
      <h3 className="text-xs font-medium text-slate-700">{title}</h3>
      <ul className="mt-1 divide-y divide-slate-200 border-y border-slate-200">{children}</ul>
    </section>
  );
}

function Row({ children, onRevoke, revokeLabel }: { children: React.ReactNode; onRevoke: () => void; revokeLabel: string }) {
  return (
    <li className="py-2 flex items-center justify-between gap-3 text-sm">
      <span className="min-w-0 truncate">{children}</span>
      <button type="button" onClick={onRevoke} className="shrink-0 text-red-700 hover:text-red-900 font-medium cursor-pointer">
        {revokeLabel}
      </button>
    </li>
  );
}
