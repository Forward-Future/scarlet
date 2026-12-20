; NSIS installer hooks for Scarlet on Windows.
;
; Tauri's default NSIS installer only closes scarlet-desktop.exe before overwriting files.
; Background helpers running from $INSTDIR (scarlet-engine.exe, whisper-cli.exe CPU/GPU,
; ffmpeg.exe, ffprobe.exe, chrome-headless-shell.exe, scarlet-net.exe, scarlet-elevenlabs.exe,
; scarlet-frames.exe) can keep file locks open during an update or reinstall, stalling extraction on whisper-cli.exe or leaving an
; older scarlet-engine.exe behind.
;
; Stop Scarlet's own programs before NSIS extracts or removes files: each one named below, at
; its full path inside $INSTDIR, and nothing else. The editor may install into a folder other
; programs share, and those programs keep running, as do other Scarlet channels installed
; elsewhere. A program added to the package under $INSTDIR goes in this list too.
;
; NSIS installers run as 32-bit processes on 64-bit Windows, so we prefer Sysnative to launch
; 64-bit PowerShell (a 32-bit process cannot inspect .Path of 64-bit Scarlet binaries).
;
; The command must stay under NSIS's 1024-character string limit once $1 is expanded: the
; install folder goes in through SCARLET_INSTDIR rather than in the command, which also keeps
; any quote or $ in its name out of PowerShell's parsing.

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
  nsExec::ExecToLog `"$1" -NoProfile -NonInteractive -WindowStyle Hidden -Command "if (-not $$env:SCARLET_INSTDIR) { exit 0 }; $$dir = [IO.Path]::GetFullPath($$env:SCARLET_INSTDIR).TrimEnd('\','/'); $$own = @('${MAINBINARYNAME}.exe','scarlet-engine.exe','scarlet-net.exe','scarlet-elevenlabs.exe','scarlet-frames.exe','whisper-cli.exe','whisper-gpu\whisper-cli.exe','ffmpeg.exe','ffprobe.exe','chrome-headless-shell\chrome-headless-shell.exe') | % { $$dir + '\' + $$_ }; for ($$pass = 0; $$pass -lt 3; $$pass++) { $$hits = @(Get-Process -ErrorAction SilentlyContinue | ? { try { $$own -contains $$_.Path } catch { $$false } }); if (-not $$hits.Count) { break }; foreach ($$proc in $$hits) { try { Stop-Process -Id $$proc.Id -Force -ErrorAction SilentlyContinue; $$proc.WaitForExit(2000) | Out-Null } catch {} }; Start-Sleep -Milliseconds 200 }"`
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
