; Xeni's additions to electron-builder's NSIS script (package.json build.nsis.include).

; Uninstall: Xeni stops starting with Windows for the user running the uninstaller. The app
; registers itself (src/main/startup.js) as the HKCU Run value "Xeni"; Task Manager keeps its
; enabled/disabled state under StartupApproved\Run with the same name. Both are removed.
; Skipped when the old version is uninstalled as part of an update, so the user's choice stays.
; Other users' entries can't be reached from here; a leftover entry pointing at the removed exe
; does nothing at login. %APPDATA%\Xeni is kept (deleteAppDataOnUninstall is false).
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Xeni"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "Xeni"
  ${endIf}
!macroend
