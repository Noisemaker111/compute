#!/usr/bin/env bash
# Proves pc-job end to end on a throwaway Windows machine, in Git Bash: the real receiver, connected by the real ssh to a
# Linux (WSL) running the real server side. Never run it on Jon's PC: it opens a window that counts as a game and kills
# pc-job. Usage: prove.sh <pc-job.exe> <pc-probe.exe>; WSL has sshd on 2222 and `pc-job` at ~/.local/bin.
set -uo pipefail
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
exe=$(cygpath -w "$1") probe=$2
root=$LOCALAPPDATA\\pc-job
failed=0 t0=$SECONDS
ok() { echo "ok   $((SECONDS - t0))s  $1"; }
bad() { echo "FAIL $((SECONDS - t0))s  $1"; failed=1; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }
server() { timeout 60 wsl.exe -d "$WSL_DISTRO" -u root --exec /root/.local/bin/pc-job "$@"; }
count() { tasklist.exe /fi "IMAGENAME eq $1" /fo csv /nh | grep -ci "\"$1\""; }
gone() { for _ in $(seq 50); do [ "$(count "$1")" = 0 ] && return 0; sleep 0.1; done; return 1; }
appears() { for _ in $(seq 100); do [ "$(count "$1")" != 0 ] && return 0; sleep 0.1; done; return 1; }
folder_gone() { for _ in $(seq 50); do [ ! -e "$(cygpath -u "$root")/jobs" ] && return 0; sleep 0.1; done; return 1; }
connected() { for _ in $(seq 100); do server cmd /c exit 0 </dev/null >/dev/null 2>&1 && return 0; sleep 0.2; done; return 1; }
serve() {
  "$1" serve --cpu 20 --ram-gb 1 -- 'C:\Windows\System32\OpenSSH\ssh.exe' -T -p 2222 -i "$KEY" -o BatchMode=yes -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=NUL -o ServerAliveInterval=2 -o ServerAliveCountMax=2 root@127.0.0.1 .local/bin/pc-job link >>"$work/serve" 2>&1 &
}

# A child with a name of its own, so finding none means something.
work=$(mktemp -d); child='C:\pcjob-test\left-behind.exe'
mkdir -p /c/pcjob-test /c/pcjob-test/steamapps/common/Game /c/pcjob-test/kept
cp /c/Windows/System32/PING.EXE /c/pcjob-test/left-behind.exe
cp "$probe" /c/pcjob-test/steamapps/common/Game/test-game.exe
echo precious >/c/pcjob-test/kept/file
game='C:\pcjob-test\steamapps\common\Game\test-game.exe'
printf '@echo off\r\nstart "" /b %s -n 600 127.0.0.1 >nul\r\npowershell -NoProfile -Command "Start-Process -WindowStyle Hidden %s -ArgumentList '"'"'-n 600 127.0.0.1'"'"'"\r\n' "$child" "$child" >/c/pcjob-test/leave.cmd

serve "$exe"
check "the PC connects" connected
[ $failed = 0 ] || {
  echo "pc-job.exe running: $(count pc-job.exe), ssh.exe: $(count ssh.exe)"; cat "$work/serve"
  server cmd /c exit 0 </dev/null
  wsl.exe -d "$WSL_DISTRO" -u root --exec ps -ef
  timeout 15 /c/Windows/System32/OpenSSH/ssh.exe -v -T -p 2222 -i "$KEY" -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL root@127.0.0.1 .local/bin/pc-job link </dev/null 2>&1 | tail -30
  exit 1
} # the rest would pass or fail for no reason

out=$(server cmd /c 'echo out& echo err 1>&2& exit 7' </dev/null 2>"$work/err"); code=$?
check "output, errors and exit code come back ($code)" test "$code-$(tr -d '\r\n ' <<<"$out")-$(tr -d '\r\n ' <"$work/err")" = 7-out-err
server cmd /c 'exit -1073741819' </dev/null; check "a crash code is not 0" test $? != 0
server no-such-program </dev/null 2>"$work/err"; code=$?
check "a program that is not there says so ($(tr -d '\r\n' <"$work/err"))" test $code = 69

head -c 5000000 /dev/urandom >"$work/in"
server cmd /c 'findstr /v "" >nul & exit 0' <"$work/in" >/dev/null 2>&1; check "a job may ignore its input" test $? = 0
tar -C "$work" -cf "$work/in.tar" in
server cmd /c 'tar -xf - && tar -cf - in' <"$work/in.tar" >"$work/back.tar" 2>/dev/null
mkdir "$work/back"; tar -C "$work/back" -xf "$work/back.tar" 2>/dev/null
check "5 MB in and out unchanged" cmp "$work/in" "$work/back/in"

out=$(server cmd /c 'cd & echo %TEMP%& echo x>a& attrib +r a& mkdir d& echo y>d\b& mklink /j j C:\pcjob-test\kept >nul& dir /b' </dev/null | tr -d '\r')
check "a job starts in its own folder, temp files too" test "$(head -2 <<<"$out" | tr '\n' ' ' | sed 's/  */ /g')" = "$root\\jobs\\job $root\\jobs\\job "
check "the folder is deleted, read-only files too" folder_gone
check "a folder it linked to is not emptied" grep -q precious /c/pcjob-test/kept/file

server cmd /c 'call C:\pcjob-test\leave.cmd & tasklist | C:\Windows\System32\find.exe /c "left-behind"' </dev/null >"$work/n" 2>/dev/null
check "the job really left children ($(tr -d '\r\n' <"$work/n"))" test "$(tr -d '\r\n ' <"$work/n")" = 2
check "none is left when it ends" test "$(count left-behind.exe)" = 0

cat >/c/pcjob-test/limits.ps1 <<'P'
Add-Type 'using System; using System.Runtime.InteropServices; public class N { [DllImport("ntdll")] public static extern int NtQueryInformationProcess(IntPtr h, int c, out int v, int n, IntPtr r); [DllImport("kernel32")] public static extern IntPtr GetCurrentProcess(); }'
$io = -1; [void][N]::NtQueryInformationProcess([N]::GetCurrentProcess(), 33, [ref]$io, 4, [IntPtr]::Zero)
$me = Get-Process -Id $PID
$big = 'allowed'; try { $a = New-Object byte[] 1500000000; for ($i = 0; $i -lt $a.Length; $i += 4096) { $a[$i] = 1 } } catch { $big = 'refused' }
"$($me.PriorityClass) $io $big"
P
out=$(server cmd /c 'powershell -NoProfile -ExecutionPolicy Bypass -File C:\pcjob-test\limits.ps1' </dev/null 2>/dev/null | tr -d '\r')
check "idle CPU, very low disk, 1 GB memory limit, in a job's child ($out)" test "$out" = "Idle 0 refused"

cat >/c/pcjob-test/spin.ps1 <<'P'
$n = [Environment]::ProcessorCount; $w = [Diagnostics.Stopwatch]::StartNew()
$p = 1..$n | ForEach-Object { Start-Process -PassThru -NoNewWindow powershell '-NoProfile -Command "while(1){}"' }
$p | ForEach-Object { [void]$_.Handle }
Start-Sleep 4; $a = ($p | ForEach-Object { $_.Refresh(); $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum; $t = $w.Elapsed.TotalSeconds
Start-Sleep 8; $b = ($p | ForEach-Object { $_.Refresh(); $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum
[int](100 * ($b - $a) / (($w.Elapsed.TotalSeconds - $t) * $n))
P
out=$(server powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\pcjob-test\spin.ps1' </dev/null 2>/dev/null | tr -d '\r\n')
check "every core spinning gets 20% of the CPU at most (${out}%)" test "${out:-99}" -ge 5 -a "${out:-99}" -le 24

server cmd /c "$child -n 600 127.0.0.1 >nul" </dev/null >/dev/null 2>&1 & first=$!
appears left-behind.exe
s=$SECONDS; server cmd /c exit 0 </dev/null 2>"$work/err"; code=$?
check "a second job is told no at once ($(tr -d '\r\n' <"$work/err"))" test $code = 69 -a $((SECONDS - s)) -lt 5
wsl.exe -d "$WSL_DISTRO" -u root --exec pkill -f 'pc-job cmd'; wait $first
check "a caller that goes away ends its job" gone left-behind.exe
check "the PC is back after that" connected

"$game" window --ms 600000 --title Game >/dev/null 2>&1 & appears test-game.exe; sleep 1
s=$SECONDS; server cmd /c exit 0 </dev/null 2>"$work/err"; code=$?
check "with a game open no job starts ($(tr -d '\r\n' <"$work/err"))" test $code = 75 -a $((SECONDS - s)) -lt 5
grep -q 'Jon is playing' "$work/err" || bad "the caller is told Jon is playing"
taskkill.exe /f /im test-game.exe >/dev/null; gone test-game.exe

server cmd /c "call C:\\pcjob-test\\leave.cmd & $child -n 600 127.0.0.1 >nul" </dev/null >/dev/null 2>"$work/err" & job=$!
appears left-behind.exe; sleep 2
"$game" window --ms 600000 --title Game >/dev/null 2>&1 &
s=$SECONDS; wait $job; code=$?
check "a game opening stops the running job ($(tr -d '\r\n' <"$work/err"), $((SECONDS - s)) s)" test $code = 75 -a $((SECONDS - s)) -lt 5
check "and everything it started" test "$(count left-behind.exe)" = 0
taskkill.exe /f /im test-game.exe >/dev/null; gone test-game.exe

server "$game" window --ms 3000 --title Game </dev/null >/dev/null 2>&1; code=$?
check "a game the job itself opens does not stop it ($code)" test $code = 0

server cmd /c "call C:\\pcjob-test\\leave.cmd & $child -n 600 127.0.0.1 >nul" </dev/null >/dev/null 2>"$work/err" & job=$!
appears left-behind.exe; sleep 1
wsl.exe -d "$WSL_DISTRO" -u root --exec pkill -f 'sshd.*root@notty'
check "the connection dropping ends everything in the job" gone left-behind.exe
wait $job; code=$?
check "and the caller hears it ($(tr -d '\r\n' <"$work/err"))" test $code = 69
check "the PC reconnects by itself" connected

server cmd /c "call C:\\pcjob-test\\leave.cmd & $child -n 600 127.0.0.1 >nul" </dev/null >/dev/null 2>&1 & job=$!
appears left-behind.exe; sleep 1
taskkill.exe /f /im pc-job.exe >/dev/null
check "the PC program dying ends everything in the job" gone left-behind.exe
check "and its ssh" gone ssh.exe
wait $job; server cmd /c exit 0 </dev/null 2>"$work/err"; code=$?
check "the caller hears the PC is away ($(tr -d '\r\n' <"$work/err"))" test $code = 69
serve "$exe"; check "started again, it works" connected
check "and what the crash left is deleted" folder_gone

powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object Name -in pc-job.exe, ssh.exe | ForEach-Object { 'process: {0} {1} parent {2} ({3}) started {4:HH:mm:ss.fff}: {5}' -f \$_.Name, \$_.ProcessId, \$_.ParentProcessId, (Get-Process -Id \$_.ParentProcessId -ErrorAction SilentlyContinue).Name, \$_.CreationDate, \$_.CommandLine }"
powershell -NoProfile -Command "\$p = Get-Process pc-job, ssh; \$a = (\$p | Measure-Object CPU -Sum).Sum; Start-Sleep 20; \$p | ForEach-Object { \$_.Refresh() }; \$b = (\$p | Measure-Object CPU -Sum).Sum; \$p | ForEach-Object { 'idle: {0} {1:n1} MB private, {2:n1} MB working set, {3} threads' -f \$_.Name, (\$_.PrivateMemorySize64/1MB), (\$_.WorkingSet64/1MB), \$_.Threads.Count }; 'idle CPU over 20 s: {0:n3} s' -f (\$b - \$a); 'listening ports: ' + @(Get-NetTCPConnection -State Listen | Where-Object { \$p.Id -contains \$_.OwningProcess }).Count"
check "nothing of ours listens" test "$(powershell -NoProfile -Command "\$p = (Get-Process pc-job, ssh -ErrorAction Stop).Id; @(Get-NetTCPConnection -State Listen | Where-Object { \$p -contains \$_.OwningProcess }).Count" | tr -d '\r\n')" = 0
taskkill.exe /f /im pc-job.exe >/dev/null; gone ssh.exe

# On an empty desktop there are no windows to read, so nothing says no game is open.
cat >/c/pcjob-test/blind.ps1 <<'P'
param($Exe, $Key)
Add-Type @'
using System; using System.Runtime.InteropServices;
public class D {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct SI { public int cb; public string r, desktop, title; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr p, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] public struct PI { public IntPtr p, t; public int pid, tid; }
  [DllImport("user32", CharSet = CharSet.Unicode)] public static extern IntPtr CreateDesktopW(string n, IntPtr d, IntPtr m, int f, uint a, IntPtr s);
  [DllImport("kernel32", CharSet = CharSet.Unicode)] public static extern bool CreateProcessW(string a, string c, IntPtr p, IntPtr t, bool i, int f, IntPtr e, string d, ref SI s, out PI o);
  public static int Start(string line) { CreateDesktopW("pcjob-blind", IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero); var s = new SI(); s.cb = Marshal.SizeOf(s); s.desktop = "pcjob-blind"; PI o; return CreateProcessW(null, line, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, null, ref s, out o) ? o.pid : 0; }
}
'@
$id = [D]::Start("`"$Exe`" serve -- C:\Windows\System32\OpenSSH\ssh.exe -T -p 2222 -i `"$Key`" -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL root@127.0.0.1 .local/bin/pc-job link")
Wait-Process -Id $id
P
powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\pcjob-test\blind.ps1' "$exe" "$KEY" & sleep 6
server cmd /c exit 0 </dev/null 2>"$work/err"; code=$?
check "windows that cannot be read count as a game ($(tr -d '\r\n' <"$work/err"))" test $code = 75
taskkill.exe /f /im pc-job.exe >/dev/null

echo "$((SECONDS - t0)) s"
exit $failed
