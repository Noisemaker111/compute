@echo off
rem Builds pc-sandbox-supervisor.exe (Job Object + security wall supervisor in supervisor.cs) with the C# compiler that ships with Windows (no SDK needed).
rem Usage: build.cmd [out.exe]   (default: pc-sandbox-supervisor.exe next to this file; tests pass a temp path).
rem Skips recompiling when the output is already newer than supervisor.cs. When the default exe is stale but held open by
rem the live pc-sandbox daemon, it builds pc-sandbox-supervisor.next.exe instead (proves it compiles) and exits 0; the
rem next `pc-sandbox start` after a `pc-sandbox stop` rebuilds the default exe (startSupervisor runs this script).
setlocal
set "DEF=%~dp0pc-sandbox-supervisor.exe"
set "OUT=%~1"
if "%OUT%"=="" set "OUT=%DEF%"
set "ISDEF=0"
if /i "%OUT%"=="%DEF%" set "ISDEF=1"
rem exit 0 = up to date, 3 = stale but locked by a running supervisor, 1 = build it
node -e "const fs=require('fs'),[e,s,d]=process.argv.slice(1);if(fs.existsSync(e)&&fs.statSync(e).mtimeMs>=fs.statSync(s).mtimeMs)process.exit(0);if(d==='1'&&fs.existsSync(e))try{fs.closeSync(fs.openSync(e,'r+'))}catch{process.exit(3)}process.exit(1)" "%OUT%" "%~dp0supervisor.cs" "%ISDEF%"
set "RC=%ERRORLEVEL%"
if "%RC%"=="0" exit /b 0
if "%RC%"=="3" (
  echo build.cmd: %DEF% is in use by the live pc-sandbox; building pc-sandbox-supervisor.next.exe instead. It goes live on the next pc-sandbox stop + start.
  set "OUT=%~dp0pc-sandbox-supervisor.next.exe"
  set "ISDEF=0"
)
"%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /optimize+ /target:exe /platform:x64 /r:System.Security.dll /out:"%OUT%" "%~dp0supervisor.cs" || exit /b 1
if "%ISDEF%"=="1" del "%~dp0pc-sandbox-supervisor.next.exe" 2>nul
exit /b 0
