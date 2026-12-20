# PowerShell sends .cmd files through cmd.exe, which interprets &, |, %NAME% and
# nested quotes again. A native entry point can forward the original command
# line to Node, including empty strings, literal -- and stdin, without a shell.
param(
  [Parameter(Mandatory)][string]$BinDir,
  [string]$Entry = (Join-Path $PSScriptRoot '..\tools\compute.mjs'),
  [string]$Node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source,
  [switch]$StripTypes
)
$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$nodePath = (Get-Item -LiteralPath $Node).FullName
$entryPath = (Get-Item -LiteralPath $Entry).FullName
$flags = if ($StripTypes) { '--experimental-strip-types ' } else { '' }
$source = @"
using System;
using System.Diagnostics;

class ComputeLauncher {
    static int Main() {
        string line = Environment.CommandLine;
        int i = 0;
        bool quoted = false;
        while (i < line.Length) {
            if (line[i] == '"') quoted = !quoted;
            if (!quoted && (line[i] == ' ' || line[i] == '\t')) break;
            i++;
        }
        var start = new ProcessStartInfo(@"$nodePath", @"$flags""$entryPath""" + line.Substring(i));
        start.UseShellExecute = false;
        using (var child = Process.Start(start)) {
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
"@
$target = Join-Path $BinDir 'compute.exe'
$temp = Join-Path $BinDir ("compute-" + [Guid]::NewGuid().ToString('N'))
try {
  [IO.File]::WriteAllText("$temp.cs", $source, [Text.UTF8Encoding]::new($true))
  & $compiler /nologo /optimize+ /target:exe "/out:$temp.exe" "$temp.cs"
  if ($LASTEXITCODE -ne 0) { throw 'Could not compile the compute launcher' }
  Move-Item -LiteralPath "$temp.exe" -Destination $target -Force
} finally {
  Remove-Item -LiteralPath "$temp.cs", "$temp.exe" -Force -ErrorAction SilentlyContinue
}
