// worker-exec: the kill-on-close Windows Job Object sandbox every compute-worker job runs in (zero ghost processes), plus
// an optional AppContainer security wall (--wall) so a lent PC's job cannot read other processes' memory or the owner's files.
// The job's cmd.exe is created suspended and put in the job before it runs one instruction, so every descendant, even a
// `start /b` child that outlives its parent, is born inside the job. When cmd.exe exits, worker-exec terminates the whole
// job and waits for the kernel's "0 active processes" message; if worker-exec itself is killed, its handle closes and
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE does the same. The job inherits worker-exec's stdout/stderr, so output goes straight
// to compute-worker and the pipes close the moment the last job process is gone.
//
// Owner sliders: hard CPU rate cap, core affinity and a hard job memory limit. No priority class is ever set: jobs run
// at Normal priority (throttling by priority is a rejected fix). No breakaway is allowed either, so long-lived cache
// daemons (kache-engine) must already be running outside the job: compute-worker runs `kache daemon start` before each job.
//
// --wall (Lock 1, no Hyper-V, no admin): cmd.exe runs in a fresh per-job AppContainer with zero capabilities (no network,
// no documents, no user profile). Only --cwd (full access) and each --ro dir (read+execute) get an ACE for the container
// SID; TEMP/TMP point at the container's own profile folder. Process objects carry a no-read-up label and no ACE for the
// container, so OpenProcess(PROCESS_VM_READ) on any of the owner's processes fails with ERROR_ACCESS_DENIED. The ACEs and
// the profile are removed after teardown; profiles left by a killed worker-exec are swept on the next --wall run.
//
// Usage: worker-exec.exe --cpu-pct <1..100> --ram-mb <MB> [--cores <N>] [--report] [--wall [--ro <dir>]...] --cwd <dir> -- <command line...>
//   --report  print one line to stderr after teardown: processes seen, processes alive after teardown, teardown ms
//             (with --wall, a second line after cleanup: profile name, container SID, profile/ACE removal result).
// Proof: worker-exec.test.ts (memory wall, file wall, zero-ghost teardown inside the wall).
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;

static class WorkerExec
{
    const int JobObjectBasicAccountingInformation = 1;
    const int JobObjectAssociateCompletionPortInformation = 7;
    const int JobObjectExtendedLimitInformation = 9;
    const int JobObjectCpuRateControlInformation = 15;
    const uint JOB_OBJECT_LIMIT_AFFINITY = 0x00000010;
    const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    const uint JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x00000001;
    const uint JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x00000004;
    const uint JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO = 4;
    const uint CREATE_SUSPENDED = 0x00000004;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    const uint CREATE_NO_WINDOW = 0x08000000;
    const int STARTF_USESTDHANDLES = 0x00000100;
    const uint HANDLE_FLAG_INHERIT = 0x00000001;
    const uint INFINITE = 0xFFFFFFFF;
    const uint TEARDOWN_WAIT_MS = 30000;
    static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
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
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_CPU_RATE_CONTROL_INFORMATION
    {
        public uint ControlFlags;
        public uint CpuRate; // in units of 1/100th of 1% (100..10000)
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_ASSOCIATE_COMPLETION_PORT
    {
        public IntPtr CompletionKey;
        public IntPtr CompletionPort;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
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
    struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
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
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, StringBuilder cmdLine, IntPtr procAttr, IntPtr threadAttr, bool inherit, uint flags,
        IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateProcessW")]
    static extern bool CreateProcessExW(string app, StringBuilder cmdLine, IntPtr procAttr, IntPtr threadAttr, bool inherit, uint flags,
        IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr retSize);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr hThread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr h);

    static void SetInfo<T>(IntPtr hJob, int infoClass, T value, string what)
    {
        int size = Marshal.SizeOf(typeof(T));
        IntPtr p = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(value, p, false);
            if (!SetInformationJobObject(hJob, infoClass, p, (uint)size))
                Console.Error.WriteLine("worker-exec: SetInformationJobObject(" + what + ") failed: " + Marshal.GetLastWin32Error());
        }
        finally { Marshal.FreeHGlobal(p); }
    }

    static JOBOBJECT_BASIC_ACCOUNTING_INFORMATION Accounting(IntPtr hJob)
    {
        int size = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
        IntPtr p = Marshal.AllocHGlobal(size);
        try
        {
            QueryInformationJobObject(hJob, JobObjectBasicAccountingInformation, p, (uint)size, IntPtr.Zero);
            return (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(p, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
        }
        finally { Marshal.FreeHGlobal(p); }
    }

    static IntPtr Inheritable(int which)
    {
        IntPtr h = GetStdHandle(which);
        if (h != IntPtr.Zero && h != INVALID_HANDLE_VALUE) SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        return h;
    }

    static int Main(string[] args)
    {
        int cpuPct = 50;
        long ramMb = 4096;
        int cores = 0;
        bool report = false;
        bool wall = false;
        var roDirs = new List<string>();
        string cwd = Environment.CurrentDirectory;
        int cmdStart = -1;

        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--") { cmdStart = i + 1; break; }
            if (args[i] == "--cpu-pct" && i + 1 < args.Length) int.TryParse(args[++i], out cpuPct);
            else if (args[i] == "--ram-mb" && i + 1 < args.Length) long.TryParse(args[++i], out ramMb);
            else if (args[i] == "--cores" && i + 1 < args.Length) int.TryParse(args[++i], out cores);
            else if (args[i] == "--cwd" && i + 1 < args.Length) cwd = args[++i];
            else if (args[i] == "--ro" && i + 1 < args.Length) roDirs.Add(args[++i]);
            else if (args[i] == "--report") report = true;
            else if (args[i] == "--wall") wall = true;
        }

        if (cmdStart < 0 || cmdStart >= args.Length)
        {
            Console.Error.WriteLine("Usage: worker-exec.exe --cpu-pct <1..100> --ram-mb <MB> [--cores <N>] [--report] [--wall [--ro <dir>]...] --cwd <dir> -- <cmd...>");
            return 2;
        }
        if (roDirs.Count > 0 && !wall)
        {
            Console.Error.WriteLine("worker-exec: --ro only means something with --wall");
            return 2;
        }

        cpuPct = Math.Max(1, Math.Min(100, cpuPct));
        ramMb = Math.Max(64, ramMb);
        string cmdLine = string.Join(" ", args, cmdStart, args.Length - cmdStart);

        IntPtr hJob = CreateJobObjectW(IntPtr.Zero, null);
        if (hJob == IntPtr.Zero)
        {
            Console.Error.WriteLine("worker-exec: CreateJobObject failed: " + Marshal.GetLastWin32Error());
            return 3;
        }
        IntPtr port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, IntPtr.Zero, IntPtr.Zero, 1);
        Wall box = null;

        try
        {
            // 1. Kill-on-close + hard job memory limit (+ core affinity). Deliberately no JOB_OBJECT_LIMIT_PRIORITY_CLASS.
            var ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_JOB_MEMORY;
            int logical = Environment.ProcessorCount;
            if (cores > 0 && cores < logical && cores < 64)
            {
                ext.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_AFFINITY;
                ext.BasicLimitInformation.Affinity = (UIntPtr)((1UL << cores) - 1UL);
            }
            ext.JobMemoryLimit = (UIntPtr)((ulong)ramMb * 1024UL * 1024UL);
            SetInfo(hJob, JobObjectExtendedLimitInformation, ext, "limits");

            // 2. Hard CPU rate cap (100 = 1%, 10000 = 100%).
            if (cpuPct < 100)
            {
                SetInfo(hJob, JobObjectCpuRateControlInformation, new JOBOBJECT_CPU_RATE_CONTROL_INFORMATION
                {
                    ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
                    CpuRate = (uint)(cpuPct * 100),
                }, "cpu rate");
            }

            // 3. The kernel posts JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO here when the last job process is gone.
            if (port != IntPtr.Zero)
                SetInfo(hJob, JobObjectAssociateCompletionPortInformation, new JOBOBJECT_ASSOCIATE_COMPLETION_PORT { CompletionKey = hJob, CompletionPort = port }, "completion port");

            // 4. cmd.exe starts suspended, joins the job, then runs: nothing it spawns can be born outside.
            var si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = Inheritable(-10);
            si.hStdOutput = Inheritable(-11);
            si.hStdError = Inheritable(-12);
            PROCESS_INFORMATION pi;
            var line = new StringBuilder("cmd.exe /d /s /c \"" + cmdLine + "\"");
            if (wall)
            {
                // 4w. Same launch, but inside a fresh zero-capability AppContainer that can only touch --cwd and --ro dirs.
                Wall.SweepStale();
                string err;
                box = Wall.Open(cwd, roDirs, out err);
                if (box == null)
                {
                    Console.Error.WriteLine("worker-exec: --wall setup failed: " + err + "; refusing to run outside the wall");
                    return 6;
                }
                if (!box.CreateProcess(line, cwd, si, out pi))
                {
                    Console.Error.WriteLine("worker-exec: CreateProcess (wall) failed: " + Marshal.GetLastWin32Error());
                    return 4;
                }
            }
            else if (!CreateProcessW(null, line, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW, IntPtr.Zero, cwd, ref si, out pi))
            {
                Console.Error.WriteLine("worker-exec: CreateProcess failed: " + Marshal.GetLastWin32Error());
                return 4;
            }
            if (!AssignProcessToJobObject(hJob, pi.hProcess))
            {
                Console.Error.WriteLine("worker-exec: AssignProcessToJobObject failed: " + Marshal.GetLastWin32Error() + "; refusing to run outside the job");
                TerminateProcess(pi.hProcess, 1);
                WaitForSingleObject(pi.hProcess, TEARDOWN_WAIT_MS);
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                return 5;
            }
            ResumeThread(pi.hThread);
            CloseHandle(pi.hThread);

            WaitForSingleObject(pi.hProcess, INFINITE);
            uint code;
            if (!GetExitCodeProcess(pi.hProcess, out code)) code = 1;
            CloseHandle(pi.hProcess);

            // 5. Whatever cmd.exe left behind dies now, and we wait for the kernel to confirm the job is empty.
            var sw = Stopwatch.StartNew();
            uint seen = Accounting(hJob).TotalProcesses;
            TerminateJobObject(hJob, code);
            while (Accounting(hJob).ActiveProcesses > 0 && port != IntPtr.Zero && sw.ElapsedMilliseconds < TEARDOWN_WAIT_MS)
            {
                uint msg; IntPtr key, ov;
                if (!GetQueuedCompletionStatus(port, out msg, out key, out ov, TEARDOWN_WAIT_MS)) break;
                if (msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) break;
            }
            uint alive = Accounting(hJob).ActiveProcesses;
            if (report || alive > 0)
                Console.Error.WriteLine("worker-exec: job processes=" + seen + " alive_after_teardown=" + alive + " teardown_ms=" + sw.Elapsed.TotalMilliseconds.ToString("0.00"));
            return (int)code;
        }
        finally
        {
            // The job is empty (or about to be, via kill-on-close) before the wall comes down.
            CloseHandle(hJob);
            if (port != IntPtr.Zero) CloseHandle(port);
            if (box != null)
            {
                string cleanup = box.Close();
                if (report || cleanup != "ok")
                    Console.Error.WriteLine("worker-exec: wall profile=" + box.Name + " sid=" + box.SidString + " cleanup=" + cleanup);
            }
        }
    }

    // Lock 1: a per-job AppContainer profile, explicit ACEs for its SID on --cwd / --ro dirs, and the CreateProcess that
    // puts cmd.exe inside it. Everything Open() adds, Close() removes.
    sealed class Wall
    {
        const string Prefix = "compute.wall.";
        const string MappingsKey = @"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Mappings";
        const int HRESULT_ALREADY_EXISTS = unchecked((int)0x800700B7);
        const uint FILE_ALL_ACCESS = 0x001F01FF;
        const uint FILE_GENERIC_READ = 0x00120089;
        const uint FILE_GENERIC_EXECUTE = 0x001200A0;
        const int SE_FILE_OBJECT = 1;
        const uint DACL_SECURITY_INFORMATION = 0x00000004;
        const int GRANT_ACCESS = 1;
        const int REVOKE_ACCESS = 4;
        const uint SUB_CONTAINERS_AND_OBJECTS_INHERIT = 0x3;
        const int TRUSTEE_IS_SID = 0;
        const int TRUSTEE_IS_UNKNOWN = 0;
        static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = (IntPtr)0x00020009;

        [StructLayout(LayoutKind.Sequential)]
        struct SECURITY_CAPABILITIES
        {
            public IntPtr AppContainerSid;
            public IntPtr Capabilities;
            public uint CapabilityCount;
            public uint Reserved;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct TRUSTEE
        {
            public IntPtr pMultipleTrustee;
            public int MultipleTrusteeOperation;
            public int TrusteeForm;
            public int TrusteeType;
            public IntPtr ptstrName;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct EXPLICIT_ACCESS
        {
            public uint grfAccessPermissions;
            public int grfAccessMode;
            public uint grfInheritance;
            public TRUSTEE Trustee;
        }

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        static extern int CreateAppContainerProfile(string name, string displayName, string description, IntPtr caps, uint capCount, out IntPtr sid);
        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        static extern int DeleteAppContainerProfile(string name);
        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        static extern int GetAppContainerFolderPath(string sidString, out IntPtr path);
        [DllImport("advapi32.dll")]
        static extern IntPtr FreeSid(IntPtr sid);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr str);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint GetNamedSecurityInfoW(string name, int type, uint info, IntPtr owner, IntPtr group, out IntPtr dacl, IntPtr sacl, out IntPtr sd);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint SetNamedSecurityInfoW(string name, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
        static extern uint SetEntriesInAclW(uint count, [In] EXPLICIT_ACCESS[] entries, IntPtr oldAcl, out IntPtr newAcl);
        [DllImport("kernel32.dll")]
        static extern IntPtr LocalFree(IntPtr p);

        public string Name;
        public string SidString;
        IntPtr sid;
        readonly List<string> granted = new List<string>();
        string tempDir;

        // A worker-exec killed mid-job never reaches Close(). Its profile name carries its pid, so the next --wall run
        // deletes every compute.wall.* profile whose owner is no longer a running worker-exec.
        public static void SweepStale()
        {
            try
            {
                using (var mappings = Registry.CurrentUser.OpenSubKey(MappingsKey))
                {
                    if (mappings == null) return;
                    foreach (string sidKey in mappings.GetSubKeyNames())
                    {
                        string moniker;
                        using (var k = mappings.OpenSubKey(sidKey)) moniker = k == null ? null : k.GetValue("Moniker") as string;
                        if (moniker == null || !moniker.StartsWith(Prefix, StringComparison.OrdinalIgnoreCase)) continue;
                        string[] parts = moniker.Substring(Prefix.Length).Split('.');
                        int pid;
                        if (parts.Length < 1 || !int.TryParse(parts[0], out pid) || OwnerAlive(pid)) continue;
                        DeleteAppContainerProfile(moniker);
                    }
                }
            }
            catch (Exception e) { Console.Error.WriteLine("worker-exec: stale wall sweep skipped: " + e.Message); }
        }

        static bool OwnerAlive(int pid)
        {
            try { using (var p = Process.GetProcessById(pid)) return p.ProcessName.Equals("worker-exec", StringComparison.OrdinalIgnoreCase); }
            catch (ArgumentException) { return false; }
            catch (InvalidOperationException) { return false; }
        }

        public static Wall Open(string cwd, List<string> roDirs, out string err)
        {
            var w = new Wall();
            w.Name = Prefix + Process.GetCurrentProcess().Id + "." + DateTime.UtcNow.Ticks.ToString("x");
            int hr = CreateAppContainerProfile(w.Name, w.Name, "compute-worker job wall", IntPtr.Zero, 0, out w.sid);
            if (hr == HRESULT_ALREADY_EXISTS) hr = DeriveAppContainerSidFromAppContainerName(w.Name, out w.sid);
            if (hr != 0 || w.sid == IntPtr.Zero)
            {
                err = "CreateAppContainerProfile hr=0x" + hr.ToString("X8");
                w.Close();
                return null;
            }
            IntPtr s;
            if (ConvertSidToStringSidW(w.sid, out s)) { w.SidString = Marshal.PtrToStringUni(s); LocalFree(s); }
            IntPtr folder;
            if (w.SidString != null && GetAppContainerFolderPath(w.SidString, out folder) == 0)
            {
                string acDir = Marshal.PtrToStringUni(folder);
                Marshal.FreeCoTaskMem(folder);
                string t = Path.Combine(acDir, "Temp");
                try { Directory.CreateDirectory(t); w.tempDir = t; } catch { w.tempDir = acDir; }
            }

            err = w.Grant(Path.GetFullPath(cwd), FILE_ALL_ACCESS);
            foreach (string ro in roDirs)
            {
                if (err != null) break;
                err = w.Grant(Path.GetFullPath(ro), FILE_GENERIC_READ | FILE_GENERIC_EXECUTE);
            }
            if (err != null) { w.Close(); return null; }
            return w;
        }

        string Grant(string path, uint access)
        {
            if (!Directory.Exists(path) && !File.Exists(path)) return "no such path: " + path;
            uint rc = Edit(path, GRANT_ACCESS, access);
            if (rc != 0) return "grant on " + path + " failed: " + rc;
            granted.Add(path);
            return null;
        }

        // Adds or removes the container SID's explicit ACE; SetNamedSecurityInfo re-propagates inheritance to existing children.
        uint Edit(string path, int mode, uint access)
        {
            IntPtr oldDacl, sd, newDacl;
            uint rc = GetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, out oldDacl, IntPtr.Zero, out sd);
            if (rc != 0) return rc;
            try
            {
                var ea = new EXPLICIT_ACCESS[1];
                ea[0].grfAccessPermissions = access;
                ea[0].grfAccessMode = mode;
                ea[0].grfInheritance = mode == GRANT_ACCESS ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : 0;
                ea[0].Trustee.TrusteeForm = TRUSTEE_IS_SID;
                ea[0].Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
                ea[0].Trustee.ptstrName = sid;
                rc = SetEntriesInAclW(1, ea, oldDacl, out newDacl);
                if (rc != 0) return rc;
                try { return SetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, newDacl, IntPtr.Zero); }
                finally { LocalFree(newDacl); }
            }
            finally { LocalFree(sd); }
        }

        public bool CreateProcess(StringBuilder line, string cwd, STARTUPINFO si, out PROCESS_INFORMATION pi)
        {
            pi = new PROCESS_INFORMATION();
            var caps = new SECURITY_CAPABILITIES { AppContainerSid = sid, Capabilities = IntPtr.Zero, CapabilityCount = 0 };
            IntPtr capsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
            IntPtr env = IntPtr.Zero, list = IntPtr.Zero;
            try
            {
                Marshal.StructureToPtr(caps, capsPtr, false);
                IntPtr size = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
                list = Marshal.AllocHGlobal(size);
                if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) { Marshal.FreeHGlobal(list); list = IntPtr.Zero; return false; }
                if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, capsPtr, (IntPtr)Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)), IntPtr.Zero, IntPtr.Zero)) return false;

                var six = new STARTUPINFOEX();
                six.StartupInfo = si;
                six.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
                six.lpAttributeList = list;
                env = EnvBlock(tempDir);
                return CreateProcessExW(null, line, IntPtr.Zero, IntPtr.Zero, true,
                    EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, env, cwd, ref six, out pi);
            }
            finally
            {
                if (list != IntPtr.Zero) { DeleteProcThreadAttributeList(list); Marshal.FreeHGlobal(list); }
                if (env != IntPtr.Zero) Marshal.FreeHGlobal(env);
                Marshal.FreeHGlobal(capsPtr);
            }
        }

        // The owner's environment with TEMP/TMP moved into the container's own folder (the owner's %TEMP% is off limits).
        static IntPtr EnvBlock(string temp)
        {
            var vars = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (DictionaryEntry e in System.Environment.GetEnvironmentVariables()) vars[(string)e.Key] = (string)e.Value;
            if (temp != null) { vars["TEMP"] = temp; vars["TMP"] = temp; }
            var sb = new StringBuilder();
            foreach (var kv in vars) sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            if (vars.Count == 0) sb.Append('\0');
            return Marshal.StringToHGlobalUni(sb.ToString()); // adds the block's final terminating NUL
        }

        // Returns "ok" or what could not be removed.
        public string Close()
        {
            var problems = new List<string>();
            foreach (string path in granted)
            {
                uint rc = Edit(path, REVOKE_ACCESS, 0);
                if (rc != 0) problems.Add("revoke " + path + " rc=" + rc);
            }
            granted.Clear();
            if (sid != IntPtr.Zero)
            {
                FreeSid(sid);
                sid = IntPtr.Zero;
            }
            if (Name != null)
            {
                int hr = DeleteAppContainerProfile(Name);
                if (hr != 0) problems.Add("delete profile hr=0x" + hr.ToString("X8"));
            }
            return problems.Count == 0 ? "ok" : string.Join("; ", problems.ToArray());
        }
    }
}
