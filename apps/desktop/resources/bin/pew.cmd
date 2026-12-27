@echo off
rem The command pew (and pebble-workbench) in PowerShell and Command Prompt. See scripts/pew.js.
setlocal DisableDelayedExpansion
set "PEW_APP=%~dp0.."
set "PEW_NODE=%~dp0..\Pebble Workbench.exe"
set "PEW_JS=%~dp0..\resources\app.asar\scripts\pew.js"
set "PEW_RESOLVE="
set "PEW_STARTED="
set "ELECTRON_RUN_AS_NODE=1"

rem PowerShell and other programs start this file as: cmd.exe /c ""<path>\pew.cmd" <arguments>"
rem They do not quote an argument such as R&D, so cmd.exe would run "D" after this file. In that case the original
rem command line goes to pew.js, and "exit" ends cmd.exe before it reads on.
setlocal EnableDelayedExpansion
set "PEW_REST=!cmdcmdline:*/c "=!"
for /f tokens^=1^ delims^=^"^ eol^= %%P in ("!PEW_REST!") do if /i "%%~nxP"=="%~nx0" goto :started
endlocal
rem The same form as above. Without quotes around it, so that cmd.exe reads the arguments as it always does.
set PEW_COMMAND_LINE="pew.cmd" %*"
goto :start

:started
set "PEW_COMMAND_LINE=!PEW_REST!"
set "PEW_STARTED=1"

:start
rem Only a look at the first word, to save time; pew.js decides.
setlocal EnableDelayedExpansion
set "PEW_FIRST="
set "PEW_REST=!PEW_COMMAND_LINE:*.cmd"=!"
for /f "tokens=1" %%A in ("!PEW_REST!") do set "PEW_FIRST=%%A"
if defined PEW_FIRST set "PEW_FIRST=!PEW_FIRST:"=!"
if "!PEW_FIRST!"=="pebble" goto :pebble
:open
"!PEW_NODE!" "!PEW_JS!"
goto :end

rem pew pebble: pew.js answers with the arguments for wsl.exe, which runs here, with this console, input and output.
:pebble
set "PEW_RESOLVE=cmd"
set "PEW_ANSWER=fail"
set "PEW_RUN=pew: Pebble Workbench did not answer."
setlocal DisableDelayedExpansion
for /f "tokens=1*" %%A in ('""%%PEW_NODE%%" "%%PEW_JS%%""') do (
  set "PEW_ANSWER=%%A"
  set "PEW_RUN=%%B"
)
set "PEW_RESOLVE="
setlocal EnableDelayedExpansion
if "!PEW_ANSWER!"=="open" goto :open
if not "!PEW_ANSWER!"=="run" (
  >&2 echo(!PEW_RUN!
  if defined PEW_STARTED exit 1
  exit /b 1
)
set "ELECTRON_RUN_AS_NODE="
"%SystemRoot%\System32\wsl.exe" !PEW_RUN!

:end
if defined PEW_STARTED exit !ERRORLEVEL!
exit /b !ERRORLEVEL!
