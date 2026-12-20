# System-wide Compute protection

Revised December 17, 2026. Implementation and live verification are pending.

Keep the computer responsive and recoverable while finishing as much work as possible. Measure everything on the host. Manage the work we launch. Personal applications, Windows, drivers and essential recovery services have priority and are never automatic termination targets. If they alone exceed a target, yield all eligible automation and report the remaining pressure.

## Release blockers from the adversarial review

These checks govern rollout of the sections below. Keep the current quiet settings and existing safeguards while measuring the replacements. Do not leave invasive monitoring running as a fallback. If safe measurements are unavailable, withhold heavy local work.

1. [ ] **Protect the boot volume end to end.** Test two simultaneous jobs, undeclared growth and expanded artifacts arriving together. Reserve space before transfer, extraction and final placement, including temporary copies and conflict backups. Abort safely on a changed destination or exhausted reservation. Windows Job Objects and sampled I/O totals cannot impose a storage quota. Require an enforceable bounded destination for unknown writers or defer them. Confirm recovery and backup coverage independently of drive health.
2. [ ] **Refuse unprotected launches.** The shell hook can pass commands through on errors or environment overrides. The Windows runner can explicitly fall back to unsupervised execution. Force these failures in an isolated fixture. A heavy payload must never start locally. Verify supervisor membership independently of environment flags. Allow harmless recovery tools even if Compute is down.
3. [ ] **Fail safely on missing measurements.** Track the age of the underlying sample separately from the time its file was written. Freeze the probe while the daemon remains alive, then stop the daemon. In both cases redirect or queue new heavy work. Test memory commit exhaustion with healthy physical free RAM using recorded inputs.
4. [ ] **Minimize background access before claiming game compatibility.** The Windows RAM probe requests process memory-read permission for working-set statistics. Remove unnecessary rights and exclude per-process inspection from protected mode. Audit watcher callbacks, sandbox telemetry and network payloads against a surrogate. On GPU lease changes validate the replacement process, creation time and job ownership before dropping the previous watch. Test PID reuse and an invalid replacement.
5. [ ] **Separate first dispatch from retries.** Current retry decisions can rerun a yielded command. Immediately place new units on pressure events. Once execution may have begun, require proof of safe replay or a checkpoint before retrying, including after worker loss. Simulate a lost acknowledgement after a durable write and prove exactly one effect. An uncertain outcome must survive supervisor restart.
6. [ ] **Prove coverage across upgrades.** Inventory installed launchers, source revisions, settings, privileges and reproducible installation steps. Exercise each provider, including sandbox escape from the parent job via a broker. Compare independent process observations against registered ownership on a disposable test system. Record gaps, active policy, sample age and actual response times with each result. Keep command content and personal process names out of shared reports.

Reference points for implementation include Microsoft's [Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects), [CPU rate control](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_cpu_rate_control_information) and [GPU timeout recovery](https://learn.microsoft.com/en-us/windows-hardware/drivers/display/timeout-detection-and-recovery). None establishes compatibility with a particular multiplayer title.

## What failed

An agent disabled routing for a release build. Another launched a compiler several layers below a project command. Neither appeared in placement records. The PC meter now recognizes Antigravity descendants, but attribution alone cannot enforce placement. Windows supervision currently limits individual jobs. The router and running jobs also use game presence as a stop signal. Fleet disk checks depend on declared demand, and cleanup cannot prevent a new write from exhausting a volume.

## 1. Protect storage first

- Inventory every volume touched by checkout, temporary files, caches, logs, downloads, builds, remote sync and artifact return. Map volumes to physical devices. Track free space per volume and latency, queue depth, write rate and available health or temperature signals per device.
- Preserve a recovery reserve on each volume, with extra headroom on the boot volume for Windows updates, paging and recovery. Calibrate floors from capacity, actual system needs and worst observed bursts. Never assume that reported free space measures SSD cache availability.
- Before starting, atomically reserve peak additional space across concurrent jobs, including staging and expanded archives. Reconcile reservations with actual writes and recover them after crashes. Route unknown or unbounded writers away from the PC unless isolated behind an enforceable storage quota. Bound log and cache growth. Apply the same checks before copying results back.
- Defer writes on high latency even with space left. Immediately block new managed writes at the emergency boundary and stop the responsible disposable writer safely. Monitoring alone cannot contain a sudden burst. Use bounded scratch storage and restrict alternate write paths. Preserve user data and unfinished work. Never depend on automatic deletion for safety.

## 2. Establish ownership before execution

- Reuse the existing meter and launch supervisors where possible. Establish local protection before T3 starts workers. Keep recovery controls and an emergency stop available if T3, the network or the hub fails. Test supervisor crash, restart and rollback without killing the desktop or stateful services. Bring the desktop, backend, providers, threads, delegates, terminals, tool servers, background workers, scheduled jobs and project services into an inventory with owner, purpose, restart policy and allowed actions.
- Keep the interactive desktop responsive. Separate backend and worker lifetimes so a build can yield without freezing the interface or losing a session. Place eligible backend services remotely after checking persistence, authentication, device dependencies and reconnect behavior.
- Register each managed root before its first instruction. Use Windows Job Objects and delegated Linux cgroups where supported. Track descendants through shells, detached launches, sandboxes, service managers and reconnects. Require independent launch integration for brokers that create processes outside the parent tree. Reconcile existing processes on startup. Report uncovered paths and block new heavy work there until controlled.
- Retain command hooks for early routing and unsafe operation checks. An environment variable, direct executable path or provider without hooks must never disable host protection. Restrict untrusted jobs to necessary files, devices and credentials. Protect system and recovery locations from destructive writes.
- Audit unexpected compilers, linkers, test runners, servers and large writers against registered ownership. Record the initiating provider, thread, project, resource cost and missing control where known. Never kill an unknown process based on its executable name.

## 3. Place work before it starts

Choose a host for the whole thread or workspace before setup when possible. Keep its dependencies and caches there. Recheck at each expensive operation, including nested builds. For opaque scripts, run the entire script in a managed workspace or require a controlled launcher. A process monitor cannot move an arbitrary running command to another OS.

Prefer compatible remote capacity, accounting for queue time, transfer, cache warmth, devices, cost limits and return space. Reserve resources on the destination. If no safe destination exists, queue with a reason and wake on a capacity change. Never silently fall back to an unsafe local run. Keep Windows-only and device-bound steps local only when safe. Preserve edits, exit status and artifacts. Retry only replay-safe work.

## 4. Respond to whole-system pressure

Use 70% total host CPU as the initial operating target to validate. Keep existing protections until replacements are proven. No fixed agent allocation or equal division between threads. A single useful task may consume available headroom. Read CPU demand and scheduling delay, memory commit and paging, storage, GPU load, VRAM, thermals and interactive latency independently. The tightest relevant constraint wins. Replace game-specific admission, GPU and mid-run rules together after proving equivalent protection.

1. With headroom, admit useful work and favor fast completion.
2. As pressure rises, redirect new work first. Reduce concurrency or throttle the largest contributing background work selectively. Protect short interactive operations.
3. If pressure persists, checkpoint and relocate eligible work. Stop the lowest-cost restartable offender when necessary. Avoid stretching a short job indefinitely. Suppress automatic restart loops. Protect stateful services, saves, deployments and repository transactions.
4. On imminent disk, memory or thermal danger, act immediately. On stale measurements or a supervisor failure, refuse new heavy local work. Resume gradually after sustained recovery using separate entry and recovery thresholds.

## 5. Games, renderers and applications

- [ ] Give every application a coverage status. Distinguish system-wide pressure protection, managed launch, verified containment and remote execution. Default unknown software to system-level protection. Let the owner opt compatible personal applications into managed launch. Keep saves, input, display and local device access intact. Never promise a universal launch interceptor.
- [ ] For protected multiplayer titles, preserve the official launch chain. Default to aggregate OS and hardware counters only. Audit the existing probe, broker, overlays, process monitoring, network reporting and background agents before claiming compatibility. Avoid per-title inspection, process handles, job attachment, injection, hooks, drivers, packet capture, traffic redirection and automated game control. Enforce these boundaries across helpers. Keep game identity and traffic out of telemetry. If compatibility is unknown, disable optional integrations and report the gap. Never bypass anti-cheat or risk a live account to test a hypothesis.
- [ ] Review each title against current publisher and anti-cheat guidance, record evidence and version, and recheck after updates. Account for background software restrictions even without attachment. A running game can benefit from other workloads yielding without Compute controlling the game.
- [ ] Treat our own renderer, experimental shaders and game builds as managed development workloads before first launch. Start with validation and small bounded scenes off the primary GPU where compatible. Require explicit limits on allocations, queued frames, work per dispatch, retries, logs and crash dumps. Check progress from an independent watchdog and stop new submissions on stalls, device loss or unsafe pressure. Prevent relaunch loops. Preserve stock driver recovery and hardware safeguards.
- [ ] Process limits cannot guarantee GPU isolation, cancel already submitted GPU work or prevent driver faults or hardware damage. Use a separate compatible machine for risky first runs. Defer when unavailable. Validate recovery with simulated faults and disposable test workloads, never deliberate hardware hangs.

## 6. Immediately redirect work when pressure rises

- [ ] On the first credible threshold crossing, close admission for affected local work and immediately request placement on another eligible resource. Do not wait for sustained overload. Recheck live capacity, reservations, data locality, security, transfer cost and startup time. If no safe destination exists, queue and explain why. Measure detection, dispatch, remote start and completion separately.
- [ ] Define what can move for each workload. Dispatch independent units remotely, resume checkpointed work, or restart replay-safe jobs from a verified snapshot. Fence the old attempt before publishing results. Keep stateful transactions and interactive sessions in place and shed surrounding load. Never assume an arbitrary live process or graphics context can migrate.
- [ ] Switch between CPUs, GPUs and hosts only with a compatible implementation and validated output. Bound network bandwidth, latency impact and sync writes. Do not transfer private data, game traffic or credentials to a worker by default. Use spare capacity without reserving paid machines. Prevent oscillation, duplicated side effects and overload cascades.

## 7. Prove it before retiring old protections

- Replay recorded incidents and simulate concurrent reservations, stale counters, full devices, a failed remote worker, reboot recovery and restart loops. Use tiny quota-limited disposable volumes for real write tests. Never fill the system disk, induce overheating or deliberately saturate the desktop.
- Exercise every installed provider and launch path, including direct, nested, detached and hook-disabled commands. Verify remote work starts on the selected host before any local compilation, and that an uncovered launch is contained or refused. Trace one real job through artifact return and cancellation.
- Compare identical demand from different applications and an idle open game. Decisions must follow measured pressure. Test a single burst, overlapping jobs and sustained contention. Verify fast recovery, no repeated stopping and no loss of user work.
- Run in observation mode alongside existing safeguards, then enable enforcement incrementally with rollback. Publish coverage gaps, pressure duration, interactive delay, disk minima, bytes written, job completion times, reroutes and reasons for stops. Include work absent from the router ledger.
- Require live evidence on each supported host and provider before claiming coverage. A passing test suite or a high remote job count alone cannot establish protection.
- [ ] Verify a normal application launch, managed renderer recovery, protected-title restrictions and background traffic using a controlled surrogate first. Verify a deadline-sensitive offload under contention, network loss during handoff and a full destination. Record what remained local and why. Keep every unverified combination explicitly unverified.
