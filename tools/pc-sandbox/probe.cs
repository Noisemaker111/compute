// probe.cs: one tiny native-API probe pc-sandbox runs inside and outside its walls (pc-sandbox.test.ts and `pc-sandbox prove-user-wall`).
// Every line it prints is `<op> ok...`, `<op> <stage>_err=<win32>` or `<op>=<value>`. Compiled on demand with Windows' own csc.exe.
using System; using System.IO; using System.Net; using System.Runtime.InteropServices; using System.Security.Principal; using System.Threading;
static class Probe {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr n, out IntPtr read);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandleW(string m);
  [DllImport("kernel32.dll")] static extern uint GetPriorityClass(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr t);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool IsTokenRestricted(IntPtr t);
  [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(IntPtr h, int type, uint info, IntPtr owner, IntPtr group, out IntPtr dacl, IntPtr sacl, out IntPtr sd);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, uint rev, uint info, out IntPtr str, IntPtr len);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct STARTUPINFO { public int cb; public IntPtr lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessWithLogonW(string user, string domain, IntPtr password, uint logonFlags, string app, System.Text.StringBuilder cmdLine, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  static int Win32(Exception e) { return Marshal.GetHRForException(e) & 0xFFFF; }
  static int Main(string[] a) {
    switch (a[0]) {
      case "vmread": {
        // kernel32 sits at the same base in every process this boot, so a real cross-process read returns its "MZ" header.
        IntPtr h = OpenProcess(0x0010 /* PROCESS_VM_READ */, false, int.Parse(a[1]));
        if (h == IntPtr.Zero) { Console.WriteLine("vmread open_err=" + Marshal.GetLastWin32Error()); return 0; }
        var buf = new byte[2]; IntPtr n;
        if (ReadProcessMemory(h, GetModuleHandleW("kernel32.dll"), buf, (IntPtr)2, out n)) Console.WriteLine("vmread ok=" + (char)buf[0] + (char)buf[1]);
        else Console.WriteLine("vmread read_err=" + Marshal.GetLastWin32Error());
        return 0; }
      case "restricted": {
        IntPtr h = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, int.Parse(a[1])), t;
        if (h == IntPtr.Zero || !OpenProcessToken(h, 0x0008 /* TOKEN_QUERY */, out t)) { Console.WriteLine("restricted open_err=" + Marshal.GetLastWin32Error()); return 0; }
        Console.WriteLine("restricted=" + IsTokenRestricted(t)); return 0; }
      case "owner": {
        // Which account a process runs as (needs PROCESS_QUERY_LIMITED_INFORMATION on it and TOKEN_QUERY on its token).
        IntPtr h = OpenProcess(0x1000, false, int.Parse(a[1])), t;
        if (h == IntPtr.Zero) { Console.WriteLine("owner open_err=" + Marshal.GetLastWin32Error()); return 0; }
        if (!OpenProcessToken(h, 0x0008, out t)) { Console.WriteLine("owner token_err=" + Marshal.GetLastWin32Error()); return 0; }
        using (var id = new WindowsIdentity(t)) Console.WriteLine("owner=" + id.Name.Substring(id.Name.IndexOf('\\') + 1));
        return 0; }
      case "whoami": Console.WriteLine("whoami=" + Environment.UserName); return 0;
      case "logon": {
        // The supervisor's --user API with a throwaway password: 1326 = Secondary Logon answered (bad user/password); 1058 = service disabled.
        var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO)); PROCESS_INFORMATION pi;
        IntPtr pw = Marshal.StringToHGlobalUni(Guid.NewGuid().ToString());
        bool ok = CreateProcessWithLogonW(a[1], ".", pw, 1 /* LOGON_WITH_PROFILE */, null, new System.Text.StringBuilder("cmd.exe /c exit 0"), 0x08000004, IntPtr.Zero, Environment.SystemDirectory, ref si, out pi);
        int e = Marshal.GetLastWin32Error(); Marshal.ZeroFreeGlobalAllocUnicode(pw);
        Console.WriteLine(ok ? "logon ok" : "logon err=" + e); return 0; }
      case "dacl": {
        // This process's own DACL in SDDL (it comes from the token's default DACL, so it shows who may open what this token creates).
        IntPtr dacl, sd, s;
        uint rc = GetSecurityInfo(GetCurrentProcess(), 6 /* SE_KERNEL_OBJECT */, 4 /* DACL */, IntPtr.Zero, IntPtr.Zero, out dacl, IntPtr.Zero, out sd);
        if (rc != 0) { Console.WriteLine("dacl get_err=" + rc); return 0; }
        if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, 4, out s, IntPtr.Zero)) { Console.WriteLine("dacl sddl_err=" + Marshal.GetLastWin32Error()); return 0; }
        Console.WriteLine("dacl=" + Marshal.PtrToStringUni(s)); LocalFree(s); LocalFree(sd); return 0; }
      case "http": {
        try {
          var req = (HttpWebRequest)WebRequest.Create(a[1]); req.Timeout = 10000; req.Proxy = null;
          using (var r = (HttpWebResponse)req.GetResponse()) Console.WriteLine("http " + (int)r.StatusCode);
        } catch (WebException e) {
          var r = e.Response as HttpWebResponse;
          Console.WriteLine(r != null ? "http " + (int)r.StatusCode : "http net_err=" + e.Status);
        }
        return 0; }
      case "read": try { Console.WriteLine("read ok=" + File.ReadAllText(a[1]).Trim()); } catch (Exception e) { Console.WriteLine("read io_err=" + Win32(e)); } return 0;
      case "write": try { File.WriteAllText(a[1], a[2]); Console.WriteLine("write ok"); } catch (Exception e) { Console.WriteLine("write io_err=" + Win32(e)); } return 0;
      case "list": try { Console.WriteLine("list ok=" + Directory.GetFileSystemEntries(a[1]).Length); } catch (Exception e) { Console.WriteLine("list io_err=" + Win32(e)); } return 0;
      case "priority": Console.WriteLine("priority=0x" + GetPriorityClass(GetCurrentProcess()).ToString("X")); return 0;
      case "env": Console.WriteLine("env " + a[1] + "=" + Environment.GetEnvironmentVariable(a[1])); return 0;
      case "sleep": Thread.Sleep(int.Parse(a[1])); return 0;
      case "exit": return int.Parse(a[1]);
    }
    return 2;
  }
}
