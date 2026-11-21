@echo off
rem Builds XeniRelay.exe (scripts\build-relay.js: also writes tools\agent-relay\XeniRelay.exe.sha256
rem and src\main\generated\agent-relay.json). Needs Node.js; uses the C# compiler that ships with Windows.
setlocal
pushd "%~dp0..\.." || exit /b 1
node scripts\build-relay.js
set RESULT=%ERRORLEVEL%
popd
exit /b %RESULT%
