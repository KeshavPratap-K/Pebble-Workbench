@echo off
rem The command pew (and pebble-workbench) in PowerShell and Command Prompt. See scripts/pew.js.
setlocal DisableDelayedExpansion
set "PEW_APP=%~dp0.."
set "PEW_COMMAND_LINE="
set "ELECTRON_RUN_AS_NODE=1"

rem PowerShell and other programs start this file as: cmd.exe /c ""<path>\pew.cmd" <arguments>"
rem They do not quote an argument such as R&D, so cmd.exe would run "D" after this file. In that case the original
rem command line goes to pew.js, and "exit" ends cmd.exe before it reads on.
setlocal EnableDelayedExpansion
set "PEW_REST=!cmdcmdline:*/c "=!"
for /f tokens^=1^ delims^=^"^ eol^= %%P in ("!PEW_REST!") do if /i "%%~nxP"=="%~nx0" goto :started
endlocal

"%PEW_APP%\Pebble Workbench.exe" "%PEW_APP%\resources\app.asar\scripts\pew.js" %*
exit /b %ERRORLEVEL%

:started
set "PEW_COMMAND_LINE=!PEW_REST!"
"!PEW_APP!\Pebble Workbench.exe" "!PEW_APP!\resources\app.asar\scripts\pew.js"
exit !ERRORLEVEL!
