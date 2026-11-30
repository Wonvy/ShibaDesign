; Windows 安装程序（NSIS）的补充，electron-builder.yml 的 nsis.include 引用它。
; 在选安装位置之前加一页欢迎页：左边是 installerSidebar.bmp，右边的文字由 NSIS 按系统语言给（中文系统上是中文）。
; 自动更新时（安装程序带着 --updated 参数）跳过这一页。
!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !insertmacro MUI_PAGE_WELCOME
!macroend

; PDF、AI、PPTX、PSD、SVG 登记进"打开方式"（#214）：写在每个扩展名的 OpenWithProgids 里，不碰扩展名本身的默认值，
; 原来用什么程序打开还是什么程序。卸载时去掉。.shiba 由 electron-builder.yml 的 fileAssociations 登记（那个是默认程序）
!macro shibaOpenWith EXT
  WriteRegStr SHELL_CONTEXT "Software\Classes\${EXT}\OpenWithProgids" "ShibaDesign.Import" ""
!macroend
!macro shibaNoOpenWith EXT
  DeleteRegValue SHELL_CONTEXT "Software\Classes\${EXT}\OpenWithProgids" "ShibaDesign.Import"
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "Software\Classes\ShibaDesign.Import" "" "ShibaDesign"
  WriteRegStr SHELL_CONTEXT "Software\Classes\ShibaDesign.Import\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\ShibaDesign.Import\shell\open\command" "" '"$appExe" "%1"'
  !insertmacro shibaOpenWith ".pdf"
  !insertmacro shibaOpenWith ".ai"
  !insertmacro shibaOpenWith ".pptx"
  !insertmacro shibaOpenWith ".psd"
  !insertmacro shibaOpenWith ".psb"
  !insertmacro shibaOpenWith ".svg"
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  !insertmacro shibaNoOpenWith ".pdf"
  !insertmacro shibaNoOpenWith ".ai"
  !insertmacro shibaNoOpenWith ".pptx"
  !insertmacro shibaNoOpenWith ".psd"
  !insertmacro shibaNoOpenWith ".psb"
  !insertmacro shibaNoOpenWith ".svg"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\ShibaDesign.Import"
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend
