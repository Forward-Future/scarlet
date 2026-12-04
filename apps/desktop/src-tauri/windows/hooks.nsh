; NSIS installer hooks for Scarlet on Windows.
;
; Tauri's default NSIS installer only closes scarlet-desktop.exe before overwriting files.
; Background helpers running from $INSTDIR (scarlet-engine.exe, whisper-cli.exe CPU/GPU,
; ffmpeg.exe, ffprobe.exe, chrome-headless-shell.exe, scarlet-net.exe) can keep file locks
; open during an update or reinstall, stalling extraction on whisper-cli.exe or leaving an
; older scarlet-engine.exe behind.
;
; Stop every running process whose executable lives inside $INSTDIR before NSIS extracts or
; removes files. Processes outside $INSTDIR (unrelated tools or side-by-side Scarlet channels)
; are never touched.
;
; NSIS installers run as 32-bit processes on 64-bit Windows, so we prefer Sysnative to launch
; 64-bit PowerShell (a 32-bit process cannot inspect .Path of 64-bit Scarlet binaries).

!macro _ScarletStopInstallDirProcesses _id
  StrCmp "$INSTDIR" "" _scarlet_stop_done_${_id}
  IfFileExists "$INSTDIR\*.*" 0 _scarlet_stop_done_${_id}
  DetailPrint "Stopping background Scarlet processes..."
  Push $0
  Push $1
  StrCpy $1 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  IfFileExists "$1" _scarlet_ps_ready_${_id} 0
    StrCpy $1 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  _scarlet_ps_ready_${_id}:
  System::Call 'Kernel32::SetEnvironmentVariable(t "SCARLET_INSTDIR", t "$INSTDIR")'
  nsExec::ExecToLog `"$1" -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$raw = [Environment]::GetEnvironmentVariable('SCARLET_INSTDIR'); if (-not $$raw) { exit 0 }; $$dir = [System.IO.Path]::GetFullPath($$raw).TrimEnd('\','/') + '\'; for ($$pass = 0; $$pass -lt 3; $$pass++) { $$hits = @(); foreach ($$proc in (Get-Process -ErrorAction SilentlyContinue)) { if ($$proc.Id -eq $$PID) { continue }; try { $$path = $$proc.Path } catch { continue }; if (-not $$path) { continue }; $$leaf = [System.IO.Path]::GetFileName($$path); if ($$leaf -ieq 'uninstall.exe' -or $$leaf -ilike '*-setup.exe') { continue }; if ($$path.StartsWith($$dir, [System.StringComparison]::OrdinalIgnoreCase)) { $$hits += $$proc } }; if (-not $$hits.Count) { break }; foreach ($$proc in $$hits) { try { Stop-Process -Id $$proc.Id -Force -ErrorAction SilentlyContinue; $$proc.WaitForExit(2000) | Out-Null } catch {} }; Start-Sleep -Milliseconds 200 }"`
  Pop $0
  System::Call 'Kernel32::SetEnvironmentVariable(t "SCARLET_INSTDIR", i 0)'
  Pop $1
  Pop $0
  _scarlet_stop_done_${_id}:
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro _ScarletStopInstallDirProcesses preinstall
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro _ScarletStopInstallDirProcesses preuninstall
!macroend
