# Fluid Tools: One Allowed List, In-Place Discovery, Shared Store Provisioning

## Why today's shape breaks

Today five separate pieces try to solve "does this machine have the tools this job needs?":

1. **S3 declared needs, facts, and preflight** (`tools/compute-pool/needs.mjs`, `tools/compute-pool/facts.mjs`, `tools/compute-pool/facts-seed.json`, `docs/needs.md`):
   - `needs.mjs` parses `--need` and `compute.json` `needs` (`java`, `systemd`, `tools`, `data`, `ramGb`, `diskGb`, `gpu`, `quiet`), checks `needsMissing(need, facts)` during placement, and runs `preflightScript` on the target before the command.
   - `facts.mjs` probes local/VPS hosts (`PROBE_SH`, `PROBE_PS1`), falls back to `facts-seed.json` for unprobed Boat/GCP/Colab VMs, and records failed preflights as `lacks`.
   - **Gaps:**
     - Placement treats missing *installable* tools (e.g., Java 17 on a Boat VM that has Java 25) the same as missing *non-installable* host properties (e.g., `systemd=user` or a CUDA GPU) — refusing the machine and degrading the job.
     - Preflight checks that *some* JDK 17 exists on disk, not that `java` / `JAVA_HOME` actually runs JDK 17 ("we need Y but we run X").
     - `PROBE_PS1` on Windows fails silently when piped over stdin (`powershell.exe -Command -` with LF line endings), drops `java -version` stderr under `$ErrorActionPreference = 'SilentlyContinue'`, and misses `%LOCALAPPDATA%\mise\installs\java\*` and mise shims.
     - Fleet workers (`compute-fleet/worker-agent/compute-worker.mjs`) never run the facts probe or report facts in `hello`, so every fleet node (e.g., `cloud-box`) fails placement with `"no probed facts for this machine"`.

2. **Fleet toolchain union and image bakes** (`tools/compute-pool/toolchains.ts`):
   - Scans repo manifests across `~/Projects/*` or explicitly selected roots, unions them into one list (`CORE_TOOLS`, `TOOL_ORDER`, `ALIASES`, `RUST_TOOLS`), and bakes `vps`, `boat`, and `gcp` images ahead of time.
   - Because placement refuses any machine missing a tool, adding a new JDK major or runtime version forces a full image re-bake across every cloud target before jobs can run there.

3. **Hand-typed tool constants and duplicate probes**:
   - `tools/compute-pool/capabilities.mjs` (`TOOLCHAINS`) duplicates the tool list and version flags of `facts.mjs` (`PROBED_TOOLS`) and `toolchains.ts` (`PROBE_NAMES`).
   - `tools/compute-pool/history.mjs` (`TOOL_FAMILY`, `placeTools`, `missingTool`) blends `facts.tools` with `caps.json` and rejects places for missing tools even when they could be provisioned in seconds.
   - `tools/compute-pool/remote.mjs` carries a one-off `PYTHON_SHIM_SH` (`python -> python3`).

4. **Compute's pinned manifest** (`~/.compute-fleet/env/mise.toml`, `~/.compute-fleet/env/verify.ts`):
   - Holds exact pins (`bun`, `node`, `python`, `java`, `go`, `jq`, `ripgrep`, plus `[vars]` `rust_toolchain`, `kache_version`, `mise_version`). Currently consumed only by image bakes and worker `envVerify`, not by placement or on-demand provisioning.

5. **Repo-local tool downloaders and scanners**:
   - `example-java` downloads Temurin JDKs into `~/.mmt/jdks` on its own.
   - `build-tools` carries dozens of hand-rolled JDK lookups because compute neither discovers nor activates the requested JDK major.

## What we take from real systems (rejected-fixes #8)

Rather than inventing a custom package manager, this design combines four proven mechanisms:

- **Bazel toolchain resolution** (platform constraints vs. toolchains): separate immutable **machine constraints** (`os`, `systemd=user`, `gpu`/`vramGb`, `ramGb`, `diskGb`, `quiet`, `crossTarget`) from **installable toolchains** (`java`, `rust`/`cargo`/`rustc`, `bun`, `node`, `python`, `go`, `jq`, `rg`). Only machine constraints reject a host during placement; toolchains are resolved and bound onto the chosen host before execution so the job invokes the exact declared version.
- **asdf version discovery (`where` + `system`)**: separate *discovering an existing installation* from *installing*. Before downloading anything, scan existing machine locations (`PATH`, `JAVA_HOME`, mise installs/shims, `~/.mmt/jdks`, `/usr/lib/jvm`, `/opt/java`, sdkman, `rustup toolchain list`, and the shared compute store). If a matching version is already on the machine, use it **in place** — never copy binaries into a job directory or workspace dependencies.
- **Nix / Devbox shared store + atomic install**: when a listed tool is genuinely missing on a machine, install it **once** into that machine's single shared store under a file lock (`flock`) via temp-dir + atomic rename (`mv`), so concurrent jobs never race and every subsequent job on that host reuses the exact same store path at zero download cost. (Unlike Nix, we require no root daemon or `/nix` mount so unprivileged Linux hosts, Boat VMs, and Colab work identically.)
- **mise declarative manifest + per-process `PATH` activation**: use `~/.compute-fleet/env/mise.toml` defaults as the baseline pins, delegate `bun`/`node`/`python`/`go`/`jq`/`rg` installation to `mise` when missing, and activate every resolved tool by prepending its `bin/` directory to the job's `PATH` (plus setting `JAVA_HOME`, `COMPUTE_JDK_<major>`, and `RUSTUP_TOOLCHAIN`) for that job only.

## The unified model

```
  ONE typed allowed-tool catalog (tools/compute-pool/provision.mjs: ALLOWED_TOOLS)
  ├── default pins aligned with ~/.compute-fleet/env/mise.toml
  ├── allowed versions/majors (java: 8,11,17,21,25; rust/cargo/rustc: rustup semver; bun/node/python/go/jq/rg: mise)
  └── per-tool: in-place discovery, shared-store installer, env activation, cold provision time estimate

  Placement (place.mjs + needs.mjs)
  ├── Hard gate (refuse): non-installable constraints (OS, systemd=user, GPU, RAM, disk, quiet, cross) + disallowed tools
  └── Soft gate (accept + cost): missing allowed tools -> annotate candidate with `provision` list and `provisionS`
      (machines that already have the tool rank ahead of machines that must provision when otherwise tied)

  Target execution (provision -> preflight -> command)
  ├── 1. Discover in place (PATH, mise, ~/.mmt/jdks, /usr/lib/jvm, rustup, ~/.cache/compute/jdk) -> use as-is
  ├── 2. If missing and allowed: flock + atomic install into the machine's single shared store
  │      - Java majors: Adoptium Temurin tarball -> ~/.cache/compute/jdk/<major>
  │      - Rust toolchains: rustup toolchain install <ver> --profile minimal (shared RUSTUP_HOME)
  │      - bun, node, python, go, jq, rg: mise install <tool>@<ver> (shared mise installs dir)
  ├── 3. Activate in job env: export JAVA_HOME, COMPUTE_JDK_<major>, RUSTUP_TOOLCHAIN, PATH
  └── 4. Preflight (needs.mjs): verifies the real resolved binaries before the job's command runs

  Machine facts (facts.mjs + compute-worker.mjs)
  ├── Windows PC: PROBE_PS1 via -EncodedCommand, scanning PATH + mise shims/installs + ~/.mmt/jdks + shared store + ProgramFiles
  ├── build-box / SSH remotes: PROBE_SH scanning PATH + mise + ~/.mmt/jdks + /usr/lib/jvm + shared store + rustup toolchains
  └── Fleet nodes (cloud-box, etc.): worker runs the same probe on connect and sends `facts` in `hello`; hub exposes `node.facts`
```

## What collapses and what gets deleted

### Collapses now (S3b)
- **Allowed tools + version policy + install/activation specs** collapse into one typed table (`ALLOWED_TOOLS` in `tools/compute-pool/provision.mjs`), referenced by placement (`needs.mjs`, `place.mjs`, `history.mjs`), execution (`job.mjs`), and probes (`facts.mjs`).
- **In-place JDK lookup** (`JDK_SCAN_SH` in `needs.mjs`) adds `~/.cache/compute/jdk/*` so discovery, provisioning, preflight, and facts probes all share one directory set.
- **Fleet worker facts** reuse the exact same `PROBE_SH` / `PROBE_PS1` / `parseProbe` schema as `compute caps` instead of a second ad-hoc worker format.
- **Placement's tool refusal** stops rejecting machines for installable tools (`needsMissing` + `missingTool` respect `canProvision`), leaving only non-installable host constraints and disallowed tools as refusals.

### Deleted now (S3b)
- Broken `PROBE_PS1` stdin invocation (`-Command -` with LF line endings), broken `'...'.Split(',')` array typo, and stderr-swallowing `java -version` capture on Windows.
- Placement refusal of Boat/GCP/Colab/fleet machines solely because they lack an allowed JDK major or runtime version.
- The "no probed facts" blind spot for fleet workers.

### Follow-up deletions (once callers migrate)
- Per-repo JDK downloaders and scanners (`example-java`'s JDK fetch path, `build-tools`'s 95 JDK lookups) -> declare `needs.java` in `compute.json` and read `JAVA_HOME` / `COMPUTE_JDK_<major>`.
- Mandatory full-union image re-bakes in `toolchains.ts` -> bakes become optional warm pre-seeding of the same shared store rather than a hard gate.
- `capabilities.mjs` `TOOLCHAINS` duplicate tool list -> fold into `facts.mjs` / `provision.mjs` once speed benchmarks stop carrying their own tool map.
- `facts-seed.json` tool entries as hard placement gates -> retained only for immutable VM properties (`os`, `systemdUser`, `diskPersists`) and warm-vs-cold provision cost estimates.
