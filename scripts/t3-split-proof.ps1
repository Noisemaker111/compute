# Paired proof for the T3 CPU split: how fast T3's server answers while agent work burns its budget, timed from outside
# every Job Object (where T3's app and Jon sit). Run from an agent shell, so the burner lands in that shell's work job.
#   powershell -NoProfile -File scripts/t3-split-proof.ps1 [-Seconds 12] [-Threads 16]
param([int]$Seconds = 12, [int]$Threads = 16)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$lag = Join-Path $root "tools\compute-pool\t3-lag.mjs"
$node = (Get-Command node).Source
$out = Join-Path $env:TEMP ("t3-lag-" + [guid]::NewGuid().ToString("N") + ".json")
$ms = ($Seconds + 2) * 1000
$burnSrc = "const {Worker}=require('worker_threads');for(let i=0;i<$Threads;i++)new Worker('const e=Date.now()+$ms;while(Date.now()<e){}',{eval:true});"
$burner = if ($Threads -gt 0) { Start-Process -FilePath $node -ArgumentList @("-e", "`"$burnSrc`"") -NoNewWindow -PassThru } else { $null }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "`"$node`" `"$lag`" --seconds $Seconds --json --out `"$out`"" }
Wait-Process -Id $r.ProcessId
if ($burner) { Wait-Process -Id $burner.Id -ErrorAction SilentlyContinue }
$res = Get-Content $out -Raw | ConvertFrom-Json
Remove-Item $out
$res | Add-Member -NotePropertyName loadThreads -NotePropertyValue $Threads -PassThru | ConvertTo-Json -Compress -Depth 5
