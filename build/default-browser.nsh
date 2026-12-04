; Advertise TaskMaster Desktop for this Windows user; Windows owns the user's default selection.
!define TASKMASTER_WEB_PROGID "TaskMasterDesktop.WebUrl"
!define TASKMASTER_BROWSER_CLIENT "Software\Clients\StartMenuInternet\TaskMasterDesktop"
!define TASKMASTER_BROWSER_CAPABILITIES "${TASKMASTER_BROWSER_CLIENT}\Capabilities"

!macro customInstall
  WriteRegStr HKCU "Software\Classes\${TASKMASTER_WEB_PROGID}" "" "TaskMaster Desktop Web Link"
  WriteRegStr HKCU "Software\Classes\${TASKMASTER_WEB_PROGID}" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\${TASKMASTER_WEB_PROGID}\DefaultIcon" "" "$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\",0"
  WriteRegStr HKCU "Software\Classes\${TASKMASTER_WEB_PROGID}\shell\open\command" "" "$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\" --open-url $\"%1$\""

  WriteRegStr HKCU "${TASKMASTER_BROWSER_CLIENT}" "" "TaskMaster Desktop"
  WriteRegStr HKCU "${TASKMASTER_BROWSER_CLIENT}\DefaultIcon" "" "$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\",0"
  WriteRegStr HKCU "${TASKMASTER_BROWSER_CLIENT}\shell\open\command" "" "$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\""
  WriteRegStr HKCU "${TASKMASTER_BROWSER_CAPABILITIES}" "ApplicationName" "TaskMaster Desktop"
  WriteRegStr HKCU "${TASKMASTER_BROWSER_CAPABILITIES}" "ApplicationDescription" "Open web links in TaskMaster Desktop."
  WriteRegStr HKCU "${TASKMASTER_BROWSER_CAPABILITIES}" "ApplicationIcon" "$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\",0"
  WriteRegStr HKCU "${TASKMASTER_BROWSER_CAPABILITIES}\URLAssociations" "http" "${TASKMASTER_WEB_PROGID}"
  WriteRegStr HKCU "${TASKMASTER_BROWSER_CAPABILITIES}\URLAssociations" "https" "${TASKMASTER_WEB_PROGID}"
  WriteRegStr HKCU "Software\RegisteredApplications" "TaskMaster Desktop" "${TASKMASTER_BROWSER_CAPABILITIES}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\RegisteredApplications" "TaskMaster Desktop"
    DeleteRegKey HKCU "${TASKMASTER_BROWSER_CLIENT}"
    DeleteRegKey HKCU "Software\Classes\${TASKMASTER_WEB_PROGID}"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${endIf}
!macroend
