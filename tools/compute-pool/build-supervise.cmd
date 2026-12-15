@echo off
rem Builds win-supervise.exe (the Job Object half of compute's job supervisor, win-supervise.cs) when it is missing or older
rem than its source; the rule lives in tools\native.mjs. supervise.mjs runs this on first use; scripts/check.mjs runs it every check.
node "%~dp0..\native.mjs" build win-supervise
