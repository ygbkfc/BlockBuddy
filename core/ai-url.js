'use strict'
/* BlockBuddy AI 接口地址安全校验 (面板 server.js 与单测共用; WPF 侧同口径复刻)
 * 硬线: 密钥绝不发到未确认地址。
 *  - 只许 https(http 明文泄露密钥), 本机/内网/保留地址一律拒绝(确认也不行)
 *  - 禁止 URL 带账号密码、query、fragment; 端口只许默认 443(防已知域名非标端口截获)
 *  - 常用服务商白名单域名直接过; 白名单外域名必须二次确认(confirm=true)
 *  - Unicode 同形域名会被 URL 解析成 punycode(xn--...), 不在白名单 -> 需确认, 不会冒充
 *  - 尾点域名(localhost. / api.openai.com.)按去尾点判定, 不绕过内网检查
 *  - IPv6 回环/链路本地/唯一本地/组播/IPv4 映射地址(::ffff:127.0.0.1)都算内网
 * 残余风险(已知, 不假装解决): 公网域名 DNS 解析到内网 IP(DNS 重绑定)靠 https 证书
 * 校验兜底——证书对不上域名时 fetch 会失败, 密钥发不出去; 白名单域名同理。
 */
const AI_PROVIDER_HOSTS = new Set([
  'api.openai.com', 'api.deepseek.com', 'dashscope.aliyuncs.com', 'open.bigmodel.cn',
  'api.moonshot.cn', 'ark.cn-beijing.volces.com', 'api.siliconflow.cn',
  'generativelanguage.googleapis.com', 'openrouter.ai', 'api.groq.com',
  'api.together.xyz', 'api.mistral.ai', 'api.x.ai'
])

function isPrivateIpv4 (a, b, c) {
  return a === 10 || a === 127 || a === 0 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) || // 链路本地
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 保留
    (a === 198 && (b === 18 || b === 19)) || // 基准测试网段
    a >= 240 // 保留/广播
}

function isPrivateHost (host) {
  let h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (h.endsWith('.')) h = h.slice(0, -1) // 尾点不绕过
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') ||
      h.endsWith('.internal') || h.endsWith('.intranet') || h.endsWith('.home.arpa')) return true
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (m) return isPrivateIpv4(Number(m[1]), Number(m[2]), Number(m[3]))
  if (h.includes(':')) { // IPv6(WHATWG URL 已规范化: 小写、压缩、映射地址转十六进制组)
    if (h === '::1' || h === '::') return true
    const groups = h.split(':')
    const first = parseInt(groups[0] || '0', 16)
    if ((first & 0xffc0) === 0xfe80) return true // fe80::/10 链路本地
    if ((first & 0xfe00) === 0xfc00) return true // fc00::/7 唯一本地
    if ((first & 0xff00) === 0xff00) return true // ff00::/8 组播
    // ::ffff:x.x.x.x 映射地址(URL 规范化为 ::ffff:7f00:1 形式)
    const mapped = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (mapped) {
      const hi = parseInt(mapped[1], 16); const lo = parseInt(mapped[2], 16)
      return isPrivateIpv4(hi >> 8, hi & 0xff, lo >> 8)
    }
    if (h.startsWith('::ffff:')) return true // 其他映射写法一律按内网处理
    return false
  }
  if (!h.includes('.')) return true // 单标签主机名(intranet 等)按内网处理
  return false
}

// 返回 {ok,url,host,known} 或 {ok:false,error,needConfirm?,host?}
function validateAiBaseUrl (raw, confirm) {
  let u
  try { u = new URL(String(raw || '').trim()) } catch { return { ok: false, error: 'AI 接口地址不对, 要填完整的 https:// 地址' } }
  if (u.protocol !== 'https:') return { ok: false, error: 'AI 接口地址必须用 https://（http 会明文泄露密钥）, 本机地址也不支持, 请选云端服务商' }
  if (u.username || u.password) return { ok: false, error: 'AI 接口地址不能带账号密码' }
  if (u.search || u.hash) return { ok: false, error: 'AI 接口地址不能带 ?参数 或 #片段, 只填到 /v1 这类路径' }
  if (u.port && u.port !== '443') return { ok: false, error: 'AI 接口地址只支持标准 https 端口(443), 非标端口已拒绝（防密钥被发到冒充服务）' }
  if (isPrivateHost(u.hostname)) return { ok: false, error: '不支持本地/内网 AI: 接口地址不能是本机或内网地址, 请选云端服务商' }
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  const known = AI_PROVIDER_HOSTS.has(host)
  if (!known && !confirm) return { ok: false, error: `接口域名 ${host} 不在常用服务商白名单里, 确认是你的服务商再保存（面板会弹窗确认）`, needConfirm: true, host }
  // 规范化输出: 去尾点域名/默认端口, 去末尾斜杠
  const url = 'https://' + host + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''))
  return { ok: true, url, host, known }
}

module.exports = { AI_PROVIDER_HOSTS, isPrivateHost, validateAiBaseUrl }
