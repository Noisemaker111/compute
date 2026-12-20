// pc-sandbox-supervisor: runs one command (the pc-sandbox T3 server) inside a kill-on-close Windows Job Object, streams live JSONL telemetry on stdout and takes JSON control lines on stdin.
// Built by build.cmd with the csc.exe that ships with Windows. Pattern source: compute-fleet/worker-agent/worker-exec.cs.
//
// Containment: the root process is created suspended, assigned to the job, then resumed, so every child, grandchild,
// `start /b` orphan and nested job (Claude's session job) is born inside. No BREAKAWAY_OK / SILENT_BREAKAWAY_OK flags, so
// nothing can leave. Kill-on-close: if this supervisor dies for any reason, the kernel kills the whole job (0 ghosts).
// Limits: hard job memory cap (MB) and hard CPU rate cap (5..100 %, 100 = uncapped). No priority class is ever set:
// everything runs at Normal priority (priority throttling is a rejected fix).
//
// Lock 1 (--wall, no Hyper-V, no admin): the root runs with a restricted copy of this process's token (Wall below,
// which also records why this is not an AppContainer). the owner's own processes are ERROR_ACCESS_DENIED to OpenProcess and his
// profile files are ERROR_ACCESS_DENIED to open; only --rw (full), --ro (read+execute), --temp (full, becomes TEMP/TMP)
// and what Windows grants Everyone/Users (C:\Windows, Program Files, HKCU read) are reachable. The wall SID is derived
// from --wall-name, its ACEs stay in place between boots, and a grant is skipped when the DACL already holds it, so a
// warm start never re-walks ~/Projects. --wall-ephemeral revokes the ACEs after teardown (tests).
// Known limit (why pc-sandbox.ts keeps the wall opt-in): a named pipe created without a security descriptor gets a fixed
// DACL (SYSTEM, Administrators, owner = the owner full; Everyone read), so a walled process cannot open the write end of its
// own pipe (ERROR_ACCESS_DENIED). libuv (Node, Electron, Bun) builds every piped child's stdio that way.
//
// Lock 1 (--user <name> --cred-file <dpapi>, the owner's pick 2026-12-09): the root runs as a dedicated standard local
// Windows user (compute-agent, made once by setup-agent-user.ps1). The kernel then walls it like any other account: the owner's
// processes and profile are ERROR_ACCESS_DENIED, and its own pipes are its own (no libuv EPERM). The password is read
// from the owner's DPAPI (CurrentUser) file into memory only. Launch: CreateProcessWithLogonW (Secondary Logon service; the only
// way without admin: LogonUser + CreateProcessAsUser needs SeAssignPrimaryToken, CreateProcessWithToken needs
// SeImpersonate, and the owner's filtered token has neither), suspended, assigned to the job, then resumed. Its 1024-char
// command line runs this exe again as a shim (--shim --grant-sid <the owner's SID>): the shim adds the owner's SID to its own process
// DACL and its token's default DACL, so every process the agent starts stays visible to this supervisor (telemetry,
// pause, killpid), then runs the real command. Profile vars (USERPROFILE, APPDATA, TEMP...) point at the agent's own
// profile; everything else is this process's environment. Missing user, profile or credential = exit 6, never the owner.
//
// Usage: pc-sandbox-supervisor.exe --cpu-pct <5..100> --ram-mb <MB> [--cwd <dir>] [--log <file>] [--interval-ms <ms>]
//          [--wall [--wall-name <name>] [--wall-ephemeral] [--rw <dir>]... [--ro <dir>]... [--temp <dir>]]
//          [--user <name> --cred-file <file>]
//          -- <command line...>
//        pc-sandbox-supervisor.exe --check-cred --cred-file <file> [--user <name>]   decrypts it, prints {"type":"cred",...} (never the password)
//        pc-sandbox-supervisor.exe --shim --grant-sid <sid> -- <command line...>      (internal: the agent-side root, see above)
//   The command line runs as `cmd.exe /d /s /c "<command line>"` (so .cmd launchers work). Its stdout/stderr go to --log
//   (appended) or NUL; stdin is NUL. This process's stdin is the control channel, its stdout the telemetry channel.
//
// stdout (one JSON object per line):
//   {"type":"wall","kind":"restricted-token","name":S,"sid":S,"granted":N,"skipped":N,"missing":N,"grantMs":F,"temp":S}   (only with --wall, before started)
//   {"type":"user","name":S,"sid":S,"profile":S,"logonMs":F}                     (only with --user, before started)
//   {"type":"started","rootPid":N,"cpuPct":N,"ramMb":N}
//   {"type":"tick","t":ms,"active":N,"total":N,"cpuPct":F,"commitMb":F,"wsMb":F,"peakMb":F,"limits":{"cpuPct":N,"ramMb":N},"suspended":B,"procs":[{"pid","ppid","name","wsMb","privMb","prio"}]}
//   {"type":"limits","ok":B,"cpuPct":N,"ramMb":N,"err":N}     kernel read-back after a hot update
//   {"type":"suspend"|"resume","count":N}                       pause / unpause every process in the job
//   {"type":"killpid","pid":N,"ok":B}
//   {"type":"exit","reason":"killed"|"root-exit"|"stdin-closed","rootExit":N,"seen":N,"teardownMs":F,"survivors":N[,"wallCleanup":S]}
// stdin (one JSON object per line):
//   {"cmd":"limits","cpuPct":N,"ramMb":M}   hot SetInformationJobObject, no restart
//   {"cmd":"kill"}                          TerminateJobObject, wait for the kernel's 0-active message, report, exit
//   {"cmd":"suspend"} / {"cmd":"resume"}    pause / unpause every process in the job
//   {"cmd":"killpid","pid":N}               end one process, only if it is in this job
//   {"cmd":"tick"}                          emit a tick now
//   stdin EOF (the controlling daemon died) is treated as kill.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

static class PcSandboxSupervisor
{
    const int JobObjectBasicProcessIdList = 3;
    const int JobObjectAssociateCompletionPortInformation = 7;
    const int JobObjectBasicAndIoAccountingInformation = 8;
    const int JobObjectExtendedLimitInformation = 9;
    const int JobObjectCpuRateControlInformation = 15;
    const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    const uint JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x00000001;
    const uint JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x00000004;
    const uint JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO = 4;
    const uint CREATE_SUSPENDED = 0x00000004;
    const uint CREATE_NO_WINDOW = 0x08000000;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const int STARTF_USESTDHANDLES = 0x00000100;
    const uint HANDLE_FLAG_INHERIT = 0x00000001;
    const uint PROCESS_TERMINATE = 0x0001;
    const uint PROCESS_SUSPEND_RESUME = 0x0800;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const uint TH32CS_SNAPPROCESS = 0x00000002;
    const uint TEARDOWN_WAIT_MS = 30000;
    static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_CPU_RATE_CONTROL_INFORMATION
    {
        public uint ControlFlags;
        public uint CpuRate; // 1/100th of 1 % (100..10000)
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_ASSOCIATE_COMPLETION_PORT
    {
        public IntPtr CompletionKey, CompletionPort;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
        public IO_COUNTERS IoInfo;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_MEMORY_COUNTERS_EX
    {
        public uint cb, PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage, PrivateUsage;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32W
    {
        public uint dwSize, cntUsage, th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID, cntThreads, th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public bool bInheritHandle;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbInfo);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbInfo, IntPtr lpReturnLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr hJob, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr hProcess, IntPtr hJob, out bool result);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateIoCompletionPort(IntPtr fileHandle, IntPtr existingPort, IntPtr key, uint threads);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetQueuedCompletionStatus(IntPtr port, out uint bytes, out IntPtr key, out IntPtr overlapped, uint ms);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, StringBuilder cmdLine, IntPtr procAttr, IntPtr threadAttr, bool inherit, uint flags,
        IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint SetFilePointer(IntPtr h, int dist, IntPtr distHigh, uint method);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr hThread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint GetPriorityClass(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W entry);
    [DllImport("psapi.dll", SetLastError = true)]
    static extern bool GetProcessMemoryInfo(IntPtr h, out PROCESS_MEMORY_COUNTERS_EX counters, uint cb);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
    [DllImport("ntdll.dll")]
    static extern int NtSuspendProcess(IntPtr h);
    [DllImport("ntdll.dll")]
    static extern int NtResumeProcess(IntPtr h);

    static IntPtr job;
    static IntPtr port;
    static IntPtr rootProcess;
    static int rootPid;
    static int cpuPct = 100;
    static long ramMb = 24576;
    static bool suspended;
    static readonly object gate = new object();
    static readonly TextWriter output = Console.Out;
    static long lastCpu100ns;
    static long lastWallTicks;
    static volatile bool exiting;
    static Wall wall;
    static bool wallEphemeral;

    static void Emit(string json)
    {
        lock (gate) { output.Write(json); output.Write('\n'); output.Flush(); }
    }

    static string Esc(string s)
    {
        var b = new StringBuilder();
        foreach (char c in s ?? "")
        {
            if (c == '"' || c == '\\') { b.Append('\\'); b.Append(c); }
            else if (c < 0x20) b.Append("\\u" + ((int)c).ToString("x4"));
            else b.Append(c);
        }
        return b.ToString();
    }

    static string F(double v) { return v.ToString("0.0", CultureInfo.InvariantCulture); }

    static T Query<T>(int infoClass) where T : struct
    {
        int size = Marshal.SizeOf(typeof(T));
        IntPtr p = Marshal.AllocHGlobal(size);
        try
        {
            if (!QueryInformationJobObject(job, infoClass, p, (uint)size, IntPtr.Zero)) return default(T);
            return (T)Marshal.PtrToStructure(p, typeof(T));
        }
        finally { Marshal.FreeHGlobal(p); }
    }

    static bool SetInfo<T>(int infoClass, T value)
    {
        int size = Marshal.SizeOf(typeof(T));
        IntPtr p = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(value, p, false);
            return SetInformationJobObject(job, infoClass, p, (uint)size);
        }
        finally { Marshal.FreeHGlobal(p); }
    }

    /// <summary>Applies both caps to the live job; returns 0 or the first Win32 error.</summary>
    static int ApplyLimits(int newCpuPct, long newRamMb)
    {
        int err = 0;
        newCpuPct = Math.Max(5, Math.Min(100, newCpuPct));
        newRamMb = Math.Max(256, newRamMb);
        var ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_JOB_MEMORY;
        ext.JobMemoryLimit = (UIntPtr)((ulong)newRamMb * 1024UL * 1024UL);
        if (!SetInfo(JobObjectExtendedLimitInformation, ext)) err = Marshal.GetLastWin32Error();
        var rate = new JOBOBJECT_CPU_RATE_CONTROL_INFORMATION();
        // Always an enabled hard cap (100% = CpuRate 10000): ControlFlags 0 on a job that never had rate control is ERROR_INVALID_PARAMETER.
        rate.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
        rate.CpuRate = (uint)(newCpuPct * 100);
        if (!SetInfo(JobObjectCpuRateControlInformation, rate) && err == 0) err = Marshal.GetLastWin32Error();
        ReadBackLimits();
        return err;
    }

    /// <summary>What the kernel actually enforces now (not what we asked for).</summary>
    static void ReadBackLimits()
    {
        var ext = Query<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(JobObjectExtendedLimitInformation);
        var rate = Query<JOBOBJECT_CPU_RATE_CONTROL_INFORMATION>(JobObjectCpuRateControlInformation);
        if ((ext.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_JOB_MEMORY) != 0)
            ramMb = (long)((ulong)ext.JobMemoryLimit / (1024UL * 1024UL));
        cpuPct = (rate.ControlFlags & JOB_OBJECT_CPU_RATE_CONTROL_ENABLE) != 0 ? (int)(rate.CpuRate / 100) : 100;
    }

    static List<int> JobPids()
    {
        var pids = new List<int>();
        int cap = 1024;
        for (int attempt = 0; attempt < 4; attempt++)
        {
            int size = 8 + IntPtr.Size * cap;
            IntPtr p = Marshal.AllocHGlobal(size);
            try
            {
                if (QueryInformationJobObject(job, JobObjectBasicProcessIdList, p, (uint)size, IntPtr.Zero))
                {
                    int listed = Marshal.ReadInt32(p, 4);
                    for (int i = 0; i < listed; i++) pids.Add((int)Marshal.ReadIntPtr(p, 8 + i * IntPtr.Size).ToInt64());
                    return pids;
                }
                if (Marshal.GetLastWin32Error() != 234) return pids; // not ERROR_MORE_DATA
            }
            finally { Marshal.FreeHGlobal(p); }
            cap *= 4;
        }
        return pids;
    }

    static Dictionary<int, KeyValuePair<int, string>> Snapshot()
    {
        var map = new Dictionary<int, KeyValuePair<int, string>>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) return map;
        try
        {
            var e = new PROCESSENTRY32W();
            e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
            if (Process32FirstW(snap, ref e))
                do { map[(int)e.th32ProcessID] = new KeyValuePair<int, string>((int)e.th32ParentProcessID, e.szExeFile); }
                while (Process32NextW(snap, ref e));
        }
        finally { CloseHandle(snap); }
        return map;
    }

    static string PriorityName(uint c)
    {
        switch (c)
        {
            case 0x20: return "Normal";
            case 0x40: return "Idle";
            case 0x80: return "High";
            case 0x100: return "RealTime";
            case 0x4000: return "BelowNormal";
            case 0x8000: return "AboveNormal";
            default: return c == 0 ? "?" : "0x" + c.ToString("x");
        }
    }

    static void Tick()
    {
        lock (gate) { if (!exiting) TickLocked(); }
    }

    static void TickLocked()
    {
        var acct = Query<JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION>(JobObjectBasicAndIoAccountingInformation);
        var ext = Query<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(JobObjectExtendedLimitInformation);
        long cpu = acct.TotalUserTime + acct.TotalKernelTime;
        long now = Stopwatch.GetTimestamp();
        double cpuNow = 0;
        if (lastWallTicks != 0)
        {
            double wall100ns = (now - lastWallTicks) * 1e7 / Stopwatch.Frequency;
            if (wall100ns > 0) cpuNow = Math.Max(0, (cpu - lastCpu100ns) / wall100ns / Environment.ProcessorCount * 100.0);
        }
        lastCpu100ns = cpu;
        lastWallTicks = now;

        var pids = JobPids();
        var names = Snapshot();
        double wsTotal = 0, privTotal = 0;
        var procs = new StringBuilder();
        foreach (int pid in pids)
        {
            KeyValuePair<int, string> info;
            names.TryGetValue(pid, out info);
            double ws = 0, priv = 0;
            uint prio = 0;
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
            if (h != IntPtr.Zero)
            {
                PROCESS_MEMORY_COUNTERS_EX m;
                if (GetProcessMemoryInfo(h, out m, (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS_EX))))
                {
                    ws = (ulong)m.WorkingSetSize / 1048576.0;
                    priv = (ulong)m.PrivateUsage / 1048576.0;
                }
                prio = GetPriorityClass(h);
                CloseHandle(h);
            }
            wsTotal += ws;
            privTotal += priv;
            if (procs.Length > 0) procs.Append(',');
            procs.Append("{\"pid\":").Append(pid).Append(",\"ppid\":").Append(info.Key)
                .Append(",\"name\":\"").Append(Esc(info.Value)).Append("\",\"wsMb\":").Append(F(ws))
                .Append(",\"privMb\":").Append(F(priv)).Append(",\"prio\":\"").Append(PriorityName(prio)).Append("\"}");
        }
        Emit("{\"type\":\"tick\",\"t\":" + (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds
            + ",\"active\":" + acct.ActiveProcesses + ",\"total\":" + acct.TotalProcesses
            + ",\"cpuPct\":" + F(cpuNow) + ",\"commitMb\":" + F(privTotal) + ",\"wsMb\":" + F(wsTotal)
            + ",\"peakMb\":" + F((ulong)ext.PeakJobMemoryUsed / 1048576.0)
            + ",\"limits\":{\"cpuPct\":" + cpuPct + ",\"ramMb\":" + ramMb + "},\"suspended\":" + (suspended ? "true" : "false")
            + ",\"procs\":[" + procs + "]}");
    }

    /// <summary>NtSuspendProcess / NtResumeProcess on every process in the job (two passes catch a just-born child).</summary>
    static int SuspendAll(bool on)
    {
        var done = new HashSet<int>();
        for (int pass = 0; pass < 2; pass++)
        {
            foreach (int pid in JobPids())
            {
                if (done.Contains(pid)) continue;
                IntPtr h = OpenProcess(PROCESS_SUSPEND_RESUME, false, (uint)pid);
                if (h == IntPtr.Zero) continue;
                if ((on ? NtSuspendProcess(h) : NtResumeProcess(h)) == 0) done.Add(pid);
                CloseHandle(h);
            }
        }
        suspended = on;
        return done.Count;
    }

    static bool KillPid(int pid)
    {
        IntPtr h = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
        if (h == IntPtr.Zero) return false;
        try
        {
            bool inJob;
            if (!IsProcessInJob(h, job, out inJob) || !inJob) return false;
            return TerminateProcess(h, 1);
        }
        finally { CloseHandle(h); }
    }

    /// <summary>Kills the whole job, waits for the kernel's "0 active processes" message, reports, and exits the program.</summary>
    static void Teardown(string reason)
    {
        lock (gate)
        {
            // The other thread is already tearing down and will exit the program.
            if (exiting) { Monitor.Exit(gate); Thread.Sleep(Timeout.Infinite); }
            exiting = true;
        }
        uint rootExit = 0;
        var sw = Stopwatch.StartNew();
        var acct = Query<JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION>(JobObjectBasicAndIoAccountingInformation);
        if (acct.ActiveProcesses > 0)
        {
            TerminateJobObject(job, 1);
            while (sw.ElapsedMilliseconds < TEARDOWN_WAIT_MS)
            {
                if (Query<JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION>(JobObjectBasicAndIoAccountingInformation).ActiveProcesses == 0) break;
                uint msg; IntPtr key, ov;
                if (!GetQueuedCompletionStatus(port, out msg, out key, out ov, 50)) continue;
                if (msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) break;
            }
        }
        double ms = sw.Elapsed.TotalMilliseconds;
        var after = Query<JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION>(JobObjectBasicAndIoAccountingInformation);
        if (rootProcess != IntPtr.Zero) GetExitCodeProcess(rootProcess, out rootExit);
        // The job is empty before the wall comes down (an ephemeral wall's ACEs and profile go; a named one stays for the next boot).
        string cleanup = wall != null ? wall.Close(wallEphemeral) : null;
        Emit("{\"type\":\"exit\",\"reason\":\"" + reason + "\",\"rootExit\":" + rootExit + ",\"seen\":" + after.TotalProcesses
            + ",\"teardownMs\":" + ms.ToString("0.00", CultureInfo.InvariantCulture) + ",\"survivors\":" + after.ActiveProcesses
            + (cleanup != null ? ",\"wallCleanup\":\"" + Esc(cleanup) + "\"" : "") + "}");
        CloseHandle(job);
        Environment.Exit(reason == "root-exit" ? (int)rootExit : 0);
    }

    static int IntField(string line, string name, int fallback)
    {
        var m = Regex.Match(line, "\"" + name + "\"\\s*:\\s*(-?\\d+)");
        int v;
        return m.Success && int.TryParse(m.Groups[1].Value, out v) ? v : fallback;
    }

    static void ControlLoop()
    {
        var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        string line;
        while ((line = stdin.ReadLine()) != null)
        {
            var m = Regex.Match(line, "\"cmd\"\\s*:\\s*\"(\\w+)\"");
            if (!m.Success) continue;
            string cmd = m.Groups[1].Value;
            if (cmd == "kill") { Teardown("killed"); return; }
            if (cmd == "limits")
            {
                int err = ApplyLimits(IntField(line, "cpuPct", cpuPct), IntField(line, "ramMb", (int)ramMb));
                Emit("{\"type\":\"limits\",\"ok\":" + (err == 0 ? "true" : "false") + ",\"cpuPct\":" + cpuPct + ",\"ramMb\":" + ramMb + ",\"err\":" + err + "}");
            }
            else if (cmd == "suspend" || cmd == "resume")
                Emit("{\"type\":\"" + cmd + "\",\"count\":" + SuspendAll(cmd == "suspend") + "}");
            else if (cmd == "killpid")
            {
                int pid = IntField(line, "pid", 0);
                Emit("{\"type\":\"killpid\",\"pid\":" + pid + ",\"ok\":" + (pid > 0 && KillPid(pid) ? "true" : "false") + "}");
            }
            else if (cmd == "tick") Tick();
        }
        Teardown("stdin-closed");
    }

    static IntPtr OpenInheritable(string path, bool append)
    {
        var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };
        // GENERIC_READ|GENERIC_WRITE for NUL, FILE_APPEND_DATA|SYNCHRONIZE semantics via GENERIC_WRITE + seek-to-end for logs.
        IntPtr h = CreateFileW(path, append ? 0x40000000u : 0xC0000000u, 3, ref sa, append ? 4u : 3u, 0x80, IntPtr.Zero);
        if (append && h != INVALID_HANDLE_VALUE) SetFilePointer(h, 0, IntPtr.Zero, 2);
        return h;
    }

    static int Main(string[] args)
    {
        string cwd = Environment.CurrentDirectory;
        string log = null;
        int intervalMs = 1000;
        int cmdStart = -1;
        bool walled = false;
        string wallName = null;
        var rw = new List<string>();
        var ro = new List<string>();
        string temp = null;
        string user = null, credFile = null, grantSid = null;
        bool checkCred = false, shim = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--") { cmdStart = i + 1; break; }
            if (args[i] == "--user" && i + 1 < args.Length) { user = args[++i]; continue; }
            if (args[i] == "--cred-file" && i + 1 < args.Length) { credFile = args[++i]; continue; }
            if (args[i] == "--check-cred") { checkCred = true; continue; }
            if (args[i] == "--shim") { shim = true; continue; }
            if (args[i] == "--grant-sid" && i + 1 < args.Length) { grantSid = args[++i]; continue; }
            if (args[i] == "--cpu-pct" && i + 1 < args.Length) int.TryParse(args[++i], out cpuPct);
            else if (args[i] == "--ram-mb" && i + 1 < args.Length) long.TryParse(args[++i], out ramMb);
            else if (args[i] == "--cwd" && i + 1 < args.Length) cwd = args[++i];
            else if (args[i] == "--log" && i + 1 < args.Length) log = args[++i];
            else if (args[i] == "--interval-ms" && i + 1 < args.Length) int.TryParse(args[++i], out intervalMs);
            else if (args[i] == "--wall") walled = true;
            else if (args[i] == "--wall-name" && i + 1 < args.Length) wallName = args[++i];
            else if (args[i] == "--wall-ephemeral") wallEphemeral = true;
            else if (args[i] == "--rw" && i + 1 < args.Length) rw.Add(args[++i]);
            else if (args[i] == "--ro" && i + 1 < args.Length) ro.Add(args[++i]);
            else if (args[i] == "--temp" && i + 1 < args.Length) temp = args[++i];
        }
        if (checkCred)
        {
            if (credFile == null) { Console.Error.WriteLine("pc-sandbox-supervisor: --check-cred needs --cred-file"); return 2; }
            return AgentUser.CheckCred(credFile, user);
        }
        if (cmdStart < 0 || cmdStart >= args.Length)
        {
            Console.Error.WriteLine("Usage: pc-sandbox-supervisor.exe --cpu-pct <5..100> --ram-mb <MB> [--cwd <dir>] [--log <file>] [--interval-ms <ms>] [--wall [--wall-name <name>] [--wall-ephemeral] [--rw <dir>]... [--ro <dir>]... [--temp <dir>]] [--user <name> --cred-file <file>] -- <cmd...>");
            return 2;
        }
        string cmdLine = string.Join(" ", args, cmdStart, args.Length - cmdStart);
        if (shim)
        {
            if (grantSid == null) { Console.Error.WriteLine("pc-sandbox-supervisor: --shim needs --grant-sid"); return 2; }
            return AgentUser.Shim(grantSid, cmdLine);
        }
        if (!walled && (rw.Count > 0 || ro.Count > 0 || temp != null || wallName != null))
        {
            Console.Error.WriteLine("pc-sandbox-supervisor: --rw/--ro/--temp/--wall-name only mean something with --wall");
            return 2;
        }
        if (user != null && walled)
        {
            Console.Error.WriteLine("pc-sandbox-supervisor: --user and --wall are two different Lock 1 walls; pick one");
            return 2;
        }
        if ((user == null) != (credFile == null))
        {
            Console.Error.WriteLine("pc-sandbox-supervisor: --user and --cred-file go together; refusing to run as " + Environment.UserName + " instead");
            return 2;
        }
        // Fail closed before any job exists: no user, profile or readable credential means nothing runs at all.
        AgentUser agent = null;
        if (user != null)
        {
            string err;
            agent = AgentUser.Open(user, credFile, out err);
            if (agent == null)
            {
                Console.Error.WriteLine("pc-sandbox-supervisor: --user " + user + ": " + err + "; refusing to run as " + Environment.UserName + " instead");
                return 6;
            }
        }
        intervalMs = Math.Max(100, intervalMs);

        job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) { Console.Error.WriteLine("pc-sandbox-supervisor: CreateJobObject failed: " + Marshal.GetLastWin32Error()); return 3; }
        port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, IntPtr.Zero, IntPtr.Zero, 1);
        SetInfo(JobObjectAssociateCompletionPortInformation, new JOBOBJECT_ASSOCIATE_COMPLETION_PORT { CompletionKey = job, CompletionPort = port });
        int limErr = ApplyLimits(cpuPct, ramMb);
        if (limErr != 0) { Console.Error.WriteLine("pc-sandbox-supervisor: SetInformationJobObject failed: " + limErr); return 3; }

        // Our own control/telemetry pipes must not leak into the job (a leaked copy would keep them open).
        for (int std = -10; std >= -12; std--) SetHandleInformation(GetStdHandle(std), HANDLE_FLAG_INHERIT, 0);
        IntPtr nul = OpenInheritable("NUL", false);
        IntPtr outH = log != null ? OpenInheritable(log, true) : nul;
        if (outH == INVALID_HANDLE_VALUE) outH = nul;
        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = nul;
        si.hStdOutput = outH;
        si.hStdError = outH;
        PROCESS_INFORMATION pi;
        var line = new StringBuilder("cmd.exe /d /s /c \"" + cmdLine + "\"");
        if (walled)
        {
            // Lock 1: same suspended launch, but with the restricted wall token; nothing runs if the wall cannot be built.
            if (wallName == null) wallName = "compute.pc-sandbox." + Process.GetCurrentProcess().Id;
            if (rw.Count == 0) rw.Add(cwd);
            string err;
            if (temp == null) temp = Path.Combine(rw[0], ".wall-temp");
            wall = Wall.Open(wallName, rw, ro, temp, out err);
            if (wall == null)
            {
                Console.Error.WriteLine("pc-sandbox-supervisor: --wall setup failed: " + err + "; refusing to run outside the wall");
                return 6;
            }
            Emit(wall.Json());
            if (!wall.CreateProcess(line, cwd, si, out pi))
            {
                int e = Marshal.GetLastWin32Error();
                Console.Error.WriteLine("pc-sandbox-supervisor: CreateProcess (wall) failed: " + e);
                wall.Close(wallEphemeral);
                return 4;
            }
        }
        else if (agent != null)
        {
            // Lock 1 (user): the agent-side shim is the root; the real command line goes after its `--`.
            string err;
            if (!agent.CreateProcess(cmdLine, cwd, si, out pi, out err))
            {
                Console.Error.WriteLine("pc-sandbox-supervisor: --user " + agent.Name + ": " + err + "; refusing to run as " + Environment.UserName + " instead");
                return 4;
            }
            Emit(agent.Json());
        }
        // Only the three std handles above are inheritable (this process's own stdin/stdout pipes are not marked inheritable).
        else if (!CreateProcessW(null, line, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, cwd, ref si, out pi))
        {
            Console.Error.WriteLine("pc-sandbox-supervisor: CreateProcess failed: " + Marshal.GetLastWin32Error());
            return 4;
        }
        if (!AssignProcessToJobObject(job, pi.hProcess))
        {
            Console.Error.WriteLine("pc-sandbox-supervisor: AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error() + "; refusing to run outside the job");
            TerminateProcess(pi.hProcess, 1);
            WaitForSingleObject(pi.hProcess, TEARDOWN_WAIT_MS);
            if (wall != null) wall.Close(wallEphemeral);
            return 5;
        }
        rootProcess = pi.hProcess;
        rootPid = pi.dwProcessId;
        ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);
        CloseHandle(nul);
        if (outH != nul) CloseHandle(outH);
        Emit("{\"type\":\"started\",\"rootPid\":" + rootPid + ",\"cpuPct\":" + cpuPct + ",\"ramMb\":" + ramMb + "}");

        var control = new Thread(ControlLoop) { IsBackground = true };
        control.Start();

        // Telemetry until the root exits; then whatever it left behind dies with the job.
        Tick();
        while (WaitForSingleObject(rootProcess, (uint)intervalMs) != 0)
        {
            if (exiting) Thread.Sleep(Timeout.Infinite);
            Tick();
        }
        Teardown("root-exit");
        return 0;
    }

    // Lock 1: a restricted copy of this process's own token (no admin needed: CreateProcessAsUser accepts a restricted
    // version of the caller's primary token). Every access check then runs twice, once for the owner's normal groups and once
    // for the restricting SIDs only: the wall SID, Everyone, BUILTIN\Users and RESTRICTED. Neither the owner's user SID nor his
    // logon SID is in that list, so the owner's processes (DACL: user, SYSTEM, logon SID) and his profile tree (DACL: user,
    // SYSTEM, Administrators) fail the second check with ERROR_ACCESS_DENIED. --rw / --ro dirs get an inheritable ACE for
    // the wall SID. Loopback is ordinary TCP (no AppContainer network isolation), so the host reaches the server and the
    // server reaches CLIProxyAPI. Why not an AppContainer here (measured 2026-12-09 on this PC, non-admin): Node/Electron
    // die at `lstat C:\` (C:\ grants packages only via isolatedWin32-* capabilities, which CreateProcess refuses for a
    // plain AppContainer with ERROR_INVALID_PARAMETER 87); loopback is dropped both ways (host->container and
    // container->127.0.0.1:8317 time out); CheckNetIsolation LoopbackExempt needs admin (Access Denied 5).
    sealed class Wall
    {
        const uint FILE_ALL_ACCESS = 0x001F01FF;
        const uint FILE_READ_EXECUTE = 0x001200A9; // FILE_GENERIC_READ | FILE_GENERIC_EXECUTE
        const uint FILE_READ_ATTRIBUTES_ONLY = 0x00100080; // FILE_READ_ATTRIBUTES | SYNCHRONIZE: stat, never list or read
        const uint WRITE_DAC = 0x00040000, READ_CONTROL = 0x00020000;
        const ushort SE_DACL_AUTO_INHERITED = 0x0400, SE_DACL_PROTECTED = 0x1000;
        const uint GENERIC_ALL = 0x10000000;
        const int SE_FILE_OBJECT = 1;
        const uint DACL_SECURITY_INFORMATION = 0x00000004;
        const int GRANT_ACCESS = 1;
        const int SET_ACCESS = 2;
        const int REVOKE_ACCESS = 4;
        const uint SUB_CONTAINERS_AND_OBJECTS_INHERIT = 0x3;
        const byte ACCESS_ALLOWED_ACE_TYPE = 0;
        const byte INHERITED_ACE = 0x10;
        const int TRUSTEE_IS_SID = 0;
        const uint DISABLE_MAX_PRIVILEGE = 0x1;
        const uint TOKEN_ASSIGN_PRIMARY = 0x0001, TOKEN_DUPLICATE = 0x0002, TOKEN_QUERY = 0x0008, TOKEN_ADJUST_DEFAULT = 0x0080;
        const int TokenUser = 1, TokenDefaultDacl = 6;
        // Everyone, BUILTIN\Users, RESTRICTED: what Windows grants system files, Program Files, HKCU read and RPC endpoints.
        static readonly string[] SharedRestrictingSids = { "S-1-1-0", "S-1-5-32-545", "S-1-5-12" };

        [StructLayout(LayoutKind.Sequential)]
        struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
        [StructLayout(LayoutKind.Sequential)]
        struct TRUSTEE { public IntPtr pMultipleTrustee; public int MultipleTrusteeOperation, TrusteeForm, TrusteeType; public IntPtr ptstrName; }
        [StructLayout(LayoutKind.Sequential)]
        struct EXPLICIT_ACCESS { public uint grfAccessPermissions; public int grfAccessMode; public uint grfInheritance; public TRUSTEE Trustee; }
        [StructLayout(LayoutKind.Sequential)]
        struct ACL_SIZE_INFORMATION { public uint AceCount, AclBytesInUse, AclBytesFree; }

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool ConvertStringSidToSidW(string str, out IntPtr sid);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool EqualSid(IntPtr a, IntPtr b);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool GetAce(IntPtr acl, uint index, out IntPtr ace);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool GetAclInformation(IntPtr acl, out ACL_SIZE_INFORMATION info, uint len, int cls);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint GetNamedSecurityInfoW(string name, int type, uint info, IntPtr owner, IntPtr group, out IntPtr dacl, IntPtr sacl, out IntPtr sd);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint SetNamedSecurityInfoW(string name, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint SetEntriesInAclW(uint count, [In] EXPLICIT_ACCESS[] entries, IntPtr oldAcl, out IntPtr newAcl);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool CreateRestrictedToken(IntPtr existing, uint flags, uint disableCount, IntPtr disable, uint deleteCount, IntPtr delete,
            uint restrictCount, [In] SID_AND_ATTRIBUTES[] restrict, out IntPtr newToken);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, uint len, out uint needed);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool SetTokenInformation(IntPtr token, int cls, ref IntPtr info, uint len);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder cmdLine, IntPtr procAttr, IntPtr threadAttr, bool inherit,
            uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
        [DllImport("kernel32.dll")]
        static extern IntPtr GetCurrentProcess();
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool InitializeSecurityDescriptor(IntPtr sd, uint revision);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool SetSecurityDescriptorDacl(IntPtr sd, bool present, IntPtr dacl, bool defaulted);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool GetSecurityDescriptorControl(IntPtr sd, out ushort control, out uint revision);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool SetSecurityDescriptorControl(IntPtr sd, ushort mask, ushort bits);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool SetKernelObjectSecurity(IntPtr h, uint info, IntPtr sd);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll")]
        static extern IntPtr LocalFree(IntPtr p);

        public string Name, SidString, TempDir;
        IntPtr sid;      // the wall SID (LocalAlloc'd)
        IntPtr token;    // the restricted primary token every walled process runs with
        readonly List<string> touched = new List<string>();
        readonly List<string> statOnly = new List<string>(); // ancestors given a this-folder-only read-attributes ACE
        int granted, skipped, missing;
        double grantMs;

        // A stable, made-up SID per wall name (S-1-5-21 + 4 words of SHA-256): no account, no profile, no registry entry.
        static string SidFor(string name)
        {
            byte[] h;
            using (var sha = System.Security.Cryptography.SHA256.Create()) h = sha.ComputeHash(Encoding.UTF8.GetBytes(name.ToLowerInvariant()));
            var w = new uint[4];
            for (int i = 0; i < 4; i++) w[i] = BitConverter.ToUInt32(h, i * 4);
            return "S-1-5-21-" + w[0] + "-" + w[1] + "-" + w[2] + "-" + (1000000 + w[3] % 1000000);
        }

        public static Wall Open(string name, List<string> rw, List<string> ro, string temp, out string err)
        {
            var w = new Wall { Name = name, SidString = SidFor(name) };
            err = null;
            if (!ConvertStringSidToSidW(w.SidString, out w.sid)) { err = "bad wall SID " + w.SidString; return null; }
            var sw = Stopwatch.StartNew();
            if (temp != null)
            {
                try { Directory.CreateDirectory(temp); w.TempDir = Path.GetFullPath(temp); } catch (Exception e) { err = "temp dir " + temp + ": " + e.Message; }
                if (err == null) err = w.Grant(w.TempDir, FILE_ALL_ACCESS);
            }
            if (err == null) foreach (string d in rw) { err = w.Grant(d, FILE_ALL_ACCESS); if (err != null) break; }
            if (err == null) foreach (string d in ro) { err = w.Grant(d, FILE_READ_EXECUTE); if (err != null) break; }
            w.grantMs = sw.Elapsed.TotalMilliseconds;
            if (err == null) err = w.MakeToken();
            if (err != null) { w.Close(true); return null; }
            return w;
        }

        public string Json()
        {
            return "{\"type\":\"wall\",\"kind\":\"restricted-token\",\"name\":\"" + Esc(Name) + "\",\"sid\":\"" + Esc(SidString) + "\",\"granted\":" + granted
                + ",\"skipped\":" + skipped + ",\"missing\":" + missing + ",\"ancestors\":" + statOnly.Count + ",\"grantMs\":" + grantMs.ToString("0.0", CultureInfo.InvariantCulture)
                + ",\"temp\":\"" + Esc(TempDir) + "\"}";
        }

        string MakeToken()
        {
            IntPtr self;
            if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT, out self))
                return "OpenProcessToken failed: " + Marshal.GetLastWin32Error();
            var owned = new List<IntPtr>();
            try
            {
                var restrict = new SID_AND_ATTRIBUTES[SharedRestrictingSids.Length + 1];
                restrict[0].Sid = sid;
                for (int i = 0; i < SharedRestrictingSids.Length; i++)
                {
                    IntPtr p;
                    if (!ConvertStringSidToSidW(SharedRestrictingSids[i], out p)) return "bad SID " + SharedRestrictingSids[i];
                    owned.Add(p);
                    restrict[i + 1].Sid = p;
                }
                // DISABLE_MAX_PRIVILEGE: every privilege but SeChangeNotify (bypass traverse checking) is gone.
                if (!CreateRestrictedToken(self, DISABLE_MAX_PRIVILEGE, 0, IntPtr.Zero, 0, IntPtr.Zero, (uint)restrict.Length, restrict, out token))
                    return "CreateRestrictedToken failed: " + Marshal.GetLastWin32Error();

                // Objects the walled processes create (their own processes, threads, pipes) must pass the restricted check
                // too, so the default DACL names the wall SID next to the owner (who supervises) and SYSTEM.
                uint need;
                GetTokenInformation(self, TokenUser, IntPtr.Zero, 0, out need);
                IntPtr userBuf = Marshal.AllocHGlobal((int)need);
                try
                {
                    if (!GetTokenInformation(self, TokenUser, userBuf, need, out need)) return "GetTokenInformation(TokenUser) failed: " + Marshal.GetLastWin32Error();
                    IntPtr system;
                    if (!ConvertStringSidToSidW("S-1-5-18", out system)) return "bad SYSTEM SID";
                    owned.Add(system);
                    var ea = new EXPLICIT_ACCESS[3];
                    IntPtr[] who = { Marshal.ReadIntPtr(userBuf), system, sid };
                    for (int i = 0; i < 3; i++)
                    {
                        ea[i].grfAccessPermissions = GENERIC_ALL;
                        ea[i].grfAccessMode = SET_ACCESS;
                        ea[i].Trustee.TrusteeForm = TRUSTEE_IS_SID;
                        ea[i].Trustee.ptstrName = who[i];
                    }
                    IntPtr dacl;
                    uint rc = SetEntriesInAclW(3, ea, IntPtr.Zero, out dacl);
                    if (rc != 0) return "SetEntriesInAcl(default DACL) failed: " + rc;
                    try
                    {
                        if (!SetTokenInformation(token, TokenDefaultDacl, ref dacl, (uint)IntPtr.Size))
                            return "SetTokenInformation(TokenDefaultDacl) failed: " + Marshal.GetLastWin32Error();
                    }
                    finally { LocalFree(dacl); }
                }
                finally { Marshal.FreeHGlobal(userBuf); }
                return null;
            }
            finally
            {
                foreach (IntPtr p in owned) LocalFree(p);
                CloseHandle(self);
            }
        }

        // A missing allowlist dir is skipped (not every PC has ~/.cargo); an ACL we cannot write is an error.
        string Grant(string dir, uint access)
        {
            string path;
            try { path = Path.GetFullPath(dir); } catch (Exception e) { return "bad path " + dir + ": " + e.Message; }
            if (!Directory.Exists(path) && !File.Exists(path)) { missing++; return null; }
            IntPtr oldDacl, sd;
            uint rc = GetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, out oldDacl, IntPtr.Zero, out sd);
            if (rc != 0) return "read ACL of " + path + " failed: " + rc;
            try
            {
                if (!touched.Contains(path)) touched.Add(path);
                // Already there from an earlier boot: skip SetNamedSecurityInfo, which would re-walk the whole tree.
                if (HasAce(oldDacl, access)) skipped++;
                else
                {
                    rc = SetAce(path, oldDacl, GRANT_ACCESS, access);
                    if (rc != 0) return "grant on " + path + " failed: " + rc;
                    granted++;
                }
                return StatAncestors(path);
            }
            finally { LocalFree(sd); }
        }

        // True when the DACL holds an explicit, inheritable (or, on a file, plain) allow ACE for the wall SID covering `access`.
        bool HasAce(IntPtr dacl, uint access, bool inheritable = true)
        {
            if (dacl == IntPtr.Zero) return false;
            ACL_SIZE_INFORMATION info;
            if (!GetAclInformation(dacl, out info, (uint)Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2)) return false;
            for (uint i = 0; i < info.AceCount; i++)
            {
                IntPtr ace;
                if (!GetAce(dacl, i, out ace)) continue;
                byte type = Marshal.ReadByte(ace, 0), flags = Marshal.ReadByte(ace, 1);
                if (type != ACCESS_ALLOWED_ACE_TYPE || (flags & INHERITED_ACE) != 0) continue;
                if (inheritable != ((flags & 0x3) != 0)) continue;
                uint mask = (uint)Marshal.ReadInt32(ace, 4);
                if ((mask & access) == access && EqualSid(IntPtr.Add(ace, 8), sid)) return true;
            }
            return false;
        }

        uint SetAce(string path, IntPtr oldDacl, int mode, uint access)
        {
            var ea = new EXPLICIT_ACCESS[1];
            ea[0].grfAccessPermissions = access;
            ea[0].grfAccessMode = mode;
            ea[0].grfInheritance = mode == GRANT_ACCESS && Directory.Exists(path) ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : 0;
            ea[0].Trustee.TrusteeForm = TRUSTEE_IS_SID;
            ea[0].Trustee.ptstrName = sid;
            IntPtr newDacl;
            uint rc = SetEntriesInAclW(1, ea, oldDacl, out newDacl);
            if (rc != 0) return rc;
            try { return SetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, newDacl, IntPtr.Zero); }
            finally { LocalFree(newDacl); }
        }

        // Node's fs.realpathSync lstat()s every ancestor of every path it loads. Inside the profile the parents of an allowlisted
        // dir (AppData, AppData\Local, ...) give the wall nothing, so each gets a this-folder-only FILE_READ_ATTRIBUTES ACE:
        // stat works, listing and reading still fail. The profile root itself is never touched (C:\Users already lets
        // Users list it), and nothing outside the profile needs it (Users can read C:\, Program Files, ...).
        string StatAncestors(string path)
        {
            string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile).TrimEnd('\\');
            string dir = Path.GetDirectoryName(path.TrimEnd('\\'));
            while (dir != null && dir.Length > profile.Length && dir.StartsWith(profile + "\\", StringComparison.OrdinalIgnoreCase))
            {
                if (!statOnly.Exists(x => string.Equals(x, dir, StringComparison.OrdinalIgnoreCase)))
                {
                    uint rc = EditOne(dir, GRANT_ACCESS, FILE_READ_ATTRIBUTES_ONLY);
                    if (rc != 0) return "stat-only ACE on " + dir + " failed: " + rc;
                    statOnly.Add(dir);
                }
                dir = Path.GetDirectoryName(dir);
            }
            return null;
        }

        // Adds (non-inheritable) or revokes the wall ACE on exactly one object, with no propagation to its children.
        uint EditOne(string path, int mode, uint access)
        {
            IntPtr oldDacl, sd;
            uint rc = GetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, out oldDacl, IntPtr.Zero, out sd);
            if (rc != 0) return rc;
            IntPtr newDacl = IntPtr.Zero, abs = IntPtr.Zero, h = INVALID_HANDLE_VALUE;
            try
            {
                if (mode == GRANT_ACCESS && HasAce(oldDacl, access, false)) return 0;
                var ea = new EXPLICIT_ACCESS[1];
                ea[0].grfAccessPermissions = access;
                ea[0].grfAccessMode = mode;
                ea[0].grfInheritance = 0;
                ea[0].Trustee.TrusteeForm = TRUSTEE_IS_SID;
                ea[0].Trustee.ptstrName = sid;
                rc = SetEntriesInAclW(1, ea, oldDacl, out newDacl);
                if (rc != 0) return rc;
                ushort control; uint rev;
                GetSecurityDescriptorControl(sd, out control, out rev);
                abs = Marshal.AllocHGlobal(64);
                if (!InitializeSecurityDescriptor(abs, 1) || !SetSecurityDescriptorDacl(abs, true, newDacl, false)) return (uint)Marshal.GetLastWin32Error();
                ushort keep = (ushort)(control & (SE_DACL_AUTO_INHERITED | SE_DACL_PROTECTED));
                SetSecurityDescriptorControl(abs, SE_DACL_AUTO_INHERITED | SE_DACL_PROTECTED, keep);
                h = CreateFileW(path, WRITE_DAC | READ_CONTROL, 7, IntPtr.Zero, 3, 0x02000000 /* FILE_FLAG_BACKUP_SEMANTICS */, IntPtr.Zero);
                if (h == INVALID_HANDLE_VALUE) return (uint)Marshal.GetLastWin32Error();
                return SetKernelObjectSecurity(h, DACL_SECURITY_INFORMATION, abs) ? 0u : (uint)Marshal.GetLastWin32Error();
            }
            finally
            {
                if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
                if (abs != IntPtr.Zero) Marshal.FreeHGlobal(abs);
                if (newDacl != IntPtr.Zero) LocalFree(newDacl);
                LocalFree(sd);
            }
        }

        public bool CreateProcess(StringBuilder line, string cwd, STARTUPINFO si, out PROCESS_INFORMATION pi)
        {
            IntPtr env = EnvBlock(TempDir);
            try
            {
                return CreateProcessAsUserW(token, null, line, IntPtr.Zero, IntPtr.Zero, true,
                    CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, env, cwd, ref si, out pi);
            }
            finally { Marshal.FreeHGlobal(env); }
        }

        // The owner's environment with TEMP/TMP moved into the wall's own folder (the owner's %TEMP% is off limits).
        static IntPtr EnvBlock(string temp)
        {
            var vars = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables()) vars[(string)e.Key] = (string)e.Value;
            if (temp != null) { vars["TEMP"] = temp; vars["TMP"] = temp; }
            var sb = new StringBuilder();
            foreach (var kv in vars) sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            if (vars.Count == 0) sb.Append('\0');
            return Marshal.StringToHGlobalUni(sb.ToString());
        }

        // Ephemeral: revoke every ACE for the wall SID. Named: keep them so the next boot skips the tree walk.
        public string Close(bool ephemeral)
        {
            var problems = new List<string>();
            if (ephemeral && sid != IntPtr.Zero)
            {
                foreach (string path in touched)
                {
                    IntPtr oldDacl, sd;
                    uint rc = GetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, out oldDacl, IntPtr.Zero, out sd);
                    if (rc == 0) { rc = SetAce(path, oldDacl, REVOKE_ACCESS, 0); LocalFree(sd); }
                    if (rc != 0) problems.Add("revoke " + path + " rc=" + rc);
                }
                foreach (string dir in statOnly)
                {
                    uint rc = EditOne(dir, REVOKE_ACCESS, 0);
                    if (rc != 0) problems.Add("revoke " + dir + " rc=" + rc);
                }
            }
            touched.Clear();
            statOnly.Clear();
            if (token != IntPtr.Zero) { CloseHandle(token); token = IntPtr.Zero; }
            if (sid != IntPtr.Zero) { LocalFree(sid); sid = IntPtr.Zero; }
            return problems.Count == 0 ? (ephemeral ? "removed" : "kept") : string.Join("; ", problems.ToArray());
        }
    }

    // Lock 1 (--user): see the header. The credential file is written by setup-agent-user.ps1 with the same entropy:
    // DPAPI CurrentUser over UTF-8 {"user":"<name>","password":"<32 chars, no quote or backslash>"}.
    sealed class AgentUser
    {
        const uint LOGON_WITH_PROFILE = 0x1;
        const int MAX_LOGON_CMDLINE = 1024; // CreateProcessWithLogonW's lpCommandLine limit, terminator included
        const uint TOKEN_QUERY = 0x0008, TOKEN_ADJUST_DEFAULT = 0x0080;
        const int TokenDefaultDacl = 6;
        const uint GENERIC_ALL = 0x10000000, PROCESS_ALL_ACCESS = 0x001FFFFF;
        const int SE_KERNEL_OBJECT = 6;
        const uint DACL_SECURITY_INFORMATION = 0x00000004;
        const int GRANT_ACCESS = 1, TRUSTEE_IS_SID = 0;
        static readonly byte[] Entropy = Encoding.UTF8.GetBytes("compute.pc-sandbox.agent-user.v1");

        [StructLayout(LayoutKind.Sequential)]
        struct TRUSTEE { public IntPtr pMultipleTrustee; public int MultipleTrusteeOperation, TrusteeForm, TrusteeType; public IntPtr ptstrName; }
        [StructLayout(LayoutKind.Sequential)]
        struct EXPLICIT_ACCESS { public uint grfAccessPermissions; public int grfAccessMode; public uint grfInheritance; public TRUSTEE Trustee; }

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcessWithLogonW(string user, string domain, IntPtr password, uint logonFlags, string app, StringBuilder cmdLine,
            uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool LookupAccountNameW(string system, string account, byte[] sid, ref uint cbSid, StringBuilder domain, ref uint cchDomain, out int use);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool ConvertSidToStringSidW(byte[] sid, out IntPtr str);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool ConvertStringSidToSidW(string str, out IntPtr sid);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, uint len, out uint needed);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool SetTokenInformation(IntPtr token, int cls, ref IntPtr info, uint len);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint SetEntriesInAclW(uint count, [In] EXPLICIT_ACCESS[] entries, IntPtr oldAcl, out IntPtr newAcl);
        [DllImport("advapi32.dll")]
        static extern uint GetSecurityInfo(IntPtr h, int type, uint info, IntPtr owner, IntPtr group, out IntPtr dacl, IntPtr sacl, out IntPtr sd);
        [DllImport("advapi32.dll")]
        static extern uint SetSecurityInfo(IntPtr h, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
        [DllImport("kernel32.dll")]
        static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll")]
        static extern IntPtr LocalFree(IntPtr p);

        public string Name, SidString, Profile;
        string password;
        double logonMs;

        /// <summary>Decrypts the credential file with the owner's DPAPI key; null + err when it is missing, foreign or malformed.</summary>
        static bool ReadCred(string credFile, out string user, out string pw, out string err)
        {
            user = pw = null;
            err = null;
            if (!File.Exists(credFile)) { err = "credential file " + credFile + " is missing (run `pc-sandbox setup-user --apply`)"; return false; }
            byte[] plain;
            try { plain = System.Security.Cryptography.ProtectedData.Unprotect(File.ReadAllBytes(credFile), Entropy, System.Security.Cryptography.DataProtectionScope.CurrentUser); }
            catch (Exception e) { err = "cannot decrypt " + credFile + " with " + Environment.UserName + "'s DPAPI key (" + e.GetType().Name + ")"; return false; }
            try
            {
                string text = Encoding.UTF8.GetString(plain);
                var u = Regex.Match(text, "\"user\"\\s*:\\s*\"([^\"\\\\]+)\"");
                var p = Regex.Match(text, "\"password\"\\s*:\\s*\"([^\"\\\\]+)\"");
                if (!u.Success || !p.Success) { err = "credential file " + credFile + " has no user/password"; return false; }
                user = u.Groups[1].Value;
                pw = p.Groups[1].Value;
                return true;
            }
            finally { Array.Clear(plain, 0, plain.Length); }
        }

        /// <summary>--check-cred: proves the file round-trips without ever printing the password (only its length and a hash prefix).</summary>
        public static int CheckCred(string credFile, string expectUser)
        {
            string user, pw, err;
            if (ReadCred(credFile, out user, out pw, out err) && expectUser != null && !string.Equals(user, expectUser, StringComparison.OrdinalIgnoreCase))
                err = "credential file is for " + user + ", not " + expectUser;
            if (err != null) { Emit("{\"type\":\"cred\",\"ok\":false,\"err\":\"" + Esc(err) + "\"}"); return 6; }
            string hash;
            using (var sha = System.Security.Cryptography.SHA256.Create())
                hash = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(pw))).Replace("-", "").ToLowerInvariant().Substring(0, 16);
            Emit("{\"type\":\"cred\",\"ok\":true,\"user\":\"" + Esc(user) + "\",\"chars\":" + pw.Length + ",\"sha256\":\"" + hash + "\"}");
            return 0;
        }

        public static AgentUser Open(string name, string credFile, out string err)
        {
            string user, pw;
            if (!ReadCred(credFile, out user, out pw, out err)) return null;
            if (!string.Equals(user, name, StringComparison.OrdinalIgnoreCase)) { err = "credential file is for " + user + ", not " + name; return null; }
            // The account and its profile must already exist (setup-agent-user.ps1 -Action apply makes both).
            var sid = new byte[68];
            uint cbSid = (uint)sid.Length, cchDomain = 256;
            var domain = new StringBuilder(256);
            int use;
            if (!LookupAccountNameW(null, Environment.MachineName + "\\" + name, sid, ref cbSid, domain, ref cchDomain, out use))
            {
                err = "no local account named " + name + " (error " + Marshal.GetLastWin32Error() + "; run `pc-sandbox setup-user --apply`)";
                return null;
            }
            IntPtr s;
            if (!ConvertSidToStringSidW(sid, out s)) { err = "ConvertSidToStringSid failed: " + Marshal.GetLastWin32Error(); return null; }
            string sidString = Marshal.PtrToStringUni(s);
            LocalFree(s);
            string profile = null;
            using (var k = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\" + sidString))
                if (k != null) profile = k.GetValue("ProfileImagePath") as string;
            if (string.IsNullOrEmpty(profile) || !Directory.Exists(profile))
            {
                err = name + " (" + sidString + ") has no profile yet (run `pc-sandbox setup-user --apply`, which logs it on once)";
                return null;
            }
            return new AgentUser { Name = name, SidString = sidString, Profile = profile, password = pw };
        }

        public string Json()
        {
            return "{\"type\":\"user\",\"name\":\"" + Esc(Name) + "\",\"sid\":\"" + Esc(SidString) + "\",\"profile\":\"" + Esc(Profile)
                + "\",\"logonMs\":" + logonMs.ToString("0.0", CultureInfo.InvariantCulture) + "}";
        }

        /// <summary>One argument, quoted by CommandLineToArgvW rules (the shim gets the whole command line back intact).</summary>
        static string QuoteArg(string a)
        {
            var b = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in a)
            {
                if (c == '\\') { slashes++; continue; }
                b.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
                slashes = 0;
                b.Append(c);
            }
            b.Append('\\', slashes * 2);
            return b.Append('"').ToString();
        }

        /// <summary>This process's environment with the profile variables moved to the agent's own profile.</summary>
        IntPtr EnvBlock()
        {
            var vars = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables()) vars[(string)e.Key] = (string)e.Value;
            foreach (string k in new[] { "OneDrive", "OneDriveConsumer", "OneDriveCommercial" }) vars.Remove(k); // the owner's, and walled off anyway
            vars["USERPROFILE"] = Profile;
            vars["HOMEDRIVE"] = Profile.Substring(0, 2);
            vars["HOMEPATH"] = Profile.Substring(2);
            if (vars.ContainsKey("HOME")) vars["HOME"] = Profile;
            vars["APPDATA"] = Path.Combine(Profile, "AppData", "Roaming");
            vars["LOCALAPPDATA"] = Path.Combine(Profile, "AppData", "Local");
            vars["TEMP"] = vars["TMP"] = Path.Combine(Profile, "AppData", "Local", "Temp");
            vars["USERNAME"] = Name;
            vars["USERDOMAIN"] = Environment.MachineName;
            var sb = new StringBuilder();
            foreach (var kv in vars) sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            sb.Append('\0');
            return Marshal.StringToHGlobalUni(sb.ToString());
        }

        static string Hint(int e)
        {
            switch (e)
            {
                case 1326: return " (wrong password: rerun `pc-sandbox setup-user --apply` to reset it and the credential file)";
                case 1331: return " (the account is disabled)";
                case 1385: return " (the account may not log on this way: SeInteractiveLogonRight is missing or denied)";
                case 1058: return " (the Secondary Logon service, seclogon, is disabled)";
                case 267: return " (the agent cannot open the working directory)";
                default: return "";
            }
        }

        public bool CreateProcess(string cmdLine, string cwd, STARTUPINFO si, out PROCESS_INFORMATION pi, out string err)
        {
            err = null;
            pi = default(PROCESS_INFORMATION);
            string self = System.Reflection.Assembly.GetExecutingAssembly().Location;
            string me = System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
            var line = new StringBuilder("\"" + self + "\" --shim --grant-sid " + me + " -- " + QuoteArg(cmdLine));
            if (line.Length >= MAX_LOGON_CMDLINE) { err = "command line is " + line.Length + " chars; CreateProcessWithLogonW takes at most " + (MAX_LOGON_CMDLINE - 1); return false; }
            IntPtr env = EnvBlock();
            IntPtr pw = Marshal.StringToHGlobalUni(password);
            password = null;
            var sw = Stopwatch.StartNew();
            bool ok;
            int e;
            try
            {
                ok = CreateProcessWithLogonW(Name, ".", pw, LOGON_WITH_PROFILE, null, line, CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, env, cwd, ref si, out pi);
                e = Marshal.GetLastWin32Error();
            }
            finally
            {
                Marshal.ZeroFreeGlobalAllocUnicode(pw);
                Marshal.FreeHGlobal(env);
            }
            logonMs = sw.Elapsed.TotalMilliseconds;
            if (!ok) err = "CreateProcessWithLogonW failed: " + e + Hint(e);
            return ok;
        }

        static EXPLICIT_ACCESS[] Grant(IntPtr sid, uint access)
        {
            var ea = new EXPLICIT_ACCESS[1];
            ea[0].grfAccessPermissions = access;
            ea[0].grfAccessMode = GRANT_ACCESS;
            ea[0].Trustee.TrusteeForm = TRUSTEE_IS_SID;
            ea[0].Trustee.ptstrName = sid;
            return ea;
        }

        /// <summary>Adds `sidString` to this process's DACL and to its token's default DACL (so to every process, thread and pipe it creates).</summary>
        static string GrantSelf(string sidString)
        {
            IntPtr sid;
            if (!ConvertStringSidToSidW(sidString, out sid)) return "bad SID " + sidString;
            try
            {
                IntPtr tok;
                if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_DEFAULT, out tok)) return "OpenProcessToken failed: " + Marshal.GetLastWin32Error();
                try
                {
                    uint need;
                    GetTokenInformation(tok, TokenDefaultDacl, IntPtr.Zero, 0, out need);
                    IntPtr buf = Marshal.AllocHGlobal((int)Math.Max(need, (uint)IntPtr.Size));
                    try
                    {
                        if (!GetTokenInformation(tok, TokenDefaultDacl, buf, need, out need)) return "GetTokenInformation(TokenDefaultDacl) failed: " + Marshal.GetLastWin32Error();
                        IntPtr oldDacl = Marshal.ReadIntPtr(buf);
                        if (oldDacl == IntPtr.Zero) return "the token has no default DACL";
                        IntPtr newDacl;
                        uint rc = SetEntriesInAclW(1, Grant(sid, GENERIC_ALL), oldDacl, out newDacl);
                        if (rc != 0) return "SetEntriesInAcl(default DACL) failed: " + rc;
                        try
                        {
                            if (!SetTokenInformation(tok, TokenDefaultDacl, ref newDacl, (uint)IntPtr.Size)) return "SetTokenInformation(TokenDefaultDacl) failed: " + Marshal.GetLastWin32Error();
                        }
                        finally { LocalFree(newDacl); }
                    }
                    finally { Marshal.FreeHGlobal(buf); }
                }
                finally { CloseHandle(tok); }

                IntPtr pDacl, sd;
                uint r = GetSecurityInfo(GetCurrentProcess(), SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, out pDacl, IntPtr.Zero, out sd);
                if (r != 0) return "GetSecurityInfo(process) failed: " + r;
                try
                {
                    IntPtr nd;
                    r = SetEntriesInAclW(1, Grant(sid, PROCESS_ALL_ACCESS), pDacl, out nd);
                    if (r != 0) return "SetEntriesInAcl(process) failed: " + r;
                    try
                    {
                        r = SetSecurityInfo(GetCurrentProcess(), SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, nd, IntPtr.Zero);
                        if (r != 0) return "SetSecurityInfo(process) failed: " + r;
                    }
                    finally { LocalFree(nd); }
                }
                finally { LocalFree(sd); }
                return null;
            }
            finally { LocalFree(sid); }
        }

        /// <summary>--shim: the agent-side root. Grants the supervisor, then runs the command with its std handles and returns its exit code.</summary>
        public static int Shim(string grantSid, string cmdLine)
        {
            string err = GrantSelf(grantSid);
            if (err != null) { Console.Error.WriteLine("pc-sandbox-supervisor --shim: " + err + "; refusing to run what the supervisor could not watch"); return 7; }
            var si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = STARTF_USESTDHANDLES;
            var std = new IntPtr[3];
            IntPtr nul = IntPtr.Zero;
            for (int i = 0; i < 3; i++)
            {
                IntPtr h = GetStdHandle(-10 - i);
                if (h == IntPtr.Zero || h == INVALID_HANDLE_VALUE || !SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
                {
                    if (nul == IntPtr.Zero) nul = OpenInheritable("NUL", false);
                    h = nul;
                }
                std[i] = h;
            }
            si.hStdInput = std[0];
            si.hStdOutput = std[1];
            si.hStdError = std[2];
            PROCESS_INFORMATION pi;
            if (!CreateProcessW(null, new StringBuilder("cmd.exe /d /s /c \"" + cmdLine + "\""), IntPtr.Zero, IntPtr.Zero, true, CREATE_NO_WINDOW, IntPtr.Zero, null, ref si, out pi))
            {
                Console.Error.WriteLine("pc-sandbox-supervisor --shim: CreateProcess failed: " + Marshal.GetLastWin32Error());
                return 4;
            }
            CloseHandle(pi.hThread);
            WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
            uint code;
            GetExitCodeProcess(pi.hProcess, out code);
            return (int)code;
        }
    }
}
