// pc-probe: Win32 snapshot of running games, visible windows, heavy processes, agent ancestry, and how smooth the desktop is.
// Uses CreateToolhelp32Snapshot + EnumWindows + GetProcessMemoryInfo (no slow WMI / PowerShell); the snapshot takes ~20 ms.
//   pc-probe [--smooth-ms N]   snapshot JSON plus "smooth": wake-up lateness p50/p95/p99, vblank frames caught/dropped,
//                              CPU/kernel %, RAM/commit and DWM counter deltas over an N ms window (default 250, 0 = off)
//   pc-probe bench --mode sample|normal|below --ms N [--period-ms 10 --frame-work-ms 3 --procs 12 --threads 4
//                  --spawn-per-s 20 --mem-mb 32]   one measured window, idle or under a <=5 s stress (smooth.cs)
//   pc-probe bench --mode cmd --ms N --cwd DIR --cmd "<command line>"   one real command in a kill-on-close job,
//                  measured until it exits (<=15 s), then killed with a 0-ghost proof, plus GPU/CPU temps (smooth.cs)
//   pc-probe burn ...          stress worker (internal)
//   pc-probe display           the primary display's device name, exit 1 when none is attached (premise.mjs `display`)
//   pc-probe desktop           this process's "<window station>\<desktop>": WinSta0\Default on the owner's desktop,
//                              WinSta0\Compute-<pid>-<n> under compute's job supervisor (premise.mjs `owner-desktop`)
//   pc-probe specs [--drive C] physical cores, RAM type/speed/ECC (SMBIOS) and the drive's disk model, native (specs.cs)
//   pc-probe watch             event-driven process table + PID-exit stream for the GPU broker (watch.cs)
//   pc-probe cpu               one process-table CPU delta per stdin line, for the PC meter in compute-daemon (procs.cs)
//   pc-probe window --ms N     a visible, minimized, never-activated test window (watch.cs)
// Build: build.cmd. Bench drivers: smoothness-bench.ts, sandbox-bench.ts.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

static class PcProbe
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32W
    {
        public uint dwSize, cntUsage, th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID, cntThreads, th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_MEMORY_COUNTERS
    {
        public uint cb, PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage,
                       QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage;
    }

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref PROCESSENTRY32W pe);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref PROCESSENTRY32W pe);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageNameW(IntPtr h, uint flags, StringBuilder buf, ref uint size);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("psapi.dll", SetLastError = true)] static extern bool GetProcessMemoryInfo(IntPtr h, out PROCESS_MEMORY_COUNTERS pmc, uint cb);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint threadId);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr h, int index, StringBuilder buf, int bytes, out int needed);

    /** A window station's or desktop's name (UOI_NAME), or null. */
    static string ObjectName(IntPtr h)
    {
        var buf = new StringBuilder(256);
        int needed;
        return h != IntPtr.Zero && GetUserObjectInformationW(h, 2, buf, buf.Capacity * 2, out needed) ? buf.ToString() : null;
    }

    const uint TH32CS_SNAPPROCESS = 0x2;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const uint PROCESS_VM_READ = 0x0010;

    static readonly HashSet<string> AgentRoots = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        { "claude.exe", "opencode.exe", "codex.exe", "agy.exe" };

    static readonly HashSet<string> KnownGames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "marathon.exe", "shootergame.exe", "factorio.exe", "subnautica2.exe", "subnautica.exe",
        "borderlands2.exe", "rob run.exe", "simulator.exe", "cs2.exe",
        "valorant-win64-shipping.exe", "eldenring.exe", "helldivers2.exe"
    };

    static readonly string[] HeavyHints = { "strata", "llama", "python", "node", "java", "gradle", "rustc", "cl.exe", "nvcc" };

    static bool IsHeavyHint(string name)
    {
        var lo = name.ToLowerInvariant();
        foreach (var h in HeavyHints) if (lo.Contains(h)) return true;
        return false;
    }

    static string Esc(string s)
    {
        return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
    }

    static ulong GetRamMb(uint pid)
    {
        var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, pid);
        if (h == IntPtr.Zero) h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) return 0;
        try
        {
            PROCESS_MEMORY_COUNTERS pmc;
            pmc.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS));
            if (GetProcessMemoryInfo(h, out pmc, pmc.cb)) return (ulong)pmc.WorkingSetSize / (1024UL * 1024UL);
        }
        finally { CloseHandle(h); }
        return 0;
    }

    static string GetImagePath(uint pid)
    {
        var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) return "";
        try
        {
            var buf = new StringBuilder(1024);
            uint size = (uint)buf.Capacity;
            return QueryFullProcessImageNameW(h, 0, buf, ref size) ? buf.ToString(0, (int)size) : "";
        }
        finally { CloseHandle(h); }
    }

    /// Agent-owned game rig trees (same exclusion `presence ark --exclude-path openark-accept` applies).
    /// Checked by executable path so orphaned test rigs stay classified as agent work even after their launcher exits
    /// and even when running in an isolated WinSta0\Compute-* desktop where GetForegroundWindow() is null.
    static readonly string[] AgentGamePaths = { "\\openark-accept\\", "\\game-test-accept\\" };

    public static bool IsKnownGame(string name) { return KnownGames.Contains(name); }
    public static bool IsAgentGamePathPublic(string imagePath) { return IsAgentGamePath(imagePath); }
    public static string GetImagePathPublic(uint pid) { return GetImagePath(pid); }

    static bool IsAgentGamePath(string imagePath)
    {
        if (string.IsNullOrEmpty(imagePath)) return false;
        var norm = imagePath.Replace('/', '\\').ToLowerInvariant();
        foreach (var marker in AgentGamePaths) if (norm.Contains(marker)) return true;
        return false;
    }

    /// Game launchers and Jon's desktop shell. A process whose nearest such ancestor comes before any agent root is Jon's.
    static readonly HashSet<string> OwnerLaunchers = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "steam.exe", "start_protected_game.exe", "steamwebhelper.exe", "epicgameslauncher.exe", "battle.net.exe",
        "riotclientservices.exe", "eadesktop.exe", "galaxyclient.exe", "upc.exe", "explorer.exe"
    };

    /// Who a process belongs to, by its nearest ancestor that decides: a launcher or Jon's shell -> Jon's, an agent CLI ->
    /// the agent's. Nothing decisive (a parent that exited, e.g. a Steam launcher stub) -> Jon's: only a process an agent
    /// started is ever agent work. Window visibility never decides (2026-12-21: Jon's Steam game, fullscreen and not seen
    /// as a visible window, was labelled an agent game test and worked around as agent load).
    static bool OwnedByAgent(Dictionary<uint, Tuple<uint, string>> procs, uint pid)
    {
        var seen = new HashSet<uint>();
        uint cur = pid;
        while (seen.Add(cur))
        {
            Tuple<uint, string> info;
            if (!procs.TryGetValue(cur, out info)) break;
            if (cur != pid && OwnerLaunchers.Contains(info.Item2)) return false;
            if (AgentRoots.Contains(info.Item2)) return true;
            if (info.Item1 == 0 || info.Item1 == cur) break;
            cur = info.Item1;
        }
        return false;
    }

    static bool UnderAgent(Dictionary<uint, Tuple<uint, string>> procs, uint pid)
    {
        var seen = new HashSet<uint>();
        uint cur = pid;
        while (seen.Add(cur))
        {
            Tuple<uint, string> info;
            if (!procs.TryGetValue(cur, out info)) break;
            if (AgentRoots.Contains(info.Item2)) return true;
            if (info.Item1 == 0 || info.Item1 == cur) break;
            cur = info.Item1;
        }
        return false;
    }

    static string Arg(string[] args, string name, string def)
    {
        for (int i = 0; i + 1 < args.Length; i++) if (args[i] == name) return args[i + 1];
        return def;
    }
    static int IntArg(string[] a, string n, int d) { return int.Parse(Arg(a, n, d.ToString()), System.Globalization.CultureInfo.InvariantCulture); }
    static double NumArg(string[] a, string n, double d) { return double.Parse(Arg(a, n, d.ToString(System.Globalization.CultureInfo.InvariantCulture)), System.Globalization.CultureInfo.InvariantCulture); }

    static HashSet<uint> Pids() { return new HashSet<uint>(Snapshot().Keys); }

    static Dictionary<uint, Tuple<uint, string>> Snapshot()
    {
        var procs = new Dictionary<uint, Tuple<uint, string>>();
        var snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap != IntPtr.Zero && snap != (IntPtr)(-1))
        {
            try
            {
                var pe = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)) };
                if (Process32FirstW(snap, ref pe))
                {
                    do { procs[pe.th32ProcessID] = Tuple.Create(pe.th32ParentProcessID, pe.szExeFile); }
                    while (Process32NextW(snap, ref pe));
                }
            }
            finally { CloseHandle(snap); }
        }
        return procs;
    }

    static int Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "guard-consoles") return Watch.GuardConsoles();
        if (args.Length > 0 && args[0] == "watch") return Watch.Run();
        if (args.Length > 0 && args[0] == "cpu") return Procs.Run();
        if (args.Length > 0 && args[0] == "specs") return Specs.Run(Arg(args, "--drive", "C"));
        if (args.Length > 0 && args[0] == "display") { var d = Smooth.PrimaryDisplay(); if (d == null) { Console.Error.WriteLine("no display attached to this desktop"); return 1; } Console.WriteLine(d); return 0; }
        if (args.Length > 0 && args[0] == "desktop")
        {
            var ws = ObjectName(GetProcessWindowStation());
            var dt = ObjectName(GetThreadDesktop(GetCurrentThreadId()));
            if (ws == null || dt == null) { Console.Error.WriteLine("cannot read this process's window station or desktop"); return 1; }
            Console.WriteLine(ws + "\\" + dt);
            return 0;
        }
        if (args.Length > 0 && args[0] == "window") return Watch.Window(IntArg(args, "--ms", 5000), Arg(args, "--title", "pc-probe window"));
        if (args.Length > 0 && args[0] == "burn")
            return Smooth.Burn(IntArg(args, "--ms", 1000), IntArg(args, "--threads", 1), IntArg(args, "--mem-mb", 0), IntArg(args, "--abs", 8));
        if (args.Length > 0 && args[0] == "bench" && Arg(args, "--mode", "sample") == "cmd")
            return Smooth.RunCmd(IntArg(args, "--ms", 15000), NumArg(args, "--period-ms", 10), NumArg(args, "--frame-work-ms", 3),
                Arg(args, "--cwd", null), Arg(args, "--cmd", null), Pids);
        if (args.Length > 0 && args[0] == "bench")
            return Smooth.Run(Arg(args, "--mode", "sample"), IntArg(args, "--ms", 3000), NumArg(args, "--period-ms", 10), NumArg(args, "--frame-work-ms", 3),
                IntArg(args, "--procs", 12), IntArg(args, "--threads", 4), IntArg(args, "--spawn-per-s", 20), IntArg(args, "--mem-mb", 32), Pids);
        int smoothMs = IntArg(args, "--smooth-ms", 250);
        // The smooth window runs alongside the snapshot so the probe costs ~max(window, snapshot), not the sum.
        string smooth = null;
        System.Threading.Thread smoothThread = null;
        if (smoothMs > 0)
        {
            smoothThread = new System.Threading.Thread(() => { smooth = Smooth.Window(smoothMs, 2, 2, null); });
            smoothThread.Start();
        }
        var procs = Snapshot();

        var visiblePids = new HashSet<uint>();
        uint fgPid = 0;
        var fg = GetForegroundWindow();
        if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);

        EnumWindows((hWnd, _) =>
        {
            if (IsWindowVisible(hWnd) && GetWindowTextLengthW(hWnd) > 0)
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid != 0) visiblePids.Add(pid);
            }
            return true;
        }, IntPtr.Zero);

        var games = new List<string>();
        var agentGames = new List<string>();
        var heavy = new List<string>();

        foreach (var kv in procs)
        {
            var pid = kv.Key;
            var name = kv.Value.Item2;
            bool isGame = KnownGames.Contains(name);
            bool checkHeavy = !isGame && IsHeavyHint(name);
            if (!isGame && !checkHeavy) continue;

            var ramMb = GetRamMb(pid);
            var underAgent = UnderAgent(procs, pid);
            var visible = visiblePids.Contains(pid);

            if (isGame)
            {
                var imagePath = GetImagePath(pid);
                var item = string.Format("{{\"name\":\"{0}\",\"pid\":{1},\"ramGb\":{2:0.00},\"visible\":{3},\"foreground\":{4},\"underAgent\":{5},\"path\":\"{6}\"}}",
                    Esc(name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name.Substring(0, name.Length - 4) : name),
                    pid, ramMb / 1024.0, visible ? "true" : "false", pid == fgPid ? "true" : "false", underAgent ? "true" : "false", Esc(imagePath));
                if (OwnedByAgent(procs, pid) || IsAgentGamePath(imagePath)) agentGames.Add(item);
                else games.Add(item);
            }
            else if (ramMb >= 1536 || name.IndexOf("strata", StringComparison.OrdinalIgnoreCase) >= 0 || name.IndexOf("llama", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                heavy.Add(string.Format("{{\"name\":\"{0}\",\"pid\":{1},\"ramGb\":{2:0.00},\"underAgent\":{3}}}",
                    Esc(name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name.Substring(0, name.Length - 4) : name),
                    pid, ramMb / 1024.0, underAgent ? "true" : "false"));
            }
        }

        if (smoothThread != null) smoothThread.Join();
        Console.WriteLine("{\"games\":[" + string.Join(",", games) + "],\"agentGames\":[" + string.Join(",", agentGames) + "],\"heavy\":[" + string.Join(",", heavy) + "]" +
            (smooth != null ? ",\"smooth\":" + smooth : "") + "}");
        return 0;
    }
}
