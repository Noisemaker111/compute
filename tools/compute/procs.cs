// `pc-probe cpu`: the PC meter's eyes (compute-daemon.mjs on Windows asks; compute-pool/pc-top.mjs reads the answers).
// Compiled into pc-probe.exe with pc-probe.cs, smooth.cs and watch.cs (build.cmd).
//
// Nothing here runs on a clock: each line on stdin asks for one answer, and the daemon asks on its existing 1 s tick.
// One answer is one JSON line:
//   {"t":<unix ms>,"sys":[idle,kernel,user],"up":[[pid,ppid,"name",createdMs,cpu,ws,readBytes,writeBytes],...],"gone":[pid,...]}
//   sys   GetSystemTimes, summed over every logical CPU, in 100 ns (kernel includes idle), so busy = kernel + user - idle.
//   up    processes that are new since the last answer or whose CPU or I/O moved: cpu = user + kernel time in 100 ns
//         over the process's life, ws = working set bytes, readBytes/writeBytes = ReadTransferCount/WriteTransferCount.
//         The first answer lists every process.
//   gone  pids listed before that are no longer running (or whose pid now names a newer process, which is in `up`).
// The table comes from one NtQuerySystemInformation(SystemProcessInformation) call: every process's times, parent, image
// name and working set without opening any process (~1 ms for 400 processes), so protected games are never touched.
// stdin EOF ends it.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

static class Procs
{
    // SYSTEM_PROCESS_INFORMATION as winternl.h / the NT headers lay it out (x64). Sequential layout lets the compiler place
    // each field; Run checks the struct size against the documented 0x100 bytes so a wrong field list fails loudly.
    [StructLayout(LayoutKind.Sequential)]
    struct SYSTEM_PROCESS_INFORMATION
    {
        public uint NextEntryOffset, NumberOfThreads;
        public long WorkingSetPrivateSize;
        public uint HardFaultCount, NumberOfThreadsHighWatermark;
        public ulong CycleTime;
        public long CreateTime, UserTime, KernelTime;
        public ushort NameLength, NameMaximumLength;
        public IntPtr NameBuffer;
        public int BasePriority;
        public IntPtr UniqueProcessId, InheritedFromUniqueProcessId;
        public uint HandleCount, SessionId;
        public UIntPtr UniqueProcessKey, PeakVirtualSize, VirtualSize;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize, WorkingSetSize, QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage, QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage,
            PagefileUsage, PeakPagefileUsage, PrivatePageCount;
        public long ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr buf, int len, out int needed);
    [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);

    const int SystemProcessInformation = 5;
    const int STATUS_INFO_LENGTH_MISMATCH = unchecked((int)0xC0000004);
    const long UNIX_EPOCH_FT = 116444736000000000L;

    struct Seen { public long Created, Cpu, ReadB, WriteB; }

    // Field offsets from the struct above (Marshal.OffsetOf), so each entry reads 10 fields instead of marshalling 256 bytes.
    static readonly int O_CREATE = Off("CreateTime"), O_USER = Off("UserTime"), O_KERNEL = Off("KernelTime"), O_NAMELEN = Off("NameLength"),
        O_NAMEBUF = Off("NameBuffer"), O_PID = Off("UniqueProcessId"), O_PPID = Off("InheritedFromUniqueProcessId"), O_WS = Off("WorkingSetSize"),
        O_READ = Off("ReadTransferCount"), O_WRITE = Off("WriteTransferCount");
    static int Off(string f) { return Marshal.OffsetOf(typeof(SYSTEM_PROCESS_INFORMATION), f).ToInt32(); }

    public static int Run()
    {
        int size = Marshal.SizeOf(typeof(SYSTEM_PROCESS_INFORMATION));
        if (IntPtr.Size != 8 || size != 0x100)
        {
            Console.Error.WriteLine("pc-probe cpu: SYSTEM_PROCESS_INFORMATION is " + size + " bytes here, expected 0x100 (x64)");
            return 3;
        }
        var stdout = Console.OpenStandardOutput();
        var stdin = Console.In;
        var seen = new Dictionary<long, Seen>();
        int bufLen = 1 << 20;
        IntPtr buf = Marshal.AllocHGlobal(bufLen);
        try
        {
            string request;
            while ((request = stdin.ReadLine()) != null)
            {
                if (ComputeRunJob.Control(request)) continue;
                ComputeRunJob.ReleaseEmpty();
                int needed, st;
                while ((st = NtQuerySystemInformation(SystemProcessInformation, buf, bufLen, out needed)) == STATUS_INFO_LENGTH_MISMATCH)
                {
                    Marshal.FreeHGlobal(buf);
                    bufLen = Math.Max(bufLen * 2, needed + (64 << 10));
                    buf = Marshal.AllocHGlobal(bufLen);
                }
                long idle, kernel, user;
                GetSystemTimes(out idle, out kernel, out user);
                var sb = new StringBuilder(8192);
                sb.Append("{\"t\":").Append(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
                  .Append(",\"sys\":[").Append(idle).Append(',').Append(kernel).Append(',').Append(user).Append("],\"up\":[");
                var now = new HashSet<long>();
                bool first = true;
                if (st >= 0)
                {
                    long off = 0;
                    for (;;)
                    {
                        IntPtr p = new IntPtr(buf.ToInt64() + off);
                        uint next = (uint)Marshal.ReadInt32(p);
                        long pid = Marshal.ReadIntPtr(p, O_PID).ToInt64();
                        if (pid != 0) // pid 0 is the idle process: its time is `idle` in sys
                        {
                            now.Add(pid);
                            long created = Marshal.ReadInt64(p, O_CREATE);
                            long cpu = Marshal.ReadInt64(p, O_USER) + Marshal.ReadInt64(p, O_KERNEL);
                            long readB = Math.Max(0L, Marshal.ReadInt64(p, O_READ));
                            long writeB = Math.Max(0L, Marshal.ReadInt64(p, O_WRITE));
                            Seen was;
                            if (!seen.TryGetValue(pid, out was) || was.Created != created || was.Cpu != cpu || was.ReadB != readB || was.WriteB != writeB)
                            {
                                seen[pid] = new Seen { Created = created, Cpu = cpu, ReadB = readB, WriteB = writeB };
                                IntPtr nameBuf = Marshal.ReadIntPtr(p, O_NAMEBUF);
                                string name = nameBuf == IntPtr.Zero ? (pid == 4 ? "System" : "") : Marshal.PtrToStringUni(nameBuf, (ushort)Marshal.ReadInt16(p, O_NAMELEN) / 2);
                                long createdMs = created > UNIX_EPOCH_FT ? (created - UNIX_EPOCH_FT) / 10000 : 0;
                                if (!first) sb.Append(',');
                                first = false;
                                sb.Append('[').Append(pid).Append(',').Append(Marshal.ReadIntPtr(p, O_PPID).ToInt64()).Append(",\"").Append(Esc(name)).Append("\",")
                                  .Append(createdMs).Append(',').Append(cpu).Append(',').Append((ulong)Marshal.ReadInt64(p, O_WS))
                                  .Append(',').Append(readB).Append(',').Append(writeB);
                                if (PcProbe.IsKnownGame(name) && PcProbe.IsAgentGamePathPublic(PcProbe.GetImagePathPublic((uint)pid)))
                                {
                                    sb.Append(",1");
                                }
                                sb.Append(']');
                            }
                        }
                        if (next == 0) break;
                        off += next;
                    }
                }
                sb.Append("],\"gone\":[");
                first = true;
                var drop = new List<long>();
                foreach (var pid in seen.Keys) if (!now.Contains(pid)) drop.Add(pid);
                foreach (var pid in drop)
                {
                    seen.Remove(pid);
                    if (!first) sb.Append(',');
                    first = false;
                    sb.Append(pid.ToString(CultureInfo.InvariantCulture));
                }
                sb.Append("]}\n");
                byte[] b = Encoding.UTF8.GetBytes(sb.ToString());
                try { stdout.Write(b, 0, b.Length); stdout.Flush(); } catch { return 0; }
            }
        }
        finally { Marshal.FreeHGlobal(buf); }
        return 0;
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
}
