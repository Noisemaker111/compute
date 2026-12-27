# setup-agent-user.ps1: one-time setup (and undo) of compute-agent, the standard local Windows user pc-sandbox runs its T3 server as (Lock 1).
# Run it through `bun tools/pc-sandbox/pc-sandbox.ts setup-user [--apply|--remove]`, which computes the plan (agentUserPlan in
# pc-sandbox.ts: who gets what) and hands it over as -PlanFile; this script only executes it, so the allowlist has one source.
#   -Action plan            dry run, no admin: what apply would do, plus the current state (user, credential, seclogon)
#   -Action apply           (admin) user in Users only, random 32-char password kept ONLY in the owner's DPAPI file, hidden from the
#                           sign-in screen, SeBatchLogonRight, profile, ACLs on the plan's dirs, config links in its profile
#   -Action remove          (admin) undoes apply from the record it wrote: ACEs, links, rights, profile, account, credential
#   -Action cred-selftest   no admin: writes a fresh credential to -CredFile for -User and prints its length + hash prefix only
# Without admin, apply/remove exit 2 with the one-line elevated command, or with -Elevate ask UAC once (one prompt) and rerun.
# The password is never printed, logged, passed on a command line or written anywhere but the DPAPI (CurrentUser) file,
# which only the owner (and SYSTEM) can open and only the owner's DPAPI key decrypts. Test: pc-sandbox.test.ts ("agent user setup").
[CmdletBinding()]
param(
    [ValidateSet('plan', 'apply', 'remove', 'cred-selftest')] [string] $Action = 'plan',
    [string] $PlanFile,
    [string] $ResultFile,
    [string] $CredFile,
    [string] $User,
    [switch] $Elevate,
    [switch] $Json
)
$ErrorActionPreference = 'Stop'
$Entropy = [Text.Encoding]::UTF8.GetBytes('compute.pc-sandbox.agent-user.v1') # supervisor.cs AgentUser.Entropy
$HideKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
$Me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function New-AgentPassword {
    # 32 chars from 72 symbols by rejection sampling (no modulo bias), with every character class Windows' policy may ask for.
    # No quote or backslash, so the credential JSON never needs escaping.
    $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#$%*+-=?@^_~'.ToCharArray()
    $limit = 256 - (256 % $alphabet.Length)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $one = New-Object byte[] 1
    do {
        $sb = New-Object Text.StringBuilder
        while ($sb.Length -lt 32) {
            $rng.GetBytes($one)
            if ($one[0] -lt $limit) { [void]$sb.Append($alphabet[$one[0] % $alphabet.Length]) }
        }
        $pw = $sb.ToString()
    } until ($pw -cmatch '[a-z]' -and $pw -cmatch '[A-Z]' -and $pw -match '[0-9]' -and $pw -match '[^A-Za-z0-9]')
    return $pw
}

function Protect-Cred([string] $path, [string] $name, [string] $pw) {
    Add-Type -AssemblyName System.Security
    $plain = [Text.Encoding]::UTF8.GetBytes('{"user":"' + $name + '","password":"' + $pw + '"}')
    try { $blob = [Security.Cryptography.ProtectedData]::Protect($plain, $Entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser) }
    finally { [Array]::Clear($plain, 0, $plain.Length) }
    $dir = Split-Path -Parent $path
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    [IO.File]::WriteAllBytes($path, $blob)
    # the owner and SYSTEM only (no inherited Administrators/agent ACEs); the blob is useless without the owner's DPAPI key anyway.
    & icacls.exe $path /inheritance:r /grant:r "*${Me}:(F)" "*S-1-5-18:(F)" /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls on $path failed ($LASTEXITCODE)" }
}

function Get-Sha16([string] $s) {
    $sha = [Security.Cryptography.SHA256]::Create()
    return (($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($s)) | ForEach-Object { $_.ToString('x2') }) -join '').Substring(0, 16)
}

function Out-Result($r) {
    if ($ResultFile) { $r | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $ResultFile -Encoding UTF8 }
    if ($Json) { $r | ConvertTo-Json -Depth 6 -Compress; return }
    "pc-sandbox agent user: $($r.action)   user: $($r.user.name)   admin shell: $($r.admin)"
    if ($r.state) {
        foreach ($k in 'exists', 'enabled', 'inAdministrators', 'sid', 'profile') { if ($null -ne $r.state.$k) { "  $k`: $($r.state.$k)" } }
        "  credential: $($r.credFile.path) ($(if ($r.credFile.exists) { 'present' } else { 'absent' }))"
        "  seclogon: $($r.seclogon.status), start $($r.seclogon.startType)"
    }
    foreach ($s in $r.steps) { "  $($s.do)  $($s.target)" }
    foreach ($v in $r.violations) { "  VIOLATION  $v" }
    if ($r.note) { $r.note }
}

if ($Action -eq 'cred-selftest') {
    if (-not $CredFile -or -not $User) { throw 'cred-selftest needs -CredFile and -User' }
    $pw = New-AgentPassword
    Protect-Cred $CredFile $User $pw
    Out-Result ([ordered]@{ action = 'cred-selftest'; admin = (Test-Admin); user = @{ name = $User }; credFile = $CredFile; chars = $pw.Length; sha256 = (Get-Sha16 $pw) })
    exit 0
}

if (-not $PlanFile -or -not (Test-Path -LiteralPath $PlanFile)) { throw "-PlanFile is required (pc-sandbox.ts setup-user writes it)" }
$plan = Get-Content -LiteralPath $PlanFile -Raw | ConvertFrom-Json
$name = $plan.user
$admin = Test-Admin

function Test-Under([string] $p, [string] $dir) {
    $a = [IO.Path]::GetFullPath($p).TrimEnd('\').ToLowerInvariant()
    $b = [IO.Path]::GetFullPath($dir).TrimEnd('\').ToLowerInvariant()
    return ($a -eq $b) -or $a.StartsWith($b + '\')
}

# Stat-only ACEs go only on parents of grants that exist on this PC.
$liveGrants = @($plan.grants | Where-Object { Test-Path -LiteralPath $_.path })
$liveStatOnly = @($plan.statOnly | Where-Object { $d = $_; Test-Path -LiteralPath $d } | Where-Object { $d = $_; @($liveGrants | Where-Object { Test-Under $_.path $d }).Count -gt 0 })

function Get-AgentState {
    $u = Get-LocalUser -Name $name -ErrorAction SilentlyContinue
    $s = [ordered]@{ exists = [bool]$u; enabled = $null; inAdministrators = $null; sid = $null; profile = $null }
    if ($u) {
        $s.enabled = $u.Enabled
        $s.sid = $u.SID.Value
        try { $s.inAdministrators = [bool](Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | Where-Object { $_.SID.Value -eq $u.SID.Value }) }
        catch { $s.inAdministrators = [bool]((& net.exe user $name) -match '\*Administrators') }
        $p = Get-ItemProperty -LiteralPath "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($u.SID.Value)" -ErrorAction SilentlyContinue
        if ($p) { $s.profile = $p.ProfileImagePath }
    }
    return $s
}

function Get-Steps($state) {
    $steps = New-Object Collections.ArrayList
    $add = { param($do, $target) [void]$steps.Add([ordered]@{ do = $do; target = $target }) }
    if ($Action -eq 'remove') {
        $rec = $null
        if (Test-Path -LiteralPath $plan.recordFile) { $rec = Get-Content -LiteralPath $plan.recordFile -Raw | ConvertFrom-Json }
        $src = if ($rec) { $rec } else { $plan }
        foreach ($g in $src.grants) { & $add 'revoke' $g.path }
        foreach ($d in $src.statOnly) { & $add 'revoke stat-only' $d }
        foreach ($l in $src.links) { & $add 'unlink' $(if ($rec) { $l.path } else { Join-Path $plan.profileDir $l.link }) }
        & $add 'revoke right' ($plan.rights -join ', ')
        & $add 'unhide' "$HideKey\$name"
        & $add 'delete profile' $(if ($state.profile) { $state.profile } else { $plan.profileDir })
        & $add 'delete user' $name
        & $add 'delete credential' $plan.credFile
        & $add 'delete record' $plan.recordFile
        return $steps
    }
    & $add $(if ($state.exists) { 'reset password + enable' } else { 'create standard user' }) "$name (password never expires, cannot change it)"
    & $add 'group' 'member of Users; never Administrators'
    & $add 'write DPAPI credential (the owner only)' $plan.credFile
    & $add 'hide from sign-in screen' "$HideKey\$name = 0"
    foreach ($r in $plan.rights) { & $add 'grant right' $r }
    & $add 'create profile + test logon (Secondary Logon)' $(if ($state.profile) { $state.profile } else { $plan.profileDir })
    foreach ($g in $plan.grants) {
        if (Test-Path -LiteralPath $g.path) { & $add "grant $($g.access)" $g.path } else { & $add 'skip missing' $g.path }
    }
    foreach ($d in $liveStatOnly) { & $add 'grant stat-only (this folder, read attributes)' $d }
    foreach ($l in $plan.links) {
        if (Test-Path -LiteralPath $l.target) { & $add "link ($($l.kind))" "$(Join-Path $plan.profileDir $l.link) -> $($l.target)" }
    }
    foreach ($d in $plan.deny) { & $add 'verify no ACE for the agent' $d }
    & $add 'write record' $plan.recordFile
    return $steps
}

$state = Get-AgentState
$svc = Get-Service seclogon -ErrorAction SilentlyContinue
$result = [ordered]@{
    action = $Action; admin = $admin; ok = $true
    user = @{ name = $name }; state = $state
    credFile = @{ path = $plan.credFile; exists = (Test-Path -LiteralPath $plan.credFile) }
    seclogon = @{ status = $(if ($svc) { "$($svc.Status)" } else { 'missing' }); startType = $(if ($svc) { "$($svc.StartType)" } else { $null }) }
    steps = (Get-Steps $state); violations = @(); note = $null
}

if ($Action -eq 'plan') {
    $result.note = 'Dry run: nothing changed. Apply with `bun tools/pc-sandbox/pc-sandbox.ts setup-user --apply` (one UAC prompt).'
    Out-Result $result
    exit 0
}

if (-not $admin) {
    if (-not $Elevate) {
        $result.ok = $false
        $result.note = "Needs admin. One line, one UAC prompt: bun tools/pc-sandbox/pc-sandbox.ts setup-user $(if ($Action -eq 'remove') { '--remove' } else { '--apply' })"
        Out-Result $result
        exit 2
    }
    # One UAC prompt, then this same script runs elevated (same user, so the same DPAPI key) and hands its result back.
    $rf = Join-Path $env:TEMP ("pc-sandbox-user-result-" + [guid]::NewGuid().ToString('n') + '.json')
    $argLine = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Action $Action -PlanFile `"$PlanFile`" -ResultFile `"$rf`" -Json"
    try { $p = Start-Process -FilePath powershell.exe -ArgumentList $argLine -Verb RunAs -WindowStyle Hidden -Wait -PassThru }
    catch {
        $result.ok = $false
        $result.note = "UAC was declined or is unavailable ($($_.Exception.Message)); nothing changed."
        Out-Result $result
        exit 2
    }
    if (Test-Path -LiteralPath $rf) {
        $r = Get-Content -LiteralPath $rf -Raw | ConvertFrom-Json
        Remove-Item -LiteralPath $rf -Force
        $ResultFile = $null
        Out-Result $r
    } else { "elevated run left no result (exit $($p.ExitCode))" }
    exit $p.ExitCode
}

# ---------- elevated from here on ----------

$lsaSrc = @'
using System; using System.Runtime.InteropServices; using System.Security.Principal;
public static class PcsAgentNative {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct LSA_UNICODE_STRING { public ushort Length, MaximumLength; public string Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct LSA_OBJECT_ATTRIBUTES { public int Length; public IntPtr RootDirectory, ObjectName; public uint Attributes; public IntPtr SecurityDescriptor, SecurityQualityOfService; }
  [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref LSA_OBJECT_ATTRIBUTES attrs, uint access, out IntPtr handle);
  [DllImport("advapi32.dll")] static extern uint LsaAddAccountRights(IntPtr h, byte[] sid, LSA_UNICODE_STRING[] rights, uint count);
  [DllImport("advapi32.dll")] static extern uint LsaRemoveAccountRights(IntPtr h, byte[] sid, bool all, LSA_UNICODE_STRING[] rights, uint count);
  [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr h);
  [DllImport("advapi32.dll")] static extern int LsaNtStatusToWinError(uint status);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int CreateProfile(string sid, string user, System.Text.StringBuilder path, uint cch);
  static byte[] Sid(string s) { var sid = new SecurityIdentifier(s); var b = new byte[sid.BinaryLength]; sid.GetBinaryForm(b, 0); return b; }
  /// <summary>0 or a Win32 error; removing a right the account does not have is not an error.</summary>
  public static int Right(string sid, string right, bool add) {
    var a = new LSA_OBJECT_ATTRIBUTES(); IntPtr h;
    uint st = LsaOpenPolicy(IntPtr.Zero, ref a, 0x000F0FFF, out h);
    if (st != 0) return LsaNtStatusToWinError(st);
    try {
      var r = new[] { new LSA_UNICODE_STRING { Buffer = right, Length = (ushort)(right.Length * 2), MaximumLength = (ushort)((right.Length + 1) * 2) } };
      st = add ? LsaAddAccountRights(h, Sid(sid), r, 1) : LsaRemoveAccountRights(h, Sid(sid), false, r, 1);
      int e = st == 0 ? 0 : LsaNtStatusToWinError(st);
      return (!add && e == 2) ? 0 : e;
    } finally { LsaClose(h); }
  }
  /// <summary>Creates the user's profile without a logon; returns its path, or the existing one.</summary>
  public static string Profile(string sid, string user) {
    var b = new System.Text.StringBuilder(260);
    int hr = CreateProfile(sid, user, b, 260);
    if (hr == 0) return b.ToString();
    if (hr == unchecked((int)0x800700B7)) return null; // already exists
    throw new System.ComponentModel.Win32Exception(hr & 0xFFFF, "CreateProfile failed: 0x" + hr.ToString("x8"));
  }
}
'@
Add-Type -TypeDefinition $lsaSrc

function Invoke-Icacls([string[]] $a) {
    $out = & icacls.exe @a 2>&1
    if ($LASTEXITCODE -ne 0) { throw "icacls $($a -join ' ') failed ($LASTEXITCODE): $out" }
}

function Get-ProfileDir([string] $sid) {
    $p = Get-ItemProperty -LiteralPath "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid" -ErrorAction SilentlyContinue
    if ($p) { return $p.ProfileImagePath }
    return $null
}

function Remove-Link([string] $p) {
    $item = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    if (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "$p is a real folder or file, not a link; refusing to delete it" }
    # Deleting the reparse point only; never the target's contents.
    if ($item.PSIsContainer) { [IO.Directory]::Delete($p, $false) } else { [IO.File]::Delete($p) }
}

$done = New-Object Collections.ArrayList
try {
    if ($Action -eq 'apply') {
        $pw = New-AgentPassword
        $sec = ConvertTo-SecureString $pw -AsPlainText -Force
        $u = Get-LocalUser -Name $name -ErrorAction SilentlyContinue
        if ($u) {
            Set-LocalUser -Name $name -Password $sec -PasswordNeverExpires $true -UserMayChangePassword $false
            Enable-LocalUser -Name $name
            [void]$done.Add("reset password: $name")
        } else {
            $u = New-LocalUser -Name $name -Password $sec -PasswordNeverExpires -AccountNeverExpires -UserMayNotChangePassword `
                -FullName 'Compute agent' -Description 'pc-sandbox runs agent T3 threads as this standard user (compute repo, tools/pc-sandbox)'
            [void]$done.Add("created user: $name")
        }
        $sid = $u.SID.Value
        try { Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $sid -ErrorAction Stop } catch { if ($_.FullyQualifiedErrorId -notmatch 'MemberExists') { throw } }
        try { Remove-LocalGroupMember -SID 'S-1-5-32-544' -Member $sid -ErrorAction Stop; [void]$done.Add('removed from Administrators') } catch { }
        Protect-Cred $plan.credFile $name $pw
        [void]$done.Add("credential: $($plan.credFile)")
        if (-not (Test-Path $HideKey)) { New-Item -Path $HideKey -Force | Out-Null }
        New-ItemProperty -Path $HideKey -Name $name -Value 0 -PropertyType DWord -Force | Out-Null
        foreach ($r in $plan.rights) {
            $e = [PcsAgentNative]::Right($sid, $r, $true)
            if ($e -ne 0) { throw "granting $r failed: $e" }
        }
        [void][PcsAgentNative]::Profile($sid, $name)
        $profileDir = Get-ProfileDir $sid
        if (-not $profileDir -or -not (Test-Path -LiteralPath $profileDir)) { throw "no profile for $name after CreateProfile" }
        # A real logon through Secondary Logon (what the supervisor uses): proves the password and loads the profile once.
        $cred = New-Object Management.Automation.PSCredential (".\$name", $sec)
        $t = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList '/d /c exit 7' -Credential $cred -LoadUserProfile `
            -WorkingDirectory "$env:SystemRoot\System32" -WindowStyle Hidden -Wait -PassThru
        if ($t.ExitCode -ne 7) { throw "test logon as $name exited $($t.ExitCode), expected 7" }
        $pw = $null; $sec = $null; $cred = $null
        [void]$done.Add("profile + test logon: $profileDir")

        $grants = New-Object Collections.ArrayList
        foreach ($g in $plan.grants) {
            if (-not (Test-Path -LiteralPath $g.path)) { continue }
            $isDir = Test-Path -LiteralPath $g.path -PathType Container
            $perm = if ($g.access -eq 'rw') { 'M' } else { 'RX' }
            $spec = if ($isDir) { "*${sid}:(OI)(CI)$perm" } else { "*${sid}:$perm" }
            Invoke-Icacls @($g.path, '/grant', $spec, '/C', '/Q')
            [void]$grants.Add([ordered]@{ path = $g.path; access = $g.access })
        }
        [void]$done.Add("granted $($grants.Count) paths")
        $stat = New-Object Collections.ArrayList
        foreach ($d in $liveStatOnly) {
            Invoke-Icacls @($d, '/grant', "*${sid}:(RA)", '/C', '/Q')
            [void]$stat.Add($d)
        }
        $links = New-Object Collections.ArrayList
        foreach ($l in $plan.links) {
            if (-not (Test-Path -LiteralPath $l.target)) { continue }
            $lp = Join-Path $profileDir $l.link
            $parent = Split-Path -Parent $lp
            if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
            $cur = Get-Item -LiteralPath $lp -Force -ErrorAction SilentlyContinue
            if ($cur) {
                if ($cur.Attributes -band [IO.FileAttributes]::ReparsePoint) { Remove-Link $lp }
                else { Rename-Item -LiteralPath $lp -NewName ("$($cur.Name).pre-pc-sandbox-" + (Get-Date -Format 'yyyyMMddHHmmss')) }
            }
            $type = if ($l.kind -eq 'file') { 'SymbolicLink' } else { 'Junction' }
            New-Item -ItemType $type -Path $lp -Target $l.target | Out-Null
            [void]$links.Add([ordered]@{ path = $lp; target = $l.target; kind = $l.kind })
        }
        [void]$done.Add("linked $($links.Count) configs into $profileDir")

        # The deny list must hold no ACE for the agent, explicit or inherited.
        foreach ($d in $plan.deny) {
            if (-not (Test-Path -LiteralPath $d)) { continue }
            $hit = (Get-Acl -LiteralPath $d).Access | Where-Object {
                try { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $sid } catch { $false }
            }
            if ($hit) { $result.violations += $d }
        }
        $state = Get-AgentState
        if ($state.inAdministrators) { $result.violations += "$name is in Administrators" }
        $rec = [ordered]@{ user = $name; sid = $sid; profileDir = $profileDir; credFile = $plan.credFile; grants = $grants; statOnly = $stat; links = $links; rights = $plan.rights; appliedAt = (Get-Date).ToString('o') }
        $rec | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $plan.recordFile -Encoding UTF8
        [void]$done.Add("record: $($plan.recordFile)")
        $result.state = $state
    } else {
        $rec = $null
        if (Test-Path -LiteralPath $plan.recordFile) { $rec = Get-Content -LiteralPath $plan.recordFile -Raw | ConvertFrom-Json }
        $u = Get-LocalUser -Name $name -ErrorAction SilentlyContinue
        $sid = if ($rec) { $rec.sid } elseif ($u) { $u.SID.Value } else { $null }
        $grants = if ($rec) { $rec.grants } else { $plan.grants }
        $stat = if ($rec) { $rec.statOnly } else { $plan.statOnly }
        if ($sid) {
            foreach ($g in @($grants) + @($stat | ForEach-Object { @{ path = $_ } })) {
                if ($g -and $g.path -and (Test-Path -LiteralPath $g.path)) { Invoke-Icacls @($g.path, '/remove:g', "*$sid", '/C', '/Q') }
            }
            [void]$done.Add('revoked ACEs')
            foreach ($r in $plan.rights) { [void][PcsAgentNative]::Right($sid, $r, $false) }
        }
        $profileDir = if ($rec) { $rec.profileDir } elseif ($sid) { Get-ProfileDir $sid } else { $null }
        $linkPaths = if ($rec) { @($rec.links | ForEach-Object { $_.path }) } elseif ($profileDir) { @($plan.links | ForEach-Object { Join-Path $profileDir $_.link }) } else { @() }
        foreach ($lp in $linkPaths) { Remove-Link $lp }
        if ($profileDir -and (Test-Path -LiteralPath $profileDir)) {
            # Belt and braces before the profile goes: no link inside it may still lead into the owner's profile.
            $left = Get-ChildItem -LiteralPath $profileDir -Recurse -Depth 3 -Force -Attributes ReparsePoint -ErrorAction SilentlyContinue |
                Where-Object { $_.Target -and (@($_.Target) | Where-Object { Test-Under $_ $plan.home }) }
            if ($left) { throw "links into the owner's profile remain in ${profileDir}: $($left.FullName -join ', '); not deleting the profile" }
        }
        [void]$done.Add("unlinked $($linkPaths.Count) configs")
        if (Get-ItemProperty -Path $HideKey -Name $name -ErrorAction SilentlyContinue) { Remove-ItemProperty -Path $HideKey -Name $name }
        if ($sid) {
            $prof = Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" -ErrorAction SilentlyContinue
            if ($prof) { $prof | Remove-CimInstance; [void]$done.Add("deleted profile $profileDir") }
        }
        if ($u) { Remove-LocalUser -Name $name; [void]$done.Add("deleted user $name") }
        foreach ($f in $plan.credFile, $plan.recordFile) { if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force } }
        [void]$done.Add('deleted credential + record')
        $result.state = Get-AgentState
    }
    $result.ok = ($result.violations.Count -eq 0)
} catch {
    $result.ok = $false
    $result.note = "failed: $($_.Exception.Message)"
}
$result.steps = $done
$result.credFile = @{ path = $plan.credFile; exists = (Test-Path -LiteralPath $plan.credFile) }
if (-not $result.note) { $result.note = if ($result.ok) { "Done ($Action). Prove it: bun tools/pc-sandbox/pc-sandbox.ts prove-user-wall" } else { "Violations found; see above." } }
Out-Result $result
exit ([int](-not $result.ok))
