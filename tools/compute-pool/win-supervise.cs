// win-supervise.exe — the Windows half of compute's event-driven job supervisor (supervise.mjs drives it; build-supervise.cmd builds it).
//
// Runs one command line inside a fresh Job Object (KILL_ON_JOB_CLOSE, DIE_ON_UNHANDLED_EXCEPTION, no breakaway, Normal
// priority, never a priority or CPU cap) tied to an I/O completion port, and reports everything as JSON lines on stdout:
//   {"t":"started","pid":N,"priority":32}            the root is running (resumed after it was put in the job)
//   {"t":"o","b":"<base64>"} / {"t":"e","b":...}      the job's stdout / stderr bytes, as they arrive
//   {"t":"proc","pid":N,"name":"x.exe"}               a process joined the job (JOB_OBJECT_MSG_NEW_PROCESS, event-driven)
//   {"t":"crash","pid":N,"name":"x.exe","code":N}     a process in the job died on an exception (JOB_OBJECT_MSG_ABNORMAL_EXIT_PROCESS)
//   {"t":"stat","cpu":<100ns>,"io":<bytes>,"active":N,"mem":<bytes>} aggregate job CPU (user+kernel), I/O transfer bytes and
//                                                     working set of every process in the job (re-read every 2 s), every --stat-ms
//   {"t":"exit","reason":"root-exit|killed:<why>|stdin-closed","rootExit":N,"teardownMs":F,"survivors":N,"seen":N,"pipeHeld":bool,
//    "acct":{"user":<100ns>,"kernel":<100ns>,"procs":N,"peakMem":<bytes>,"read":<bytes>,"write":<bytes>}}
//       acct is the Job Object's own accounting for the whole tree (JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION,
//       PeakJobMemoryUsed), so processes that came and went inside the job are counted too.
// stdin takes control lines: `kill <why>` tears the whole job down now; `detach <logfile>` stops forwarding output to
// stdout (it goes to the log), ignores stdin from then on and keeps the job until its root exits. stdin EOF (the
// caller died) is `kill`, so no caller ever leaves a job behind.
// --wait-start instead of --cmdline: the process and its Job Object are ready before the command is known (the caller
// starts it while placement runs); stdin then brings `env`, `cwd` and `start` lines first (see Main), and ending stdin
// before `start` is {"t":"exit","reason":"not-started"} with nothing run.
// --watch-ancestors <pid> is a second, separate use (caller.mjs): no job; it prints {"t":"gone",...} when an ancestor of
// <pid> exits while <pid> still runs, so a compute run whose caller was killed without a signal stops (see WatchAncestors).
// The moment the root process exits the whole job is terminated (TerminateJobObject + JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO
// on the port): detached grandchildren (`start /b`, conhost, stray helpers) never hold the output pipes open.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class WinSupervise
{
    const int JobObjectBasicProcessIdList = 3;
    const int JobObjectAssociateCompletionPortInformation = 7;
    const int JobObjectBasicAndIoAccountingInformation = 8;
    const int JobObjectExtendedLimitInformation = 9;
    const int JobObjectCpuRateControlInformation = 15;
    const uint JOB_OBJECT_LIMIT_PRIORITY_CLASS = 0x00000020;
    const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
    const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x00000400;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    const uint JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x00000001;
    const uint JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x00000004;
    const uint JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO = 4;
    const uint JOB_OBJECT_MSG_NEW_PROCESS = 6;
    const uint JOB_OBJECT_MSG_ABNORMAL_EXIT_PROCESS = 8;
    const uint CREATE_SUSPENDED = 0x00000004;
    const uint CREATE_NO_WINDOW = 0x08000000;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const uint NORMAL_PRIORITY_CLASS = 0x00000020;
    const uint BELOW_NORMAL_PRIORITY_CLASS = 0x00004000;
    const int ProcessIoPriority = 33;
    const int IoPriorityLow = 1;
    const int STARTF_USESTDHANDLES = 0x00000100;
    const uint HANDLE_FLAG_INHERIT = 0x00000001;
    const uint PROCESS_SET_INFORMATION = 0x0200;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const uint SEM_FAILCRITICALERRORS = 0x0001, SEM_NOGPFAULTERRORBOX = 0x0002;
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

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_MEMORY_COUNTERS
    {
        public uint cb, PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage,
            QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage;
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
    static extern IntPtr CreateIoCompletionPort(IntPtr fileHandle, IntPtr existingPort, IntPtr key, uint threads);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetQueuedCompletionStatus(IntPtr port, out uint bytes, out IntPtr key, out IntPtr overlapped, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool PostQueuedCompletionStatus(IntPtr port, uint bytes, IntPtr key, IntPtr overlapped);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, StringBuilder cmdLine, IntPtr procAttr, IntPtr threadAttr, bool inherit, uint flags,
        IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SECURITY_ATTRIBUTES sa, uint size);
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
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageNameW(IntPtr h, uint flags, StringBuilder name, ref uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint GetPriorityClass(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
    [DllImport("kernel32.dll")]
    static extern uint SetErrorMode(uint mode);
    [DllImport("kernel32.dll", EntryPoint = "K32GetProcessMemoryInfo", SetLastError = true)]
    static extern bool GetProcessMemoryInfo(IntPtr h, out PROCESS_MEMORY_COUNTERS counters, uint cb);
    [DllImport("ntdll.dll")]
    static extern int NtSetInformationProcess(IntPtr processHandle, int processInformationClass, ref int processInformation, int processInformationLength);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr processHandle, int processInformationClass, out int processInformation, int processInformationLength, out int returnLength);

    // --watch-ancestors: the toolhelp snapshot names each process's parent; one wait on every ancestor's handle.
    const uint TH32CS_SNAPPROCESS = 0x00000002;
    const uint SYNCHRONIZE = 0x00100000;
    const uint WAIT_OBJECT_0 = 0, INFINITE = 0xFFFFFFFF;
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
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W e);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr h, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint ms);

    static IntPtr job, port, rootProcess;
    static int rootPid;
    static readonly object gate = new object();
    static Stream stdout;
    // One reader for all of stdin: the --wait-start lines and then the control lines, so nothing buffered is lost between them.
    static StreamReader input;
    static FileStream detachLog;
    static volatile bool detached;
    static string killReason;
    static readonly IntPtr KILL_KEY = new IntPtr(-2), ROOT_KEY = new IntPtr(-3);
    static readonly Dictionary<int, string> names = new Dictionary<int, string>();

    static void Emit(string json)
    {
        byte[] b = Encoding.UTF8.GetBytes(json + "\n");
        lock (gate)
        {
            if (detached) return;
            try { stdout.Write(b, 0, b.Length); stdout.Flush(); } catch { }
        }
    }

    static string Esc(string s)
    {
        var sb = new StringBuilder();
        foreach (char c in s ?? "")
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.ToString();
    }

    static T Query<T>(int cls) where T : struct
    {
        int size = Marshal.SizeOf(typeof(T));
        IntPtr p = Marshal.AllocHGlobal(size);
        try
        {
            QueryInformationJobObject(job, cls, p, (uint)size, IntPtr.Zero);
            return (T)Marshal.PtrToStructure(p, typeof(T));
        }
        finally { Marshal.FreeHGlobal(p); }
    }

    static bool SetInfo<T>(int cls, T value) where T : struct
    {
        int size = Marshal.SizeOf(typeof(T));
        IntPtr p = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(value, p, false);
            return SetInformationJobObject(job, cls, p, (uint)size);
        }
        finally { Marshal.FreeHGlobal(p); }
    }

    static int ApplyJobCaps(int cpuPct, long ramMb, bool belowNormal)
    {
        int err = 0;
        var ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        uint flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        if (ramMb > 0)
        {
            flags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            ext.JobMemoryLimit = (UIntPtr)((ulong)Math.Max(256L, ramMb) * 1024UL * 1024UL);
        }
        if (belowNormal)
        {
            flags |= JOB_OBJECT_LIMIT_PRIORITY_CLASS;
            ext.BasicLimitInformation.PriorityClass = BELOW_NORMAL_PRIORITY_CLASS;
        }
        ext.BasicLimitInformation.LimitFlags = flags;
        if (!SetInfo(JobObjectExtendedLimitInformation, ext)) err = Marshal.GetLastWin32Error();
        if (cpuPct > 0 && cpuPct < 100)
        {
            var rate = new JOBOBJECT_CPU_RATE_CONTROL_INFORMATION();
            rate.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
            rate.CpuRate = (uint)(Math.Max(5, Math.Min(100, cpuPct)) * 100);
            if (!SetInfo(JobObjectCpuRateControlInformation, rate) && err == 0) err = Marshal.GetLastWin32Error();
        }
        return err;
    }

    static int SetLowIoPriority(IntPtr hProc)
    {
        int prio = IoPriorityLow;
        return NtSetInformationProcess(hProc, ProcessIoPriority, ref prio, 4);
    }

    static int QueryIoPriority(IntPtr hProc)
    {
        int prio, len;
        return NtQueryInformationProcess(hProc, ProcessIoPriority, out prio, 4, out len) == 0 ? prio : -1;
    }

    static void LowerPidIo(int pid)
    {
        IntPtr h = OpenProcess(PROCESS_SET_INFORMATION, false, (uint)pid);
        if (h == IntPtr.Zero) return;
        try { SetLowIoPriority(h); }
        finally { CloseHandle(h); }
    }

    static string ImageName(int pid)
    {
        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
        if (h == IntPtr.Zero) return "";
        try
        {
            var sb = new StringBuilder(1024);
            uint n = (uint)sb.Capacity;
            return QueryFullProcessImageNameW(h, 0, sb, ref n) ? Path.GetFileName(sb.ToString()) : "";
        }
        finally { CloseHandle(h); }
    }

    static void Stat()
    {
        var a = Query<JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION>(JobObjectBasicAndIoAccountingInformation);
        ulong io = a.IoInfo.ReadTransferCount + a.IoInfo.WriteTransferCount + a.IoInfo.OtherTransferCount;
        Emit("{\"t\":\"stat\",\"cpu\":" + (a.TotalUserTime + a.TotalKernelTime) + ",\"io\":" + io + ",\"active\":" + a.ActiveProcesses + ",\"total\":" + a.TotalProcesses + ",\"mem\":" + JobMemory() + "}");
    }

    static long memBytes;
    static int memAt;
    static bool memRead;
    /// <summary>Working set of every process in the job now (compute's heartbeat RSS); re-read at most every 2 s.</summary>
    static long JobMemory()
    {
        if (memRead && unchecked(Environment.TickCount - memAt) < 2000) return memBytes;
        memRead = true;
        memAt = Environment.TickCount;
        const int max = 4096;
        int size = 8 + IntPtr.Size * max;
        IntPtr p = Marshal.AllocHGlobal(size);
        long sum = 0;
        try
        {
            if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, p, (uint)size, IntPtr.Zero)) return memBytes;
            int n = Math.Min(Marshal.ReadInt32(p, 4), max);
            for (int i = 0; i < n; i++)
            {
                long pid = Marshal.ReadIntPtr(p, 8 + i * IntPtr.Size).ToInt64();
                IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)pid);
                if (h == IntPtr.Zero) continue;
                try
                {
                    PROCESS_MEMORY_COUNTERS c;
                    if (GetProcessMemoryInfo(h, out c, (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS)))) sum += (long)c.WorkingSetSize.ToUInt64();
                }
                finally { CloseHandle(h); }
            }
        }
        finally { Marshal.FreeHGlobal(p); }
        memBytes = sum;
        return sum;
    }

    /// <summary>Copies one pipe of the job to our stdout as base64 JSON lines (or to the detach log) until every writer is gone.</summary>
    static Thread Pump(IntPtr readEnd, string tag)
    {
        var t = new Thread(() =>
        {
            using (var fs = new FileStream(new SafeFileHandle(readEnd, true), FileAccess.Read, 1, false))
            {
                var buf = new byte[65536];
                int n;
                try
                {
                    while ((n = fs.Read(buf, 0, buf.Length)) > 0)
                    {
                        lock (gate)
                        {
                            if (detached)
                            {
                                if (detachLog != null) { detachLog.Write(buf, 0, n); detachLog.Flush(); }
                                continue;
                            }
                        }
                        Emit("{\"t\":\"" + tag + "\",\"b\":\"" + Convert.ToBase64String(buf, 0, n) + "\"}");
                    }
                }
                catch (IOException) { }
            }
        });
        t.IsBackground = true;
        t.Start();
        return t;
    }

    static void ControlLoop()
    {
        string line;
        while ((line = input.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.StartsWith("kill"))
            {
                killReason = line.Length > 4 ? line.Substring(5).Trim() : "kill";
                PostQueuedCompletionStatus(port, 0, KILL_KEY, IntPtr.Zero);
                return;
            }
            if (line.StartsWith("detach "))
            {
                string log = line.Substring(7).Trim();
                FileStream f = null;
                try { f = new FileStream(log, FileMode.Append, FileAccess.Write, FileShare.ReadWrite); } catch (Exception e) { Emit("{\"t\":\"detach\",\"ok\":false,\"error\":\"" + Esc(e.Message) + "\"}"); continue; }
                Emit("{\"t\":\"detach\",\"ok\":true,\"log\":\"" + Esc(log) + "\",\"pid\":" + Process.GetCurrentProcess().Id + "}");
                lock (gate) { detachLog = f; detached = true; }
                try { stdout.Close(); } catch { }
                return; // from now on only the root's exit ends the job
            }
        }
        if (detached) return;
        killReason = null;
        PostQueuedCompletionStatus(port, 0, KILL_KEY, IntPtr.Zero);
    }

    static string JsonStr(string s)
    {
        var b = new StringBuilder("\"");
        foreach (char c in s ?? "")
        {
            if (c == '"' || c == '\\') b.Append('\\').Append(c);
            else if (c < 0x20) b.AppendFormat("\\u{0:x4}", (int)c);
            else b.Append(c);
        }
        return b.Append('"').ToString();
    }

    static void Line(string json)
    {
        var bytes = Encoding.UTF8.GetBytes(json + "\n");
        var o = Console.OpenStandardOutput();
        o.Write(bytes, 0, bytes.Length);
        o.Flush();
    }

    /// <summary>
    /// --watch-ancestors &lt;pid&gt; [&lt;ancestor pid&gt;...]: waits, on the kernel's own process handles, until either &lt;pid&gt; (the compute run that
    /// started this) exits, which prints nothing, or one of its ancestors does, which prints
    /// {"t":"gone","pid":N,"name":"x.exe"}. A process killed with no handler running (a coding agent's TaskStop ends the
    /// shell, not the shim and node under it) leaves compute running with nobody reading it; this is how it learns.
    /// Only ancestors alive now are watched, and the walk stops at a parent id that a newer process reuses, one it may not
    /// open (another user's), or 63 levels (WaitForMultipleObjects takes 64 handles).
    /// Prints {"t":"watching","pids":[...],"names":[...]} once the handles are held.
    /// </summary>
    static int WatchAncestors(uint pid, List<uint> extras)
    {
        var parent = new Dictionary<uint, uint>();
        var names = new Dictionary<uint, string>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) { Console.Error.WriteLine("win-supervise: CreateToolhelp32Snapshot failed: " + Marshal.GetLastWin32Error()); return 3; }
        var e = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)) };
        for (bool ok = Process32FirstW(snap, ref e); ok; ok = Process32NextW(snap, ref e))
        {
            parent[e.th32ProcessID] = e.th32ParentProcessID;
            names[e.th32ProcessID] = e.szExeFile;
        }
        CloseHandle(snap);
        const uint access = SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION;
        IntPtr self = OpenProcess(access, false, pid);
        if (self == IntPtr.Zero) { Console.Error.WriteLine("win-supervise: cannot open pid " + pid + ": " + Marshal.GetLastWin32Error()); return 4; }
        long selfCreated, x1, x2, x3;
        GetProcessTimes(self, out selfCreated, out x1, out x2, out x3);
        var handles = new List<IntPtr> { self };
        var pids = new List<uint> { pid };
        var seen = new HashSet<uint> { pid };
        // Holds p if it is a live process made no later than `bound` (an ancestor is older than what it started); a newer
        // one reused the id of an ancestor already gone, and one already exited was gone before this run (a launcher).
        Func<uint, long, long> take = (p, bound) =>
        {
            if (handles.Count >= 64 || p <= 4 || !seen.Add(p)) return -1;
            IntPtr h = OpenProcess(access, false, p);
            if (h == IntPtr.Zero) return -1;
            long pc, y1, y2, y3;
            if (!GetProcessTimes(h, out pc, out y1, out y2, out y3) || pc > bound || WaitForSingleObject(h, 0) == WAIT_OBJECT_0)
            {
                CloseHandle(h);
                return -1;
            }
            handles.Add(h);
            pids.Add(p);
            return pc;
        };
        // The Windows parent chain, up from each seed: this process, then each extra id (Git Bash's MSYS parents, which
        // its fork leaves unlinked on the Windows side: compute's sh.exe shim names a parent that has already exited).
        Action<uint, long> walk = (start, created) =>
        {
            uint cur = start, p;
            while (parent.TryGetValue(cur, out p))
            {
                long pc = take(p, created);
                if (pc < 0) break;
                created = pc;
                cur = p;
            }
        };
        walk(pid, selfCreated);
        foreach (uint extra in extras)
        {
            long ec = take(extra, selfCreated);
            if (ec >= 0) walk(extra, ec);
        }
        var ids = new List<string>();
        var ns = new List<string>();
        for (int i = 1; i < pids.Count; i++)
        {
            ids.Add(pids[i].ToString(CultureInfo.InvariantCulture));
            string n;
            ns.Add(JsonStr(names.TryGetValue(pids[i], out n) ? n : "?"));
        }
        Line("{\"t\":\"watching\",\"pids\":[" + string.Join(",", ids.ToArray()) + "],\"names\":[" + string.Join(",", ns.ToArray()) + "]}");
        uint r = WaitForMultipleObjects((uint)handles.Count, handles.ToArray(), false, INFINITE);
        int idx = (int)(r - WAIT_OBJECT_0);
        if (idx > 0 && idx < pids.Count)
        {
            string n;
            Line("{\"t\":\"gone\",\"pid\":" + pids[idx].ToString(CultureInfo.InvariantCulture) + ",\"name\":" + JsonStr(names.TryGetValue(pids[idx], out n) ? n : "?") + "}");
        }
        return 0;
    }

    static int Main(string[] args)
    {
        if (args.Length >= 2 && args[0] == "--watch-ancestors")
        {
            uint wpid;
            var extras = new List<uint>();
            bool okArgs = uint.TryParse(args[1], out wpid);
            for (int i = 2; okArgs && i < args.Length; i++)
            {
                uint x;
                okArgs = uint.TryParse(args[i], out x);
                extras.Add(x);
            }
            if (!okArgs) { Console.Error.WriteLine("Usage: win-supervise.exe --watch-ancestors <pid> [<ancestor pid>...]"); return 2; }
            return WatchAncestors(wpid, extras);
        }
        string cwd = Environment.CurrentDirectory;
        string cmdLine = null;
        int statMs = 250;
        int cpuPct = 0;
        long ramMb = 0;
        bool belowNormal = false;
        bool bgIo = false;
        bool waitStart = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--cwd" && i + 1 < args.Length) cwd = args[++i];
            else if (args[i] == "--stat-ms" && i + 1 < args.Length) int.TryParse(args[++i], out statMs);
            else if (args[i] == "--cpu-pct" && i + 1 < args.Length) int.TryParse(args[++i], out cpuPct);
            else if (args[i] == "--ram-mb" && i + 1 < args.Length) long.TryParse(args[++i], out ramMb);
            else if (args[i] == "--below-normal") belowNormal = true;
            else if (args[i] == "--bg-io") bgIo = true;
            else if (args[i] == "--cmdline" && i + 1 < args.Length) cmdLine = args[++i];
            else if (args[i] == "--wait-start") waitStart = true;
        }
        if (cmdLine == null && !waitStart)
        {
            Console.Error.WriteLine("Usage: win-supervise.exe [--cwd <dir>] [--stat-ms <ms>] [--cpu-pct <5..100>] [--ram-mb <MB>] [--below-normal] [--bg-io] (--cmdline <full command line> | --wait-start)");
            return 2;
        }
        statMs = Math.Max(20, statMs);
        stdout = Console.OpenStandardOutput();
        input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        // Inherited by the job: a crash ends the process at once instead of parking it behind a WER "stopped working" box.
        SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);

        job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) { Console.Error.WriteLine("win-supervise: CreateJobObject failed: " + Marshal.GetLastWin32Error()); return 3; }
        port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, IntPtr.Zero, IntPtr.Zero, 1);
        SetInfo(JobObjectAssociateCompletionPortInformation, new JOBOBJECT_ASSOCIATE_COMPLETION_PORT { CompletionKey = job, CompletionPort = port });

        // --wait-start: started while the caller still places the job, so the .NET start and the job setup above are done
        // by the time it knows the command. It sends `env <base64 NAME=VALUE>`, optional `limits <cpuPct> <ramMb> <belowNormal> <bgIo>`,
        // optional `cwd <base64>` and then `start <base64 command line>`; stdin ending first means the job went elsewhere, and nothing runs.
        if (waitStart)
        {
            string line;
            while ((line = input.ReadLine()) != null)
            {
                int sp = line.IndexOf(' ');
                if (sp < 0) continue;
                string verb = line.Substring(0, sp);
                if (verb == "limits")
                {
                    string[] parts = line.Substring(sp + 1).Trim().Split(' ');
                    if (parts.Length >= 1) int.TryParse(parts[0], out cpuPct);
                    if (parts.Length >= 2) long.TryParse(parts[1], out ramMb);
                    if (parts.Length >= 3) belowNormal = parts[2] == "1";
                    if (parts.Length >= 4) bgIo = parts[3] == "1";
                    continue;
                }
                string arg;
                try { arg = Encoding.UTF8.GetString(Convert.FromBase64String(line.Substring(sp + 1).Trim())); } catch (FormatException) { continue; }
                if (verb == "env") { int eq = arg.IndexOf('='); if (eq > 0) Environment.SetEnvironmentVariable(arg.Substring(0, eq), arg.Substring(eq + 1)); }
                else if (verb == "cwd") cwd = arg;
                else if (verb == "start") { cmdLine = arg; break; }
            }
            if (cmdLine == null)
            {
                Emit("{\"t\":\"exit\",\"reason\":\"not-started\",\"rootExit\":0,\"teardownMs\":0,\"survivors\":0,\"seen\":0,\"pipeHeld\":false}");
                CloseHandle(job);
                return 0;
            }
        }
        int capErr = ApplyJobCaps(cpuPct, ramMb, belowNormal);
        if (capErr != 0) { Console.Error.WriteLine("win-supervise: SetInformationJobObject failed: " + capErr); return 3; }

        // Our own stdio must not leak into the job: a leaked copy of our stdout would keep the caller's pipe open.
        for (int std = -10; std >= -12; std--) SetHandleInformation(GetStdHandle(std), HANDLE_FLAG_INHERIT, 0);
        var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };
        IntPtr outR, outW, errR, errW;
        if (!CreatePipe(out outR, out outW, ref sa, 65536) || !CreatePipe(out errR, out errW, ref sa, 65536)) { Console.Error.WriteLine("win-supervise: CreatePipe failed: " + Marshal.GetLastWin32Error()); return 3; }
        SetHandleInformation(outR, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(errR, HANDLE_FLAG_INHERIT, 0);
        IntPtr nul = CreateFileW("NUL", 0xC0000000u, 3, ref sa, 3, 0x80, IntPtr.Zero);
        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = nul;
        si.hStdOutput = outW;
        si.hStdError = errW;
        uint prioFlag = belowNormal ? BELOW_NORMAL_PRIORITY_CLASS : NORMAL_PRIORITY_CLASS;
        PROCESS_INFORMATION pi;
        if (!CreateProcessW(null, new StringBuilder(cmdLine), IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | prioFlag, IntPtr.Zero, cwd, ref si, out pi))
        {
            int e = Marshal.GetLastWin32Error();
            Emit("{\"t\":\"exit\",\"reason\":\"spawn-failed\",\"rootExit\":127,\"error\":" + e + ",\"teardownMs\":0,\"survivors\":0,\"seen\":0,\"pipeHeld\":false}");
            return 127;
        }
        if (!AssignProcessToJobObject(job, pi.hProcess))
        {
            Console.Error.WriteLine("win-supervise: AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error() + "; refusing to run outside the job");
            TerminateProcess(pi.hProcess, 1);
            return 5;
        }
        if (bgIo) SetLowIoPriority(pi.hProcess);
        rootProcess = pi.hProcess;
        rootPid = pi.dwProcessId;
        // Only the job holds the write ends now: once every process in it is gone, the pumps see EOF.
        CloseHandle(outW);
        CloseHandle(errW);
        CloseHandle(nul);
        var pumps = new[] { Pump(outR, "o"), Pump(errR, "e") };
        ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);
        var rbExt = Query<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(JobObjectExtendedLimitInformation);
        var rbRate = Query<JOBOBJECT_CPU_RATE_CONTROL_INFORMATION>(JobObjectCpuRateControlInformation);
        int effCpuPct = (rbRate.ControlFlags & JOB_OBJECT_CPU_RATE_CONTROL_ENABLE) != 0 ? (int)(rbRate.CpuRate / 100) : 100;
        long effRamMb = (rbExt.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_JOB_MEMORY) != 0 ? (long)((ulong)rbExt.JobMemoryLimit / (1024UL * 1024UL)) : 0;
        int effIoPrio = QueryIoPriority(rootProcess);
        Emit("{\"t\":\"started\",\"pid\":" + rootPid + ",\"priority\":" + GetPriorityClass(rootProcess) + ",\"cpuPct\":" + effCpuPct + ",\"ramMb\":" + effRamMb + ",\"ioPrio\":" + effIoPrio + "}");
        new Thread(ControlLoop) { IsBackground = true }.Start();
        // The root's exit wakes the port too, so one wait covers job messages, the root ending and kill requests.
        var rootWatch = new Thread(() => { WaitForSingleObject(rootProcess, 0xFFFFFFFF); PostQueuedCompletionStatus(port, 0, ROOT_KEY, IntPtr.Zero); });
        rootWatch.IsBackground = true;
        rootWatch.Start();

        string reason = "root-exit";
        var clock = Stopwatch.StartNew();
        long nextStat = 0;
        Stat();
        nextStat = clock.ElapsedMilliseconds + statMs;
        for (;;)
        {
            long wait = Math.Max(0, nextStat - clock.ElapsedMilliseconds);
            uint msg; IntPtr key, ov;
            bool got = GetQueuedCompletionStatus(port, out msg, out key, out ov, (uint)wait);
            // A timeout dequeues nothing (key/msg are left stale): it is only the stat tick.
            if (!got && ov == IntPtr.Zero && key != KILL_KEY && key != ROOT_KEY)
            {
                Stat();
                nextStat = clock.ElapsedMilliseconds + statMs;
                continue;
            }
            if (key == KILL_KEY) { reason = killReason == null ? "stdin-closed" : "killed:" + killReason; break; }
            if (key == ROOT_KEY) break; // root exited
            if (key == job)
            {
                int pid = (int)ov.ToInt64();
                if (msg == JOB_OBJECT_MSG_NEW_PROCESS)
                {
                    if (bgIo) LowerPidIo(pid);
                    string name = ImageName(pid);
                    lock (names) names[pid] = name;
                    Emit("{\"t\":\"proc\",\"pid\":" + pid + ",\"name\":\"" + Esc(name) + "\"}");
                }
                else if (msg == JOB_OBJECT_MSG_ABNORMAL_EXIT_PROCESS)
                {
                    string name;
                    lock (names) names.TryGetValue(pid, out name);
                    Emit("{\"t\":\"crash\",\"pid\":" + pid + ",\"name\":\"" + Esc(name ?? "") + "\"}");
                }
                else if (msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) break; // the root is gone too
            }
            if (clock.ElapsedMilliseconds >= nextStat) { Stat(); nextStat = clock.ElapsedMilliseconds + statMs; }
        }

        // Teardown: one kernel call ends every process in the job; ACTIVE_PROCESS_ZERO on the port says when they are all gone.

        var sw = Stopwatch.StartNew();
        var acct = Query<JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION>(JobObjectBasicAndIoAccountingInformation);
        if (acct.ActiveProcesses > 0)
        {
            TerminateJobObject(job, reason == "root-exit" ? 0u : 1u);
            while (Query<JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION>(JobObjectBasicAndIoAccountingInformation).ActiveProcesses > 0)
            {
                uint msg; IntPtr key, ov;
                // Bounded only so a lost message cannot wedge teardown; the loop re-checks the live count each wake.
                if (GetQueuedCompletionStatus(port, out msg, out key, out ov, 50) && key == job && msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) break;
            }
        }
        double teardownMs = sw.Elapsed.TotalMilliseconds;
        // Every writer is dead, so the pumps hit EOF now; the join bound only reports a handle smuggled out of the job.
        bool pipeHeld = false;
        foreach (var p in pumps) if (!p.Join(2000)) pipeHeld = true;
        var after = Query<JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION>(JobObjectBasicAndIoAccountingInformation);
        // PeakJobMemoryUsed: the most committed (private) memory the whole job held at once; the kernel keeps it with no limit set.
        var mem = Query<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(JobObjectExtendedLimitInformation);
        uint rootExit;
        GetExitCodeProcess(rootProcess, out rootExit);
        Stat();
        if (detached) { try { detachLog.Close(); } catch { } }
        Emit("{\"t\":\"exit\",\"reason\":\"" + Esc(reason) + "\",\"rootExit\":" + rootExit + ",\"teardownMs\":" + teardownMs.ToString("0.000", CultureInfo.InvariantCulture)
            + ",\"survivors\":" + after.ActiveProcesses + ",\"seen\":" + after.TotalProcesses + ",\"pipeHeld\":" + (pipeHeld ? "true" : "false")
            + ",\"acct\":{\"user\":" + after.TotalUserTime + ",\"kernel\":" + after.TotalKernelTime + ",\"procs\":" + after.TotalProcesses
            + ",\"peakMem\":" + mem.PeakJobMemoryUsed.ToUInt64() + ",\"read\":" + after.IoInfo.ReadTransferCount + ",\"write\":" + after.IoInfo.WriteTransferCount + "}}");
        CloseHandle(job);
        return reason == "root-exit" ? (int)rootExit : 1;
    }
}
