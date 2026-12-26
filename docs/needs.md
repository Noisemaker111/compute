# Declared needs, machine facts and the preflight

Declare a job’s requirements in `compute.json` or pass them with `--need`. Compute compares them with machine facts, accounts for [tools it can provision](fluid-tools.md), and checks the target again after setup. A missing requirement at preflight returns exit code `78` and can trigger a retry elsewhere.

For example, `compute --need java=17,systemd=user -- java -version` requests a JDK and a user service manager. Use `--dry-run` first to see a placement without starting the job.

## The schema

`compute.json`, repo-wide or per task (a task's needs add to the repo's):

```json
{
  "needs": { "tools": { "bun": "1.4.5" } },
  "tasks": {
    "smoke": {
      "needs": { "java": [17, 21], "systemd": "user", "ramGb": 8, "diskGb": 4, "data": ["~/datasets/sample"] },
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
| `data` | files or folders that must exist after setup; an absolute path keeps the job off rented machines | `data=~/datasets/sample` |
| `quiet` | a machine to itself (Boat or Colab) | `quiet` |

An unknown key or token is an error. Task-only keys: `setup` is a script in the repo (never an inline `curl | bash`) that runs on the target before the preflight; `out` is a glob or list of globs brought back like `--out`. The history key of `compute do <task>` is the task name.

A job that declares nothing still gets a preflight: the tools its command line names (`cargo`, `bun`, ...). A command that changes its own `PATH` or installs something first gets none, since nothing before the run can see what it installs; such a job should declare its needs and move the install into `setup`.

## What happens on the target

1. The router checks the declared needs against cached probes and any image defaults. A machine with a required tool already installed can avoid provisioning.
2. The target resolves supported tools and runs the declared setup script. Keep setup repeatable. Do not put credentials into the script or the task file.
3. Preflight checks versions, data paths and other requirements before starting the command. A successful setup alone does not guarantee a usable toolchain.
4. Inspect `compute why last` after the job. Use `compute caps` to refresh probes when a machine changes.

## Example project

The `smoke` task above assumes your project supplies the setup script and TypeScript entry point shown in the JSON. Replace both with paths from your own project. The setup script should prepare the sample dataset on the selected machine. The `data` field checks that it exists and does not upload it. For files supplied by the caller, see [pinned inputs](cli.md#scripts-and-pinned-inputs).

```bash
compute do --list
compute do smoke --dry-run
compute do smoke
compute why last
```

Each run collects matching `results/*.jsonl` files. Use a disposable output location when testing a new task.
