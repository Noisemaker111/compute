// The build door decides from /proc and acts on cgroupfs; these tests give it an in-memory kernel shaped like build-box's.
import { describe, expect, test } from "bun:test";
import path from "node:path";
import { classify, Door, type Io, listenMessage, mirrorName, parseProcEvent, POOL_REL, PROC_EVENT_EXEC, PROC_EVENT_EXIT, skipCgroup } from "./door.ts";

describe("classify: a build by name, or by argv where the name is not enough", () => {
  test.each([
    ["rustc", [], "tree"], ["cc1plus", [], "tree"], ["ld.lld", [], "tree"], ["clang-18", [], "tree"], ["javac", [], "tree"],
    ["cargo-clippy", [], "tree"], ["make", [], "tree"],
    ["cargo", ["cargo", "build", "--release"], "tree"], ["cargo", ["cargo", "+nightly", "test"], "tree"],
    ["cargo", ["cargo", "-C", "run", "build"], "tree"], // -C takes a value: "run" is a directory here
    ["cargo", ["cargo", "run", "--release"], "none"], ["cargo", ["cargo", "--locked", "bench"], "none"],
    ["java", ["java", "-cp", "gradle-wrapper.jar", "org.gradle.wrapper.GradleWrapperMain", "build"], "tree"],
    ["java", ["java", "-Xmx8G", "-jar", "server.jar", "nogui"], "none"],
    ["go", ["go", "build", "./..."], "tree"], ["go", ["go", "run", "."], "none"],
    ["bash", [], "none"], ["ShooterGameServ", [], "none"], ["t3", [], "none"], ["sshd", [], "none"],
  ] as const)("%s %j -> %s", (comm, argv, want) => {
    expect(classify(comm, [...argv])).toBe(want);
  });
});

test("never takes from a pool, PID 1 or itself; takes from sessions, agents and services", () => {
  expect(skipCgroup("/compute.slice/compute-pool.slice/compute-builds.service/t3-x-1a2b")).toBe(true);
  expect(skipCgroup("/user.slice/user-993.slice/user@993.service/compute.slice/compute-pool.slice/compute-sup-1.scope")).toBe(true);
  expect(skipCgroup("/init.scope")).toBe(true);
  expect(skipCgroup("/system.slice/compute-door.service")).toBe(true);
  expect(skipCgroup("/user.slice/user-993.slice/session-6.scope")).toBe(false);
  expect(skipCgroup("/user.slice/user-993.slice/user@993.service/app.slice/app-t3code.slice/app-t3code-agents.slice/t3code-opencode-7d1513c2.scope")).toBe(false);
  expect(skipCgroup("/system.slice/rune-watch.service")).toBe(false);
});

test("pool names say whose builds they are and never collide", () => {
  const users = { "993": "t3" };
  const a = mirrorName("/user.slice/user-993.slice/user@993.service/app.slice/vps-load-proof.service", users);
  expect(a).toMatch(/^t3-vps-load-proof\.service-[0-9a-f]{4}$/);
  expect(mirrorName("/system.slice/system-ark\\x2dmap.slice/x.service")).toMatch(/^system-x\.service-/);
  expect(mirrorName("/user.slice/user-5.slice/session-1.scope")).toMatch(/^uid5-session-1\.scope-/);
  expect(mirrorName("/user.slice/user-993.slice/a/s.scope", users)).not.toBe(mirrorName("/user.slice/user-993.slice/b/s.scope", users));
});

test("proc connector messages: the subscribe request and exec/exit events at the kernel's offsets", () => {
  const listen = listenMessage(42);
  expect(listen.length).toBe(40);
  const dv = new DataView(listen.buffer);
  expect([dv.getUint32(0, true), dv.getUint32(12, true), dv.getUint32(16, true), dv.getUint16(32, true), dv.getUint32(36, true)]).toEqual([40, 42, 1, 4, 1]);
  const ev = new Uint8Array(76);
  const e = new DataView(ev.buffer);
  e.setUint32(36, PROC_EVENT_EXEC, true); e.setUint32(52, 1234, true); e.setUint32(56, 1230, true);
  expect(parseProcEvent(ev, 76)).toEqual({ what: PROC_EVENT_EXEC, pid: 1234, tgid: 1230 });
  e.setUint32(36, PROC_EVENT_EXIT, true);
  expect(parseProcEvent(ev, 76)?.what).toBe(PROC_EVENT_EXIT);
  expect(parseProcEvent(ev, 40)).toBeNull();
});

/** build-box in miniature: files by absolute path, cgroup dirs, and a record of every kernel write. */
function kernel() {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  const writes: [string, string][] = [];
  const logs: string[] = [];
  const CG = "/cg", PROC = "/p";
  const proc = (pid: number, comm: string, cg: string, argv: string[] = [comm], children: number[] = []) => {
    files.set(`${PROC}/${pid}/comm`, comm + "\n");
    files.set(`${PROC}/${pid}/cmdline`, argv.join("\0") + "\0");
    files.set(`${PROC}/${pid}/cgroup`, `0::${cg}\n`);
    files.set(`${PROC}/${pid}/task/${pid}/children`, children.join(" "));
    dirs.add(`${PROC}/${pid}`);
  };
  const cgroup = (rel: string, procs: number[], populated = procs.length > 0) => {
    dirs.add(path.posix.join(CG, rel));
    files.set(path.posix.join(CG, rel, "cgroup.procs"), procs.join("\n"));
    files.set(path.posix.join(CG, rel, "cgroup.events"), `populated ${populated ? 1 : 0}\nfrozen 0\n`);
  };
  const io: Io = {
    read: (f) => files.get(f) ?? "",
    write: (f, t) => {
      writes.push([f, t]);
      if (f.endsWith("cgroup.procs")) {
        const pid = Number(t);
        if (!dirs.has(`${PROC}/${pid}`)) return false;
        files.set(`${PROC}/${pid}/cgroup`, `0::/${path.posix.relative(CG, path.posix.dirname(f))}\n`);
      } else files.set(f, t);
      return true;
    },
    exists: (f) => files.has(f) || dirs.has(f),
    mkdir: (d) => { dirs.add(d); files.set(path.posix.join(d, "cgroup.procs"), ""); files.set(path.posix.join(d, "cgroup.events"), "populated 1\n"); },
    rmdir: (d) => dirs.delete(d),
    list: (d) => {
      const out = new Set<string>();
      for (const k of [...files.keys(), ...dirs]) if (k.startsWith(d + "/")) out.add(k.slice(d.length + 1).split("/")[0]);
      return [...out];
    },
    log: (l) => logs.push(l),
    ensureHolder: () => dirs.add(path.posix.join(CG, POOL_REL)),
  };
  files.set("/etc/passwd", "t3:x:993:993::/srv/t3:/bin/bash\n");
  return { files, dirs, writes, logs, io, proc, cgroup, CG, PROC };
}

test("a build in an ssh session moves with the children it already forked; the session's shell stays", () => {
  const k = kernel();
  const session = "/user.slice/user-993.slice/session-6.scope";
  k.cgroup(session, [100, 101, 102]);
  k.proc(100, "bash", session, ["bash"], [101]);
  k.proc(101, "cargo", session, ["cargo", "build", "--release"], [102]);
  k.proc(102, "rustc", session, ["rustc", "-vV"]);
  const door = new Door(k.io, k.CG, k.PROC, "/run/door.json");
  const name = mirrorName(session, { "993": "t3" });
  expect(door.onExec(101)).toBe(`moved cargo 101 (+1) to ${name}`);
  expect(k.writes[0]).toEqual([path.posix.join(k.CG, POOL_REL, "cgroup.subtree_control"), "+cpu +io +memory +pids"]);
  const procs = k.writes.filter(([f]) => f.endsWith("cgroup.procs")).map(([f, t]) => [path.posix.relative(k.CG, path.posix.dirname(f)), t]);
  expect(procs).toEqual([[`${POOL_REL}/${name}`, "101"], [`${POOL_REL}/${name}`, "102"]]);
  expect(door.cgroupOf(100)).toBe(session);
  expect(door.cgroupOf(102)).toBe(`/${POOL_REL}/${name}`);
  // A later exec inside the pool is already placed: no second move.
  expect(door.onExec(102)).toBeNull();
  expect(JSON.parse(k.files.get("/run/door.json")!)[name].origin).toBe(session);
  expect(k.logs).toEqual([`pool ${name}: builds from ${session}`]);
});

test("cargo run: the program stays where it was started, its compilers still move", () => {
  const k = kernel();
  const agent = "/user.slice/user-993.slice/user@993.service/app.slice/app-t3code.slice/app-t3code-agents.slice/t3code-opencode-1.scope";
  k.cgroup(agent, [10, 11, 12]);
  k.proc(10, "opencode", agent, ["opencode"], [11]);
  k.proc(11, "cargo", agent, ["cargo", "run", "--release", "--bin", "bench"], [12]);
  k.proc(12, "rustc", agent, ["rustc", "--crate-name", "x"]);
  const door = new Door(k.io, k.CG, k.PROC, "/run/door.json");
  expect(door.onExec(11)).toBeNull();
  expect(door.onExec(12)).toMatch(/^moved rustc 12 to t3-t3code-opencode-1\.scope-/);
  expect(door.cgroupOf(11)).toBe(agent);
});

test("a build that is its unit's only process stays (moving it would end the unit), and pools are never re-pooled", () => {
  const k = kernel();
  const unit = "/user.slice/user-993.slice/user@993.service/app.slice/run-u1.service";
  k.cgroup(unit, [7]);
  k.proc(7, "cargo", unit, ["cargo", "build"]);
  const job = "/user.slice/user-993.slice/user@993.service/compute.slice/compute-pool.slice/compute-sup-1.scope";
  k.cgroup(job, [8, 9]);
  k.proc(8, "bash", job, ["bash"], [9]);
  k.proc(9, "cargo", job, ["cargo", "build"]);
  const door = new Door(k.io, k.CG, k.PROC, "/run/door.json");
  expect(door.onExec(7)).toBe(`skip cargo 7: it is all of ${unit}`);
  expect(door.onExec(9)).toBeNull();
  expect(k.writes).toEqual([]);
});

test("lifetime follows the origin: its builds are killed when it ends, and an empty pool is removed", () => {
  const k = kernel();
  const origin = "/user.slice/user-993.slice/user@993.service/app.slice/vps-load-proof.service";
  k.cgroup(origin, [1, 2]);
  k.proc(1, "bash", origin, ["bash", "-c", "..."], [2]);
  k.proc(2, "cargo", origin, ["cargo", "build"]);
  const door = new Door(k.io, k.CG, k.PROC, "/run/door.json");
  door.onExec(2);
  const name = [...door.mirrors.keys()][0];
  const mirror = path.posix.join(k.CG, POOL_REL, name);
  door.onExit(); // origin still has its shell: nothing happens
  expect(k.writes.some(([f]) => f.endsWith("cgroup.kill"))).toBe(false);
  k.cgroup(origin, [], false); // `systemctl --user stop vps-load-proof` emptied it
  door.onExit();
  door.onExit(); // the kill's own exits arrive before the pool is empty: still one kill, one log line
  expect(k.writes.filter(([f]) => f.endsWith("cgroup.kill"))).toEqual([[path.posix.join(mirror, "cgroup.kill"), "1"]]);
  expect(k.logs.filter((l) => l.includes("killed its builds")).length).toBe(1);
  expect(k.logs.at(-1)).toBe(`pool ${name}: ${origin} ended, killed its builds`);
  k.files.set(path.posix.join(mirror, "cgroup.events"), "populated 0\n");
  door.onExit();
  expect(k.dirs.has(mirror)).toBe(false);
  expect(door.mirrors.size).toBe(0);
  expect(k.logs.at(-1)).toMatch(new RegExp(`^pool ${name.replace(/\./g, "\\.")}: done, 1 processes moved`));
});

test("a restarted door picks its pools back up from the state file, and a sweep finds builds already running", () => {
  const k = kernel();
  const origin = "/user.slice/user-993.slice/session-9.scope";
  k.cgroup(origin, [5, 6]);
  k.proc(5, "sshd", origin, ["sshd: t3@notty"], [6]);
  k.proc(6, "cc1plus", origin);
  const first = new Door(k.io, k.CG, k.PROC, "/run/door.json");
  expect(first.sweep()).toEqual([`moved cc1plus 6 to ${mirrorName(origin, { "993": "t3" })}`]);
  const again = new Door(k.io, k.CG, k.PROC, "/run/door.json");
  expect([...again.mirrors.values()].map((m) => m.origin)).toEqual([origin]);
});

test("--sweep (dry run) reports and writes nothing", () => {
  const k = kernel();
  const origin = "/user.slice/user-993.slice/session-9.scope";
  k.cgroup(origin, [5, 6]);
  k.proc(5, "bash", origin, ["bash"], [6]);
  k.proc(6, "cargo", origin, ["cargo", "check"]);
  const door = new Door(k.io, k.CG, k.PROC, "/run/door.json", true);
  expect(door.sweep()).toEqual([`would move cargo 6 (+0) from ${origin} to ${mirrorName(origin, { "993": "t3" })}`]);
  expect(k.writes).toEqual([]);
});
