# browse-gateway-blood

Native Blood (`v0.0.19`) drop-in replacement for the resident `browse-gateway` daemon (`node gateway.mjs` + `powershell run-gateway.ps1`).

Eliminates both the Node.js runtime and the PowerShell wrapper process, replacing ~63 MiB of resident Windows working set with a single ~3 MiB native binary while keeping 100% MCP Streamable HTTP wire parity.

## Contract Parity

- **`GET /healthz`** — unauthenticated `200 OK` returning `ok`.
- **`POST /mcp`, `GET /mcp`, `DELETE /mcp`** — constant-time `Authorization: Bearer <token>` check against `~/.config/browse-gateway/gateway-token` (`401` with `WWW-Authenticate: Bearer` on failure).
- **MCP Streamable HTTP**:
  - Enforces `Accept` (`application/json` + `text/event-stream` on `POST`, `text/event-stream` on `GET`), `Content-Type: application/json`, and `Mcp-Protocol-Version` headers.
  - Supports `Content-Length` and `Transfer-Encoding: chunked` request bodies (single or batched JSON-RPC 2.0 messages up to 4 MiB).
  - Opens a dedicated `browse[.exe] mcp` child process on `initialize` (cwd = home dir, `OPENCODE_BROWSER_RUNTIME=auto-update`, stderr discarded), issues an RFC 4122 UUID v4 `mcp-session-id`, and streams chunked SSE `event: message\ndata: ...\n\n` responses with 25 s `: keepalive\n\n` frames.
  - Returns `202 Accepted` for notifications (`notifications/initialized`, etc.) and `400`/`404` `No valid session` for missing/unknown sessions.
  - Serializes `tools/call` with `params.name === "execute"` using the atomic directory mutex `~/.browse-lock` (10-minute stale recovery, 2-second retry, guaranteed release on response or disconnect).
  - Sweeps idle sessions after 30 minutes (every 60 s) and trims idle Windows working set.
- **Cloudflared tunnel supervision** — spawns `cloudflared tunnel --no-autoupdate --config <yaml> run` (hidden window, stdout+stderr appended to `~/browse-gateway/logs/cloudflared.log`), restarts 5 s after exit, and stops cleanly on shutdown. Pass `--no-tunnel` for shadow tests.

## Build & Verify

```powershell
blood check --all-errors
blood lint
$env:BLOOD_RT_SCRUB = "1"; blood test --release
blood build -o browse-gateway.exe
```

## Install / Cutover / Rollback (Windows)

```powershell
# Cut over to Blood (auto-backs up existing Scheduled Task to ~/browse-gateway/task.xml.bak)
pwsh -NoProfile -File tools/browse-gateway-blood/install-task.ps1 -Build

# Instant rollback to legacy Node + PowerShell launcher
pwsh -NoProfile -File tools/browse-gateway-blood/install-task.ps1 -Runtime node
```
