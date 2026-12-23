# ember-router-blood

Native Blood (`v0.0.19`) drop-in replacement for the resident `ember-router` daemon (`bun run server.ts` + `powershell.exe run-ember-router.ps1`).

Eliminates both the Bun runtime (which also hydrated the full multi-MB `usage.jsonl` into V8/JSC heap) and the PowerShell launcher wrapper, replacing ~218 MiB of resident Windows working set with a single ~4 MiB native binary while keeping full OpenAI Responses/Chat wire parity.

## Contract Parity

- **Routes:** `GET /health`, `GET /status.json`, `GET /status`, `GET /`, `GET /v1/models`, `OPTIONS *`, `POST /v1/responses`, `POST /v1/chat/completions`.
- **Native TLS & Streaming SSE:** Outbound HTTPS uses Windows native WinHTTP (`winhttp.lib`) with OS root certs and chunked real-time SSE passthrough (`x-ember-backend` / `x-ember-session` headers preserved).
- **Zero-bloat history hydration:** Streams `~/.local/share/ember-router/usage.jsonl` line-by-line through a 16 KiB buffer instead of loading the full log into RAM.
- **Routing & Safety:** Sticky sessions, soft `maxConcurrent` + sliding-window `maxRpm` pacing, fail-closed GCP free-credit gate, 400 encrypted-reasoning recursive strip+retry, single-backend transient 429 retry, automatic failover + 60s reprobe loop + atomic `~/.cache/4thwall-usage/ember-health.json` snapshots.
- **Chat <-> Responses translation:** Translates `/v1/chat/completions` to `/v1/responses` (both JSON and SSE) when a backend only exposes `responsesUrl`.

## Build & Verify

```powershell
blood check --all-errors
blood lint
$env:BLOOD_RT_SCRUB = "1"; blood test --release
blood build -o ember-router.exe
```

## Install / Cutover / Rollback (Windows)

```powershell
# Cut over to Blood (auto-backs up existing Scheduled Task to ~/.local/share/ember-router/task.xml.bak)
pwsh -NoProfile -File tools/ember-router-blood/install-task.ps1 -Build

# Instant rollback to legacy Bun + PowerShell launcher
pwsh -NoProfile -File tools/ember-router-blood/install-task.ps1 -Runtime bun
```
