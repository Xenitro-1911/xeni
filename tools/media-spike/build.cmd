@echo off
rem Builds XeniMedia.exe with the C# compiler that ships with .NET Framework 4.8 (part of
rem Windows 10 and 11). No SDK, no NuGet packages, no network.
setlocal
set FW=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319
set WINMD=%WINDIR%\System32\WinMetadata
set GAC=%WINDIR%\Microsoft.NET\assembly\GAC_MSIL

"%FW%\csc.exe" /nologo /optimize+ /target:exe /platform:anycpu /out:"%~dp0XeniMedia.exe" ^
  /r:"%WINMD%\Windows.Foundation.winmd" ^
  /r:"%WINMD%\Windows.Media.winmd" ^
  /r:"%WINMD%\Windows.Storage.winmd" ^
  /r:"%WINMD%\Windows.Graphics.winmd" ^
  /r:"%GAC%\System.Runtime\v4.0_4.0.0.0__b03f5f7f11d50a3a\System.Runtime.dll" ^
  /r:"%GAC%\System.Threading.Tasks\v4.0_4.0.0.0__b03f5f7f11d50a3a\System.Threading.Tasks.dll" ^
  /r:"%GAC%\System.Runtime.InteropServices.WindowsRuntime\v4.0_4.0.0.0__b03f5f7f11d50a3a\System.Runtime.InteropServices.WindowsRuntime.dll" ^
  /r:"%FW%\System.Web.Extensions.dll" ^
  "%~dp0XeniMedia.cs"
exit /b %ERRORLEVEL%
