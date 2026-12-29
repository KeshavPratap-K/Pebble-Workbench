# What the installer checks before it copies anything: the Windows version, a 64-bit system and the free disk space.
# installer.nsh runs it. packages/pebble-core/src/installer-requirements.test.ts compiles it into a small test program,
# which sets the measured values itself. Virtualization and WSL are not checked here: they can be turned on later, and
# Runtime Setup in the app says what is missing.

!include "LogicLib.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"

# Windows 10 version 2004, the first one with everything that the Microsoft Store version of WSL 2 needs.
!define PW_MIN_BUILD 19041
# Windows on Arm runs x64 programs only since Windows 11.
!define PW_MIN_BUILD_ARM 22000

# Disk space in MB. electron-builder's installer puts the packed app and then the unpacked one into the temporary
# folder and copies it from there. An update removes the old version before that, so it needs no more than this.
!define /math PW_APP_MB ${APP_64_UNPACKED_SIZE} / 1024
!define /math PW_NEED_APP_MB ${PW_APP_MB} + 50
!define /math PW_NEED_TEMP_MB ${PW_APP_MB} + 200
!define /math PW_NEED_BOTH_MB ${PW_NEED_APP_MB} + ${PW_NEED_TEMP_MB} # both on one drive, as usual

# Measured by pwMeasure. An empty value is unknown and stops nothing.
Var pwBuild       # the Windows build, such as 19045
Var pwProcessor   # x64, arm64 or x86 (Windows itself, not this 32-bit installer)
Var pwAppDrive    # the root of the volume with the install folder, C:\ for example
Var pwAppFree     # MB
Var pwTempDrive
Var pwTempFree
# Decided by pwDecide: a line for each problem, or empty; and the exit code (Windows' own codes:
# 1150 = needs a newer version of Windows, 112 = not enough space on the disk).
Var pwProblems
Var pwExitCode

# The volume of a folder, which need not exist yet, and its free MB for this user.
!macro pwFreeSpace FOLDER DRIVE FREE
  StrCpy ${DRIVE} ""
  StrCpy ${FREE} ""
  System::Call 'kernel32::GetVolumePathNameW(w "${FOLDER}", w .r1, i ${NSIS_MAX_STRLEN}) i .r0'
  ${If} $0 != 0
    StrCpy ${DRIVE} $1
    System::Call 'kernel32::GetDiskFreeSpaceExW(w r1, *l .r2, p 0, p 0) i .r0'
    ${If} $0 != 0
      System::Int64Op $2 / 1048576
      Pop ${FREE}
    ${EndIf}
  ${EndIf}
!macroend

Function pwMeasure
  Push $0
  Push $1
  Push $2
  StrCpy $pwBuild ""
  System::Call '*(i 276, i, i, i, i, &w128) p .r0' # OSVERSIONINFOW. Unlike GetVersionEx, this call tells the real version.
  System::Call 'ntdll::RtlGetVersion(p r0) i .r1'
  ${If} $1 == 0
    System::Call '*$0(i, i, i, i .r2)'
    StrCpy $pwBuild $2
  ${EndIf}
  System::Free $0
  ${If} ${IsNativeARM64}
    StrCpy $pwProcessor "arm64"
  ${ElseIf} ${RunningX64}
    StrCpy $pwProcessor "x64"
  ${Else}
    StrCpy $pwProcessor "x86"
  ${EndIf}
  !insertmacro pwFreeSpace "$INSTDIR" $pwAppDrive $pwAppFree
  !insertmacro pwFreeSpace "$TEMP" $pwTempDrive $pwTempFree
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

# MB as GB with one decimal: free space rounded down and needed space rounded up, so that the two never look the same.
!macro pwGigabytes OUT MB ROUND
  IntOp $0 ${MB} * 10
  IntOp $0 $0 + ${ROUND}
  IntOp $0 $0 / 1024
  IntOp $1 $0 / 10
  IntOp $0 $0 % 10
  StrCpy ${OUT} "$1.$0 GB"
!macroend

!macro pwCheckSpace DRIVE FREE NEED
  ${If} "${FREE}" != ""
  ${AndIf} ${FREE} < ${NEED}
    !insertmacro pwGigabytes $2 ${FREE} 0
    !insertmacro pwGigabytes $3 ${NEED} 1023
    StrCpy $pwProblems "$pwProblems$\r$\n$\r$\nDisk space on ${DRIVE}: $2 free$\r$\nNeeds $3 free"
    ${If} $pwExitCode == 0
      StrCpy $pwExitCode 112
    ${EndIf}
  ${EndIf}
!macroend

Function pwDecide
  Push $0
  Push $1
  Push $2
  Push $3
  StrCpy $pwProblems ""
  StrCpy $pwExitCode 0
  StrCpy $0 ${PW_MIN_BUILD}
  StrCpy $1 "Windows 10 version 2004 (build ${PW_MIN_BUILD}) or newer"
  ${If} $pwProcessor == "arm64"
    StrCpy $0 ${PW_MIN_BUILD_ARM}
    StrCpy $1 "Windows 11 on a computer with an Arm processor"
  ${EndIf}
  ${If} $pwBuild != ""
  ${AndIf} $pwBuild < $0
    StrCpy $pwProblems "$pwProblems$\r$\n$\r$\nWindows version: build $pwBuild$\r$\nNeeds $1"
    StrCpy $pwExitCode 1150
  ${EndIf}
  ${If} $pwProcessor == "x86"
    StrCpy $pwProblems "$pwProblems$\r$\n$\r$\nWindows type: 32-bit$\r$\nNeeds 64-bit Windows"
    StrCpy $pwExitCode 1150
  ${EndIf}
  ${If} $pwAppDrive == $pwTempDrive
    !insertmacro pwCheckSpace $pwAppDrive $pwAppFree ${PW_NEED_BOTH_MB}
  ${Else}
    !insertmacro pwCheckSpace $pwAppDrive $pwAppFree ${PW_NEED_APP_MB}
    !insertmacro pwCheckSpace "$pwTempDrive (temporary files)" $pwTempFree ${PW_NEED_TEMP_MB}
  ${EndIf}
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd
