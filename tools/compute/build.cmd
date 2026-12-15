@echo off
rem Builds pc-probe.exe when it is missing or older than any of its sources (the list and the rule live in tools\native.mjs).
rem Usage: build.cmd [out.exe]
if "%~1"=="" (node "%~dp0..\native.mjs" build pc-probe) else (node "%~dp0..\native.mjs" build pc-probe --out "%~1")
