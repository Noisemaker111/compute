# Tool provisioning

Use [declared needs](needs.md) when a build requires particular tools. Provisioning happens on the target, so a worker can pick up a missing supported tool before it runs the job.

## What Compute can install

The catalog in `tools/compute-pool/provision.mjs` covers Java, Rust and Cargo, Bun, Node.js, Python, Go, jq and ripgrep. Supported JDK majors are 8, 11, 17, 21 and 25. The catalog defines fallback versions and checks for existing installations before downloading tools.

Provisioning needs network access to the relevant distribution service and permission to write to the target’s tool store. A missing GPU, incompatible operating system or unavailable systemd user session cannot be fixed by downloading a tool.

## Choose a workflow

| Goal | Action |
|---|---|
| Declare a project requirement | Add `needs` to a task or use `--need tool=bun@1.4.5`. |
| Check the selected machine | Preview the job with `--dry-run` and inspect `compute why last` after execution. |
| Inspect toolchains | Run `compute toolchains status` and `compute toolchains scan`. |
| Prepare a Linux server | Review `compute toolchains bake vps` before adding `--apply`. |
| Require a verified manifest | Provide the [manifest and verifier](architecture.md#4-immutable-toolchain-verification-gate-env-gate) and use `--need env-verified`. |

## Troubleshooting

If a job returns `78`, look for the `compute preflight: missing` line. Check the requested version, the target’s PATH and the result of any setup script. Refresh stale machine probes with `compute caps`. Use a project setup script for dependencies outside the supported catalog.

Baking a cloud image or snapshot can consume provider credit. Review [costs and safeguards](cloud.md) before applying a plan.
