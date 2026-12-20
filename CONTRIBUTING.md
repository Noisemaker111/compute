# Contributing to Compute

[The public repository](https://github.com/Noisemaker111/compute) is the development home. Branch from its `main` and submit changes here. There is no separate export or mirror step. If you have an older checkout with unrelated history, start with a fresh clone and transfer only reviewed source changes.

```bash
git clone https://github.com/Noisemaker111/compute.git
cd compute
git remote -v
```

Keep local configuration and notes outside the tracked tree. This repository ignores `compute.json` for machine-specific task overrides. In projects that share tasks, use [the task schema](docs/cli.md#computejson-repo-task-format) with portable values.

## Prerequisites

- **Node.js 24** recommended for checks and the hub
- **Bun 1.2+** (for `compute-fleet/` and TypeScript test suites)
- **Git**
- **Windows** needs Git Bash, Rust with MSVC build tools, and the .NET Framework C# compiler for the native helpers.

## Before your first commit

Use the repository hooks with `git config core.hooksPath .githooks` if you do not already have a hook manager. Otherwise chain both hooks from your manager. The commit hook scans the index and the push hook scans each new commit, including messages and changes later reverted. CI repeats the public checks. Only commits descended exclusively from the original public release are accepted.

Keep local configuration in `~/.compute-fleet/`. For additional checks, put a JSON object with a `rules` array in `~/.compute-fleet/privacy-rules.json`. Each rule has an `id`, regular expression `source` and optional `flags`. These local patterns stay off GitHub. Run `node scripts/public-audit.mjs` to check staged files. Review new binary media manually before adding its Git blob ID to the approved list.

## Running the Full Check Suite

Run the main check from the repository root. It installs the locked dependencies and can place platform-specific tests on configured machines. The Windows sharing app has [separate Rust tests](apps/compute-give/README.md#commands).

```bash
node scripts/check.mjs
```

What `node scripts/check.mjs` runs:

1. **Windows native helpers** (on Windows): builds `pc-probe.exe`, `pc-sandbox-supervisor.exe`, and `win-supervise.exe`.
2. **Node test suite** (`node --test`): `state-dir`, `env-gate`, `compute` CLI, router, pool, `vps-guard`, repo `tasks`, and `ssh-mux`.
3. **Bun test suite** (`bun test`): smoothness/sandbox benches, command hook, disk hygiene, server migration, host registry, toolchains, event-driven supervisor, GPU broker, and `pc-sandbox`.
4. **Tear concurrent model tests** (200 runs each): `gpu-broker`, `pc-sandbox` fluid limits, `pool-state`, and `compute-fleet` leases.
5. **Fleet Hub (`compute-fleet/`)**: worker agent bundling, TypeScript typecheck, Vitest suite, and Vite production build.

The full check needs Windows and Linux. Run `node scripts/check.mjs --here-only` to avoid sending tests to another host. Exit 3 lists missing platform checks. Use Node 24 and Bun for local development. The CLI and hub build from this checkout. Some Windows integration tests also require a desktop and a local T3 installation. GitHub’s privacy workflow checks content separately from these tests.

To run targeted suites during development:

```bash
# Core Node tests (hermetic)
COMPUTE_ALLOW_REAL_CLOUD=0 node --test tools/compute.test.mjs tools/compute-pool/*.test.mjs

# Fleet Hub checks
cd compute-fleet && bun run check

# Compute Give (Windows Rust app)
cd apps/compute-give && cargo test
```

## Hermetic Test Rules (Required)

Every test you add must be **hermetic and offline-safe**:

1. **Never touch real `~/.compute-fleet/`:** Always respect `COMPUTE_STATE_DIR` (resolved dynamically via `tools/compute-pool/state-dir.mjs`, never frozen at module load time). Create a temporary directory per test and delete it in `finally`.
2. **Never spawn real SSH or cloud CLIs:** All automated test runs set `COMPUTE_ALLOW_REAL_CLOUD=0`. Any unmocked call to `ssh`, `gcloud`, or `boat` throws `RealCloudBlockedError`. Inject mock runners/transports in tests.
3. **Zero blind sleeps:** Never add `sleep`, `Start-Sleep`, or arbitrary `setTimeout` polling loops. Wait on real OS events, promises, ports, or process exits.
4. **LF line endings:** Keep source files, scripts, and markdown files on LF (`\n`).
5. **No personal data or secrets:** Never commit real hostnames, IPs, tokens, Cloudflare account IDs, or personal user paths into source, docs, or test fixtures. Use neutral examples (`example.com`, `203.0.113.0/24`, `my-server`, `my-gcp-project`).

## Concurrent Model Testing with Tear

Compute uses `@anomaly/tear` to catch async races in stateful coordinators. When modifying lease arbitration, GPU brokerage, sandbox state transitions, or pool state, run the Tear models directly:

```bash
# Pool, GPU broker, and pc-sandbox models (200 interleavings each)
bun run tear test \
  tools/gpu-broker/gpu-broker.tear.ts \
  tools/pc-sandbox/fluid.tear.ts \
  tools/compute-pool/pool-state.tear.ts \
  --runs 200

# Fleet Hub lease model
cd compute-fleet && bun run test:tear
```

If a Tear run finds a failure, it prints a deterministic `tpbt1_...` replay token—include that token in your bug report or commit message alongside the fix.

## Repository Layout

- `tools/compute.mjs` — CLI entrypoint and command dispatcher
- `tools/compute-pool/` — Placement, workspace sync, `ssh-mux`, supervisor, tasks, cloud adapters, `vps-guard`, `disk-hygiene`, `migrate`, `hosts`, `toolchains`
- `tools/gpu-broker/` — Local NVIDIA GPU tenant broker
- `tools/pc-sandbox/` — Windows Job Object T3 sandbox daemon
- `compute-fleet/` — Self-hosted Cloudflare Worker, `FleetHub` Durable Object, React dashboard, and worker agent (`worker-agent/`)
- `apps/compute-give/` — Standalone Rust desktop app for friend sharing on Windows
- `docs/` — Public user and architecture documentation
- `scripts/check.mjs` — Unified verification script

## Pull Requests

- Keep PRs focused on one problem or feature and explain the root cause or design choice in the PR description.
- Ensure `node scripts/check.mjs` passes cleanly.
- Update relevant documentation in `docs/` whenever you add or change a CLI flag, config key, or environment variable.
