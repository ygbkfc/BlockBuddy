# 防杀启动: SSH 会话里 Start-Process 拉起的 node 会在会话结束时被清理一起杀掉。
# 用 WMI Win32_Process.Create 脱离会话启动面板, 面板再拉起机器人(意外退出自动重启)。
$app = 'D:\ygb13\Documents\work\muse-bot-app'
try {
  $s = Invoke-RestMethod -Uri 'http://127.0.0.1:8791/api/status' -TimeoutSec 3
  Write-Output "panel already up running=$($s.running)"
  exit 0
} catch {}
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = "cmd /c cd /d $app && node server.js >> runtime\panel-out.log 2>> runtime\panel-err.log"
  CurrentDirectory = $app
}
Write-Output "wmi return=$($r.ReturnValue) pid=$($r.ProcessId)"
Start-Sleep -Seconds 3
try {
  $s = Invoke-RestMethod -Uri 'http://127.0.0.1:8791/api/status' -TimeoutSec 5
  Write-Output "panel up running=$($s.running)"
} catch { Write-Output "panel FAIL $($_.Exception.Message)"; exit 1 }
