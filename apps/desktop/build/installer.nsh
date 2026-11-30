; Windows 安装程序（NSIS）的补充，electron-builder.yml 的 nsis.include 引用它。
; 在选安装位置之前加一页欢迎页：左边是 installerSidebar.bmp，右边的文字由 NSIS 按系统语言给（中文系统上是中文）。
; 自动更新时（安装程序带着 --updated 参数）跳过这一页。
!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !insertmacro MUI_PAGE_WELCOME
!macroend
