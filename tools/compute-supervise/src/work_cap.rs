//! Which processes under a guarded server are "agent work" (capped) rather than the server and its agent CLIs (not capped).
//!
//! The T3 guard holds the server, every agent CLI and everything they run in one Job Object. One CPU cap on that job
//! makes chats slow whenever builds fill it. Work is what agents run through a shell: the first command shell below the
//! root (bash, sh, cmd, PowerShell) and everything under it. The root, the agent CLIs and their tool servers (MCP, git
//! status from the server) are not work. The Windows side puts work in a nested job that carries the cap.

use std::collections::{HashMap, HashSet, VecDeque};

/// Command shells whose process trees are agent work. conhost is not one: every console program gets its own.
pub fn is_work_shell(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "bash.exe" | "sh.exe" | "dash.exe" | "zsh.exe" | "cmd.exe" | "pwsh.exe" | "powershell.exe"
    )
}

/// Pids below `root` (not `root` itself) that are a work shell or have one as an ancestor below `root`.
/// `procs`: pid -> (parent pid, image name), as a process snapshot gives. Walks down from root with a visited set, so a
/// parent-pid cycle (pid reuse) cannot loop, and processes not descended from root are never returned.
pub fn work_pids(procs: &HashMap<u32, (u32, String)>, root: u32) -> HashSet<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (&pid, (ppid, _)) in procs {
        if pid != *ppid {
            children.entry(*ppid).or_default().push(pid);
        }
    }
    let mut out = HashSet::new();
    let mut seen = HashSet::from([root]);
    let mut queue: VecDeque<(u32, bool)> = VecDeque::from([(root, false)]);
    while let Some((pid, under)) = queue.pop_front() {
        for &c in children.get(&pid).map(Vec::as_slice).unwrap_or(&[]) {
            if !seen.insert(c) {
                continue;
            }
            let work = under || procs.get(&c).is_some_and(|(_, n)| is_work_shell(n));
            if work {
                out.insert(c);
            }
            queue.push_back((c, work));
        }
    }
    out
}

/// Work pids grouped by owner: the parent of the topmost shell (the agent CLI that started it, or `root` for shells the
/// server starts). Each agent session already sits in its own job, so one work job per owner nests under it, where a
/// single shared work job could not.
pub fn work_groups(procs: &HashMap<u32, (u32, String)>, root: u32) -> HashMap<u32, u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (&pid, (ppid, _)) in procs {
        if pid != *ppid {
            children.entry(*ppid).or_default().push(pid);
        }
    }
    let mut out = HashMap::new();
    let mut seen = HashSet::from([root]);
    // (pid, owner of the work tree it is in, if any)
    let mut queue: VecDeque<(u32, Option<u32>)> = VecDeque::from([(root, None)]);
    while let Some((pid, owner)) = queue.pop_front() {
        for &c in children.get(&pid).map(Vec::as_slice).unwrap_or(&[]) {
            if !seen.insert(c) {
                continue;
            }
            let owner = owner.or_else(|| procs.get(&c).filter(|(_, n)| is_work_shell(n)).map(|_| pid));
            if let Some(o) = owner {
                out.insert(c, o);
            }
            queue.push_back((c, owner));
        }
    }
    out
}

/// Hard caps (% of the whole machine) for each work group so their total stays near `budget`: each active group may use
/// what the others leave, and never less than an equal share. `usage`: group -> its CPU over the last window, in % of the
/// machine. Groups using under 1% count as idle and get only the leftover (at least `floor`).
pub fn split_budget(budget: f64, usage: &[(u32, f64)], floor: f64) -> Vec<(u32, f64)> {
    let active = usage.iter().filter(|(_, u)| *u >= 1.0).count().max(1) as f64;
    let total: f64 = usage.iter().map(|(_, u)| u).sum();
    usage
        .iter()
        .map(|&(g, u)| {
            let others = total - u;
            let share = if u >= 1.0 { budget / active } else { 0.0 };
            (g, (budget - others).max(share).max(floor).min(budget.max(floor)))
        })
        .collect()
}

/// The work cap a limits file asks for: `workCpuPct` (0 or >= 100 = no cap), None when the key is absent or not a number.
pub fn work_cap_from_limits(text: &str) -> Option<i32> {
    let v: serde_json::Value = serde_json::from_str(text).ok()?;
    v.get("workCpuPct").and_then(|x| x.as_i64()).map(|x| x.clamp(0, 100) as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(rows: &[(u32, u32, &str)]) -> HashMap<u32, (u32, String)> {
        rows.iter().map(|&(p, pp, n)| (p, (pp, n.to_string()))).collect()
    }

    #[test]
    fn shells_and_their_trees_are_work_the_server_and_agent_clis_are_not() {
        let p = snap(&[
            (10, 1, "electron.exe"),     // guarded root (T3 server)
            (20, 10, "claude.exe"),      // agent CLI
            (21, 20, "claude.exe"),
            (22, 21, "bun.exe"),         // MCP server the CLI runs
            (23, 21, "conhost.exe"),
            (30, 21, "bash.exe"),        // the agent's shell
            (31, 30, "bash.exe"),
            (32, 31, "cargo.exe"),
            (33, 32, "rustc.exe"),
            (40, 10, "git.exe"),         // server's own git status
            (50, 10, "cmd.exe"),         // a shell the server started directly
            (51, 50, "node.exe"),
            (60, 1, "bash.exe"),         // outside the root: never returned
            (61, 60, "cargo.exe"),
        ]);
        let mut w: Vec<u32> = work_pids(&p, 10).into_iter().collect();
        w.sort();
        assert_eq!(w, vec![30, 31, 32, 33, 50, 51]);
    }

    #[test]
    fn parent_cycles_from_pid_reuse_terminate_and_stay_inside_root() {
        let p = snap(&[(10, 1, "electron.exe"), (30, 10, "bash.exe"), (31, 32, "x.exe"), (32, 31, "y.exe")]);
        assert_eq!(work_pids(&p, 10), HashSet::from([30]));
        let self_parent = snap(&[(10, 10, "electron.exe"), (11, 10, "sh.exe")]);
        assert_eq!(work_pids(&self_parent, 10), HashSet::from([11]));
    }

    #[test]
    fn work_is_grouped_by_the_process_that_started_the_topmost_shell() {
        let p = snap(&[
            (10, 1, "electron.exe"),
            (20, 10, "claude.exe"),
            (30, 20, "bash.exe"),
            (31, 30, "cargo.exe"),
            (21, 10, "claude.exe"),
            (40, 21, "bash.exe"),
            (41, 40, "bash.exe"),
            (42, 41, "node.exe"),
            (50, 10, "cmd.exe"),
            (22, 21, "bun.exe"),
        ]);
        let g = work_groups(&p, 10);
        assert_eq!(g.len(), 6);
        assert_eq!((g[&30], g[&31]), (20, 20));
        assert_eq!((g[&40], g[&41], g[&42]), (21, 21, 21));
        assert_eq!(g[&50], 10);
        assert!(!g.contains_key(&22) && !g.contains_key(&20));
        let flat: HashSet<u32> = g.keys().copied().collect();
        assert_eq!(flat, work_pids(&p, 10));
    }

    #[test]
    fn budget_split_keeps_the_total_near_the_budget() {
        let caps = |u: &[(u32, f64)]| split_budget(40.0, u, 2.0).into_iter().map(|(_, c)| c).collect::<Vec<_>>();
        assert_eq!(caps(&[(1, 30.0)]), vec![40.0]); // alone: the whole budget
        assert_eq!(caps(&[(1, 20.0), (2, 20.0)]), vec![20.0, 20.0]); // both saturated: equal shares
        assert_eq!(caps(&[(1, 35.0), (2, 0.0)]), vec![40.0, 5.0]); // idle one gets the leftover only
        assert_eq!(caps(&[(1, 40.0), (2, 0.0)]), vec![40.0, 2.0]); // ... never under the floor
        assert_eq!(caps(&[(1, 39.0), (2, 1.0)]), vec![39.0, 20.0]); // a newcomer is owed an equal share
        // Saturated groups converge: feed caps back as usage and the total settles at the budget.
        let mut u = vec![(1, 40.0), (2, 40.0), (3, 40.0)];
        for _ in 0..5 {
            u = split_budget(40.0, &u, 2.0);
        }
        let total: f64 = u.iter().map(|(_, c)| c).sum();
        assert!((total - 40.0).abs() < 1.0, "{u:?}");
    }

    #[test]
    fn limits_file_work_cap() {
        assert_eq!(work_cap_from_limits(r#"{"cpuPct":100,"workCpuPct":40}"#), Some(40));
        assert_eq!(work_cap_from_limits(r#"{"cpuPct":40}"#), None);
        assert_eq!(work_cap_from_limits(r#"{"workCpuPct":250}"#), Some(100));
        assert_eq!(work_cap_from_limits("not json"), None);
    }
}
