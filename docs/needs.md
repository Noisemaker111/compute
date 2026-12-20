# Declared needs, machine facts and the preflight

A job's real needs used to live inside its scripts: a JDK major, a user systemd session, a data set, a build profile. compute could only see the command line, so it guessed, and long cloud runs died an hour in. example-java lost 15+ hour-long runs this way ("missing Java, no systemd, broken shell string, missing data step, wrong build profile").

Now a repo declares what a job needs once, every machine reports what it has, and the two are matched before anything runs:

1. **Declared needs** (`tools/compute-pool/needs.mjs`): one schema for `--need` tokens and `compute.json`.
2. **Machine facts** (`tools/compute-pool/facts.mjs`): one probe per machine records what it really has.
3. **Placement** only picks machines whose facts cover the needs.
4. **Preflight**: on the chosen machine, after setup and before the long command, the needs are checked again live. A miss exits `78` in about a second with one line per missing need, and compute tries another place.

## The schema

`compute.json`, repo-wide or per task (a task's needs add to the repo's):

```json
{
  "needs": { "tools": { "bun": "1.4.5" } },
  "tasks": {
    "smoke": {
      "needs": { "java": [17, 21], "systemd": "user", "ramGb": 8, "diskGb": 4, "data": ["~/.mmt/packs/atm10-8.7"] },
      "setup": "scripts/setup.sh",
      "out": ["results/*.jsonl"],
      "steps": ["bun tools/job.ts smoke"]
    }
  }
}
```

| Key | Meaning | `--need` token |
|---|---|---|
| `java` | a JDK of each major (any path) | `java=17`, `java=8+17` |
| `systemd` | a user systemd manager (`systemd-run --user --scope`) | `systemd=user` |
| `ramGb`, `diskGb` | RAM and free disk | `ram=16`, `disk=20` |
| `gpu` | `true` or `{ "api": "cuda", "vramGb": 12 }` | `gpu`, `gpu=cuda`, `vram=12` |
| `tools` | programs on PATH, `"1.4.5"` minimum or `""` for any | `tool=bun@1.4.5`, `tool=cargo` |
| `data` | files or folders that must exist after setup | `data=~/.mmt/packs/atm10-8.7` |
| `quiet` | a machine to itself (Boat, Colab or GCP VM) | `quiet` |

An unknown key or token is an error. Task-only keys: `setup` is a script in the repo (never an inline `curl | bash`) that runs on the target before the preflight; `out` is a glob or list of globs brought back like `--out`. The history key of `compute do <task>` is the task name.

A job that declares nothing still gets a preflight: the tools its command line names (`cargo`, `bun`, ...). A command that changes its own `PATH` or installs something first gets none, since nothing before the run can see what it installs; such a job should declare its needs and move the install into `setup`.

## Facts

`compute caps` probes this machine (and the build-box from the PC) and saves its facts under `~/.compute-fleet/facts/`. A job that declares a need probes the build-box once on first contact if nothing has. `compute toolchains bake boat|gcp --apply` probes the temp VM and saves facts under the new image id (`boat-snapshot:<name>`, `gcp-image:<name>`). A failed preflight records what that place lacked, so the next placement skips it. `tools/compute-pool/facts-seed.json` stands in only for VMs that no bake has probed yet, each entry with its `asOf`.

What the fleet has today (Dec 14):

| Machine | Java | User systemd | Facts from |
|---|---|---|---|
| build-box | 8, 17, 21, 25 (`~/.mmt/jdks`, `/usr/lib/jvm`, mise) | yes | probe |
| GCP `compute-dev-v1` | 25 | never probed | seed (Dec 10) |
| Boat snapshot | 25 | no | seed (Dec 9) |
| Colab | none | no | seed (Dec 8) |

The toolchains bake list is the union of declared needs: every `java` major any repo declares becomes a `jdk@<major>` row, and a bake installs them side by side (`openjdk-<major>-jdk-headless`). So after the next `bake gcp --apply`, the image carries Java 8, 17 and 21 too, and its facts say so.

## Migration: how example-java would declare its tasks

example-java (`~/.t3/worktrees/example-java/hyper-v1`) already moved its jobs from the inline `compute -- bash -c '...'` recipe to committed recipes (`example-java/tools/jobs.ts`, run by `example-java/tools/job.sh <recipe>`), and its tools run their own in-process preflight (`example-java/tools/lib/machine.ts` `Needs`: `jdks`, `memGb`, `diskGb`, `bins`, `cargo`, `packs`). What compute cannot see is any of that: the hook sees `example-java/tools/job.sh chunk-ab`. Declaring the same needs in `compute.json` lets placement skip machines that would fail, before a VM boots:

```json
{
  "needs": { "tools": { "bun": "1.4.5" } },
  "tasks": {
    "chunk-ab": {
      "description": "vanilla 1.21.1 vs ATM10 8.7 terrain generation, 3 interleaved rounds",
      "needs": { "java": [21], "ramGb": 16, "diskGb": 12, "quiet": true },
      "setup": "tools/job.sh",
      "out": ["results/chunks-*.jsonl"],
      "steps": ["bun tools/job.ts chunk-ab"]
    },
    "agent-ab": {
      "description": "Java agent on ATM10 8.7, stock vs hyper, Load then Super-Heavy",
      "needs": { "java": [8, 17, 21, 25], "tools": { "cargo": "", "cc": "" }, "ramGb": 16, "diskGb": 12, "quiet": true },
      "setup": "tools/job.sh",
      "out": ["results/bench-*.jsonl", "build/example-java.jar"],
      "steps": ["bun tools/job.ts agent-ab"]
    },
    "smoke": {
      "description": "every tool's smallest real case",
      "needs": { "java": [17, 21], "ramGb": 4, "diskGb": 4 },
      "steps": ["bun tools/job.ts smoke"]
    },
    "unit": { "steps": ["bun test tools/lib"] }
  }
}
```

Where each need comes from in example-java's code:

- `java`: `example-java/tools/lib/manifest.ts` `javaForMc` (1.21.1 runs on 21), `example-java/tools/agent-build.ts` (`jdks: [8, 17, 21, 25]`), `example-java/tools/bench.ts` and `example-java/tools/oracle.ts` (17 builds the probe agent, plus the target's own). example-java's `fetch.ts jdk(major)` can download a pinned Temurin itself, so there are two honest ways to declare a JDK: declare it in `needs.java` (placement goes only where it is already installed: the build-box, or an image baked with it), or leave it out and let `setup` fetch it, then declare the folder as `data` (`~/.mmt/jdks/temurin-21-linux-x64`) so the preflight proves it arrived. Declaring it is cheaper for timed runs: no 0.6 GB download per VM.
- `systemd`: not declared. example-java's server falls back to a plain child process where there is no user systemd (`example-java/tools/lib/server.ts`, "run without systemd there"); a task that still needs the capped scope would add `"systemd": "user"`, and Colab, Boat and the GCP image would then be refused before booting.
- `ramGb`, `diskGb`: `example-java/tools/bench.ts` (`memGb` heap + 2, `diskGb` 2 to 4), `example-java/tools/lib/pack.ts` (a pack's zip times 4), and AGENTS.md's `cpu:16g` for timed runs.
- `quiet`: `example-java/tools/jobs.ts` `Recipe.quiet` (timed A/Bs only run on a machine to themselves).
- `tools`: `example-java/tools/manifest.toml` pins bun 1.4.5; `agent-build.ts` builds Rust (`cargo` and `cc`, since rustc links through the system C compiler).
- `setup`: `example-java/tools/job.sh` already is the setup step (puts the pinned Bun on a bare machine, checksum-checked) and replaces the inline `curl | bash` recipe; example-java's `job.ts` then installs the pinned pack and JDKs.
- Build profile: `cargo build --release -p mchyper` lives inside `agent-build.ts`, so the profile is part of the committed step, not a shell string.

example-java's in-tool `preflight()` stays: it checks things only example-java knows (pins, download hosts). compute's preflight runs before it and only checks what `compute.json` declares.
