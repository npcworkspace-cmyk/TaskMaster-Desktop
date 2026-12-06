; Custom NSIS process check and shutdown for TaskMaster Desktop.
; Fixes two real-world Windows upgrade blockers in electron-builder's default macro:
; 1. Windows PowerShell 5.1 returns $null (not 1) for `(Get-CimInstance ... | ? {...}).Count`
;    when exactly ONE process matches (e.g. a single headless MCP stdio bridge), causing
;    the default check to report "not running" and later fail overwrite with "cannot be closed".
; 2. Headless MCP/CLI processes launched via `ELECTRON_RUN_AS_NODE=1` have no HWND window
;    and ignore graceful WM_CLOSE; they require force-kill by image name WITHOUT `/T`
;    so detached user Chrome / Edge / BitBrowser windows are never terminated.

!macro _TM_FIND_RUNNING _OUT
  ; Primary check: fast native tasklist anchored exact match for current user
  nsExec::Exec `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
  Pop ${_OUT}
  ${If} ${_OUT} != 0
    ; Secondary check: PowerShell with explicit @(...) array wrapper (fixes PS 5.1 single-object .Count bug)
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "if (@(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith('$INSTDIR', 'CurrentCultureIgnoreCase') -and $$_.Name -ieq '${APP_EXECUTABLE_FILENAME}' }).Count -gt 0) { exit 0 } else { exit 1 }"`
    Pop ${_OUT}
  ${EndIf}
!macroend

!macro _TM_STOP_RUNNING _FORCE
  ${If} ${_FORCE} == 1
    ; Force-kill GUI + headless ELECTRON_RUN_AS_NODE MCP/CLI processes ONLY (no /T so Chrome/BitBrowser stay safe)
    nsExec::Exec `"$CmdPath" /C taskkill /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
    Pop $0
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "@(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith('$INSTDIR', 'CurrentCultureIgnoreCase') -and $$_.Name -ieq '${APP_EXECUTABLE_FILENAME}' }) | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
    Pop $0
  ${Else}
    ; Graceful close first so the desktop tray app can flush checkpoints and detach browsers cleanly
    nsExec::Exec `"$CmdPath" /C taskkill /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
    Pop $0
  ${EndIf}
!macroend

!macro customCheckAppRunning
  ${If} ${isUpdated}
    Sleep 300
  ${EndIf}

  !insertmacro _TM_FIND_RUNNING $R0
  ${If} $R0 == 0
    ${If} ${isUpdated}
      Sleep 600
    ${EndIf}

    DetailPrint "$(appClosing)"
    !insertmacro _TM_STOP_RUNNING 0
    Sleep 800

    StrCpy $R1 0
    ${Do}
      IntOp $R1 $R1 + 1
      !insertmacro _TM_FIND_RUNNING $R0
      ${If} $R0 != 0
        ${ExitDo}
      ${EndIf}

      ; Force-kill any remaining processes (including headless MCP stdio bridges without a window)
      !insertmacro _TM_STOP_RUNNING 1
      Sleep 500

      !insertmacro _TM_FIND_RUNNING $R0
      ${If} $R0 != 0
        ${ExitDo}
      ${EndIf}

      Sleep 800
      !insertmacro _TM_FIND_RUNNING $R0
      ${If} $R0 != 0
        ${ExitDo}
      ${EndIf}

      ${If} $R1 >= 3
        ${If} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY`
          StrCpy $R1 0
        ${Else}
          Quit
        ${EndIf}
      ${EndIf}
    ${Loop}
  ${EndIf}
!macroend
