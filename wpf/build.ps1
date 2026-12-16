# BlockBuddy WPF 原生编译 (.NET Framework csc + WPF, PCL 同路线)
$ErrorActionPreference='Stop'
$dir=Split-Path -Parent $MyInvocation.MyCommand.Path
$root=Split-Path -Parent $dir
$csc='C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$wpf='C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF'
# 先按选定图标 F 方块对话重新生成 blockbuddy.ico/png, 保证 exe 图标与侧栏 Logo 都是新图标
& "$dir\make-icon.ps1"
& $csc /nologo /target:winexe /out:"$root\BlockBuddy.exe" /win32icon:"$root\blockbuddy.ico" `
  /resource:"$dir\MainWindow.xaml",MainWindow.xaml /resource:"$root\blockbuddy.png",blockbuddy.png `
  /reference:"$wpf\PresentationFramework.dll" /reference:"$wpf\PresentationCore.dll" `
  /reference:"$wpf\WindowsBase.dll" /reference:"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\System.Xaml.dll" `
  /reference:"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\System.Web.Extensions.dll" `
  "$dir\Program.cs"
if($LASTEXITCODE -ne 0){ throw "编译失败 $LASTEXITCODE" }
"编译成功: $root\BlockBuddy.exe $((Get-Item "$root\BlockBuddy.exe").Length) bytes"

# 代码签名: 本机有自签名证书就签 (证书私钥只存本机证书库, 不进仓库)
$cert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert -ErrorAction SilentlyContinue |
  Where-Object { $_.Subject -like '*BlockBuddy*' } | Select-Object -First 1
if ($cert) {
  $sig = Set-AuthenticodeSignature -FilePath "$root\BlockBuddy.exe" -Certificate $cert
  "签名状态: $($sig.Status) 发布者: $($cert.Subject)"
} else {
  "未找到签名证书, 跳过签名 (先跑 wpf\setup-signing.ps1)"
}
