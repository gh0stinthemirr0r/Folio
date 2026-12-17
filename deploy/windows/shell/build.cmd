@echo off
rem Builds the Explorer handlers with the C# compiler that ships with Windows.
setlocal
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
set OUT=%~1
if "%OUT%"=="" set OUT=%~dp0FolioShell.dll
"%CSC%" /nologo /target:library /out:"%OUT%" /platform:anycpu /optimize+ /warn:4 /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll "%~dp0FolioShell.cs"
exit /b %ERRORLEVEL%
