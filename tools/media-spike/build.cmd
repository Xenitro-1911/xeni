@echo off
rem Builds XeniMedia.exe from XeniMedia.cs and regenerates its hash: runs the same script as
rem `npm run build:helper` (scripts\build-helper.js, which also writes
rem src\main\generated\media-helper.json and XeniMedia.exe.sha256), from the repository root
rem whatever the current folder is. Needs Node.js; uses the C# compiler that ships with
rem Windows 10/11 (.NET Framework 4.8). No SDK, no packages, no network.
setlocal
pushd "%~dp0..\.." || exit /b 1
node scripts\build-helper.js
set RESULT=%ERRORLEVEL%
popd
exit /b %RESULT%
