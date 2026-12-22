# 发布包打包(2026-12-23 P0修空壳): exe+面板+bot核心+生产依赖, 缺一报错不发空壳
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'dist'
if (Test-Path $dist) { Remove-Item $dist -Recurse -Force }
New-Item -ItemType Directory -Force $dist | Out-Null
foreach ($f in @('BlockBuddy.exe','server.js','package.json','package-lock.json','README.md','LICENSE')) {
  $src = Join-Path $root $f
  if (-not (Test-Path $src)) { throw "发布包缺必需文件: $f" }
  Copy-Item $src $dist
}
Copy-Item (Join-Path $root 'public') (Join-Path $dist 'public') -Recurse
New-Item -ItemType Directory -Force (Join-Path $dist 'core') | Out-Null
# bot核心运行时必需文件(不带测试/补丁脚本/私人数据)
foreach ($f in @('bot.js','skills.js','chest-policy.js','feasible-set.js','blueprints.js','blueprints.json','memory-store.js','ai-url.js','humanize.js','reference-mechanisms.js','knowledge.json','blockbuddy-core.json','blockbuddy-version.json','README.md')) {
  $src = Join-Path $root "core\$f"
  if (-not (Test-Path $src)) { throw "发布包缺核心文件: core/$f" }
  Copy-Item $src (Join-Path $dist 'core')
}
# 生产依赖装进包内, 用户不用自己 npm install
Push-Location $dist
try { npm ci --omit=dev --ignore-scripts; if ($LASTEXITCODE -ne 0) { throw "npm ci 失败 $LASTEXITCODE" } }
finally { Pop-Location }
if (Test-Path (Join-Path $dist 'skins')) { throw 'skins must not be in release package' }
$zip = Join-Path $root 'BlockBuddy-windows.zip'
Compress-Archive -Path (Join-Path $dist '*') -DestinationPath $zip -Force
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
"$hash  BlockBuddy-windows.zip" | Out-File -Encoding ascii "$zip.sha256"
"打包完成: $zip sha256=$hash"
