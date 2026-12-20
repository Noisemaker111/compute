// smooth: measures how smooth the desktop feels to a Normal-priority app, and runs the short controlled stress behind
// `smoothness-bench.ts`. Compiled into pc-probe.exe with pc-probe.cs (build.cmd).
//
// What it measures, all from a thread pinned at absolute priority 8 (a Normal app's normal thread) whatever the
// probe's own priority class is, so an agent job running below normal can still measure what the owner's apps feel:
// - wake: a high-resolution waitable timer asks to wake every period; lateness p50/p95/p99/max (scheduling delay).
// - frames: a thread waits for every real vertical blank (D3DKMTWaitForVerticalBlankEvent) and does a few ms of
//   "frame work", like a 60 fps app; a vblank it did not catch is a dropped frame. This replaced DwmFlush (paced at
//   ~39/s on an idle 60 Hz desktop, 2026-12-08) and DWM's own counters, which barely move on Windows 11 (reported as
//   `dwm` with `live` false when frozen).
// - cpu: total and kernel % from GetSystemTimes; mem: available RAM and commit from GetPerformanceInfo.
// - stress: N worker processes x T spinning threads plus a stream of short-lived processes, all in one kill-on-close
//   job. Mode "normal" leaves the job without a priority limit and runs workers at absolute priority 8 (the
//   4:34 PM shape); mode "below" sets JOB_OBJECT_LIMIT_PRIORITY_CLASS = BELOW_NORMAL on the job (the agent contract).
//   Reports the job's own accounting (CPU-s, processes, peak memory, I/O), exact CPU cycles of every workload
//   process (QueryProcessCycleTime) and the work done. Hard cap 5 s; workers stop themselves at their deadline.
// - cmd: runs one real command line (cargo, bun test, javac...) at Normal priority in a kill-on-close job, measures the
//   same canaries until it exits (hard cap 15 s), lists what was still alive in the job, kills the job and proves 0
//   processes remain (sandbox-bench.ts drives it).
// - gpu: NVIDIA temperature, utilisation and VRAM from nvml.dll every 250 ms (null without an NVIDIA driver);
//   cpuTempC from the ACPI "Thermal Zone Information" counters (null when the firmware exposes none).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Smooth
{
    public const int MaxStressMs = 5000;

    // ---- Win32 ----
    [StructLayout(LayoutKind.Sequential)] struct OPENADAPTER { public IntPtr hDc; public uint hAdapter; public uint luidLow; public int luidHigh; public uint VidPnSourceId; }
    [StructLayout(LayoutKind.Sequential)] struct WAITVBLANK { public uint hAdapter; public uint hDevice; public uint VidPnSourceId; }
    [DllImport("gdi32.dll")] static extern int D3DKMTOpenAdapterFromHdc(ref OPENADAPTER a);
    [DllImport("gdi32.dll")] static extern int D3DKMTWaitForVerticalBlankEvent(ref WAITVBLANK w);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DISPLAY_DEVICE
    {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public int StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }
    const int DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 0x1, DISPLAY_DEVICE_PRIMARY_DEVICE = 0x4;
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplayDevices(string dev, uint i, ref DISPLAY_DEVICE d, uint flags);
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateDC(string driver, string device, string output, IntPtr devmode);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);

    /// The primary monitor's GDI device name (\\.\DISPLAY1), or null when no display is attached to this desktop.
    /// The vblank wait needs one display's DC: the whole-screen DC from GetDC(NULL) spans every monitor, and with two or
    /// more attached D3DKMTOpenAdapterFromHdc rejects it with STATUS_INVALID_PARAMETER (0xC000000D) - the owner's second
    /// monitor, 2026-12-14, not the Job Object, is why every bench said "could not wait for vertical blanks".
    public static string PrimaryDisplay()
    {
        string any = null;
        for (uint i = 0; ; i++)
        {
            var d = new DISPLAY_DEVICE(); d.cb = Marshal.SizeOf(d);
            if (!EnumDisplayDevices(null, i, ref d, 0)) return any;
            if ((d.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) == 0) continue;
            if ((d.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE) != 0) return d.DeviceName;
            if (any == null) any = d.DeviceName;
        }
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    struct DWM_TIMING_INFO
    {
        public uint cbSize; public uint rateRefreshNum, rateRefreshDen; public ulong qpcRefreshPeriod;
        public uint rateComposeNum, rateComposeDen; public ulong qpcVBlank; public ulong cRefresh; public uint cDXRefresh;
        public ulong qpcCompose; public ulong cFrame; public uint cDXPresent; public ulong cRefreshFrame; public ulong cFrameSubmitted;
        public uint cDXPresentSubmitted; public ulong cFrameConfirmed; public uint cDXPresentConfirmed; public ulong cRefreshConfirmed;
        public uint cDXRefreshConfirmed; public ulong cFramesLate; public uint cFramesOutstanding; public ulong cFrameDisplayed;
        public ulong qpcFrameDisplayed; public ulong cRefreshFrameDisplayed; public ulong cFrameComplete; public ulong qpcFrameComplete;
        public ulong cFramePending; public ulong qpcFramePending; public ulong cFramesDisplayed; public ulong cFramesComplete;
        public ulong cFramesPending; public ulong cFramesAvailable; public ulong cFramesDropped; public ulong cFramesMissed;
        public ulong cRefreshNextDisplayed; public ulong cRefreshNextPresented; public ulong cRefreshesDisplayed; public ulong cRefreshesPresented;
        public ulong cRefreshStarted; public ulong cPixelsReceived; public ulong cPixelsDrawn; public ulong cBuffersEmpty;
    }
    [DllImport("dwmapi.dll")] static extern int DwmGetCompositionTimingInfo(IntPtr hwnd, ref DWM_TIMING_INFO ti);

    [StructLayout(LayoutKind.Sequential)]
    struct PERFORMANCE_INFORMATION
    {
        public uint cb; public UIntPtr CommitTotal, CommitLimit, CommitPeak, PhysicalTotal, PhysicalAvailable, SystemCache,
            KernelTotal, KernelPaged, KernelNonpaged, PageSize; public uint HandleCount, ProcessCount, ThreadCount;
    }
    [DllImport("psapi.dll")] static extern bool GetPerformanceInfo(out PERFORMANCE_INFORMATION pi, uint cb);
    [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWaitableTimerExW(IntPtr attrs, string name, uint flags, uint access);
    [DllImport("kernel32.dll")] static extern bool SetWaitableTimer(IntPtr h, ref long due, int period, IntPtr cb, IntPtr arg, bool resume);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentThread();
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool SetThreadPriority(IntPtr thread, int prio);
    [DllImport("kernel32.dll")] static extern uint GetPriorityClass(IntPtr process);
    [DllImport("kernel32.dll")] static extern bool QueryProcessCycleTime(IntPtr process, out ulong cycles);
    [DllImport("kernel32.dll")] static extern bool QueryIdleProcessorCycleTime(ref uint size, [Out] ulong[] cycles);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION Basic;
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr attrs, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, out JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int size, IntPtr ret);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, out JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION info, int size, IntPtr ret);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    const uint CREATE_SUSPENDED = 0x4, CREATE_NO_WINDOW = 0x08000000;
    const uint NORMAL_PRIORITY_CLASS = 0x20, BELOW_NORMAL_PRIORITY_CLASS = 0x4000, IDLE_PRIORITY_CLASS = 0x40,
        ABOVE_NORMAL_PRIORITY_CLASS = 0x8000, HIGH_PRIORITY_CLASS = 0x80;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000, JOB_OBJECT_LIMIT_PRIORITY_CLASS = 0x20;

    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, int size, IntPtr ret);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);

    public const int MaxCmdMs = 15000;

    // ---- NVIDIA (nvml.dll ships with the driver in System32) ----
    [StructLayout(LayoutKind.Sequential)] struct NvmlMemory { public ulong Total, Free, Used; }
    [StructLayout(LayoutKind.Sequential)] struct NvmlUtil { public uint Gpu, Memory; }
    [DllImport("nvml.dll")] static extern int nvmlInit_v2();
    [DllImport("nvml.dll")] static extern int nvmlShutdown();
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetHandleByIndex_v2(uint i, out IntPtr dev);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetTemperature(IntPtr dev, int sensor, out uint c);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetMemoryInfo(IntPtr dev, out NvmlMemory m);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetUtilizationRates(IntPtr dev, out NvmlUtil u);

    sealed class GpuSampler
    {
        IntPtr dev; bool ok; volatile bool stop; Thread t;
        int n; uint tStart, tMax, tEnd, utilMax; ulong utilSum, vramStart, vramMax, vramTotal;
        public void Start()
        {
            try { ok = nvmlInit_v2() == 0 && nvmlDeviceGetHandleByIndex_v2(0, out dev) == 0; } catch (Exception) { ok = false; }
            if (!ok) return;
            Sample(true);
            t = new Thread(() => { while (!stop) { Thread.Sleep(250); Sample(false); } }) { IsBackground = true };
            t.Start();
        }
        void Sample(bool first)
        {
            uint c; NvmlMemory m; NvmlUtil u;
            if (nvmlDeviceGetTemperature(dev, 0, out c) == 0) { if (first) tStart = c; tEnd = c; if (c > tMax) tMax = c; }
            if (nvmlDeviceGetMemoryInfo(dev, out m) == 0) { ulong mb = m.Used >> 20; vramTotal = m.Total >> 20; if (first) vramStart = mb; if (mb > vramMax) vramMax = mb; }
            if (!first && nvmlDeviceGetUtilizationRates(dev, out u) == 0) { n++; utilSum += u.Gpu; if (u.Gpu > utilMax) utilMax = u.Gpu; }
        }
        public string StopJson()
        {
            if (!ok) return "null";
            stop = true; if (t != null) t.Join(1000);
            Sample(false);
            try { nvmlShutdown(); } catch (Exception) { }
            return "{\"tempStartC\":" + tStart + ",\"tempMaxC\":" + tMax + ",\"tempEndC\":" + tEnd + ",\"utilAvgPct\":" + (n > 0 ? F((double)utilSum / n) : "0") +
                ",\"utilMaxPct\":" + utilMax + ",\"vramStartMb\":" + vramStart + ",\"vramMaxMb\":" + vramMax + ",\"vramTotalMb\":" + vramTotal + "}";
        }
    }

    /// Read once, after the measured window (loading the counter library takes seconds). Hottest ACPI thermal zone in °C, or null: most desktop boards expose none to Windows without a vendor driver.
    static string CpuTempC()
    {
        try
        {
            var cat = new PerformanceCounterCategory("Thermal Zone Information");
            double best = double.NaN;
            foreach (var inst in cat.GetInstanceNames())
                using (var pc = new PerformanceCounter("Thermal Zone Information", "Temperature", inst, true))
                {
                    double c = pc.NextValue() - 273.15; // the counter is in Kelvin
                    if (c > 0 && c < 150 && (double.IsNaN(best) || c > best)) best = c;
                }
            return double.IsNaN(best) ? "null" : F(best);
        }
        catch (Exception) { return "null"; }
    }

    // ---- helpers ----
    static double Ms(long ticks) { return ticks * 1000.0 / Stopwatch.Frequency; }
    static string F(double v) { return v.ToString("0.###", CultureInfo.InvariantCulture); }

    public static string ClassName(uint c)
    {
        switch (c)
        {
            case IDLE_PRIORITY_CLASS: return "idle";
            case BELOW_NORMAL_PRIORITY_CLASS: return "below_normal";
            case NORMAL_PRIORITY_CLASS: return "normal";
            case ABOVE_NORMAL_PRIORITY_CLASS: return "above_normal";
            case HIGH_PRIORITY_CLASS: return "high";
            default: return "0x" + c.ToString("x");
        }
    }
    static int ClassBase(uint c)
    {
        switch (c)
        {
            case IDLE_PRIORITY_CLASS: return 4;
            case BELOW_NORMAL_PRIORITY_CLASS: return 6;
            case ABOVE_NORMAL_PRIORITY_CLASS: return 10;
            case HIGH_PRIORITY_CLASS: return 13;
            default: return 8;
        }
    }
    /// Puts the calling thread at absolute base priority `target` (8 = a Normal app's normal thread) whatever this
    /// process's class is, as far as the -2..+2 relative range reaches. Returns the absolute priority reached.
    static int PinAbsolutePriority(int target)
    {
        int b = ClassBase(GetPriorityClass(GetCurrentProcess()));
        int rel = Math.Max(-2, Math.Min(2, target - b));
        SetThreadPriority(GetCurrentThread(), rel);
        return b + rel;
    }

    static double Pct(List<double> sorted, double p)
    {
        if (sorted.Count == 0) return 0;
        int i = (int)Math.Ceiling(p / 100.0 * sorted.Count) - 1;
        return sorted[Math.Max(0, Math.Min(sorted.Count - 1, i))];
    }

    // ---- canaries ----
    sealed class WakeCanary
    {
        public readonly List<double> Late = new List<double>();
        public int Prio; public double PeriodMs;
        volatile bool stop;
        Thread t;
        public void Start(double periodMs)
        {
            PeriodMs = periodMs;
            t = new Thread(Run) { IsBackground = true };
            t.Start();
        }
        void Run()
        {
            Prio = PinAbsolutePriority(8);
            IntPtr timer = CreateWaitableTimerExW(IntPtr.Zero, null, 0x2 /* HIGH_RESOLUTION */, 0x1F0003);
            if (timer == IntPtr.Zero) timer = CreateWaitableTimerExW(IntPtr.Zero, null, 0, 0x1F0003);
            long periodTicks = (long)(PeriodMs * Stopwatch.Frequency / 1000.0);
            while (!stop)
            {
                long due = -(long)(PeriodMs * 10000); // relative, 100 ns units
                long deadline = Stopwatch.GetTimestamp() + periodTicks;
                SetWaitableTimer(timer, ref due, 0, IntPtr.Zero, IntPtr.Zero, false);
                WaitForSingleObject(timer, 0xFFFFFFFF);
                long late = Stopwatch.GetTimestamp() - deadline;
                lock (Late) Late.Add(Math.Max(0, Ms(late)));
            }
            CloseHandle(timer);
        }
        public void Stop() { stop = true; if (t != null) t.Join(1000); }
        public string Json()
        {
            List<double> s; lock (Late) s = new List<double>(Late);
            s.Sort();
            return "{\"periodMs\":" + F(PeriodMs) + ",\"n\":" + s.Count + ",\"p50\":" + F(Pct(s, 50)) + ",\"p95\":" + F(Pct(s, 95)) +
                ",\"p99\":" + F(Pct(s, 99)) + ",\"max\":" + F(s.Count > 0 ? s[s.Count - 1] : 0) + ",\"prio\":" + Prio + "}";
        }
    }

    sealed class FrameCanary
    {
        public int Prio; public double WorkMs; public bool Ok; public string Why; public double PeriodMs;
        public int Caught, Dropped; public double WorstMs; public long StartTs, EndTs;
        volatile bool stop;
        Thread t;
        public void Start(double workMs, double periodMs)
        {
            WorkMs = workMs; PeriodMs = periodMs;
            t = new Thread(Run) { IsBackground = true };
            t.Start();
        }
        void Run()
        {
            Prio = PinAbsolutePriority(8);
            string dev = PrimaryDisplay();
            if (dev == null) { Why = "no display attached to this desktop"; return; }
            var o = new OPENADAPTER();
            o.hDc = CreateDC(null, dev, null, IntPtr.Zero);
            if (o.hDc == IntPtr.Zero) { Why = "CreateDC " + dev + " failed (error " + Marshal.GetLastWin32Error() + ")"; return; }
            int st = D3DKMTOpenAdapterFromHdc(ref o);
            DeleteDC(o.hDc);
            if (st != 0) { Why = "D3DKMTOpenAdapterFromHdc " + dev + " NTSTATUS 0x" + st.ToString("X8"); return; }
            var w = new WAITVBLANK { hAdapter = o.hAdapter, VidPnSourceId = o.VidPnSourceId };
            st = D3DKMTWaitForVerticalBlankEvent(ref w);
            if (st != 0) { Why = "D3DKMTWaitForVerticalBlankEvent " + dev + " NTSTATUS 0x" + st.ToString("X8"); return; }
            Ok = true;
            long last = Stopwatch.GetTimestamp();
            StartTs = last;
            long workTicks = (long)(WorkMs * Stopwatch.Frequency / 1000.0);
            while (!stop)
            {
                // "Render" the frame, then wait for the next vblank, like a vsynced app.
                long until = Stopwatch.GetTimestamp() + workTicks;
                double x = 1;
                while (Stopwatch.GetTimestamp() < until) x = x * 1.0000001 + 1e-9;
                if (x < 0) Console.Write("");
                if (D3DKMTWaitForVerticalBlankEvent(ref w) != 0) break;
                long now = Stopwatch.GetTimestamp();
                double gap = Ms(now - last);
                last = now;
                Caught++;
                int missed = (int)Math.Round(gap / PeriodMs) - 1;
                if (missed > 0) Dropped += missed;
                if (gap > WorstMs) WorstMs = gap;
            }
            EndTs = last;
        }
        public void Stop() { stop = true; if (t != null) t.Join(1000); }
        public string Json()
        {
            if (!Ok) return "{\"ok\":false,\"why\":\"" + (Why ?? "stopped before the first vblank").Replace("\\", "\\\\") + "\"}";
            double secs = Math.Max(1e-6, Ms(EndTs - StartTs) / 1000.0);
            return "{\"ok\":true,\"hz\":" + F(1000.0 / PeriodMs) + ",\"workMs\":" + F(WorkMs) + ",\"caught\":" + Caught + ",\"dropped\":" + Dropped +
                ",\"fps\":" + F(Caught / secs) + ",\"worstMs\":" + F(WorstMs) + ",\"prio\":" + Prio + "}";
        }
    }

    // ---- system counters ----
    struct Sys
    {
        public long Idle, Kernel, User; public ulong CommitMb, CommitPeakMb, AvailMb;
        public DWM_TIMING_INFO Dwm; public bool DwmOk; public ulong[] IdleCycles; public HashSet<uint> Pids;
    }
    static Sys ReadSys(Func<HashSet<uint>> pids)
    {
        var s = new Sys();
        GetSystemTimes(out s.Idle, out s.Kernel, out s.User);
        PERFORMANCE_INFORMATION pi;
        if (GetPerformanceInfo(out pi, (uint)Marshal.SizeOf(typeof(PERFORMANCE_INFORMATION))))
        {
            ulong page = (ulong)pi.PageSize;
            s.CommitMb = (ulong)pi.CommitTotal * page >> 20;
            s.CommitPeakMb = (ulong)pi.CommitPeak * page >> 20;
            s.AvailMb = (ulong)pi.PhysicalAvailable * page >> 20;
        }
        s.Dwm = new DWM_TIMING_INFO();
        s.Dwm.cbSize = (uint)Marshal.SizeOf(typeof(DWM_TIMING_INFO));
        s.DwmOk = DwmGetCompositionTimingInfo(IntPtr.Zero, ref s.Dwm) == 0;
        uint size = 0;
        QueryIdleProcessorCycleTime(ref size, null);
        s.IdleCycles = new ulong[Math.Max(1, size / 8)];
        if (!QueryIdleProcessorCycleTime(ref size, s.IdleCycles)) s.IdleCycles = new ulong[0];
        s.Pids = pids != null ? pids() : null;
        return s;
    }
    static ulong Sum(ulong[] a) { ulong t = 0; foreach (var v in a) t += v; return t; }

    static string SysJson(Sys a, Sys b, double secs, double refreshHz)
    {
        long idle = b.Idle - a.Idle, kernel = b.Kernel - a.Kernel, user = b.User - a.User; // kernel includes idle
        long all = kernel + user;
        double total = all > 0 ? 100.0 * (all - idle) / all : 0;
        double kern = all > 0 ? 100.0 * (kernel - idle) / all : 0;
        var sb = new StringBuilder();
        sb.Append("\"cpu\":{\"totalPct\":" + F(total) + ",\"kernelPct\":" + F(kern) + "}");
        sb.Append(",\"mem\":{\"availMbBefore\":" + a.AvailMb + ",\"availMbAfter\":" + b.AvailMb + ",\"commitMbBefore\":" + a.CommitMb +
            ",\"commitMbAfter\":" + b.CommitMb + ",\"commitPeakMb\":" + b.CommitPeakMb + "}");
        if (a.DwmOk && b.DwmOk)
        {
            ulong refreshes = b.Dwm.cRefresh - a.Dwm.cRefresh;
            // The counters are live only if DWM counted roughly one refresh per vblank in the window.
            bool live = refreshHz > 0 && refreshes >= 0.5 * secs * refreshHz;
            sb.Append(",\"dwm\":{\"live\":" + (live ? "true" : "false") + ",\"refreshes\":" + refreshes + ",\"frames\":" + (b.Dwm.cFrame - a.Dwm.cFrame) +
                ",\"dropped\":" + (b.Dwm.cFramesDropped - a.Dwm.cFramesDropped) + ",\"missed\":" + (b.Dwm.cFramesMissed - a.Dwm.cFramesMissed) +
                ",\"late\":" + (b.Dwm.cFramesLate - a.Dwm.cFramesLate) + "}");
        }
        else sb.Append(",\"dwm\":null");
        sb.Append(",\"idleCyclesG\":" + F((Sum(b.IdleCycles) - Sum(a.IdleCycles)) / 1e9));
        if (a.Pids != null && b.Pids != null)
        {
            int fresh = 0;
            foreach (var p in b.Pids) if (!a.Pids.Contains(p)) fresh++;
            sb.Append(",\"pidsNew\":" + fresh);
        }
        return sb.ToString();
    }

    static double RefreshPeriodMs()
    {
        var ti = new DWM_TIMING_INFO();
        ti.cbSize = (uint)Marshal.SizeOf(typeof(DWM_TIMING_INFO));
        if (DwmGetCompositionTimingInfo(IntPtr.Zero, ref ti) == 0 && ti.rateRefreshNum > 0 && ti.rateRefreshDen > 0)
            return 1000.0 * ti.rateRefreshDen / ti.rateRefreshNum;
        return 1000.0 / 60;
    }

    /// The short window the default `pc-probe` adds to its snapshot as "smooth" (no load, ~windowMs).
    public static string Window(int windowMs, double periodMs, double frameWorkMs, Func<HashSet<uint>> pids)
    {
        double refreshMs = RefreshPeriodMs();
        var a = ReadSys(pids);
        var sw = Stopwatch.StartNew();
        var wake = new WakeCanary(); wake.Start(periodMs);
        var frames = new FrameCanary(); frames.Start(frameWorkMs, refreshMs);
        Thread.Sleep(windowMs); // the measurement window itself, not a wait for an event
        wake.Stop(); frames.Stop();
        double secs = sw.Elapsed.TotalSeconds;
        var b = ReadSys(pids);
        return "{\"ms\":" + (int)sw.ElapsedMilliseconds + ",\"selfClass\":\"" + ClassName(GetPriorityClass(GetCurrentProcess())) + "\",\"wake\":" + wake.Json() +
            ",\"frames\":" + frames.Json() + "," + SysJson(a, b, secs, 1000.0 / refreshMs) + "}";
    }

    // ---- stress ----
    static string Self() { return Process.GetCurrentProcess().MainModule.FileName; }

    static bool Spawn(IntPtr job, string args, uint prioClass, out PROCESS_INFORMATION pi)
    {
        var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si);
        string exe = Self();
        if (!CreateProcessW(exe, "\"" + exe + "\" " + args, IntPtr.Zero, IntPtr.Zero, false, CREATE_SUSPENDED | CREATE_NO_WINDOW | prioClass, IntPtr.Zero, null, ref si, out pi))
            return false;
        if (!AssignProcessToJobObject(job, pi.hProcess)) { TerminateProcess(pi.hProcess, 1); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); return false; }
        ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);
        return true;
    }

    /// mode "sample": no load. "normal": workload at Normal priority (absolute 8, no job priority limit).
    /// "below": the same workload in a job limited to BELOW_NORMAL (the agent contract).
    public static int Run(string mode, int ms, double periodMs, double frameWorkMs, int procs, int threads, int spawnPerSec, int memMb, Func<HashSet<uint>> pids)
    {
        if (mode != "sample" && mode != "normal" && mode != "below") { Console.Error.WriteLine("pc-probe: mode must be sample, normal or below"); return 2; }
        if (ms <= 0 || ms > MaxStressMs) { Console.Error.WriteLine("pc-probe: --ms must be 1.." + MaxStressMs + " (stress never runs longer)"); return 2; }
        double refreshMs = RefreshPeriodMs();
        bool load = mode != "sample";
        IntPtr job = IntPtr.Zero;
        uint workerClass = mode == "below" ? BELOW_NORMAL_PRIORITY_CLASS : NORMAL_PRIORITY_CLASS;
        int workerAbs = mode == "below" ? 6 : 8;
        if (load)
        {
            job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
            var lim = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            lim.Basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (mode == "below") { lim.Basic.LimitFlags |= JOB_OBJECT_LIMIT_PRIORITY_CLASS; lim.Basic.PriorityClass = BELOW_NORMAL_PRIORITY_CLASS; }
            if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref lim, Marshal.SizeOf(lim)))
            { Console.Error.WriteLine("pc-probe: could not create the stress job (" + Marshal.GetLastWin32Error() + ")"); return 1; }
        }

        var gpu = new GpuSampler(); gpu.Start();
        var a = ReadSys(pids);
        var sw = Stopwatch.StartNew();
        var wake = new WakeCanary(); wake.Start(periodMs);
        var frames = new FrameCanary(); frames.Start(frameWorkMs, refreshMs);
        var handles = new List<IntPtr>();
        string observedClass = null;
        int spawned = 0, spawnFailed = 0;
        if (load)
        {
            string burnArgs = "burn --ms " + ms + " --threads " + threads + " --mem-mb " + memMb + " --abs " + workerAbs;
            for (int i = 0; i < procs; i++)
            {
                PROCESS_INFORMATION pi;
                if (Spawn(job, burnArgs, workerClass, out pi))
                {
                    handles.Add(pi.hProcess);
                    if (observedClass == null) observedClass = ClassName(GetPriorityClass(pi.hProcess));
                }
                else spawnFailed++;
            }
            // A stream of short-lived processes, like a test runner starting JVMs, until the window ends.
            double gapMs = spawnPerSec > 0 ? 1000.0 / spawnPerSec : double.MaxValue;
            double next = sw.Elapsed.TotalMilliseconds;
            while (sw.ElapsedMilliseconds < ms)
            {
                if (spawnPerSec > 0 && sw.Elapsed.TotalMilliseconds >= next)
                {
                    PROCESS_INFORMATION pi;
                    if (Spawn(job, "burn --ms 30 --threads 1 --mem-mb 8 --abs " + workerAbs, workerClass, out pi)) { handles.Add(pi.hProcess); spawned++; }
                    else spawnFailed++;
                    next += gapMs;
                }
                Thread.Sleep(Math.Max(1, (int)Math.Min(20, next - sw.Elapsed.TotalMilliseconds)));
            }
        }
        else Thread.Sleep(ms); // the measurement window itself
        wake.Stop(); frames.Stop();
        double secs = sw.Elapsed.TotalSeconds;
        var b = ReadSys(pids);

        var sb = new StringBuilder();
        sb.Append("{\"mode\":\"" + mode + "\",\"ms\":" + (int)sw.ElapsedMilliseconds + ",\"selfClass\":\"" + ClassName(GetPriorityClass(GetCurrentProcess())) + "\"");
        sb.Append(",\"wake\":" + wake.Json() + ",\"frames\":" + frames.Json() + "," + SysJson(a, b, secs, 1000.0 / refreshMs));
        sb.Append(",\"gpu\":" + gpu.StopJson() + ",\"cpuTempC\":{\"before\":null,\"after\":" + CpuTempC() + "}");
        if (load)
        {
            // Workers stop themselves at their deadline; give stragglers a moment, then the job closes on them.
            foreach (var h in handles) WaitForSingleObject(h, 1500);
            ulong cycles = 0, iterM = 0;
            int live = 0;
            foreach (var h in handles)
            {
                ulong c; if (QueryProcessCycleTime(h, out c)) cycles += c;
                uint code; if (GetExitCodeProcess(h, out code)) { if (code == 259) live++; else iterM += code; }
                CloseHandle(h);
            }
            JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION acct;
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION ext;
            QueryInformationJobObject(job, 8, out acct, Marshal.SizeOf(typeof(JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION)), IntPtr.Zero);
            QueryInformationJobObject(job, 9, out ext, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)), IntPtr.Zero);
            CloseHandle(job); // kill-on-close: nothing outlives the bench
            double userS = acct.TotalUserTime / 1e7, kernelS = acct.TotalKernelTime / 1e7;
            sb.Append(",\"workload\":{\"procs\":" + procs + ",\"threads\":" + threads + ",\"memMb\":" + memMb + ",\"spawnPerSecTarget\":" + spawnPerSec +
                ",\"spawned\":" + spawned + ",\"spawnFailed\":" + spawnFailed + ",\"totalProcesses\":" + acct.TotalProcesses +
                ",\"spawnPerS\":" + F(acct.TotalProcesses / secs) + ",\"userS\":" + F(userS) + ",\"kernelS\":" + F(kernelS) +
                ",\"peakJobMb\":" + ((ulong)ext.PeakJobMemoryUsed >> 20) + ",\"ioReadMb\":" + F(acct.ReadTransferCount / 1048576.0) +
                ",\"ioWriteMb\":" + F(acct.WriteTransferCount / 1048576.0) + ",\"cyclesG\":" + F(cycles / 1e9) + ",\"iterationsM\":" + iterM +
                ",\"workerClass\":\"" + (observedClass ?? "?") + "\",\"workerAbs\":" + workerAbs + ",\"stillRunningAtEnd\":" + live + "}");
        }
        sb.Append("}");
        Console.WriteLine(sb.ToString());
        return 0;
    }

    static string Esc(string s) { return (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\""); }

    static List<uint> JobPids(IntPtr job)
    {
        var res = new List<uint>();
        int size = 8 + 8 * 4096;
        IntPtr buf = Marshal.AllocHGlobal(size);
        try
        {
            if (!QueryInformationJobObject(job, 3 /* JobObjectBasicProcessIdList */, buf, size, IntPtr.Zero)) return res;
            int count = Marshal.ReadInt32(buf, 4);
            for (int i = 0; i < count; i++) res.Add((uint)Marshal.ReadInt64(buf, 8 + 8 * i));
        }
        finally { Marshal.FreeHGlobal(buf); }
        return res;
    }

    static string NameOf(uint pid)
    {
        IntPtr h = OpenProcess(0x1000 /* QUERY_LIMITED_INFORMATION */, false, pid);
        if (h == IntPtr.Zero) return "?";
        try
        {
            var sb = new StringBuilder(1024); int len = sb.Capacity;
            return QueryFullProcessImageNameW(h, 0, sb, ref len) ? System.IO.Path.GetFileName(sb.ToString()) : "?";
        }
        finally { CloseHandle(h); }
    }
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr h, int flags, StringBuilder name, ref int size);

    /// mode "cmd": one real command line at Normal priority in a kill-on-close job (no priority or CPU limit: those are
    /// rejected fixes), measured until it exits or `ms` passes. Then whatever is still alive in the job is listed and
    /// the job is terminated; "activeAfterKill" must be 0 (no ghost processes).
    public static int RunCmd(int ms, double periodMs, double frameWorkMs, string cwd, string cmd, Func<HashSet<uint>> pids)
    {
        if (string.IsNullOrEmpty(cmd)) { Console.Error.WriteLine("pc-probe: --cmd is required for mode cmd"); return 2; }
        if (ms <= 0 || ms > MaxCmdMs) { Console.Error.WriteLine("pc-probe: --ms must be 1.." + MaxCmdMs + " for mode cmd"); return 2; }
        double refreshMs = RefreshPeriodMs();
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        var lim = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        lim.Basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref lim, Marshal.SizeOf(lim)))
        { Console.Error.WriteLine("pc-probe: could not create the job (" + Marshal.GetLastWin32Error() + ")"); return 1; }

        var gpu = new GpuSampler(); gpu.Start();
        var a = ReadSys(pids);
        var sw = Stopwatch.StartNew();
        var wake = new WakeCanary(); wake.Start(periodMs);
        var frames = new FrameCanary(); frames.Start(frameWorkMs, refreshMs);

        var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si);
        PROCESS_INFORMATION pi;
        if (!CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_SUSPENDED | CREATE_NO_WINDOW | NORMAL_PRIORITY_CLASS, IntPtr.Zero, cwd, ref si, out pi))
        {
            int err = Marshal.GetLastWin32Error();
            wake.Stop(); frames.Stop(); gpu.StopJson(); CloseHandle(job);
            Console.Error.WriteLine("pc-probe: could not start the command (" + err + "): " + cmd); return 1;
        }
        if (!AssignProcessToJobObject(job, pi.hProcess))
        {
            TerminateProcess(pi.hProcess, 1); CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
            wake.Stop(); frames.Stop(); gpu.StopJson(); CloseHandle(job);
            Console.Error.WriteLine("pc-probe: could not put the command in the job"); return 1;
        }
        ResumeThread(pi.hThread); CloseHandle(pi.hThread);
        bool timedOut = WaitForSingleObject(pi.hProcess, (uint)ms) != 0;
        double wallMs = sw.Elapsed.TotalMilliseconds;
        uint exitCode; if (!GetExitCodeProcess(pi.hProcess, out exitCode)) exitCode = 999;
        CloseHandle(pi.hProcess);
        var survivors = JobPids(job);
        var survivorJson = new List<string>();
        foreach (var p in survivors) survivorJson.Add("{\"pid\":" + p + ",\"name\":\"" + Esc(NameOf(p)) + "\"}");

        wake.Stop(); frames.Stop();
        double secs = sw.Elapsed.TotalSeconds;
        var b = ReadSys(pids);
        string gpuJson = gpu.StopJson();
        string tempAfter = CpuTempC();

        JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION acct;
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION ext;
        QueryInformationJobObject(job, 8, out acct, Marshal.SizeOf(typeof(JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION)), IntPtr.Zero);
        QueryInformationJobObject(job, 9, out ext, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)), IntPtr.Zero);

        // Teardown: terminate everything still in the job and wait (bounded) until the kernel reports it empty.
        var td = Stopwatch.StartNew();
        TerminateJobObject(job, 1);
        JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION after = acct;
        while (td.ElapsedMilliseconds < 3000)
        {
            QueryInformationJobObject(job, 8, out after, Marshal.SizeOf(typeof(JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION)), IntPtr.Zero);
            if (after.ActiveProcesses == 0) break;
            Thread.Sleep(1);
        }
        double teardownMs = td.Elapsed.TotalMilliseconds;
        CloseHandle(job);

        var sb = new StringBuilder();
        sb.Append("{\"mode\":\"cmd\",\"ms\":" + (int)sw.ElapsedMilliseconds + ",\"selfClass\":\"" + ClassName(GetPriorityClass(GetCurrentProcess())) + "\"");
        sb.Append(",\"wake\":" + wake.Json() + ",\"frames\":" + frames.Json() + "," + SysJson(a, b, secs, 1000.0 / refreshMs));
        sb.Append(",\"gpu\":" + gpuJson + ",\"cpuTempC\":{\"before\":null,\"after\":" + tempAfter + "}");
        sb.Append(",\"cmd\":{\"exitCode\":" + (timedOut ? "null" : ((int)exitCode).ToString()) + ",\"timedOut\":" + (timedOut ? "true" : "false") +
            ",\"wallMs\":" + F(wallMs) + ",\"totalProcesses\":" + acct.TotalProcesses + ",\"userS\":" + F(acct.TotalUserTime / 1e7) +
            ",\"kernelS\":" + F(acct.TotalKernelTime / 1e7) + ",\"peakJobMb\":" + ((ulong)ext.PeakJobMemoryUsed >> 20) +
            ",\"ioReadMb\":" + F(acct.ReadTransferCount / 1048576.0) + ",\"ioWriteMb\":" + F(acct.WriteTransferCount / 1048576.0) +
            ",\"survivors\":[" + string.Join(",", survivorJson) + "],\"activeAfterKill\":" + after.ActiveProcesses + ",\"teardownMs\":" + F(teardownMs) + "}}");
        Console.WriteLine(sb.ToString());
        return 0;
    }

    /// Worker: `threads` threads spin at absolute priority `abs` until `ms` after start, touching `memMb` of memory.
    /// Exit code = millions of loop iterations done (the work, so Normal vs below normal throughput can be compared).
    public static int Burn(int ms, int threads, int memMb, int abs)
    {
        ms = Math.Min(ms, MaxStressMs + 500);
        long deadline = Stopwatch.GetTimestamp() + (long)(ms * (double)Stopwatch.Frequency / 1000.0);
        byte[] mem = memMb > 0 ? new byte[(long)memMb << 20] : new byte[0];
        long total = 0;
        var ts = new Thread[Math.Max(1, threads)];
        for (int i = 0; i < ts.Length; i++)
        {
            int idx = i;
            ts[i] = new Thread(() =>
            {
                PinAbsolutePriority(abs);
                long n = 0; ulong x = (ulong)(idx + 1) * 0x9E3779B97F4A7C15UL;
                int stride = 4096 * ts.Length, page = idx * 4096;
                while (true)
                {
                    for (int k = 0; k < 4096; k++) { x ^= x << 13; x ^= x >> 7; x ^= x << 17; }
                    n += 4096;
                    if (mem.Length > 0) { mem[page] = (byte)x; page += stride; if (page >= mem.Length) page = idx * 4096; }
                    if (Stopwatch.GetTimestamp() >= deadline) break;
                }
                Interlocked.Add(ref total, n);
            }) { IsBackground = true };
            ts[i].Start();
        }
        foreach (var t in ts) t.Join();
        return (int)Math.Min(int.MaxValue, total / 1000000);
    }
}
