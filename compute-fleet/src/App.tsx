import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import type { FleetNode, GuardMetricsSnapshot, GuardPolicy, MeResponse, NodeLimits, PoolRunningJob, PoolSummaryResponse, RoutingPolicy } from "../shared/types";
import { GpuLeasesSection, type GpuLeaseAction, type LeaseActionPending } from "./components/GpuLeasesSection";
import { GuestScreen } from "./components/GuestScreen";
import { HostGuardSection } from "./components/HostGuardSection";
import { LiveMachinesSection } from "./components/LiveMachinesSection";
import { LiveTrendsPanel, machinesForTrends } from "./components/LiveTrendsPanel";
import { OnDemandSection } from "./components/OnDemandSection";
import { PlugInBox } from "./components/PlugInBox";
import { ProcessActivityFeed } from "./components/ProcessActivityFeed";
import { ProcessInspector } from "./components/ProcessInspector";
import { QueueSection, type QueueActionPending, type QueueJobAction } from "./components/QueueSection";
import { RoutingPrioritySection } from "./components/RoutingPrioritySection";
import { RunsTimeline } from "./components/RunsTimeline";
import { catalogQueryKey, ServerCatalogView, useServerCatalog } from "./components/ServerCatalogView";
import { ShareModal } from "./components/ShareModal";
import { TrendsSection } from "./components/TrendsSection";
import { ViewerDashboard } from "./components/ViewerDashboard";
import { formatLocalTime, formatNumber, isLiveMachineKind } from "./format";
import { gpuLeasesOf, isPoolJob, projectsMatch, queueStateOf, type EnqueueJobInput, type GpuServiceLease, type QueueJob, type QueueState, type QueueSummary } from "./liveTypes";
import { NodePanel } from "./NodePanel";
import { mergeStreamIntoPool, usePlaceHistory, useTelemetryStream } from "./useTelemetryStream";

interface SingleNodeResponse {
  role: "admin" | "owner";
  node: FleetNode;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function readRoute() {
  const url = new URL(window.location.href);
  const queryToken = url.searchParams.get("token") || "";
  const nodeMatch = /^\/node\/([^/]+)/.exec(url.pathname);
  const singleNodeId = nodeMatch ? decodeURIComponent(nodeMatch[1]) : null;
  if (queryToken && !singleNodeId) {
    localStorage.setItem("compute_fleet_admin_token", queryToken);
  }
  const token = singleNodeId ? queryToken : queryToken || localStorage.getItem("compute_fleet_admin_token") || "";
  return { singleNodeId, token };
}

export type AdminTab = "overview" | "queue" | "processes" | "trends" | "servers";

export const TAB_LABELS: Record<AdminTab, string> = {
  overview: "Overview",
  queue: "Queue",
  processes: "Processes",
  trends: "Graphs & Trends",
  servers: "Servers",
};

/** Admin tab from the URL hash (`#queue`, `#processes`, `#trends`, `#servers`; the /servers path too), so Back/Forward and bookmarks land right. */
export function tabFromLocation(hash: string, pathname: string): AdminTab {
  const h = hash.replace(/^#/, "");
  if (h === "servers" || pathname === "/servers") return "servers";
  if (h === "queue") return "queue";
  if (h === "processes") return "processes";
  if (h === "trends") return "trends";
  return "overview";
}

function readTab(): AdminTab {
  return tabFromLocation(window.location.hash, window.location.pathname);
}

/** Background HTTP polling interval for /api/pool: completely disabled while the live WebSocket stream is open. */
export function poolRefetchInterval(streamStatus: string): number | false {
  return streamStatus === "open" ? false : 5_000;
}

/** Normalizes PoolSummaryResponse's nullable queue/gpuLeases fields cleanly into liveTypes shapes (single /api/pool source). */
function normalizePoolQueue(pool: PoolSummaryResponse | undefined): QueueState {
  if (!pool?.queue) return queueStateOf(undefined);
  const jobs: QueueJob[] = pool.queue.jobs.map((j) => ({
    id: j.id,
    cmd: j.cmd,
    cwd: j.cwd ?? undefined,
    repo: j.repo ?? undefined,
    need: j.need,
    priority: j.priority,
    status: j.status,
    attempts: j.attempts,
    maxRetries: j.maxRetries,
    requestedBy: j.requestedBy,
    targetNodeId: j.targetNodeId ?? undefined,
    assignedNodeId: j.assignedNodeId ?? undefined,
    assignedNodeLabel: j.assignedNodeLabel ?? undefined,
    waitingReason: j.waitingReason ?? undefined,
    exitCode: j.exitCode ?? undefined,
    lastError: j.lastError ?? undefined,
    createdAt: j.createdAt,
    startedAt: j.startedAt ?? undefined,
    finishedAt: j.finishedAt ?? undefined,
  }));
  return queueStateOf({ queue: { jobs, summary: pool.queue.summary } });
}

function normalizePoolGpuLeases(pool: PoolSummaryResponse | undefined): GpuServiceLease[] {
  if (!Array.isArray(pool?.gpuLeases)) return gpuLeasesOf(undefined);
  return gpuLeasesOf({
    gpuLeases: pool.gpuLeases.map((l) => ({
      id: l.id,
      nodeId: l.nodeId,
      nodeLabel: l.nodeLabel,
      gpuName: l.gpuName,
      lesseeHost: l.lesseeHost,
      serviceCmd: l.serviceCmd,
      localPort: l.localPort,
      remotePort: l.remotePort,
      vramGb: l.vramGb,
      status: l.status,
      waitingReason: l.waitingReason ?? undefined,
      createdAt: l.createdAt,
      startedAt: l.startedAt ?? undefined,
      stoppedAt: l.stoppedAt ?? undefined,
    })),
  });
}

let stopAllMissing = false;

function authHeaders(token: string, json = false): Record<string, string> {
  const h: Record<string, string> = {};
  if (token) h.Authorization = `Bearer ${token}`;
  if (json) h["Content-Type"] = "application/json";
  return h;
}

async function readApiError(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error || `HTTP ${res.status}`;
}

export function App() {
  const qc = useQueryClient();
  const initial = readRoute();
  const [singleNodeId, setSingleNodeId] = useState<string | null>(initial.singleNodeId);
  const [token, setToken] = useState(initial.token);
  const [tokenInput, setTokenInput] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [togglingNodeId, setTogglingNodeId] = useState<string | null>(null);
  const [stoppingJobId, setStoppingJobId] = useState<string | null>(null);
  const [pendingQueueAction, setPendingQueueAction] = useState<QueueActionPending | null>(null);
  const [queueActionError, setQueueActionError] = useState<string | null>(null);
  const [pendingLeaseAction, setPendingLeaseAction] = useState<LeaseActionPending | null>(null);
  const [leaseActionError, setLeaseActionError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [shareOpen, setShareOpen] = useState(false);
  const [tab, setTab] = useState<AdminTab>(readTab);
  const [hoveredProject, setHoveredProject] = useState<string | null>(null);
  const [pinnedProject, setPinnedProject] = useState<string | null>(null);
  const highlightedProject = hoveredProject ?? pinnedProject;
  const togglePinProject = (project: string) =>
    setPinnedProject((cur) => (projectsMatch(cur, project) ? null : project));

  useEffect(() => {
    const onPop = () => {
      const next = readRoute();
      setSingleNodeId(next.singleNodeId);
      if (next.token) setToken(next.token);
      setTab(readTab());
    };
    window.addEventListener("popstate", onPop);
    window.addEventListener("hashchange", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("hashchange", onPop);
    };
  }, []);

  const flashToast = (msg: string, sticky = false) => {
    setToast(msg);
    if (!sticky) {
      window.setTimeout(() => {
        setToast((cur) => (cur === msg ? null : cur));
      }, 2000);
    }
  };

  const navigate = (path: string, nodeId: string | null) => {
    window.history.pushState(null, "", path);
    setSingleNodeId(nodeId);
    window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
  };

  const meQuery = useQuery<MeResponse, HttpError>({
    queryKey: ["me", token],
    enabled: !singleNodeId,
    retry: 1,
    queryFn: async () => {
      const res = await fetch("/api/me", { headers: authHeaders(token) });
      if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`);
      return res.json();
    },
  });
  const role = singleNodeId ? null : meQuery.data?.role;
  const isAdmin = role === "admin";
  const refreshRole = () => {
    qc.invalidateQueries({ queryKey: ["me"] });
    qc.removeQueries({ queryKey: ["view-state"] });
  };

  // A /node/<id>?token=... link carries the machine's owner token; the owner's own pages go through Access.
  const nodeApi = (nodeId: string) =>
    `${singleNodeId && token ? "/api/owner" : "/api/nodes"}/${encodeURIComponent(nodeId)}`;

  const setRouting = (routing: RoutingPolicy) =>
    qc.setQueryData<PoolSummaryResponse>(["pool", token], (old) => (old ? { ...old, routing } : old));
  const setGuardPolicy = (guardPolicy: GuardPolicy) =>
    qc.setQueryData<PoolSummaryResponse>(["pool", token], (old) => (old ? { ...old, guardPolicy } : old));
  const setGuardMetrics = (guardMetrics: GuardMetricsSnapshot) =>
    qc.setQueryData<PoolSummaryResponse>(["pool", token], (old) => (old ? { ...old, guardMetrics } : old));

  const stream = useTelemetryStream({
    enabled: isAdmin,
    token,
    onJobLifecycleChange: () => {
      qc.invalidateQueries({ queryKey: ["pool"] });
    },
    onRouting: setRouting,
    onGuardPolicy: setGuardPolicy,
    onGuardMetrics: setGuardMetrics,
    onCatalog: (offers) => qc.setQueryData(catalogQueryKey(token), { offers }),
    onQueueState: ({ queue, gpuLeases: nextLeases }) =>
      qc.setQueryData<PoolSummaryResponse>(["pool", token], (old) => (old ? { ...old, queue, gpuLeases: nextLeases } : old)),
    onSnapshot: () => {
      qc.invalidateQueries({ queryKey: ["pool"] });
    },
  });

  const catalog = useServerCatalog({ enabled: isAdmin, token, authHeaders: (json) => authHeaders(token, json), toast: (m) => flashToast(m) });
  const openTab = (next: AdminTab) => {
    if (next === tab) return;
    const u = new URL(window.location.href);
    if (u.pathname === "/servers") u.pathname = "/";
    u.hash = next === "overview" ? "" : next;
    window.history.pushState(null, "", u.toString());
    setTab(next);
    window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
  };

  const poolQuery = useQuery<PoolSummaryResponse, HttpError>({
    queryKey: ["pool", token],
    enabled: isAdmin,
    refetchInterval: poolRefetchInterval(stream.status),
    retry: (count, err) => (err.status === 401 || err.status === 403 ? false : count < 1),
    queryFn: async () => {
      const res = await fetch("/api/pool", { headers: authHeaders(token) });
      if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`);
      return res.json();
    },
  });

  const queueState = useMemo(() => normalizePoolQueue(poolQuery.data), [poolQuery.data]);
  const gpuLeases = useMemo(() => normalizePoolGpuLeases(poolQuery.data), [poolQuery.data]);
  const queueActiveCount = queueState.summary.queued + queueState.summary.running;

  const pool = useMemo(
    () => (poolQuery.data ? mergeStreamIntoPool(poolQuery.data, stream) : undefined),
    [poolQuery.data, stream],
  );
  const historyByPlace = usePlaceHistory(pool);

  // Sync relative-time clock on real pool/stream updates instead of running an unconditional idle interval.
  useEffect(() => {
    if (!pool) return;
    setNowMs(Date.now());
  }, [pool?.generatedAt]);

  /** Slider saves from the inline Controls drawer: the drawer shows its own Saving/Saved state, so no toast. */
  const patchLimits = async (nodeId: string, patch: Partial<NodeLimits>) => {
    const res = await fetch(`${nodeApi(nodeId)}/limits`, {
      method: "PATCH",
      headers: authHeaders(token, true),
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`);
    qc.invalidateQueries({ queryKey: ["pool"] });
  };

  /** Stops every pool job on a machine (never its own processes): the hub's stop-all, else one cancel per job. */
  const stopAllOnNode = async (nodeId: string) => {
    flashToast("Stopping jobs…", true);
    try {
      // Older hubs have no stop-all route: learn that once per page and go straight to per-job cancels after.
      const res = stopAllMissing
        ? null
        : await fetch(`/api/nodes/${encodeURIComponent(nodeId)}/stop-all`, { method: "POST", headers: authHeaders(token, true), body: "{}" });
      if (res && (res.status === 404 || res.status === 405)) stopAllMissing = true;
      if (!res || res.status === 404 || res.status === 405) {
        const jobs = (pool?.runningJobs ?? []).filter((j) => j.nodeId === nodeId && j.stoppable && isPoolJob(j));
        const results = await Promise.all(
          jobs.map((j) =>
            fetch(`/api/nodes/${encodeURIComponent(nodeId)}/cancel`, {
              method: "POST",
              headers: authHeaders(token, true),
              body: JSON.stringify({ jobId: j.id }),
            }).then((r) => r.ok),
          ),
        );
        flashToast(`Stop sent to ${results.filter(Boolean).length} of ${jobs.length} jobs`);
      } else if (!res.ok) {
        throw new HttpError(res.status, `HTTP ${res.status}`);
      } else {
        flashToast("Stop sent to all jobs");
      }
      qc.invalidateQueries({ queryKey: ["pool"] });
    } catch (err) {
      flashToast(`Could not stop jobs (${(err as Error).message})`);
    }
  };

  const activeRunCount = pool?.runningJobs.length ?? 0;
  useEffect(() => {
    if (activeRunCount === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeRunCount]);

  const singleQuery = useQuery<SingleNodeResponse, HttpError>({
    queryKey: ["node", singleNodeId, token],
    enabled: Boolean(singleNodeId),
    refetchInterval: 3000,
    retry: (count, err) => (err.status === 401 || err.status === 403 ? false : count < 1),
    queryFn: async () => {
      const res = await fetch(nodeApi(singleNodeId!), {
        headers: authHeaders(token),
      });
      if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`);
      return res.json();
    },
  });

  const updateLimits = useMutation({
    mutationFn: async ({ nodeId, patch }: { nodeId: string; patch: Partial<NodeLimits> }) => {
      setTogglingNodeId(nodeId);
      flashToast("Saving…", true);
      const res = await fetch(`${nodeApi(nodeId)}/limits`, {
        method: "PATCH",
        headers: authHeaders(token, true),
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`);
      return res.json();
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pool"] });
      qc.invalidateQueries({ queryKey: ["node"] });
      flashToast("Saved");
    },
    onError: (err) => {
      flashToast(`Could not save (${err.message})`);
    },
    onSettled: () => setTogglingNodeId(null),
  });

  // Optimistic: the list moves at once; a refused save puts the last saved order back.
  const saveRouting = useMutation({
    mutationFn: async (next: Pick<RoutingPolicy, "cpuOrder" | "gpuOrder" | "disabled">) => {
      const res = await fetch("/api/routing", { method: "PUT", headers: authHeaders(token, true), body: JSON.stringify(next) });
      const body = (await res.json().catch(() => ({}))) as RoutingPolicy & { error?: string };
      if (!res.ok) throw new HttpError(res.status, body.error || `HTTP ${res.status}`);
      return body;
    },
    onMutate: (next) => {
      const prev = qc.getQueryData<PoolSummaryResponse>(["pool", token])?.routing;
      setRouting({ ...next, updatedAt: new Date().toISOString() });
      return { prev };
    },
    onSuccess: (saved) => {
      setRouting(saved);
      flashToast("Priority saved");
    },
    onError: (err, _next, ctx) => {
      if (ctx?.prev) setRouting(ctx.prev);
      flashToast(`Could not save priority (${err.message})`);
    },
  });

  const saveGuardPolicy = useMutation({
    mutationFn: async (next: Pick<GuardPolicy, "normalizerMode" | "hosts" | "pinnedLocal">) => {
      const res = await fetch("/api/guard-policy", { method: "PUT", headers: authHeaders(token, true), body: JSON.stringify(next) });
      const body = (await res.json().catch(() => ({}))) as GuardPolicy & { error?: string };
      if (!res.ok) throw new HttpError(res.status, body.error || `HTTP ${res.status}`);
      return body;
    },
    onMutate: (next) => {
      const prev = qc.getQueryData<PoolSummaryResponse>(["pool", token])?.guardPolicy;
      setGuardPolicy({ ...next, updatedAt: new Date().toISOString() });
      return { prev };
    },
    onSuccess: (saved) => {
      setGuardPolicy(saved);
      flashToast("Guard dials saved");
    },
    onError: (err, _next, ctx) => {
      if (ctx?.prev) setGuardPolicy(ctx.prev);
      flashToast(`Could not save guard dials (${err.message})`);
    },
  });

  const stopJob = useMutation({
    mutationFn: async (job: PoolRunningJob) => {
      setStoppingJobId(job.id);
      flashToast("Stopping run…", true);
      const url =
        job.source === "lease"
          ? `/api/leases/${encodeURIComponent(job.id)}/stop`
          : `/api/nodes/${encodeURIComponent(job.nodeId!)}/cancel`;
      const body = job.source === "lease" ? "{}" : JSON.stringify({ jobId: job.id });
      const res = await fetch(url, { method: "POST", headers: authHeaders(token, true), body });
      if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pool"] });
      qc.invalidateQueries({ queryKey: ["node"] });
      flashToast("Stop signal sent");
    },
    onError: (err) => flashToast(`Could not stop run (${err.message})`),
    onSettled: () => setStoppingJobId(null),
  });

  const cancelNodeJob = useMutation({
    mutationFn: async ({ nodeId, jobId }: { nodeId: string; jobId: string }) => {
      flashToast("Stopping run…", true);
      const res = await fetch(`${nodeApi(nodeId)}/cancel`, {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify({ jobId }),
      });
      if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pool"] });
      qc.invalidateQueries({ queryKey: ["node"] });
      flashToast("Stop signal sent");
    },
    onError: () => flashToast("Could not stop run"),
  });

  const removeNode = useMutation({
    mutationFn: async (nodeId: string) => {
      flashToast("Removing machine…", true);
      const res = await fetch(nodeApi(nodeId), {
        method: "DELETE",
        headers: authHeaders(token),
      });
      if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pool"] });
      flashToast("Removed");
      if (singleNodeId) navigate("/", null);
    },
    onError: () => flashToast("Could not remove machine"),
  });

  const enqueueJob = useMutation({
    mutationFn: async (input: EnqueueJobInput): Promise<void> => {
      const res = await fetch("/api/queue", {
        method: "POST",
        headers: authHeaders(token, true),
        body: JSON.stringify(input),
      });
      if (!res.ok) throw new HttpError(res.status, await readApiError(res));
      await res.json().catch(() => undefined);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pool"] });
      flashToast("Job enqueued");
    },
  });

  const runQueueAction = useMutation({
    mutationFn: async ({ jobId, action }: { jobId: string; action: QueueJobAction }) => {
      setQueueActionError(null);
      setPendingQueueAction({ jobId, action });
      const res = await fetch(`/api/queue/${encodeURIComponent(jobId)}/${action}`, {
        method: "POST",
        headers: authHeaders(token, true),
        body: "{}",
      });
      if (!res.ok) throw new HttpError(res.status, await readApiError(res));
      return res.json().catch(() => ({}));
    },
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ["pool"] });
      const label = vars.action === "promote" ? "Promoted to high priority" : vars.action === "cancel" ? "Job cancelled" : "Job re-queued";
      flashToast(label);
    },
    onError: (err, vars) => {
      const msg = `Could not ${vars.action} job (${err.message})`;
      setQueueActionError(msg);
      flashToast(msg);
    },
    onSettled: () => setPendingQueueAction(null),
  });

  const runGpuLeaseAction = useMutation({
    mutationFn: async ({ leaseId, action }: { leaseId: string; action: GpuLeaseAction }) => {
      setLeaseActionError(null);
      setPendingLeaseAction({ leaseId, action });
      const res =
        action === "yield"
          ? await fetch(`/api/gpu-leases/${encodeURIComponent(leaseId)}/yield`, {
              method: "POST",
              headers: authHeaders(token, true),
              body: "{}",
            })
          : await fetch(`/api/gpu-leases/${encodeURIComponent(leaseId)}`, {
              method: "DELETE",
              headers: authHeaders(token),
            });
      if (!res.ok) throw new HttpError(res.status, await readApiError(res));
      return res.json().catch(() => ({}));
    },
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ["pool"] });
      flashToast(vars.action === "yield" ? "Yield requested" : "GPU lease stopped");
    },
    onError: (err, vars) => {
      const msg = `Could not ${vars.action} GPU lease (${err.message})`;
      setLeaseActionError(msg);
      flashToast(msg);
    },
    onSettled: () => setPendingLeaseAction(null),
  });

  if (!singleNodeId) {
    if (meQuery.isLoading) {
      return (
        <main className="max-w-md mx-auto px-4 py-12">
          <p className="text-sm text-[#585e6c]">Loading…</p>
        </main>
      );
    }
    if (meQuery.error) {
      return (
        <main className="max-w-md mx-auto px-4 py-12">
          <div className="flex items-center gap-2">
            <span className="inline-block w-2 h-2 bg-[#d9480f] shrink-0" aria-hidden="true" />
            <h1 className="font-display text-xl font-bold text-[#14161a]">Compute Pool</h1>
          </div>
          <p className="mt-2 text-sm text-[#c81e1e]">Could not reach the hub ({meQuery.error.message}).</p>
          <button
            type="button"
            onClick={() => meQuery.refetch()}
            className="mt-4 px-3.5 py-1.5 text-xs font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] cursor-pointer"
          >
            Try again
          </button>
        </main>
      );
    }
    if (role === "viewer") return <ViewerDashboard onEnded={refreshRole} />;
    if (role === "guest") return <GuestScreen onViewerReady={refreshRole} />;
  }

  const needsToken =
    (!singleNodeId && poolQuery.error?.status === 401) ||
    (Boolean(singleNodeId) && singleQuery.error?.status === 401);

  if (needsToken) {
    return (
      <main className="max-w-md mx-auto px-4 py-12">
        <div className="flex items-center gap-2">
          <span className="inline-block w-2 h-2 bg-[#d9480f] shrink-0" aria-hidden="true" />
          <h1 className="font-display text-xl font-bold text-[#14161a]">Compute Pool</h1>
        </div>
        <p className="mt-2 text-sm text-[#353942]">
          Sign in with Google Access or paste your admin token from{" "}
          <code className="font-mono text-xs text-[#14161a]">~/.compute-fleet/hub.json</code>.
        </p>
        <form
          className="mt-4 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const clean = tokenInput.trim();
            if (!clean) return;
            localStorage.setItem("compute_fleet_admin_token", clean);
            setToken(clean);
          }}
        >
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="Admin token"
            className="flex-1 px-2.5 py-1.5 text-sm bg-white border border-[#c8cdd8] rounded-none focus:outline-none focus:border-[#d9480f]"
          />
          <button
            type="submit"
            className="px-4 py-1.5 text-xs font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] cursor-pointer"
          >
            Open
          </button>
        </form>
      </main>
    );
  }

  if (singleNodeId) {
    const data = singleQuery.data;
    return (
      <main className="max-w-2xl mx-auto px-3 sm:px-5 py-4">
        <header className="mb-3 pb-2 border-b-2 border-[#14161a] flex flex-wrap items-baseline justify-between gap-2">
          <div>
            {data?.role === "admin" && (
              <button
                type="button"
                onClick={() => navigate("/", null)}
                className="text-xs text-[#585e6c] hover:text-[#14161a] mb-1 cursor-pointer"
              >
                ← Back to Compute Pool
              </button>
            )}
            <h1 className="font-display text-lg font-bold text-[#14161a]">Machine sliders</h1>
            <p className="text-xs text-[#585e6c] mt-0.5">
              Changes apply immediately and are enforced by the operating system.
            </p>
          </div>
        </header>
        {singleQuery.isLoading && <p className="text-sm text-[#585e6c]">Loading machine…</p>}
        {singleQuery.error && (
          <p className="text-sm text-[#c81e1e]">Could not load machine ({singleQuery.error.message}).</p>
        )}
        {data && (
          <NodePanel
            node={data.node}
            isAdmin={data.role === "admin"}
            onUpdateLimits={(nodeId, patch) => updateLimits.mutate({ nodeId, patch })}
            onCancelJob={(nodeId, jobId) => cancelNodeJob.mutate({ nodeId, jobId })}
            onRemoveNode={(nodeId) => removeNode.mutate(nodeId)}
          />
        )}
        {toast && (
          <div className="fixed bottom-4 right-4 px-3 py-1.5 text-xs font-medium bg-[#14161a] text-white border-l-2 border-[#d9480f] rounded-none">
            {toast}
          </div>
        )}
      </main>
    );
  }

  const livePlaces = pool ? pool.places.filter((p) => isLiveMachineKind(p.kind)) : [];
  const liveOnline = livePlaces.filter((p) => p.online);
  const liveFreeCores = liveOnline.reduce(
    (sum, p) => sum + Math.max(0, Math.round(p.cpuCoresTotal - p.cpuCoresInUse - p.cpuCoresHeldForOwner)),
    0,
  );
  const liveTotalCores = liveOnline.reduce((sum, p) => sum + Math.round(p.cpuCoresTotal), 0);
  const liveFreeRam = liveOnline.reduce((sum, p) => sum + Math.max(0, p.ramFreeGb), 0);
  const liveTotalRam = liveOnline.reduce((sum, p) => sum + Math.max(0, p.ramTotalGb), 0);
  const poolJobs = (pool?.runningJobs ?? []).filter(isPoolJob);
  const burn = pool ? cloudBurn(pool) : null;
  const trendMachines = pool ? machinesForTrends(pool.places, pool.fleetNodes, historyByPlace) : [];
  const hasTrendHistory = trendMachines.some((m) => m.history.length >= 2);

  const runs = pool && (
    <RunsTimeline
      running={poolJobs}
      recent={pool.recentJobs}
      nowMs={nowMs}
      stoppingId={stoppingJobId}
      onStopJob={(job) => stopJob.mutate(job)}
      recentLimit={tab === "overview" ? 4 : 10}
      highlightedProject={highlightedProject}
      onHoverProject={setHoveredProject}
      onTogglePinProject={togglePinProject}
    />
  );

  return (
    <main className="max-w-[1400px] mx-auto px-3 sm:px-5 py-2.5">
      <TopCommandChrome
        tab={tab}
        onOpenTab={openTab}
        streamStatus={stream.status}
        hasToken={Boolean(token)}
        queueActiveCount={queueActiveCount}
        queueSummary={queueState.summary}
        runningCount={pool ? poolJobs.length : null}
        catalogCount={catalog.query.data ? catalog.query.data.offers.length : null}
        onOpenShare={() => setShareOpen(true)}
        onRefresh={() => {
          qc.invalidateQueries({ queryKey: ["pool"] });
        }}
        onClearToken={() => {
          localStorage.removeItem("compute_fleet_admin_token");
          setToken("");
          qc.invalidateQueries({ queryKey: ["me"] });
        }}
        telemetry={
          pool
            ? {
                liveOnline: liveOnline.length,
                liveTotal: livePlaces.length,
                freeCores: liveFreeCores,
                totalCores: liveTotalCores,
                freeRamGb: liveFreeRam,
                totalRamGb: liveTotalRam,
                activeRuns: poolJobs.length,
                burn,
                generatedAt: pool.generatedAt,
              }
            : null
        }
      />

      <div className="mt-3 space-y-4">
        {tab === "servers" && <ServerCatalogView catalog={catalog} />}

        {tab === "queue" && (
          <>
            {poolQuery.error && (
              <div className="px-3 py-2 text-xs text-[#c81e1e] bg-[#fde8e8] border-l-2 border-[#c81e1e] rounded-none">
                Could not load queue state ({poolQuery.error.message}).
              </div>
            )}
            {poolQuery.isLoading && !poolQuery.data ? (
              <p className="text-sm text-[#585e6c]">Loading queue…</p>
            ) : (
              <>
                <QueueSection
                  jobs={queueState.jobs}
                  summary={queueState.summary}
                  isAdmin={isAdmin}
                  enqueueing={enqueueJob.isPending}
                  pendingAction={pendingQueueAction}
                  actionError={queueActionError}
                  onClearError={() => setQueueActionError(null)}
                  onEnqueue={(input) => enqueueJob.mutateAsync(input)}
                  onPromote={(jobId) => runQueueAction.mutate({ jobId, action: "promote" })}
                  onCancel={(jobId) => runQueueAction.mutate({ jobId, action: "cancel" })}
                  onRetry={(jobId) => runQueueAction.mutate({ jobId, action: "retry" })}
                  highlightedProject={highlightedProject}
                  onHoverProject={setHoveredProject}
                  onTogglePinProject={togglePinProject}
                />
                <GpuLeasesSection
                  leases={gpuLeases}
                  places={pool?.places}
                  fleetNodes={pool?.fleetNodes}
                  isAdmin={isAdmin}
                  pendingAction={pendingLeaseAction}
                  actionError={leaseActionError}
                  onClearError={() => setLeaseActionError(null)}
                  onYield={(leaseId) => runGpuLeaseAction.mutate({ leaseId, action: "yield" })}
                  onStop={(leaseId) => runGpuLeaseAction.mutate({ leaseId, action: "stop" })}
                  highlightedProject={highlightedProject}
                  onHoverProject={setHoveredProject}
                  onTogglePinProject={togglePinProject}
                />
              </>
            )}
          </>
        )}

        {tab !== "servers" && tab !== "queue" && poolQuery.error && (
          <div className="px-3 py-2 text-xs text-[#c81e1e] bg-[#fde8e8] border-l-2 border-[#c81e1e] rounded-none">
            Could not load pool summary ({poolQuery.error.message}).
          </div>
        )}

        {tab !== "servers" && tab !== "queue" && poolQuery.isLoading && !pool && (
          <div className="space-y-3" aria-busy="true">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="h-44 bg-[#f6f7f9] border-t-2 border-[#e1e4eb]" />
              <div className="h-44 bg-[#f6f7f9] border-t-2 border-[#e1e4eb]" />
            </div>
            <div className="h-20 bg-[#f6f7f9] border-t border-[#e1e4eb]" />
          </div>
        )}

        {tab === "overview" && pool && (
          <>
            <LiveMachinesSection
              places={pool.places}
              fleetNodes={pool.fleetNodes}
              runningJobs={pool.runningJobs}
              gpuLeases={gpuLeases}
              historyByPlace={historyByPlace}
              nowMs={nowMs}
              togglingNodeId={togglingNodeId}
              stoppingJobId={stoppingJobId}
              onToggleNode={(nodeId, nextEnabled) => updateLimits.mutate({ nodeId, patch: { enabled: nextEnabled } })}
              onPatchLimits={patchLimits}
              onStopAll={stopAllOnNode}
              onRemoveNode={(nodeId) => removeNode.mutate(nodeId)}
              onStopJob={(job) => stopJob.mutate(job)}
              highlightedProject={highlightedProject}
              pinnedProject={pinnedProject}
              onHoverProject={setHoveredProject}
              onTogglePinProject={togglePinProject}
            />
            <GpuLeasesSection
              compact
              leases={gpuLeases}
              places={pool.places}
              fleetNodes={pool.fleetNodes}
              isAdmin={isAdmin}
              pendingAction={pendingLeaseAction}
              actionError={leaseActionError}
              onClearError={() => setLeaseActionError(null)}
              onYield={(leaseId) => runGpuLeaseAction.mutate({ leaseId, action: "yield" })}
              onStop={(leaseId) => runGpuLeaseAction.mutate({ leaseId, action: "stop" })}
              highlightedProject={highlightedProject}
              onHoverProject={setHoveredProject}
              onTogglePinProject={togglePinProject}
            />
            {hasTrendHistory ? (
              <LiveTrendsPanel machines={trendMachines} nowMs={nowMs} height={176} title="Live trends" />
            ) : (
              <div
                data-testid="overview-trends-link"
                className="border-t border-[#e1e4eb] pt-2 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-display font-semibold text-[#14161a]">Live trends</span>
                  <span className="text-[#585e6c]">Collecting live telemetry stream</span>
                </div>
                <button
                  type="button"
                  onClick={() => openTab("trends")}
                  className="font-semibold text-[#d9480f] hover:text-[#b63a0a] whitespace-nowrap cursor-pointer"
                >
                  Graphs &amp; Trends →
                </button>
              </div>
            )}
            {runs}
            <OnDemandSection places={pool.places} expiring={pool.expiring} runningJobs={pool.runningJobs} />
            <RoutingPrioritySection
              policy={pool.routing}
              fleetNodes={pool.fleetNodes}
              places={pool.places}
              saving={saveRouting.isPending}
              onSave={(next) => saveRouting.mutate(next)}
            />
            <HostGuardSection
              policy={pool.guardPolicy}
              metrics={pool.guardMetrics}
              saving={saveGuardPolicy.isPending}
              onSave={(next) => saveGuardPolicy.mutate(next)}
            />
            <PlugInBox hubUrl={pool.hubUrl} joinToken={pool.joinToken} />
          </>
        )}

        {tab === "processes" && pool && (
          <>
            <ProcessInspector
              places={pool.places}
              runningJobs={pool.runningJobs}
              nowMs={nowMs}
              stoppingId={stoppingJobId}
              onKill={(job) => stopJob.mutate(job)}
            />
            {runs}
            <ProcessActivityFeed events={pool.recentEvents ?? []} runningJobs={poolJobs} places={pool.places} nowMs={nowMs} />
          </>
        )}

        {tab === "trends" && pool && (
          <>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-x-6 gap-y-5">
              <LiveTrendsPanel machines={trendMachines} nowMs={nowMs} height={220} fixedMetric="cpu" title="CPU" />
              <LiveTrendsPanel machines={trendMachines} nowMs={nowMs} height={220} fixedMetric="ram" title="RAM" />
              <LiveTrendsPanel machines={trendMachines} nowMs={nowMs} height={220} fixedMetric="temps" title="Temperatures" />
              <LiveTrendsPanel machines={trendMachines} nowMs={nowMs} height={220} fixedMetric="gpu" title="GPU & VRAM" />
            </div>
            <TrendsSection trends={pool.trends} />
          </>
        )}
      </div>

      {shareOpen && (
        <ShareModal
          authHeaders={(json) => authHeaders(token, json)}
          machines={(pool?.places ?? []).map((p) => ({ id: p.id, label: p.label }))}
          onClose={() => setShareOpen(false)}
        />
      )}

      {toast && (
        <div
          role="status"
          className="fixed bottom-4 right-4 px-3 py-1.5 text-xs font-medium bg-[#14161a] text-white border-l-2 border-[#d9480f] rounded-none"
        >
          {toast}
        </div>
      )}
    </main>
  );
}

export interface TopChromeTelemetry {
  liveOnline: number;
  liveTotal: number;
  freeCores: number;
  totalCores: number;
  freeRamGb: number;
  totalRamGb: number;
  activeRuns: number;
  burn: { usd: string; other?: string } | null;
  generatedAt: string;
}

export function formatQueueLedgerValue(summary: QueueSummary): string {
  if (summary.running > 0 && summary.queued > 0) {
    return `${summary.running} run · ${summary.queued} queued`;
  }
  if (summary.queued > 0) return `${summary.queued} queued`;
  if (summary.running > 0) return `${summary.running} running`;
  return "Idle";
}

export function formatQueueLedgerBreakdown(summary: QueueSummary): string {
  return [
    summary.cpu > 0 ? `${summary.cpu} CPU` : null,
    summary.gpu > 0 ? `${summary.gpu} GPU` : null,
    summary.disk > 0 ? `${summary.disk} Disk` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function TopCommandChrome({
  tab,
  onOpenTab,
  streamStatus,
  hasToken,
  queueActiveCount,
  queueSummary,
  runningCount,
  catalogCount,
  onOpenShare,
  onRefresh,
  onClearToken,
  telemetry,
}: {
  tab: AdminTab;
  onOpenTab: (next: AdminTab) => void;
  streamStatus: string;
  hasToken: boolean;
  queueActiveCount: number;
  queueSummary: QueueSummary;
  runningCount: number | null;
  catalogCount: number | null;
  onOpenShare: () => void;
  onRefresh: () => void;
  onClearToken: () => void;
  telemetry: TopChromeTelemetry | null;
}) {
  const queueBreakdown = formatQueueLedgerBreakdown(queueSummary);
  const queueValue = formatQueueLedgerValue(queueSummary);
  const onlineDotColor =
    !telemetry || telemetry.liveTotal === 0 || telemetry.liveOnline === 0
      ? "bg-[#c81e1e]"
      : telemetry.liveOnline === telemetry.liveTotal
        ? "bg-[#15803d]"
        : "bg-[#b45309]";

  return (
    <div data-testid="top-chrome">
      {/* Row 1: Unified Brand + Primary Navigation + Actions */}
      <header className="border-b-2 border-[#14161a] flex flex-wrap lg:flex-nowrap items-stretch lg:items-center gap-x-3 gap-y-1">
        <div className="order-1 flex items-center gap-2 py-1.5 min-w-0">
          <span className="inline-block w-2.5 h-2.5 bg-[#d9480f] shrink-0" aria-hidden="true" />
          <h1 className="font-display text-[17px] sm:text-lg font-bold text-[#14161a] leading-none whitespace-nowrap">
            Compute Pool
          </h1>
          {streamStatus === "reconnecting" && (
            <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded-none border bg-[#fdf1d6] text-[#8f4a00] border-[#b45309] shrink-0">
              RECONNECTING
            </span>
          )}
          <span className="hidden lg:inline-block ml-1 h-4 w-px bg-[#c8cdd8] shrink-0" aria-hidden="true" />
        </div>

        <nav
          aria-label="Dashboard sections"
          className="order-3 lg:order-2 w-full lg:w-auto flex items-stretch gap-0.5 overflow-x-auto border-t border-[#e1e4eb] lg:border-t-0 -mb-[2px]"
        >
          {(Object.keys(TAB_LABELS) as AdminTab[]).map((t) => {
            const active = tab === t;
            return (
              <a
                key={t}
                href={t === "overview" ? "#" : `#${t}`}
                aria-current={active ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  onOpenTab(t);
                }}
                className={`shrink-0 px-2 sm:px-2.5 py-2 text-[13px] border-b-2 whitespace-nowrap transition-colors ${
                  active
                    ? "border-[#d9480f] text-[#14161a] font-semibold"
                    : "border-transparent text-[#585e6c] hover:text-[#14161a] font-medium"
                }`}
              >
                {t === "trends" ? (
                  <>
                    <span className="sm:hidden">Graphs</span>
                    <span className="hidden sm:inline">{TAB_LABELS[t]}</span>
                  </>
                ) : (
                  TAB_LABELS[t]
                )}
                {t === "queue" && queueActiveCount > 0 && (
                  <span
                    className={`ml-1.5 font-mono text-[11px] tabular-nums ${
                      active ? "text-[#d9480f]" : "text-[#585e6c]"
                    }`}
                  >
                    {queueActiveCount}
                  </span>
                )}
                {t === "processes" && runningCount != null && (
                  <span
                    className={`hidden sm:inline ml-1.5 font-mono text-[11px] tabular-nums ${
                      active ? "text-[#d9480f]" : "text-[#585e6c]"
                    }`}
                  >
                    {runningCount}
                  </span>
                )}
                {t === "servers" && catalogCount != null && (
                  <span
                    className={`hidden sm:inline ml-1.5 font-mono text-[11px] tabular-nums ${
                      active ? "text-[#d9480f]" : "text-[#585e6c]"
                    }`}
                  >
                    {catalogCount}
                  </span>
                )}
              </a>
            );
          })}
        </nav>

        <div className="order-2 lg:order-3 ml-auto flex items-center gap-2 py-1.5 shrink-0 text-xs">
          <button
            type="button"
            onClick={onOpenShare}
            className="px-2.5 py-1 text-xs font-semibold bg-[#d9480f] text-white rounded-none hover:bg-[#b63a0a] cursor-pointer whitespace-nowrap"
          >
            Share PC
          </button>
          <button
            type="button"
            onClick={onRefresh}
            className="px-2 py-1 text-xs font-medium text-[#353942] bg-white border border-[#c8cdd8] rounded-none hover:border-[#14161a] hover:text-[#14161a] cursor-pointer whitespace-nowrap"
          >
            Refresh
          </button>
          {hasToken && (
            <button
              type="button"
              onClick={onClearToken}
              className="text-[11px] text-[#585e6c] hover:text-[#14161a] cursor-pointer whitespace-nowrap"
            >
              Clear token
            </button>
          )}
        </div>
      </header>

      {/* Row 2: Balanced Full-Width Live Telemetry Ledger */}
      {telemetry && (
        <div
          role="region"
          aria-label="Pool summary"
          data-testid="summary-bar"
          className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-px bg-[#e1e4eb] border-b border-[#e1e4eb]"
        >
          <div className="bg-white px-2.5 py-1.5 min-w-0 flex flex-col justify-center">
            <div className="flex items-center gap-1.5 font-mono text-[14px] sm:text-[15px] font-bold text-[#14161a] leading-tight tabular-nums whitespace-nowrap">
              <span className={`inline-block w-1.5 h-1.5 rounded-none shrink-0 ${onlineDotColor}`} aria-hidden="true" />
              <span>
                {telemetry.liveOnline}/{telemetry.liveTotal}
              </span>
            </div>
            <span className="mt-0.5 text-[10px] font-medium tracking-wider uppercase text-[#585e6c] truncate">
              Machines online
            </span>
          </div>

          <div className="bg-white px-2.5 py-1.5 min-w-0 flex flex-col justify-center">
            <div className="font-mono text-[14px] sm:text-[15px] font-bold text-[#14161a] leading-tight tabular-nums whitespace-nowrap">
              {telemetry.freeCores}/{telemetry.totalCores}
            </div>
            <span className="mt-0.5 text-[10px] font-medium tracking-wider uppercase text-[#585e6c] truncate">
              Threads free
            </span>
          </div>

          <div className="bg-white px-2.5 py-1.5 min-w-0 flex flex-col justify-center">
            <div className="font-mono text-[14px] sm:text-[15px] font-bold text-[#14161a] leading-tight tabular-nums whitespace-nowrap">
              {formatNumber(telemetry.freeRamGb, 0)}/{formatNumber(telemetry.totalRamGb, 0)} GB
            </div>
            <span className="mt-0.5 text-[10px] font-medium tracking-wider uppercase text-[#585e6c] truncate">
              RAM free
            </span>
          </div>

          <button
            type="button"
            data-testid="summary-runs-cell"
            onClick={() => onOpenTab("processes")}
            className="bg-white hover:bg-[#f6f7f9] px-2.5 py-1.5 min-w-0 flex flex-col justify-center text-left cursor-pointer transition-colors group"
          >
            <div className="font-mono text-[14px] sm:text-[15px] font-bold text-[#14161a] leading-tight tabular-nums whitespace-nowrap">
              {telemetry.activeRuns}
            </div>
            <span className="mt-0.5 text-[10px] font-medium tracking-wider uppercase text-[#585e6c] group-hover:text-[#d9480f] truncate">
              Active runs →
            </span>
          </button>

          <button
            type="button"
            data-testid="summary-queue-cell"
            onClick={() => onOpenTab("queue")}
            className="bg-white hover:bg-[#f6f7f9] px-2.5 py-1.5 min-w-0 flex flex-col justify-center text-left cursor-pointer transition-colors group"
          >
            <div className="flex items-center gap-1.5 font-mono text-[14px] sm:text-[15px] font-bold text-[#14161a] leading-tight tabular-nums whitespace-nowrap truncate">
              {queueActiveCount > 0 && (
                <span className="inline-block w-1.5 h-1.5 rounded-none bg-[#d9480f] shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">{queueValue}</span>
            </div>
            <span className="mt-0.5 text-[10px] font-medium tracking-wider uppercase text-[#585e6c] group-hover:text-[#d9480f] truncate">
              Job queue{queueBreakdown ? ` · ${queueBreakdown}` : ""} →
            </span>
          </button>

          <div
            className="bg-white px-2.5 py-1.5 min-w-0 flex flex-col justify-center"
            title={telemetry.burn?.other ? `${telemetry.burn.usd} (${telemetry.burn.other})` : undefined}
          >
            <div className="flex items-baseline gap-1.5 font-mono text-[14px] sm:text-[15px] font-bold text-[#14161a] leading-tight tabular-nums whitespace-nowrap">
              <span>{telemetry.burn ? telemetry.burn.usd : "—"}</span>
              {telemetry.burn?.other && (
                <span className="text-[11px] font-medium text-[#585e6c] truncate">{telemetry.burn.other}</span>
              )}
            </div>
            <span className="mt-0.5 text-[10px] font-medium tracking-wider uppercase text-[#585e6c] truncate">
              Spend · {formatLocalTime(telemetry.generatedAt)}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

/** Live cloud spend per hour: GCP's measured burn (else its jobs' estimates) in $, plus Boat plan-hours and Colab units. */
export function cloudBurn(pool: Pick<PoolSummaryResponse, "places" | "runningJobs">): { usd: string; other?: string } {
  const gcp = pool.places.find((p) => p.kind === "gcp");
  const jobsUsd = pool.runningJobs.reduce((s, j) => s + (j.estUsdPerHour ?? 0), 0);
  const usd = gcp?.gcpLive ? gcp.gcpLive.burnUsdH : jobsUsd;
  const planH = pool.runningJobs.reduce((s, j) => s + (j.estPlanHPerHour ?? 0), 0);
  const cu = pool.runningJobs.reduce((s, j) => s + (j.estCuPerHour ?? 0), 0);
  const other = [planH > 0 ? `${formatNumber(planH)} plan h/hr` : "", cu > 0 ? `${formatNumber(cu)} CU/hr` : ""].filter(Boolean).join(" · ");
  return { usd: `$${usd.toFixed(2)}/hr`, ...(other ? { other } : {}) };
}
