Unicode true
Name "MARS"
Icon "${PAYLOAD}/mars.ico"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\MARS"
RequestExecutionLevel user
SetCompressor zlib
Page instfiles
UninstPage instfiles
Section
  SetOutPath "$INSTDIR"
  File /r "${PAYLOAD}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\MARS.lnk" "$INSTDIR\MARS.exe" "" "$INSTDIR\mars.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MARS" "DisplayName" "MARS"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MARS" "DisplayVersion" "0.1.0"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MARS" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd
Section "Uninstall"
  Delete "$SMPROGRAMS\MARS.lnk"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\MARS"
  RMDir /r "$LOCALAPPDATA\Programs\MARS"
SectionEnd
