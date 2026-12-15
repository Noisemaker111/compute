// Detroit 12-hour time, duration, place classification, and cost formatters for the Compute Pool Dashboard.

export function placeClassOf(place: string | null | undefined): string {
  const head = String(place || "unknown").split(":")[0].toLowerCase().trim();
  return head || "unknown";
}

export function isLiveMachineKind(kind: string): boolean {
  return kind === "pc" || kind === "vps" || kind === "fleet";
}

export function isEphemeralPlace(place: string): boolean {
  const cls = placeClassOf(place);
  return cls === "boat" || cls === "colab" || cls === "gcp";
}

/** Typical sync/boot overhead per place before execution begins, used for proportional [start][running] bars. */
export function estimatedStartMs(place: string): number {
  const cls = placeClassOf(place);
  if (cls === "pc") return 800;
  if (cls === "vps" || cls === "fleet") return 2000;
  if (cls === "boat") return 4000;
  if (cls === "colab") return 20_000;
  if (cls === "gcp") return 35_000;
  return 2000;
}

export function formatDetroitTime(iso: string | null | undefined): string {
  if (!iso) return "never";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Detroit",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      timeZoneName: "short",
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

export function formatDetroitTimeSeconds(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Detroit",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
      timeZoneName: "short",
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

/**
 * Disk health from free space. Absolute GB matters more than % on big drives: 160 GB free of 1.8 TB is fine.
 * critical: < 25 GB, or < 5% and < 80 GB. low: < 60 GB, or < 10% and < 120 GB.
 */
export function diskHealthLevel(diskFreeGb: number | null | undefined, diskTotalGb: number | null | undefined): "ok" | "low" | "critical" {
  if (diskFreeGb == null || !Number.isFinite(diskFreeGb)) return "ok";
  const pct = diskTotalGb && diskTotalGb > 0 ? (diskFreeGb / diskTotalGb) * 100 : null;
  if (diskFreeGb < 25 || (pct != null && pct < 5 && diskFreeGb < 80)) return "critical";
  if (diskFreeGb < 60 || (pct != null && pct < 10 && diskFreeGb < 120)) return "low";
  return "ok";
}

export type ThermalLevel = "cool" | "warm" | "hot";

/** Plain thermal status against a safe ceiling: hot at/over the ceiling, warm within 17 °C of it, else cool. */
export function thermalLevel(tempC: number | null | undefined, ceilingC: number): ThermalLevel | null {
  if (tempC == null || !Number.isFinite(tempC)) return null;
  if (tempC >= ceilingC) return "hot";
  if (tempC >= ceilingC - 17) return "warm";
  return "cool";
}

export const CPU_TEMP_CEILING_C = 85;

/** Detroit 12-hour clock for an epoch ms (chart axes, tooltips): `12:39 AM`, or with seconds and zone. */
export function formatDetroitClock(ms: number, opts: { seconds?: boolean; zone?: boolean } = {}): string {
  if (!Number.isFinite(ms)) return "—";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Detroit",
      hour: "numeric",
      minute: "2-digit",
      ...(opts.seconds ? { second: "2-digit" } : {}),
      hour12: true,
      ...(opts.zone ? { timeZoneName: "short" } : {}),
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

/** Seconds/minutes ago in words, for "last seen". */
export function formatAgo(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return "never";
  const ms = nowMs - Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)} h ago`;
  return `${Math.round(ms / 86_400_000)} d ago`;
}

export function formatDetroitDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Detroit",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      timeZoneName: "short",
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

export function formatDetroitDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Detroit",
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

export function formatDetroitShortDay(isoDay: string): string {
  try {
    const dt = new Date(isoDay.length === 10 ? `${isoDay}T12:00:00Z` : isoDay);
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Detroit",
      month: "short",
      day: "numeric",
    }).format(dt);
  } catch {
    return isoDay;
  }
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  const abs = Math.max(0, ms);
  if (abs < 1000) return `${Math.round(abs)} ms`;
  const sec = abs / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)} s`;
  const min = Math.floor(sec / 60);
  const remS = Math.round(sec % 60);
  if (min < 60) return remS > 0 ? `${min}m ${remS}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remM = min % 60;
  return remM > 0 ? `${hr}h ${remM}m` : `${hr}h`;
}

export function formatNumber(n: number, decimals = 1): string {
  if (!Number.isFinite(n)) return "0";
  const isWhole = Math.abs(n - Math.round(n)) < 0.05;
  return n.toLocaleString("en-US", {
    minimumFractionDigits: isWhole ? 0 : Math.min(decimals, 2),
    maximumFractionDigits: decimals,
  });
}

export function formatBalanceAmount(val: number, unit: "plan-h" | "CU" | "USD"): string {
  if (unit === "USD") return `$${val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (unit === "CU") return `${val.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} CU`;
  return `${val.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} h`;
}

export function formatBalanceRate(val: number, unit: "plan-h" | "CU" | "USD"): string {
  if (unit === "USD") return `$${val.toFixed(2)}/day`;
  if (unit === "CU") return `${val.toFixed(1)} CU/day`;
  return `${val.toFixed(1)} h/day`;
}

export function formatFinishedCost(job: { usd: number; cu: number; planH: number; placeClass: string }): string {
  if (job.planH > 0) return `${job.planH < 0.1 ? job.planH.toFixed(2) : job.planH.toFixed(1)} plan h`;
  if (job.cu > 0) return `${job.cu < 0.1 ? job.cu.toFixed(2) : job.cu.toFixed(1)} CU`;
  if (job.usd > 0) return `$${job.usd < 0.1 ? job.usd.toFixed(3) : job.usd.toFixed(2)}`;
  return "$0.00";
}
