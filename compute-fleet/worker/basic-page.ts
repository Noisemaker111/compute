// Single-file, zero-build, zero-dependency HTML fleet view served at GET /basic (and /basic/).
// The HTML shell carries zero secrets or live data; all fleet state is fetched from /api/fleet
// using either an admin Bearer token (?token= / localStorage / inline prompt) or a Cloudflare Access cookie.

export function createBasicPageNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function buildBasicPageCsp(nonce: string): string {
  const safeNonce = nonce.replace(/[^A-Za-z0-9+/=_-]/g, "");
  return [
    "default-src 'none'",
    `script-src 'nonce-${safeNonce}'`,
    `style-src 'nonce-${safeNonce}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function renderBasicPage(nonce: string): string {
  const safeNonce = nonce.replace(/[^A-Za-z0-9+/=_-]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Compute Fleet</title>
<style nonce="${safeNonce}">
:root {
  --bg: #f6f7f9;
  --surface: #ffffff;
  --surface-subtle: #f8fafc;
  --border: #e5e7eb;
  --border-strong: #d1d5db;
  --text: #0f172a;
  --text-secondary: #475569;
  --text-muted: #64748b;
  --track: #edf1f5;
  --online: #16a34a;
  --online-ring: rgba(22, 163, 74, 0.16);
  --offline: #94a3b8;
  --cpu: #2563eb;
  --ram: #0d9488;
  --gpu: #7c3aed;
  --vram: #6366f1;
  --warn: #d97706;
  --danger: #dc2626;
  --accent-bg: #eff6ff;
  --accent-text: #1d4ed8;
  --radius: 12px;
  --shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 1px 1px rgba(15, 23, 42, 0.02);
  --sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
}

*, *::before, *::after { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

.wrap {
  max-width: 1080px;
  margin: 0 auto;
  padding: 28px 24px 48px;
}

/* Header */
.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 14px 20px;
  padding-bottom: 20px;
  margin-bottom: 22px;
  border-bottom: 1px solid var(--border);
}

.brand {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.brand-mark {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--text);
  display: grid;
  place-items: center;
  flex-shrink: 0;
}

.brand-mark-inner {
  width: 12px;
  height: 12px;
  border-radius: 3px;
  border: 2px solid #ffffff;
}

.brand-text {
  min-width: 0;
}

.brand-title {
  margin: 0;
  font-size: 17px;
  font-weight: 650;
  letter-spacing: -0.015em;
  line-height: 1.2;
}

.brand-host {
  font-size: 12px;
  color: var(--text-muted);
  font-family: var(--mono);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 320px;
}

.stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 11px;
  border-radius: 999px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.pill strong {
  color: var(--text);
  font-weight: 600;
}

.pill-live-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--online);
  box-shadow: 0 0 0 3px var(--online-ring);
}

.pill-live-dot.paused {
  background: var(--offline);
  box-shadow: none;
}

.pill-live-dot.error {
  background: var(--danger);
  box-shadow: 0 0 0 3px rgba(220, 38, 38, 0.16);
}

.btn-ghost {
  appearance: none;
  background: transparent;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 5px 11px;
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-secondary);
  cursor: pointer;
  text-decoration: none;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}

.btn-ghost:hover {
  background: var(--surface);
  border-color: var(--border-strong);
  color: var(--text);
}

/* Alerts & Auth panel */
.banner {
  margin-bottom: 18px;
  padding: 11px 14px;
  border-radius: 10px;
  border: 1px solid #fecaca;
  background: #fef2f2;
  color: #991b1b;
  font-size: 13px;
}

.auth-card {
  max-width: 440px;
  margin: 48px auto;
  padding: 24px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
}

.auth-card h2 {
  margin: 0 0 6px;
  font-size: 16px;
  font-weight: 650;
}

.auth-card p {
  margin: 0 0 16px;
  color: var(--text-secondary);
  font-size: 13.5px;
}

.auth-error {
  margin: 0 0 12px;
  padding: 9px 11px;
  border-radius: 8px;
  background: #fef2f2;
  border: 1px solid #fecaca;
  color: #991b1b;
  font-size: 12.5px;
}

.auth-form {
  display: flex;
  gap: 8px;
}

.auth-input {
  flex: 1;
  min-width: 0;
  padding: 9px 11px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  font: inherit;
  font-family: var(--mono);
  font-size: 13px;
  color: var(--text);
  background: var(--surface);
}

.auth-input:focus {
  outline: 2px solid rgba(37, 99, 235, 0.25);
  border-color: var(--cpu);
}

.btn-primary {
  appearance: none;
  border: 0;
  border-radius: 8px;
  padding: 9px 16px;
  background: var(--text);
  color: #ffffff;
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.btn-primary:hover {
  background: #1e293b;
}

.auth-footnote {
  margin: 14px 0 0;
  font-size: 12px;
  color: var(--text-muted);
}

.auth-footnote a {
  color: var(--accent-text);
  text-decoration: none;
}

.auth-footnote a:hover {
  text-decoration: underline;
}

/* Machine grid */
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 16px;
}

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 18px 18px 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.card.offline {
  background: #fafbfc;
  border-color: #e9ecf0;
}

.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.card-title-group {
  min-width: 0;
  flex: 1;
}

.card-name-row {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.status-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--offline);
}

.status-dot.online {
  background: var(--online);
  box-shadow: 0 0 0 3px var(--online-ring);
}

.card-name {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.card-meta {
  margin-top: 3px;
  font-size: 12.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kind-badge {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.01em;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  color: var(--text-secondary);
}

.kind-badge.gpu {
  background: #f5f3ff;
  border-color: #ddd6fe;
  color: #6d28d9;
}

.kind-badge.paused {
  background: #fffbeb;
  border-color: #fde68a;
  color: #b45309;
}

/* Metrics */
.metrics {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.metric {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.metric-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
}

.metric-label {
  color: var(--text-secondary);
  font-weight: 500;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.metric-sub {
  color: var(--text-muted);
  font-weight: 400;
  margin-left: 5px;
}

.metric-val {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}

.bar {
  height: 6px;
  width: 100%;
  border-radius: 999px;
  background: var(--track);
  overflow: hidden;
}

.bar-fill {
  height: 100%;
  width: 0%;
  border-radius: 999px;
  transition: width 280ms ease, background-color 200ms ease;
}

.bar-fill.cpu { background: var(--cpu); }
.bar-fill.ram { background: var(--ram); }
.bar-fill.gpu { background: var(--gpu); }
.bar-fill.vram { background: var(--vram); }
.bar-fill.warn { background: var(--warn); }
.bar-fill.danger { background: var(--danger); }
.bar-fill.offline { background: #cbd5e1; }

/* Running job strip */
.job-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  min-width: 0;
}

.job-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--cpu);
  flex-shrink: 0;
}

.job-cmd {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 1;
}

.job-more {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  flex-shrink: 0;
}

/* Card footer */
.card-foot {
  margin-top: auto;
  padding-top: 10px;
  border-top: 1px solid #f1f5f9;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.card-state {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Empty state */
.empty-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 28px;
  max-width: 680px;
  margin: 18px auto 0;
}

.empty-card h2 {
  margin: 0 0 6px;
  font-size: 16px;
  font-weight: 650;
}

.empty-card p {
  margin: 0 0 18px;
  color: var(--text-secondary);
  font-size: 13.5px;
}

.install-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.install-item {
  padding: 12px 14px;
  border-radius: 9px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
}

.install-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 5px;
}

.install-code {
  display: block;
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--text);
  word-break: break-all;
}

.hidden {
  display: none !important;
}

@media (max-width: 560px) {
  .wrap { padding: 16px 14px 36px; }
  .topbar { padding-bottom: 14px; margin-bottom: 16px; }
  .brand-host { max-width: 240px; }
  .grid { grid-template-columns: 1fr; gap: 12px; }
  .card { padding: 15px 15px 12px; }
  .auth-card { margin: 24px auto; padding: 18px; }
  .auth-form { flex-direction: column; }
}
</style>
</head>
<body>
<div class="wrap">
  <header class="topbar">
    <div class="brand">
      <div class="brand-mark" aria-hidden="true"><div class="brand-mark-inner"></div></div>
      <div class="brand-text">
        <h1 class="brand-title">Compute Fleet</h1>
        <div class="brand-host" id="hub-host"></div>
      </div>
    </div>
    <div class="stats">
      <div class="pill" id="pill-machines"><strong id="stat-machines">0 / 0</strong><span>online</span></div>
      <div class="pill" id="pill-queue"><span>Queue</span><strong id="stat-queue">0</strong></div>
      <div class="pill" id="pill-live"><span class="pill-live-dot" id="live-dot"></span><span id="live-text">Connecting</span></div>
      <button type="button" class="btn-ghost" id="btn-token">Token</button>
    </div>
  </header>

  <div class="banner hidden" id="error-banner" role="alert"></div>

  <section class="auth-card hidden" id="auth-panel" aria-label="Hub sign-in">
    <h2>Connect to hub</h2>
    <p>Enter your admin token to view live fleet telemetry. It stays in this browser only.</p>
    <div class="auth-error hidden" id="auth-error" role="alert"></div>
    <form class="auth-form" id="auth-form">
      <input class="auth-input" id="auth-input" type="password" autocomplete="off" spellcheck="false" placeholder="Admin token" aria-label="Admin token">
      <button class="btn-primary" type="submit">Connect</button>
    </form>
    <p class="auth-footnote">Using Cloudflare Access? <a href="/admin">Sign in via Access</a>.</p>
  </section>

  <main id="fleet-main" class="hidden">
    <section class="grid" id="node-grid" aria-label="Machines"></section>

    <section class="empty-card hidden" id="empty-state" aria-label="No machines connected">
      <h2>No machines connected yet</h2>
      <p>Pair a Windows desktop with the Give app or run the one-line worker installer on Linux, macOS, or Windows.</p>
      <div class="install-list">
        <div class="install-item">
          <div class="install-label">Windows desktop pairing</div>
          <code class="install-code" id="install-give"></code>
        </div>
        <div class="install-item">
          <div class="install-label">Linux / macOS</div>
          <code class="install-code" id="install-sh"></code>
        </div>
        <div class="install-item">
          <div class="install-label">Windows PowerShell</div>
          <code class="install-code" id="install-ps1"></code>
        </div>
      </div>
    </section>
  </main>
</div>

<script nonce="${safeNonce}">
(() => {
  "use strict";

  const STORAGE_KEY = "compute_fleet_admin_token";
  const POLL_MS = 2000;

  const els = {
    hubHost: document.getElementById("hub-host"),
    statMachines: document.getElementById("stat-machines"),
    statQueue: document.getElementById("stat-queue"),
    liveDot: document.getElementById("live-dot"),
    liveText: document.getElementById("live-text"),
    btnToken: document.getElementById("btn-token"),
    errorBanner: document.getElementById("error-banner"),
    authPanel: document.getElementById("auth-panel"),
    authError: document.getElementById("auth-error"),
    authForm: document.getElementById("auth-form"),
    authInput: document.getElementById("auth-input"),
    fleetMain: document.getElementById("fleet-main"),
    nodeGrid: document.getElementById("node-grid"),
    emptyState: document.getElementById("empty-state"),
    installGive: document.getElementById("install-give"),
    installSh: document.getElementById("install-sh"),
    installPs1: document.getElementById("install-ps1"),
  };

  function isNum(v) {
    return typeof v === "number" && Number.isFinite(v);
  }

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  function fmtGb(v) {
    if (!isNum(v)) return "0";
    if (v >= 100) return String(Math.round(v));
    const rounded = Math.round(v * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  }

  function formatOs(raw) {
    if (typeof raw !== "string" || !raw.trim()) return "Unknown OS";
    switch (raw.trim().toLowerCase()) {
      case "win32":
      case "windows":
        return "Windows";
      case "linux":
        return "Linux";
      case "darwin":
      case "macos":
        return "macOS";
      default:
        return raw.trim();
    }
  }

  function shortGpuName(raw) {
    if (typeof raw !== "string" || !raw.trim()) return "";
    return raw
      .trim()
      .replace(/^NVIDIA\\s+GeForce\\s+/i, "")
      .replace(/^NVIDIA\\s+/i, "")
      .replace(/^AMD\\s+Radeon\\s+/i, "Radeon ");
  }

  function formatAge(iso) {
    if (typeof iso !== "string" || !iso.trim()) return "never";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "never";
    const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (sec < 5) return "just now";
    if (sec < 60) return sec + "s ago";
    const min = Math.floor(sec / 60);
    if (min < 60) return min + "m ago";
    const hr = Math.floor(min / 60);
    if (hr < 24) return hr + "h ago";
    return Math.floor(hr / 24) + "d ago";
  }

  function hostOf(hubUrl) {
    try {
      return new URL(hubUrl || window.location.origin).host;
    } catch {
      return window.location.host || "localhost";
    }
  }

  function originOf(hubUrl) {
    try {
      return new URL(hubUrl || window.location.origin).origin;
    } catch {
      return window.location.origin;
    }
  }

  function readInitialToken() {
    try {
      const url = new URL(window.location.href);
      const queryToken = (url.searchParams.get("token") || "").trim();
      if (queryToken) {
        try { localStorage.setItem(STORAGE_KEY, queryToken); } catch {}
        url.searchParams.delete("token");
        const qs = url.searchParams.toString();
        const clean = url.pathname + (qs ? "?" + qs : "") + url.hash;
        try { window.history.replaceState(null, "", clean); } catch {}
        return queryToken;
      }
    } catch {}
    try {
      return (localStorage.getItem(STORAGE_KEY) || "").trim();
    } catch {
      return "";
    }
  }

  function saveToken(next) {
    const clean = (next || "").trim();
    try {
      if (clean) localStorage.setItem(STORAGE_KEY, clean);
      else localStorage.removeItem(STORAGE_KEY);
    } catch {}
    return clean;
  }

  let token = readInitialToken();
  let pollTimer = null;
  let inFlight = false;
  let stoppedForAuth = false;
  const cardMap = new Map();

  function setLiveState(kind, label) {
    els.liveDot.className = "pill-live-dot" + (kind === "live" ? "" : " " + kind);
    els.liveText.textContent = label;
  }

  function showError(msg) {
    if (!msg) {
      els.errorBanner.textContent = "";
      els.errorBanner.classList.add("hidden");
    } else {
      els.errorBanner.textContent = msg;
      els.errorBanner.classList.remove("hidden");
    }
  }

  function showAuthPrompt(errorMsg) {
    stoppedForAuth = true;
    clearTimeout(pollTimer);
    pollTimer = null;
    els.fleetMain.classList.add("hidden");
    els.authPanel.classList.remove("hidden");
    showError("");
    setLiveState("paused", "Sign in");
    if (errorMsg) {
      els.authError.textContent = errorMsg;
      els.authError.classList.remove("hidden");
    } else {
      els.authError.textContent = "";
      els.authError.classList.add("hidden");
    }
    els.authInput.value = token;
    els.authInput.focus();
  }

  function hideAuthPrompt() {
    stoppedForAuth = false;
    els.authPanel.classList.add("hidden");
    els.fleetMain.classList.remove("hidden");
  }

  function updateEmptyInstallText(hubUrl) {
    const origin = originOf(hubUrl);
    els.installGive.textContent = "Download compute-give.exe from " + origin + "/download/compute-give.exe and enter a pairing code";
    els.installSh.textContent = "curl -fsSL " + origin + "/install.sh | bash";
    els.installPs1.textContent = "irm " + origin + "/install.ps1 | iex";
  }

  function mk(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function createMetricRow(kindClass, labelText) {
    const wrap = mk("div", "metric");
    const row = mk("div", "metric-row");
    const labelWrap = mk("span", "metric-label");
    const labelMain = document.createTextNode(labelText);
    const labelSub = mk("span", "metric-sub");
    labelWrap.appendChild(labelMain);
    labelWrap.appendChild(labelSub);
    const val = mk("span", "metric-val", "—");
    row.appendChild(labelWrap);
    row.appendChild(val);
    const bar = mk("div", "bar");
    const fill = mk("div", "bar-fill " + kindClass);
    bar.appendChild(fill);
    wrap.appendChild(row);
    wrap.appendChild(bar);
    return { wrap, labelSub, val, fill, baseClass: kindClass };
  }

  function setBar(metric, pct, online, warnAt, dangerAt) {
    const clamped = isNum(pct) ? clamp(pct, 0, 100) : 0;
    metric.fill.style.width = (online ? clamped : 0).toFixed(1) + "%";
    let tone = metric.baseClass;
    if (!online) tone = "offline";
    else if (clamped >= dangerAt) tone = "danger";
    else if (clamped >= warnAt) tone = "warn";
    metric.fill.className = "bar-fill " + tone;
  }

  function createCard() {
    const root = mk("article", "card");

    const head = mk("div", "card-head");
    const titleGroup = mk("div", "card-title-group");
    const nameRow = mk("div", "card-name-row");
    const dot = mk("span", "status-dot");
    const name = mk("h2", "card-name");
    nameRow.appendChild(dot);
    nameRow.appendChild(name);
    const meta = mk("div", "card-meta");
    titleGroup.appendChild(nameRow);
    titleGroup.appendChild(meta);
    const badge = mk("span", "kind-badge");
    head.appendChild(titleGroup);
    head.appendChild(badge);

    const metrics = mk("div", "metrics");
    const cpu = createMetricRow("cpu", "CPU");
    const ram = createMetricRow("ram", "RAM");
    const gpu = createMetricRow("gpu", "GPU");
    const vram = createMetricRow("vram", "VRAM");
    metrics.appendChild(cpu.wrap);
    metrics.appendChild(ram.wrap);
    metrics.appendChild(gpu.wrap);
    metrics.appendChild(vram.wrap);

    const jobStrip = mk("div", "job-strip hidden");
    const jobDot = mk("span", "job-dot");
    const jobCmd = mk("span", "job-cmd");
    const jobMore = mk("span", "job-more hidden");
    jobStrip.appendChild(jobDot);
    jobStrip.appendChild(jobCmd);
    jobStrip.appendChild(jobMore);

    const foot = mk("div", "card-foot");
    const state = mk("span", "card-state");
    const seen = mk("span", "card-seen");
    foot.appendChild(state);
    foot.appendChild(seen);

    root.appendChild(head);
    root.appendChild(metrics);
    root.appendChild(jobStrip);
    root.appendChild(foot);

    return { root, dot, name, meta, badge, cpu, ram, gpu, vram, jobStrip, jobCmd, jobMore, state, seen };
  }

  function runningCommandsFor(node, queueJobs, gpuLeases) {
    const cmds = [];
    const seen = new Set();
    const pushCmd = (raw) => {
      if (typeof raw !== "string") return;
      const clean = raw.trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      cmds.push(clean);
    };
    const activeJobs = node && node.telemetry && Array.isArray(node.telemetry.activeJobs) ? node.telemetry.activeJobs : [];
    for (const j of activeJobs) {
      if (j && typeof j === "object") pushCmd(j.cmd || j.name);
    }
    for (const qj of queueJobs) {
      if (qj && qj.status === "running" && qj.assignedNodeId === node.id) pushCmd(qj.cmd);
    }
    for (const lease of gpuLeases) {
      if (lease && lease.status === "active" && lease.nodeId === node.id) pushCmd(lease.serviceCmd);
    }
    return cmds;
  }

  function updateCard(card, node, queueJobs, gpuLeases) {
    const hw = node && node.hardware && typeof node.hardware === "object" ? node.hardware : {};
    const tel = node && node.telemetry && typeof node.telemetry === "object" ? node.telemetry : null;
    const lim = node && node.limits && typeof node.limits === "object" ? node.limits : {};
    const caps = node && node.capabilities && typeof node.capabilities === "object" ? node.capabilities : {};

    const online = node && node.online === true;
    const label = (typeof node.label === "string" && node.label.trim())
      || (typeof hw.hostname === "string" && hw.hostname.trim())
      || (typeof node.id === "string" && node.id.trim())
      || "Unnamed machine";

    const gpuName = typeof hw.gpuName === "string" && hw.gpuName.trim() ? hw.gpuName.trim() : "";
    const vramTotal = isNum(hw.vramTotalGb) && hw.vramTotalGb > 0 ? hw.vramTotalGb : null;
    const hasGpu = Boolean(gpuName || vramTotal !== null);

    const osLabel = formatOs(caps.os || hw.platform);
    const arch = typeof hw.arch === "string" && hw.arch.trim() ? hw.arch.trim() : "";
    const cores = isNum(hw.cores) && hw.cores > 0 ? Math.round(hw.cores) : null;
    const metaParts = [osLabel];
    if (arch) metaParts.push(arch);
    if (cores !== null) metaParts.push(cores + (cores === 1 ? " core" : " cores"));

    let kindText = "Worker";
    let kindClass = "";
    if (!online) {
      kindText = "Offline";
    } else if (tel && typeof tel.activeGame === "string" && tel.activeGame.trim()) {
      kindText = "Gaming";
      kindClass = " paused";
    } else if (lim.enabled === false) {
      kindText = "Paused";
      kindClass = " paused";
    } else if (node.pairedFriend === true) {
      kindText = "Shared";
    } else if (typeof node.id === "string" && /sandbox/i.test(node.id)) {
      kindText = "Sandbox";
    } else if (hasGpu) {
      kindText = "GPU";
      kindClass = " gpu";
    }

    card.root.className = online ? "card" : "card offline";
    card.dot.className = online ? "status-dot online" : "status-dot";
    card.dot.title = online ? "Online" : "Offline";
    card.name.textContent = label;
    card.name.title = label;
    card.meta.textContent = metaParts.join(" · ");
    card.badge.textContent = kindText;
    card.badge.className = "kind-badge" + kindClass;

    // CPU
    const cpuPct = online && tel && isNum(tel.cpuPct) ? clamp(Math.round(tel.cpuPct), 0, 100) : null;
    const cpuTemp = online && tel && isNum(tel.cpuTempC) ? Math.round(tel.cpuTempC) : null;
    card.cpu.labelSub.textContent = "";
    card.cpu.val.textContent = cpuPct !== null
      ? (cpuTemp !== null ? cpuPct + "% · " + cpuTemp + "°C" : cpuPct + "%")
      : "—";
    setBar(card.cpu, cpuPct, online && cpuPct !== null, 80, 95);

    // RAM
    const ramTotal = isNum(hw.ramTotalGb) && hw.ramTotalGb > 0 ? hw.ramTotalGb : null;
    const ramFree = online && tel && isNum(tel.ramFreeGb) ? Math.max(0, tel.ramFreeGb) : null;
    const ramUsed = ramTotal !== null && ramFree !== null ? Math.max(0, Math.min(ramTotal, ramTotal - ramFree)) : null;
    const ramPct = ramTotal !== null && ramUsed !== null ? (ramUsed / ramTotal) * 100 : null;
    card.ram.labelSub.textContent = "";
    if (ramUsed !== null && ramTotal !== null) {
      card.ram.val.textContent = fmtGb(ramUsed) + " / " + fmtGb(ramTotal) + " GB";
    } else if (ramTotal !== null) {
      card.ram.val.textContent = "— / " + fmtGb(ramTotal) + " GB";
    } else {
      card.ram.val.textContent = "—";
    }
    setBar(card.ram, ramPct, online && ramPct !== null, 85, 95);

    // GPU + VRAM (optional)
    if (hasGpu) {
      card.gpu.wrap.classList.remove("hidden");
      card.vram.wrap.classList.remove("hidden");

      const gpuPct = online && tel && isNum(tel.gpuUtilPct) ? clamp(Math.round(tel.gpuUtilPct), 0, 100) : null;
      const gpuTemp = online && tel && isNum(tel.gpuTempC) ? Math.round(tel.gpuTempC) : null;
      const shortGpu = shortGpuName(gpuName);
      card.gpu.labelSub.textContent = shortGpu ? "· " + shortGpu : "";
      card.gpu.labelSub.title = gpuName;
      card.gpu.val.textContent = gpuPct !== null
        ? (gpuTemp !== null ? gpuPct + "% · " + gpuTemp + "°C" : gpuPct + "%")
        : "—";
      setBar(card.gpu, gpuPct, online && gpuPct !== null, 85, 95);

      const vramUsed = online && tel && isNum(tel.vramUsedGb) ? Math.max(0, tel.vramUsedGb) : null;
      const vramPct = vramTotal !== null && vramUsed !== null ? (vramUsed / vramTotal) * 100 : null;
      card.vram.labelSub.textContent = "";
      if (vramUsed !== null && vramTotal !== null) {
        card.vram.val.textContent = fmtGb(vramUsed) + " / " + fmtGb(vramTotal) + " GB";
      } else if (vramTotal !== null) {
        card.vram.val.textContent = "— / " + fmtGb(vramTotal) + " GB";
      } else if (vramUsed !== null) {
        card.vram.val.textContent = fmtGb(vramUsed) + " GB";
      } else {
        card.vram.val.textContent = "—";
      }
      setBar(card.vram, vramPct, online && vramPct !== null, 85, 95);
    } else {
      card.gpu.wrap.classList.add("hidden");
      card.vram.wrap.classList.add("hidden");
    }

    // Running jobs
    const cmds = online ? runningCommandsFor(node, queueJobs, gpuLeases) : [];
    if (cmds.length > 0) {
      card.jobStrip.classList.remove("hidden");
      card.jobCmd.textContent = cmds[0];
      card.jobCmd.title = cmds.join("\\n");
      if (cmds.length > 1) {
        card.jobMore.textContent = "+" + (cmds.length - 1);
        card.jobMore.classList.remove("hidden");
      } else {
        card.jobMore.classList.add("hidden");
      }
    } else {
      card.jobStrip.classList.add("hidden");
      card.jobCmd.textContent = "";
      card.jobMore.classList.add("hidden");
    }

    // Footer status & last seen
    if (!online) {
      card.state.textContent = "Offline";
    } else if (cmds.length > 0) {
      card.state.textContent = cmds.length === 1 ? "1 job running" : cmds.length + " jobs running";
    } else if (tel && typeof tel.activeGame === "string" && tel.activeGame.trim()) {
      card.state.textContent = "Paused (" + tel.activeGame.trim() + ")";
    } else if (lim.enabled === false) {
      card.state.textContent = "Paused";
    } else {
      card.state.textContent = "Idle";
    }

    const lastTs = (online && tel && tel.updatedAt) || node.lastSeenAt || node.connectedAt || "";
    card.seen.textContent = "Seen " + formatAge(lastTs);
    if (typeof lastTs === "string" && lastTs) card.seen.title = lastTs;
  }

  function renderFleet(data) {
    const d = data && typeof data === "object" ? data : {};
    const nodes = Array.isArray(d.nodes) ? d.nodes.filter((n) => n && typeof n === "object") : [];
    const queueObj = d.queue && typeof d.queue === "object" ? d.queue : null;
    const queueJobs = queueObj && Array.isArray(queueObj.jobs) ? queueObj.jobs : [];
    const gpuLeases = Array.isArray(d.gpuLeases) ? d.gpuLeases : [];

    els.hubHost.textContent = hostOf(d.hubUrl);
    updateEmptyInstallText(d.hubUrl);

    const onlineCount = nodes.filter((n) => n.online === true).length;
    els.statMachines.textContent = onlineCount + " / " + nodes.length;

    const queuedCount = queueObj && queueObj.summary && isNum(queueObj.summary.queued)
      ? queueObj.summary.queued
      : queueJobs.filter((j) => j && j.status === "queued").length;
    const runningQueued = queueObj && queueObj.summary && isNum(queueObj.summary.running)
      ? queueObj.summary.running
      : queueJobs.filter((j) => j && j.status === "running").length;
    els.statQueue.textContent = runningQueued > 0
      ? queuedCount + " (" + runningQueued + " active)"
      : String(queuedCount);

    if (nodes.length === 0) {
      els.nodeGrid.classList.add("hidden");
      els.emptyState.classList.remove("hidden");
      for (const [, card] of cardMap) card.root.remove();
      cardMap.clear();
      return;
    }

    els.emptyState.classList.add("hidden");
    els.nodeGrid.classList.remove("hidden");

    const sorted = nodes.slice().sort((a, b) => {
      const ao = a.online === true ? 0 : 1;
      const bo = b.online === true ? 0 : 1;
      if (ao !== bo) return ao - bo;
      const al = String(a.label || a.id || "");
      const bl = String(b.label || b.id || "");
      return al.localeCompare(bl);
    });

    const activeIds = new Set();
    for (let i = 0; i < sorted.length; i++) {
      const node = sorted[i];
      const key = typeof node.id === "string" && node.id ? node.id : "idx-" + i;
      activeIds.add(key);
      let card = cardMap.get(key);
      if (!card) {
        card = createCard();
        cardMap.set(key, card);
      }
      updateCard(card, node, queueJobs, gpuLeases);
      const currentAt = els.nodeGrid.children[i];
      if (currentAt !== card.root) {
        els.nodeGrid.insertBefore(card.root, currentAt || null);
      }
    }

    for (const [key, card] of cardMap) {
      if (!activeIds.has(key)) {
        card.root.remove();
        cardMap.delete(key);
      }
    }
  }

  function scheduleNext() {
    if (stoppedForAuth) return;
    clearTimeout(pollTimer);
    pollTimer = setTimeout(pollOnce, POLL_MS);
  }

  async function pollOnce() {
    if (inFlight || stoppedForAuth) return;
    inFlight = true;
    try {
      const headers = {};
      if (token) headers["Authorization"] = "Bearer " + token;
      const res = await fetch("/api/fleet", {
        method: "GET",
        headers,
        credentials: "same-origin",
        cache: "no-store",
      });
      if (res.status === 401 || res.status === 403) {
        const msg = token
          ? "Token was rejected by the hub. Enter a valid admin token or sign in via Access."
          : "";
        showAuthPrompt(msg);
        return;
      }
      if (!res.ok) {
        showError("Hub returned HTTP " + res.status + ". Retrying…");
        setLiveState("error", "Error " + res.status);
        return;
      }
      const data = await res.json();
      hideAuthPrompt();
      showError("");
      renderFleet(data);
      setLiveState("live", "Live");
    } catch {
      showError("Unable to reach hub. Retrying…");
      setLiveState("error", "Offline");
    } finally {
      inFlight = false;
      scheduleNext();
    }
  }

  els.authForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const entered = (els.authInput.value || "").trim();
    if (!entered) {
      els.authError.textContent = "Enter an admin token to continue.";
      els.authError.classList.remove("hidden");
      return;
    }
    token = saveToken(entered);
    hideAuthPrompt();
    setLiveState("live", "Connecting");
    pollOnce();
  });

  els.btnToken.addEventListener("click", () => {
    if (!els.authPanel.classList.contains("hidden") && !stoppedForAuth) {
      hideAuthPrompt();
      return;
    }
    showAuthPrompt("");
  });

  els.hubHost.textContent = hostOf("");
  updateEmptyInstallText("");
  pollOnce();
})();
</script>
</body>
</html>
`;
}

export function basicPageResponse(method = "GET"): Response {
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        Allow: "GET, HEAD",
        "Cache-Control": "no-store",
      },
    });
  }
  const nonce = createBasicPageNonce();
  const html = renderBasicPage(nonce);
  return new Response(method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": buildBasicPageCsp(nonce),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
    },
  });
}
