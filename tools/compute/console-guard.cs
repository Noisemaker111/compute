// Windows session fallback for launches that bypass our private job desktops.
// Only native console windows, only at birth. No DLL in another process, no
// command-line reads, timer, or changes to existing terminals.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static partial class Watch
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hwnd, StringBuilder name, int length);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int infoClass, out BasicInfo info, int size, out int returned);
    [StructLayout(LayoutKind.Sequential)]
    struct BasicInfo { public IntPtr status, peb, affinity, priority, pid, parent; }

    const uint CreateWindowEvent = 0x8000, DestroyWindowEvent = 0x8001, ShowWindowEvent = 0x8002;
    static readonly HashSet<string> interactive = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "explorer.exe", "WindowsTerminal.exe", "WindowsTerminalPreview.exe", "OpenConsole.exe",
        "StartMenuExperienceHost.exe", "ShellExperienceHost.exe", "SearchHost.exe", "Taskmgr.exe",
        "wt.exe", "powershell_ise.exe", "ConEmu64.exe", "wezterm-gui.exe", "mintty.exe"
    };
    static readonly HashSet<string> automation = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "codex.exe", "claude.exe", "opencode.exe",
        "taskeng.exe", "taskhostw.exe", "WmiPrvSE.exe"
    };

    // Validate creation order so an unrelated process that reused a PID cannot
    // turn a manual launch into a background one.
    static bool ReadParent(uint pid, ref long latest, out uint parent, out string exe)
    {
        parent = 0; exe = "";
        var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) return false;
        try {
            long born, exit, k, u;
            BasicInfo info; int returned;
            var path = new StringBuilder(1024); uint size = (uint)path.Capacity;
            if (!GetProcessTimes(h, out born, out exit, out k, out u) || born > latest ||
                !QueryFullProcessImageNameW(h, 0, path, ref size) ||
                NtQueryInformationProcess(h, 0, out info, Marshal.SizeOf(typeof(BasicInfo)), out returned) != 0) return false;
            latest = born;
            parent = (uint)info.parent.ToInt64();
            exe = Path.GetFileName(path.ToString());
            return true;
        } finally { CloseHandle(h); }
    }

    // WMI and Task Scheduler can launch into this desktop from session 0.
    // A limited user cannot open their handles. Only on that path, consult
    // the OS process list for the session and broker name without elevation.
    static bool ServiceLauncher(uint pid)
    {
        try {
            using (var p = System.Diagnostics.Process.GetProcessById((int)pid)) {
                return p.SessionId == 0 && (automation.Contains(p.ProcessName + ".exe")
                    || p.ProcessName.Equals("svchost", StringComparison.OrdinalIgnoreCase));
            }
        } catch (ArgumentException) { return false; }
        catch (InvalidOperationException) { return false; }
        catch (System.ComponentModel.Win32Exception) { return false; }
    }

    static bool BackgroundConsole(uint owner)
    {
        long latest = long.MaxValue;
        uint parent; string exe;
        if (!ReadParent(owner, ref latest, out parent, out exe)) return false;
        // Before the console is handed to the client Windows reports conhost
        // as owner. At SHOW the exact same HWND usually belongs to the client.
        if (exe.Equals("conhost.exe", StringComparison.OrdinalIgnoreCase)
            && !ReadParent(parent, ref latest, out parent, out exe)) return false;
        if (interactive.Contains(exe)) return false;
        uint launcher = parent;
        bool background = false;
        for (int i = 0; i < 16 && parent != 0; i++) {
            if (!ReadParent(parent, ref latest, out parent, out exe)) {
                if (i == 0) return ServiceLauncher(launcher);
                break;
            }
            if (automation.Contains(exe)) { background = true; break; }
            if (interactive.Contains(exe)) {
                if (i == 0 || !exe.Equals("explorer.exe", StringComparison.OrdinalIgnoreCase)) return false;
                break;
            }
            background = true;
        }
        if (!background) return false; // unknown launcher, leave it alone
        // A windowless launcher may be any runtime, native program or daemon.
        // Leave visible launchers' consoles alone (IDE, shell, game launcher).
        bool visible = false;
        EnumWindows((window, unused) => {
            uint pid;
            if (IsWindowVisible(window) && GetWindowThreadProcessId(window, out pid) != 0 && pid == launcher)
                visible = true;
            return !visible;
        }, IntPtr.Zero);
        return !visible;
    }

    static readonly HashSet<IntPtr> pending = new HashSet<IntPtr>();
    static IntPtr lastForeground;
    static void ConsoleEvent(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time)
    {
        if (hwnd == IntPtr.Zero || obj != 0 || child != 0) return;
        if (ev == DestroyWindowEvent) { pending.Remove(hwnd); return; }
        // Forget it on the first SHOW even if we let it through. An existing
        // interactive console must never become eligible later on Alt+Tab.
        if (ev == ShowWindowEvent && !pending.Remove(hwnd)) return;
        var cls = new StringBuilder(64);
        if (GetClassNameW(hwnd, cls, cls.Capacity) == 0) return;
        if (cls.ToString() != "ConsoleWindowClass") {
            if (ev == EVENT_SYSTEM_FOREGROUND) lastForeground = hwnd;
            return;
        }
        if (ev == CreateWindowEvent) pending.Add(hwnd);
        if (ev != ShowWindowEvent && !pending.Contains(hwnd)) {
            if (ev == EVENT_SYSTEM_FOREGROUND) lastForeground = hwnd;
            return;
        }
        uint owner;
        if (GetWindowThreadProcessId(hwnd, out owner) == 0 || !BackgroundConsole(owner)) return;
        // Ask the owning thread to hide at CREATE, and again on first SHOW
        // if its own initialization showed it later. Never fight a user restore.
        ShowWindowAsync(hwnd, 0);
        if (GetForegroundWindow() == hwnd && lastForeground != IntPtr.Zero && IsWindowVisible(lastForeground))
            SetForegroundWindow(lastForeground);
    }

    public static int GuardConsoles()
    {
        lastForeground = GetForegroundWindow();
        hookProc = ConsoleEvent;
        if (SetWinEventHook(CreateWindowEvent, ShowWindowEvent, IntPtr.Zero, hookProc, 0, 0, WINEVENT_OUTOFCONTEXT) == IntPtr.Zero ||
            SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, hookProc, 0, 0, WINEVENT_OUTOFCONTEXT) == IntPtr.Zero)
            return 1;
        Console.WriteLine("console guard ready");
        using (var ready = new System.Threading.EventWaitHandle(true, System.Threading.EventResetMode.ManualReset,
            @"Local\ComputeConsoleGuard-" + System.Diagnostics.Process.GetCurrentProcess().Id)) {
            return PumpConsoleEvents();
        }
    }

    static int PumpConsoleEvents()
    {
        MSG msg;
        while (GetMessageW(out msg, IntPtr.Zero, 0, 0) > 0) {
            TranslateMessage(ref msg);
            DispatchMessageW(ref msg);
        }
        return 0;
    }
}
