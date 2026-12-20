// watch: the GPU broker's eyes (`pc-probe watch`), event-driven with no polling clock, plus `pc-probe window` (a test window).
// Compiled into pc-probe.exe with pc-probe.cs and smooth.cs (build.cmd); driven by tools/gpu-broker/gpu-broker.ts.
//
// `pc-probe watch` prints one JSON line per event on stdout and reads commands on stdin until stdin closes:
//   {"ev":"procs","why":"start|foreground|ask","fg":PID,"procs":[[pid,ppid,"name",createdMs,visible,"exePath"|null],...]}
//       the whole process table (Toolhelp snapshot, ~20 ms). createdMs is the process creation time (Unix ms, 0 when it
//       cannot be read) so the reader can tell a real parent from a reused PID; exePath is read only for processes that
//       own a visible titled window (QueryFullProcessImageName with PROCESS_QUERY_LIMITED_INFORMATION, which anti-cheat
//       protected games still grant; no memory reads, ever). Sent at start, whenever the foreground window changes
//       (SetWinEventHook EVENT_SYSTEM_FOREGROUND, out of context: Windows calls us, nothing is polled), and on `snap`.
//   {"ev":"exit","pid":N,"gone":bool}   a PID handed over with `watch N` ended (a kernel wait on the process handle,
//       opened with SYNCHRONIZE only); gone=true means it was already dead (or never openable) when asked.
// stdin: `snap` (one procs line now), `watch <pid>` (one exit line when it ends), `unwatch <pid>`.
//
// `pc-probe window --ms N [--title T]` opens one visible, minimized, never-activated titled window for N ms, so tests can
// stand in for a game window without taking the foreground from the owner.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static partial class Watch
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
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int x, y; }

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int idObject, int idChild, uint thread, uint time);

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref PROCESSENTRY32W pe);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref PROCESSENTRY32W pe);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr h, uint flags, StringBuilder buf, ref uint size);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr mod, WinEventProc cb, uint pid, uint thread, uint flags);
    [DllImport("user32.dll")] static extern int GetMessageW(out MSG m, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] static extern bool PeekMessageW(out MSG m, IntPtr hwnd, uint min, uint max, uint remove);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG m);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessageW(ref MSG m);
    [DllImport("user32.dll")] static extern bool PostThreadMessageW(uint thread, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowExW(uint exStyle, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] static extern UIntPtr SetTimer(IntPtr hWnd, UIntPtr id, uint ms, IntPtr fn);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    const uint TH32CS_SNAPPROCESS = 0x2;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const uint SYNCHRONIZE = 0x00100000;
    const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
    const uint WINEVENT_OUTOFCONTEXT = 0x0000;
    const uint WM_APP_SNAP = 0x8001;
    const uint WM_TIMER = 0x0113;
    const uint PM_REMOVE = 0x0001;
    const uint WS_OVERLAPPEDWINDOW = 0x00CF0000, WS_MINIMIZE = 0x20000000;
    const int SW_SHOWMINNOACTIVE = 7;

    static readonly object Out = new object();
    static readonly Dictionary<uint, RegisteredWaitHandle> Waits = new Dictionary<uint, RegisteredWaitHandle>();
    static WinEventProc hookProc; // kept alive: the hook calls it for the life of the process
    static uint loopThread;

    static void Emit(string line)
    {
        lock (Out) { Console.Out.Write(line + "\n"); Console.Out.Flush(); }
    }

    static string Esc(string s)
    {
        var b = new StringBuilder();
        foreach (var c in s ?? "")
        {
            if (c == '\\' || c == '"') b.Append('\\').Append(c);
            else if (c < 0x20) b.AppendFormat("\\u{0:x4}", (int)c);
            else b.Append(c);
        }
        return b.ToString();
    }

    static long CreatedMs(IntPtr h)
    {
        long c, e, k, u;
        if (!GetProcessTimes(h, out c, out e, out k, out u) || c <= 0) return 0;
        return (c - 116444736000000000L) / 10000L; // FILETIME (100 ns since 1601) to Unix ms
    }

    static string Procs(string why)
    {
        var visible = new HashSet<uint>();
        EnumWindows((hWnd, _) =>
        {
            if (IsWindowVisible(hWnd) && GetWindowTextLengthW(hWnd) > 0)
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid != 0) visible.Add(pid);
            }
            return true;
        }, IntPtr.Zero);
        uint fg = 0;
        var fgw = GetForegroundWindow();
        if (fgw != IntPtr.Zero) GetWindowThreadProcessId(fgw, out fg);

        var sb = new StringBuilder();
        sb.Append("{\"ev\":\"procs\",\"why\":\"").Append(why).Append("\",\"fg\":").Append(fg).Append(",\"procs\":[");
        var snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        bool first = true;
        if (snap != IntPtr.Zero && snap != (IntPtr)(-1))
        {
            try
            {
                var pe = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)) };
                if (Process32FirstW(snap, ref pe))
                {
                    do
                    {
                        uint pid = pe.th32ProcessID;
                        long created = 0;
                        string exe = null;
                        bool vis = visible.Contains(pid);
                        var h = pid == 0 ? IntPtr.Zero : OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                        if (h != IntPtr.Zero)
                        {
                            created = CreatedMs(h);
                            if (vis)
                            {
                                var buf = new StringBuilder(1024);
                                uint size = (uint)buf.Capacity;
                                if (QueryFullProcessImageNameW(h, 0, buf, ref size)) exe = buf.ToString();
                            }
                            CloseHandle(h);
                        }
                        if (!first) sb.Append(',');
                        first = false;
                        sb.Append('[').Append(pid).Append(',').Append(pe.th32ParentProcessID).Append(",\"").Append(Esc(pe.szExeFile)).Append("\",")
                          .Append(created).Append(',').Append(vis ? "true" : "false").Append(',')
                          .Append(exe == null ? "null" : "\"" + Esc(exe) + "\"").Append(']');
                    }
                    while (Process32NextW(snap, ref pe));
                }
            }
            finally { CloseHandle(snap); }
        }
        sb.Append("]}");
        return sb.ToString();
    }

    static void WatchPid(uint pid)
    {
        lock (Waits) { if (Waits.ContainsKey(pid)) return; }
        var h = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) h = OpenProcess(SYNCHRONIZE, false, pid);
        if (h == IntPtr.Zero || WaitForSingleObject(h, 0) == 0)
        {
            if (h != IntPtr.Zero) CloseHandle(h);
            Emit("{\"ev\":\"exit\",\"pid\":" + pid + ",\"gone\":true}");
            return;
        }
        var ev = new ManualResetEvent(false);
        ev.SafeWaitHandle = new Microsoft.Win32.SafeHandles.SafeWaitHandle(h, true);
        var reg = ThreadPool.RegisterWaitForSingleObject(ev, (state, timedOut) =>
        {
            RegisteredWaitHandle mine = null;
            lock (Waits) { if (Waits.TryGetValue(pid, out mine)) Waits.Remove(pid); }
            if (mine == null) return; // unwatched meanwhile
            mine.Unregister(null);
            ev.Dispose();
            Emit("{\"ev\":\"exit\",\"pid\":" + pid + ",\"gone\":false}");
        }, null, Timeout.Infinite, true);
        lock (Waits) Waits[pid] = reg;
    }

    static void Unwatch(uint pid)
    {
        RegisteredWaitHandle reg = null;
        lock (Waits) { if (Waits.TryGetValue(pid, out reg)) Waits.Remove(pid); }
        if (reg != null) reg.Unregister(null);
    }

    public static int Run()
    {
        loopThread = GetCurrentThreadId();
        hookProc = (hook, ev, hwnd, idObject, idChild, thread, time) => PostThreadMessageW(loopThread, WM_APP_SNAP, IntPtr.Zero, IntPtr.Zero);
        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, hookProc, 0, 0, WINEVENT_OUTOFCONTEXT);
        Emit(Procs("start"));

        var reader = new Thread(() =>
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                var parts = line.Trim().Split(' ');
                uint pid;
                if (parts[0] == "snap") Emit(Procs("ask"));
                else if (parts[0] == "watch" && parts.Length > 1 && uint.TryParse(parts[1], out pid)) WatchPid(pid);
                else if (parts[0] == "unwatch" && parts.Length > 1 && uint.TryParse(parts[1], out pid)) Unwatch(pid);
            }
            Environment.Exit(0); // the broker went away
        });
        reader.IsBackground = true;
        reader.Start();

        MSG m;
        while (GetMessageW(out m, IntPtr.Zero, 0, 0) > 0)
        {
            if (m.message == WM_APP_SNAP)
            {
                // A burst of foreground changes (alt-tab, a game's splash then main window) queued while the last
                // snapshot ran collapses into one fresh snapshot.
                MSG skip;
                while (PeekMessageW(out skip, IntPtr.Zero, WM_APP_SNAP, WM_APP_SNAP, PM_REMOVE)) { }
                Emit(Procs("foreground"));
                continue;
            }
            TranslateMessage(ref m);
            DispatchMessageW(ref m);
        }
        return 0;
    }

    public static int Window(int ms, string title)
    {
        var hwnd = CreateWindowExW(0, "STATIC", title, WS_OVERLAPPEDWINDOW | WS_MINIMIZE, 0, 0, 320, 200, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        if (hwnd == IntPtr.Zero) return 1;
        ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
        // STARTF_USESHOWWINDOW can override the first ShowWindow with SW_HIDE.
        // Show only this test window, never the console that hosts the probe.
        if (!IsWindowVisible(hwnd)) ShowWindow(hwnd, SW_SHOWMINNOACTIVE);
        Emit("{\"ev\":\"window\",\"title\":\"" + Esc(title) + "\"}");
        SetTimer(IntPtr.Zero, UIntPtr.Zero, (uint)Math.Max(1, ms), IntPtr.Zero);
        MSG m;
        while (GetMessageW(out m, IntPtr.Zero, 0, 0) > 0)
        {
            if (m.message == WM_TIMER) break;
            TranslateMessage(ref m);
            DispatchMessageW(ref m);
        }
        return 0;
    }
}
