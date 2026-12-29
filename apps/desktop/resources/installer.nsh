# Included by electron-builder in its NSIS script (see electron-builder.yml).
# The installer is one-click: it installs or reinstalls without questions and starts the app, where
# Runtime Setup has the pages. It never touches projects, settings or WSL. The uninstaller asks whether to
# remove the Pebble-Dev runtime too, only when Pebble Workbench created it (see the end of this file).

# Draw at the display's own resolution; Windows would otherwise stretch (blur) the window.
ManifestDPIAware true

# Replacing electron-builder's running-app check (see customCheckAppRunning) also drops these two.
!include "LogicLib.nsh"
!include "WinMessages.nsh"
!include "getProcessInfo.nsh"
Var pid

# 64-bit Windows PowerShell, from this 32-bit installer or uninstaller (System32 would be redirected away from wsl.exe). In $0.
!macro pwPowerShell
  StrCpy $0 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${IfNot} ${FileExists} $0
    StrCpy $0 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}
!macroend

# The command "pew": the folder bin at the end of the user's PATH (HKCU\Environment), so that another program with this
# name keeps winning. resources\user-path.ps1 makes the change, because an NSIS string can be too short for a PATH.
# When it fails, PATH stays as it is and nothing else is affected.
!macro pwUserPath ACTION
  Push $0
  Push $1
  !insertmacro pwPowerShell
  nsExec::ExecToStack /TIMEOUT=30000 '"$0" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\user-path.ps1" -Action ${ACTION} -Folder "$INSTDIR\bin"'
  Pop $0 # exit code; 0: changed
  Pop $1 # why not
  ${If} $0 == "0"
    # Tells running programs, so that new terminals have it: WM_SETTINGCHANGE to all windows, skipping hung ones.
    System::Call 'user32::SendMessageTimeoutW(p 0xFFFF, i 0x1A, p 0, w "Environment", i 2, i 1000, p 0)'
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!ifndef BUILD_UNINSTALLER

# Before anything is copied, and before electron-builder's own check for 64-bit Windows, which has only one short line.
# A silent installation (/S, as an in-app update) shows no message that nobody would see: it ends with the exit code of
# pwDecide. An in-app update then starts the installed version again, which is still there unchanged.
!include "${BUILD_RESOURCES_DIR}\requirements.nsh"
!macro preInit
  !insertmacro initMultiUser # the install folder; electron-builder does the same again afterwards
  Call pwMeasure
  Call pwDecide
  ${If} $pwProblems != ""
    ${If} ${Silent}
      ${If} ${isForceRun}
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        Sleep 3000 # the app that started this update is still closing
        Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
      ${EndIf}
    ${Else}
      MessageBox MB_OK|MB_ICONSTOP "${PRODUCT_NAME} can't be installed on this computer as it is.$pwProblems$\r$\n$\r$\nNothing was installed or changed."
    ${EndIf}
    SetErrorLevel $pwExitCode
    Quit
  ${EndIf}
!macroend

# After initMultiUser. A one-click installer names a new install folder after the npm package
# ("@pebble-workbenchdesktop"); keep the folder that earlier versions used. An existing installation
# (its folder is in the registry) and a folder given with /D stay as they are.
!macro customInit
  ${If} $perUserInstallationFolder == ""
  ${AndIf} $INSTDIR == "$LocalAppData\Programs\${APP_FILENAME}"
    StrCpy $INSTDIR "$LocalAppData\Programs\${PRODUCT_NAME}"
  ${EndIf}
  # An update rather than a first install: the in-app updater (--updated), an installation recorded in the
  # registry, or the app already in the install folder (an installation whose registry entry is gone).
  StrCpy $pwUpdating "0"
  ${If} ${isUpdated}
  ${OrIf} $perUserInstallationFolder != ""
  ${OrIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    StrCpy $pwUpdating "1"
  ${EndIf}
!macroend
# "1" while updating an existing installation: the window says "Updating" where a first install says "Installing".
Var pwUpdating

# ----- The progress window, laid out like Chrome's installer: "Installing..." ("Updating..." over an existing installation), a flat bar and the logo on
# one surface in the IDE's colours (pebble-themes.ts), with only the window buttons above it.

# Sizes in pixels at 100% display scaling.
!define PW_WIDTH 520
!define PW_HEIGHT 270

# The bar only moves forward. NSIS counts script steps on its own bar and Nsis7z, which unpacks the
# app, writes 0..30000 on whichever control has the id 1004: on one bar the two pull it back and forth.
# So NSIS keeps its bar, hidden and under another id, and the visible bar has a range in which
# unpacking fills 20% to 90%. The script moves it before (10%) and after (95%, 100%).
!define PW_BAR_MIN -8571
!define PW_BAR_MAX 34286
!define PW_BAR_START -4286   # 10%
!define PW_BAR_UNPACKED 32143 # 95%
Var pwBar

!macro pwProgress POSITION
  SendMessage $pwBar 0x402 ${POSITION} 0 # PBM_SETPOS; no bar (silent install): no effect
!macroend

# After the unpacked files are in the install folder (this build is x64 only), and at the very end.
!macro customFiles_x64
  !insertmacro pwProgress ${PW_BAR_UNPACKED}
!macroend
!macro customInstall
  !insertmacro pwExplorerMenu
  !insertmacro pwUserPath Add
  !insertmacro pwProgress ${PW_BAR_MAX}
!macroend

# "Open in Pebble Workbench" in Explorer's context menu, like VS Code's "Open with Code": on folders, on a
# folder's background and on files. Per user (HKCU\Software\Classes), never elevated. A folder opens as
# the workspace; a file opens its folder with the file in the editor (pebble-electron-main-module.ts).
# On Windows 11 the entries are under "Show more options". The uninstaller removes them.
!define PW_MENU_KEY "PebbleWorkbench"
!define PW_MENU_TEXT "Open in Pebble Workbench"
!macro pwMenuEntry CLASS ARG
  WriteRegStr HKCU "Software\Classes\${CLASS}\shell\${PW_MENU_KEY}" "" "${PW_MENU_TEXT}"
  WriteRegStr HKCU "Software\Classes\${CLASS}\shell\${PW_MENU_KEY}" "Icon" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr HKCU "Software\Classes\${CLASS}\shell\${PW_MENU_KEY}\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "${ARG}"'
!macroend
!macro pwExplorerMenu
  !insertmacro pwMenuEntry "Directory" "%1"
  !insertmacro pwMenuEntry "Directory\Background" "%V"
  !insertmacro pwMenuEntry "*" "%1"
!macroend

# $9 = window DPI. Sets OUT to VALUE scaled to it.
!macro pwScale OUT VALUE
  IntOp ${OUT} ${VALUE} * $9
  IntOp ${OUT} ${OUT} / 96
!macroend

# The elements are created when NSIS shows its page, which happens on the window's own thread; the
# install section runs on another one that is busy for the whole install, so a window created there
# would hang it. The section only arranges and shows them.
!define MUI_PAGE_CUSTOMFUNCTION_SHOW pwCreate
Var pwTitle
Var pwIcon
Var pwName

# A hidden child of the page ($8) at X Y W H (pixels). Leaves its handle in $7.
!macro pwChild CLASS STYLE TEXT X Y W H
  System::Call 'user32::CreateWindowExW(i 0, w "${CLASS}", w "${TEXT}", i ${STYLE}, i ${X}, i ${Y}, i ${W}, i ${H}, p r8, p 0, p 0, p 0) p .r7'
!macroend

# SIZE in 100% pixels; gives the static in $7 a Segoe UI font, left in $2.
!macro pwFont SIZE
  !insertmacro pwScale $1 ${SIZE}
  IntOp $1 0 - $1
  System::Call 'gdi32::CreateFontW(i r1, i 0, i 0, i 0, i 400, i 0, i 0, i 0, i 1, i 0, i 0, i 5, i 0, w "Segoe UI") p .r2'
  SendMessage $7 0x30 $2 1 # WM_SETFONT
!macroend

!macro pwDpi
  System::Call 'user32::GetDpiForWindow(p $HWNDPARENT) i .r9'
  ${If} $9 < 96
    StrCpy $9 96
  ${EndIf}
!macroend

Function pwCreate
  ${If} ${Silent}
    Return
  ${EndIf}
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  FindWindow $8 "#32770" "" $HWNDPARENT      # the install page
  !insertmacro pwDpi

  # The bar: flat, accent on a grey track. It gets the id 1004 once the banner is up.
  !insertmacro pwScale $1 48
  !insertmacro pwScale $2 100
  !insertmacro pwScale $3 424
  !insertmacro pwScale $4 8
  !insertmacro pwChild "msctls_progress32" 0x40000001 "" $1 $2 $3 $4 # WS_CHILD | PBS_SMOOTH
  StrCpy $pwBar $7
  System::Call 'uxtheme::SetWindowTheme(p r7, w " ", w " ")'
  System::Call 'user32::SetWindowLongW(p r7, i -20, i 0)'
  SendMessage $pwBar 0x409 0 0x4525FA   # PBM_SETBARCOLOR, as 0x00BBGGRR
  SendMessage $pwBar 0x2001 0 0x3C3633  # PBM_SETBKCOLOR
  SendMessage $pwBar 0x406 ${PW_BAR_MIN} ${PW_BAR_MAX} # PBM_SETRANGE32
  !insertmacro pwProgress ${PW_BAR_START}

  !insertmacro pwScale $2 38
  !insertmacro pwScale $3 ${PW_WIDTH}
  !insertmacro pwScale $4 32
  StrCpy $5 "Installing..."
  ${If} $pwUpdating == "1"
    StrCpy $5 "Updating..."
  ${EndIf}
  !insertmacro pwChild "STATIC" 0x40000001 "$5" 0 $2 $3 $4 # centred
  StrCpy $pwTitle $7
  !insertmacro pwFont 20
  SetCtlColors $7 "E4E6EA" "1B1D21"

  # Logo and name, centred together: the name's width decides where both start.
  !insertmacro pwChild "STATIC" 0x40000200 "${PRODUCT_NAME}" 0 0 0 0 # centred vertically
  StrCpy $pwName $7
  !insertmacro pwFont 15
  SetCtlColors $7 "A6ABB3" "1B1D21"
  System::Call 'user32::GetDC(p r7) p .r0'
  System::Call 'gdi32::SelectObject(p r0, p r2) p .r6'
  StrLen $1 "${PRODUCT_NAME}"
  System::Call '*(i, i) p .r4'
  System::Call 'gdi32::GetTextExtentPoint32W(p r0, w "${PRODUCT_NAME}", i r1, p r4)'
  System::Call '*$4(i .r3)'                  # $3 = width of the name
  System::Free $4
  System::Call 'gdi32::SelectObject(p r0, p r6)'
  System::Call 'user32::ReleaseDC(p r7, p r0)'
  IntOp $3 $3 + 2
  !insertmacro pwScale $0 28                 # $0 = logo size
  !insertmacro pwScale $6 10                 # $6 = gap
  !insertmacro pwScale $1 ${PW_WIDTH}
  IntOp $1 $1 - $0
  IntOp $1 $1 - $6
  IntOp $1 $1 - $3
  IntOp $1 $1 / 2                            # $1 = left of the logo
  IntOp $4 $1 + $0
  IntOp $4 $4 + $6                           # $4 = left of the name
  !insertmacro pwScale $2 160
  System::Call 'user32::SetWindowPos(p r7, p 0, i r4, i r2, i r3, i r0, i 0x14)' # NOZORDER | NOACTIVATE
  !insertmacro pwChild "STATIC" 0x40000003 "" $1 $2 $0 $0 # SS_ICON
  StrCpy $pwIcon $7
  SetCtlColors $7 "" "1B1D21"
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

# Called while the classic banner is up (SpiderBanner has just replaced the install page). Shows that
# page again, with the elements above, as the whole content of the window.
Function pwProgressWindow
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  FindWindow $8 "#32770" "" $HWNDPARENT      # the install page
  FindWindow $6 "#32770" "" $HWNDPARENT $8   # the banner
  GetDlgItem $5 $8 1004                      # NSIS's progress bar
  ${If} $8 != 0
  ${AndIf} $5 != 0
    !insertmacro pwDpi
    ShowWindow $6 ${SW_HIDE}
    # Everything of the wizard: buttons, branding line, header and separators.
    System::Call 'user32::GetWindow(p $HWNDPARENT, i 5) p .r0' # GW_CHILD
    ${DoWhile} $0 != 0
      ${If} $0 != $8
        ShowWindow $0 ${SW_HIDE}
      ${EndIf}
      System::Call 'user32::GetWindow(p r0, i 2) p .r0' # GW_HWNDNEXT
    ${Loop}

    # WS_VISIBLE | WS_CLIPCHILDREN | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX
    System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i -16, i 0x12CA0000)'
    System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i -20, i 0x00040000)' # WS_EX_APPWINDOW
    # The title bar becomes part of the surface: no text drawn in it, a transparent small icon (the
    # taskbar keeps the name and the large icon) and, on Windows 11, the surface's own colour.
    System::Call '*(i 1, i 1) p .r0'           # WTNCA_NODRAWCAPTION, as flags and mask
    System::Call 'uxtheme::SetWindowThemeAttribute(p $HWNDPARENT, i 1, p r0, i 8)'
    System::Free $0
    System::Alloc 32                           # 16x16, one bit: AND mask all ones, XOR mask all zeros
    Pop $0
    System::Alloc 32
    Pop $1
    System::Call 'ntdll::RtlFillMemory(p r0, p 32, i 255)'
    System::Call 'user32::CreateIcon(p 0, i 16, i 16, i 1, i 1, p r0, p r1) p .r2'
    SendMessage $HWNDPARENT 0x80 0 $2          # WM_SETICON, ICON_SMALL
    System::Free $0
    System::Free $1
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 20, *i 1, i 4)'          # dark: light buttons
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 35, *i 0x00211D1B, i 4)' # caption, as 0x00BBGGRR
    System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 34, *i 0x00433F3A, i 4)' # border
    !insertmacro pwScale $3 ${PW_WIDTH}
    !insertmacro pwScale $4 ${PW_HEIGHT}
    System::Call 'user32::GetSystemMetrics(i 0) i .r1'
    System::Call 'user32::GetSystemMetrics(i 1) i .r2'
    IntOp $1 $1 - $3
    IntOp $1 $1 / 2
    IntOp $2 $2 - $4
    IntOp $2 $2 / 2
    System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i r1, i r2, i r3, i r4, i 0x24)' # NOZORDER | FRAMECHANGED
    SetCtlColors $HWNDPARENT "E4E6EA" "1B1D21"
    SetCtlColors $8 "E4E6EA" "1B1D21"
    System::Call '*(i, i, i, i) p .r0'
    System::Call 'user32::GetClientRect(p $HWNDPARENT, p r0)'
    System::Call '*$0(i, i, i .r3, i .r4)'
    System::Free $0
    System::Call 'user32::MoveWindow(p r8, i 0, i 0, i r3, i r4, i 1)'

    # The page's own controls go; ours stay hidden until all of them are in place.
    System::Call 'user32::GetWindow(p r8, i 5) p .r0'
    ${DoWhile} $0 != 0
      ShowWindow $0 ${SW_HIDE}
      System::Call 'user32::GetWindow(p r0, i 2) p .r0'
    ${Loop}
    System::Call 'user32::SetWindowLongW(p r5, i -12, i 1904)'     # GWL_ID
    System::Call 'user32::SetWindowLongW(p $pwBar, i -12, i 1004)'
    !insertmacro pwScale $0 28
    System::Call 'user32::LoadImageW(p 0, w "$PLUGINSDIR\installerHeaderico.ico", i 1, i r0, i r0, i 0x10) p .r6'
    SendMessage $pwIcon 0x170 $6 0 # STM_SETICON
    ShowWindow $pwTitle ${SW_SHOW}
    ShowWindow $pwBar ${SW_SHOW}
    ShowWindow $pwName ${SW_SHOW}
    ShowWindow $pwIcon ${SW_SHOW}

    ShowWindow $8 ${SW_SHOW}
    System::Call 'user32::RedrawWindow(p $HWNDPARENT, p 0, p 0, i 0x185)' # invalidate, erase, all children, now
  ${EndIf}
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

!endif

!ifdef BUILD_UNINSTALLER

# ----- Uninstall: offer to remove the runtime that Runtime Setup created (fresh setup or archive import).
# runtime\scripts\uninstall-runtime.ps1 decides and removes: a WSL distribution named Pebble-Dev (or
# PEBBLE_WORKBENCH_DISTRO, as in the IDE, for tests) with Pebble Workbench's host record at its registered
# install folder and, checked again right before removal, the matching ownership marker inside it. An
# existing distribution the user selected has no host record and is never offered. Never asked in a
# silent uninstall (/S, which an upgrade runs) or an update; the default answer is No. Nothing is elevated.
Var pwRuntime
Var pwRemoveRuntime

!define PW_RUNTIME_SCRIPT "$INSTDIR\resources\runtime\scripts\uninstall-runtime.ps1"

# In un.onInit, after electron-builder's "are you sure" question and its running-app check.
!macro customUnInit
  StrCpy $pwRemoveRuntime "0"
  Push $0
  Push $1
  Push $2
  ReadEnvStr $pwRuntime PEBBLE_WORKBENCH_DISTRO
  ${If} $pwRuntime == ""
    StrCpy $pwRuntime "Pebble-Dev"
  ${EndIf}
  # A one-click uninstaller turns itself silent after its own question, so /S is read from the command line.
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "/S" $2
  ${If} ${Errors}
  ${AndIfNot} ${isUpdated}
  ${AndIf} ${FileExists} "${PW_RUNTIME_SCRIPT}"
    !insertmacro pwPowerShell
    nsExec::ExecToStack '"$0" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PW_RUNTIME_SCRIPT}" -Action Check'
    Pop $1 # exit code; 0: Pebble Workbench created it
    Pop $2 # what the check found
    ${If} $1 == "0"
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also remove the $pwRuntime environment?$\r$\n$\r$\n$pwRuntime is the WSL distribution that Pebble Workbench set up to build Pebble apps and run the emulator. Removing it deletes the distribution and every file in it, including any projects, emulator data and settings stored inside it. This cannot be undone.$\r$\n$\r$\nProjects in your Windows folders are not affected, and other WSL distributions are not touched.$\r$\n$\r$\nChoose No to keep it." IDNO pwRuntimeKeep
      StrCpy $pwRemoveRuntime "1"
      pwRuntimeKeep:
    ${EndIf}
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
!macroend

# In the uninstall section, before the program files (the script among them) are removed.
# The Explorer entries go in every uninstall: an update's installer writes them again after it.
!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\Directory\shell\PebbleWorkbench"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\PebbleWorkbench"
  DeleteRegKey HKCU "Software\Classes\*\shell\PebbleWorkbench"
  # An update keeps the PATH entry, and with it its place.
  ${IfNot} ${isUpdated}
    !insertmacro pwUserPath Remove
  ${EndIf}
  ${If} $pwRemoveRuntime == "1"
    Push $0
    Push $1
    Push $2
    !insertmacro pwPowerShell
    DetailPrint "Removing $pwRuntime"
    nsExec::ExecToStack '"$0" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PW_RUNTIME_SCRIPT}" -Action Remove'
    Pop $1
    Pop $2
    DetailPrint "$2"
    ${If} $1 == "2"
      MessageBox MB_OK|MB_ICONEXCLAMATION "$pwRuntime was removed, but not everything that belonged to it:$\r$\n$\r$\n$2"
    ${ElseIf} $1 != "0"
      MessageBox MB_OK|MB_ICONEXCLAMATION "$pwRuntime was not removed and stays as it is.$\r$\n$\r$\n$2"
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend

!endif

# electron-builder runs this right after it has shown the progress window; the check itself is its own.
!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    ${IfNot} ${Silent}
      Call pwProgressWindow
      ${If} $pwUpdating == "1"
        # The window title (taskbar), SpiderBanner's status line (hidden behind the progress window) and the
        # reason Windows shows if it shuts down meanwhile; electron-builder set the last two to "Installing".
        Push $0
        Push $1
        SendMessage $HWNDPARENT ${WM_SETTEXT} 0 "STR:Updating ${PRODUCT_NAME}"
        FindWindow $0 "#32770" "" $HWNDPARENT
        FindWindow $0 "#32770" "" $HWNDPARENT $0
        GetDlgItem $0 $0 1000
        ${If} $0 != 0
          SendMessage $0 ${WM_SETTEXT} 0 "STR:Updating, please wait..."
        ${EndIf}
        StrCpy $1 $HWNDPARENT
        System::Call 'user32::ShutdownBlockReasonCreate(p r1, w "Updating, please wait...")'
        Pop $1
        Pop $0
      ${EndIf}
    ${EndIf}
  !endif
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend
