// specs: the PC's static hardware names from native calls, in about a millisecond: `pc-probe specs [--drive C]` prints
//   {"physicalCores":12,"memType":26,"memSpeed":3200,"memEcc":false,"diskModel":"WD Green SN350 2TB"}
// (null for any field the machine does not report). pc-sandbox's detectHostSpecs reads it.
//
// Why native: the PowerShell + CIM query this replaced took 3.2-3.5 s on an idle PC (2026-12-14) against a 4.5 s kill, so
// under load it was killed and physicalCores came back null. The facts are one API call each:
// - physicalCores: GetLogicalProcessorInformationEx(RelationProcessorCore), one record per physical core;
// - memType/memSpeed/memEcc: the SMBIOS type 17 (Memory Device) records from GetSystemFirmwareTable('RSMB'), the same
//   table Win32_PhysicalMemory reads (first populated slot: SMBIOSMemoryType, configured or rated speed, total vs data width);
// - diskModel: IOCTL_STORAGE_QUERY_PROPERTY on the drive's volume (no admin needed), vendor + product as Get-Disk shows.
using System;
using System.Runtime.InteropServices;
using System.Text;

static class Specs
{
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetLogicalProcessorInformationEx(int rel, IntPtr buf, ref uint len);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetSystemFirmwareTable(uint sig, uint id, IntPtr buf, uint size);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(IntPtr h, uint code, byte[] inBuf, int inLen, byte[] outBuf, int outLen, out int got, IntPtr ov);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

    const int RelationProcessorCore = 0;
    const uint RSMB = 0x52534D42; // 'RSMB'
    const uint IOCTL_STORAGE_QUERY_PROPERTY = 0x002D1400;

    public static int Run(string drive)
    {
        var sb = new StringBuilder("{\"physicalCores\":");
        int cores = PhysicalCores();
        sb.Append(cores > 0 ? cores.ToString() : "null");
        int type, speed; bool ecc;
        if (Memory(out type, out speed, out ecc))
            sb.Append(",\"memType\":").Append(type).Append(",\"memSpeed\":").Append(speed > 0 ? speed.ToString() : "null").Append(",\"memEcc\":").Append(ecc ? "true" : "false");
        else sb.Append(",\"memType\":null,\"memSpeed\":null,\"memEcc\":false");
        string disk = DiskModel(drive);
        sb.Append(",\"diskModel\":").Append(disk == null ? "null" : "\"" + disk.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"").Append('}');
        Console.WriteLine(sb.ToString());
        return 0;
    }

    static int PhysicalCores()
    {
        uint len = 0;
        GetLogicalProcessorInformationEx(RelationProcessorCore, IntPtr.Zero, ref len);
        if (len == 0) return 0;
        IntPtr buf = Marshal.AllocHGlobal((int)len);
        try
        {
            if (!GetLogicalProcessorInformationEx(RelationProcessorCore, buf, ref len)) return 0;
            int n = 0;
            for (uint off = 0; off < len; n++)
            {
                uint size = (uint)Marshal.ReadInt32(buf, (int)off + 4); // { int Relationship; uint Size; ... }
                if (size == 0) break;
                off += size;
            }
            return n;
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    /// First populated SMBIOS Memory Device (type 17): its SMBIOSMemoryType, configured speed (else rated), and ECC
    /// (total width wider than data width).
    static bool Memory(out int type, out int speed, out bool ecc)
    {
        type = 0; speed = 0; ecc = false;
        uint size = GetSystemFirmwareTable(RSMB, 0, IntPtr.Zero, 0);
        if (size == 0) return false;
        IntPtr p = Marshal.AllocHGlobal((int)size);
        try
        {
            if (GetSystemFirmwareTable(RSMB, 0, p, size) != size) return false;
            var raw = new byte[size];
            Marshal.Copy(p, raw, 0, (int)size);
            int dataLen = BitConverter.ToInt32(raw, 4); // RawSMBIOSData: Used20CallingMethod, Major, Minor, DmiRevision, Length
            int i = 8, end = Math.Min(raw.Length, 8 + dataLen);
            while (i + 4 <= end)
            {
                int t = raw[i], len = raw[i + 1];
                if (len < 4) break;
                if (t == 17 && len >= 0x17)
                {
                    int sizeMb = BitConverter.ToUInt16(raw, i + 0x0C);
                    if (sizeMb != 0 && sizeMb != 0xFFFF) // 0: empty slot
                    {
                        type = raw[i + 0x12];
                        int rated = BitConverter.ToUInt16(raw, i + 0x15);
                        int configured = len >= 0x22 ? BitConverter.ToUInt16(raw, i + 0x20) : 0;
                        speed = configured > 0 && configured != 0xFFFF ? configured : rated != 0xFFFF ? rated : 0;
                        int total = BitConverter.ToUInt16(raw, i + 0x08), data = BitConverter.ToUInt16(raw, i + 0x0A);
                        ecc = total != 0xFFFF && data != 0xFFFF && total > data;
                        return true;
                    }
                }
                if (t == 127) break; // end of table
                // Skip the formatted area, then the string set (ends with a double NUL).
                int j = i + len;
                while (j + 1 < end && !(raw[j] == 0 && raw[j + 1] == 0)) j++;
                i = j + 2;
            }
            return false;
        }
        finally { Marshal.FreeHGlobal(p); }
    }

    /// The drive's disk as Get-Disk's FriendlyName shows it: vendor and product from the storage device descriptor.
    static string DiskModel(string drive)
    {
        IntPtr h = CreateFileW("\\\\.\\" + drive + ":", 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (h == IntPtr.Zero || h == (IntPtr)(-1)) return null;
        try
        {
            var query = new byte[12]; // STORAGE_PROPERTY_QUERY { StorageDeviceProperty = 0, PropertyStandardQuery = 0 }
            var outBuf = new byte[1024];
            int got;
            if (!DeviceIoControl(h, IOCTL_STORAGE_QUERY_PROPERTY, query, query.Length, outBuf, outBuf.Length, out got, IntPtr.Zero)) return null;
            string vendor = Str(outBuf, BitConverter.ToInt32(outBuf, 12), got), product = Str(outBuf, BitConverter.ToInt32(outBuf, 16), got);
            string name = (vendor + " " + product).Trim();
            while (name.Contains("  ")) name = name.Replace("  ", " ");
            return name.Length > 0 ? name : null;
        }
        finally { CloseHandle(h); }
    }

    static string Str(byte[] b, int off, int got)
    {
        if (off <= 0 || off >= got) return "";
        int e = off;
        while (e < got && b[e] != 0) e++;
        return Encoding.ASCII.GetString(b, off, e - off).Trim();
    }
}
