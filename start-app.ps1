$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$port = 8791
$listening = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
  Start-Process -FilePath 'node' -ArgumentList @("$dir\server.js") -WorkingDirectory $dir -WindowStyle Hidden
  for ($i=0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 500
    if (Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { break }
  }
}
Start-Process "http://127.0.0.1:$port"
