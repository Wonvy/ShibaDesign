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

; .shiba 在资源管理器里的缩略图：程序启动时把缩略图处理程序登记到当前用户名下（src/thumbnail-handler.ts），
; 处理程序的副本在 %LOCALAPPDATA%\ShibaDesign\thumbnail。卸载时删掉登记和副本；更新时不删（新版本启动时会查一遍，处理程序变了才换）。
; CLSID 和 src/thumbnail-handler.ts、thumbnail/ShibaThumbnail.cs 里的是同一个（单元测试会查）
!define SHIBA_THUMBNAIL_CLSID "{D3D616F0-361F-4577-82B7-0048680ABE6D}"
!define SHIBA_THUMBNAIL_PROVIDER "{E357FCCD-A995-4576-B01F-234630154E96}"

!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegKey HKCU "Software\Classes\CLSID\${SHIBA_THUMBNAIL_CLSID}"
    DeleteRegKey HKCU "Software\Classes\.shiba\ShellEx\${SHIBA_THUMBNAIL_PROVIDER}"
    DeleteRegKey /ifempty HKCU "Software\Classes\.shiba\ShellEx"
    Push $0
    ; 用环境变量，不用 $LOCALAPPDATA：给所有用户装的时候 $LOCALAPPDATA 指的是 ProgramData
    ReadEnvStr $0 LOCALAPPDATA
    ${if} $0 != ""
      ; 资源管理器还占着的副本删不掉，留着（不影响什么，登记已经删了）
      RMDir /r "$0\ShibaDesign\thumbnail"
      RMDir "$0\ShibaDesign"
    ${endIf}
    Pop $0
  ${endIf}
  !insertmacro shibaNoOpenWith ".pdf"
  !insertmacro shibaNoOpenWith ".ai"
  !insertmacro shibaNoOpenWith ".pptx"
  !insertmacro shibaNoOpenWith ".psd"
  !insertmacro shibaNoOpenWith ".psb"
  !insertmacro shibaNoOpenWith ".svg"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\ShibaDesign.Import"
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend
