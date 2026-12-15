# BlockBuddy 自签名证书: 创建 + 装进本机受信任发布者/根证书
# 私钥只存本机证书库, 不进仓库。自签名只在本机信任后不弹窗,
# 别人电脑下载仍会警告, 真消除需购买代码签名证书。
$ErrorActionPreference='Stop'
$subject='CN=BlockBuddy Publisher, O=小乂656, C=CN'
$cert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert -ErrorAction SilentlyContinue |
  Where-Object { $_.Subject -like '*BlockBuddy*' } | Select-Object -First 1
if (-not $cert) {
  $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $subject `
    -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy Exportable `
    -KeyUsage DigitalSignature -FriendlyName 'BlockBuddy Publisher' `
    -NotAfter (Get-Date).AddYears(10)
  "已创建自签名证书: $($cert.Thumbprint)"
} else { "已有证书: $($cert.Thumbprint)" }
# 公钥证书装进当前用户受信任发布者 + 受信任根 (本机双击不再弹无法验证发布者)
$cerPath = Join-Path $env:TEMP 'blockbuddy-publisher.cer'
Export-Certificate -Cert $cert -FilePath $cerPath -Force | Out-Null
Import-Certificate -FilePath $cerPath -CertStoreLocation Cert:\CurrentUser\TrustedPublisher | Out-Null
# 根证书用 certutil 装进本机存储 (Import-Certificate 装 Root 会静默失败)
certutil -addstore Root $cerPath | Out-Null
certutil -addstore TrustedPublisher $cerPath | Out-Null
'已装进受信任发布者和根证书 (本机)'
