// The PC meter holds each shell's Windows Job Object until its T3 run ends. Only the
// shell itself can join it, before executing user code. No PID-based kills.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class ComputeRunJob
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int type, byte[] data, int size);
    [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr job, int type, [Out] byte[] data, int size, IntPtr length);

    static readonly Dictionary<Guid, IntPtr> jobs = new Dictionary<Guid, IntPtr>();
    static string Name(Guid id) { return @"Local\ComputeRun-" + id.ToString("N"); }

    // Release empty objects on the existing meter tick. A new shell may not
    // have joined yet, so require TotalProcesses > 0 as well as ActiveProcesses == 0.
    internal static void ReleaseEmpty()
    {
        if (jobs.Count == 0) return;
        var accounting = new byte[48];
        foreach (var id in new List<Guid>(jobs.Keys))
        {
            var job = jobs[id];
            if (QueryInformationJobObject(job, 1, accounting, accounting.Length, IntPtr.Zero) &&
                BitConverter.ToUInt32(accounting, 36) > 0 && BitConverter.ToUInt32(accounting, 40) == 0)
            {
                jobs.Remove(id);
                CloseHandle(job);
            }
        }
    }

    // Called in-process by PowerShell. Never accept a target PID from a client.
    public static bool Join(Guid id)
    {
        var h = OpenJobObject(1 /* JOB_OBJECT_ASSIGN_PROCESS */, false, Name(id));
        if (h == IntPtr.Zero) return false;
        try { return AssignProcessToJobObject(h, GetCurrentProcess()); }
        finally { CloseHandle(h); }
    }

    internal static bool Control(string request)
    {
        if (!request.StartsWith("hold ") && !request.StartsWith("drop ")) return false;
        Guid id;
        if (!Guid.TryParseExact(request.Substring(5), "N", out id)) return true;
        IntPtr job;
        if (request.StartsWith("drop "))
        {
            if (jobs.TryGetValue(id, out job))
            {
                jobs.Remove(id);
                TerminateJobObject(job, 130);
                CloseHandle(job);
            }
            return true;
        }
        job = CreateJobObject(IntPtr.Zero, Name(id));
        bool ok = job != IntPtr.Zero && Marshal.GetLastWin32Error() != 183; // never adopt an existing object
        if (ok)
        {
            // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION, BasicLimitInformation.LimitFlags.
            var limits = new byte[144];
            BitConverter.GetBytes(0x2000u /* KILL_ON_JOB_CLOSE */).CopyTo(limits, 16);
            ok = SetInformationJobObject(job, 9, limits, limits.Length);
        }
        if (ok) jobs.Add(id, job);
        else if (job != IntPtr.Zero) CloseHandle(job);
        Console.WriteLine("{\"held\":\"" + id.ToString("N") + "\",\"ok\":" + (ok ? "true" : "false") + "}");
        return true;
    }
}
