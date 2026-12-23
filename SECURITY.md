# Security Policy

For an overview of Compute's isolation boundaries, pairing protocol, and threat model, see [docs/security.md](docs/security.md).

## Scope

We treat security issues seriously across all components of Compute:

- **Sandbox & isolation escapes:** Windows AppContainer `--wall` (`compute-fleet/worker-agent/worker-exec.cs`), Job Object containment (`tools/compute-supervise-blood/`, `pc-sandbox-supervisor`), and Linux `systemd` / `cgroup v2` isolation.
- **Friend pairing & credential handling:** 6-digit pairing code validation (`compute-fleet/worker/pair.ts`), rate limiting, DPAPI sealing, timed Full PC access and `compute-give.exe` token handling (`apps/compute-give-blood/`).
- **Fleet Hub authentication & authorization:** `ADMIN_TOKEN`, `JOIN_TOKEN`, per-device `cg_` tokens, Cloudflare Access JWT verification, and guest View field allowlisting (`compute-fleet/worker/`).
- **Remote execution & sync:** Command injection, path traversal in workspace sync or `compute.json` `cwd`, or SSH relay framing bugs (`tools/compute-pool/`).

## Reporting a Vulnerability

**Please do not open a public GitHub issue for undisclosed security vulnerabilities.**

Check the repository’s [Security tab](https://github.com/Noisemaker111/compute/security) for a private reporting option. If **Report a vulnerability** is unavailable, request a private channel from the maintainer without disclosing the affected component, reproduction steps or any secrets. Share the report only once you have a private channel.

In the private report, include the following details.

- A clear description of the vulnerability and affected component/file.
- Step-by-step reproduction instructions or a minimal proof of concept.
- Potential impact (e.g., sandbox escape, token disclosure, auth bypass, RCE).
- Any suggested fix or mitigation, if you have one.

## Response & Disclosure

- We aim to acknowledge private reports within **72 hours** and provide an initial assessment shortly after.
- Once a fix is verified and released, we will publish a security advisory crediting the reporter (unless you prefer to remain anonymous).
- Please give maintainers a reasonable window to ship a fix before disclosing details publicly.
