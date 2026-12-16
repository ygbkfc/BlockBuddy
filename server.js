'use strict'
/* BlockBuddy 方块伙伴 - 独立软件面板 (零依赖 Node)
 * 本地面板 http://127.0.0.1:8791
 * 复用现有机器人核心 (muse-bot/bot.js + ViaProxy), 不改核心文件。
 * AI: 只走云端 OpenAI 兼容 API /chat/completions, 不在本机运行模型; 没填密钥用基础模式(机器人身体的基础生存逻辑)。
 * 密钥只存本机 settings.json, 接口返回脱敏, 不写日志。
 */
const http = require('http')
const fs = require('fs')
const path = require('path')
const { spawn, execFile } = require('child_process')
const net = require('net')

const APP_DIR = __dirname
const PORT = Number(process.env.APP_PORT || 8791)
const SETTINGS_FILE = path.join(APP_DIR, 'settings.json')
const RUNTIME = path.join(APP_DIR, 'runtime')
const SKIN_DIR = path.join(APP_DIR, 'skins')
fs.mkdirSync(RUNTIME, { recursive: true })
fs.mkdirSync(SKIN_DIR, { recursive: true })

const DEFAULTS = {
  serverHost: '', serverPort: 25565, serverVersion: '26.4',
  useViaProxy: true, viaProxyPort: 25568,
  botName: 'Muse', ownerName: '',
  coreDir: 'D:\\ygb13\\Documents\\work\\muse-bot',
  aiEnabled: false, aiBaseUrl: 'https://api.openai.com/v1', aiApiKey: '', aiModel: 'gpt-4o-mini',
  personality: 'playful', personalityCustom: '',
  behavior: {
    survivalFirst: true, chatFrequency: 5, prankFrequency: 2,
    developmentStage: 1, buildHouse: false,
    homeX: '', homeZ: '', markX: 1337, markZ: -1577,
    followDistance: 2, autoSurvival: true
  },
  skin: '卫衣少年.png'
}
const PERSONALITIES = {
  playful: '活泼调皮: 喜欢开玩笑, 偶尔轻拍玩家吓一跳就跑, 说话带点俏皮, 但保命第一, 不惹祸。',
  steady: '沉稳可靠: 说话简洁稳重, 先想安全再行动, 像靠谱队友, 汇报清楚。',
  chatty: '话痨陪聊: 爱聊天, 主动问玩家在干嘛、聊计划, 话多但不刷屏。',
  quiet: '安静发育: 少说话, 专心生存发育, 只在重要事情和被问到时开口。'
}

function loadSettings () {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
    return { ...DEFAULTS, ...raw, behavior: { ...DEFAULTS.behavior, ...(raw.behavior || {}) } }
  } catch { return JSON.parse(JSON.stringify(DEFAULTS)) }
}
function saveSettings (s) { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2)) }
function publicSettings (s) {
  const c = JSON.parse(JSON.stringify(s))
  c.aiApiKeySet = !!s.aiApiKey
  c.aiApiKey = s.aiApiKey ? '••••••' + s.aiApiKey.slice(-4) : ''
  return c
}
let settings = loadSettings()

// ---------- 状态 ----------
const state = {
  botProc: null, viaProc: null, startedAt: null,
  logFile: path.join(RUNTIME, 'bot.log'),
  cmdFile: path.join(RUNTIME, 'commands.txt'),
  lastError: '', aiLog: []
}
function appendLog (line) {
  try { fs.appendFileSync(state.logFile, `[${new Date().toISOString()}] [app] ${line}\n`) } catch {}
}
function tailFile (file, n) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    return lines.slice(-n)
  } catch { return [] }
}
function coreBotAlive (cb) {
  // 已有旧双击启动的机器人时不重复启动, 避免同名顶号
  const pidFile = path.join(settings.coreDir, 'bot.pid')
  let pid = 0
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()) } catch {}
  if (!pid) return cb(false)
  try { process.kill(pid, 0); cb(true, pid) } catch { cb(false) }
}
function portListening (port, cb) {
  const sock = net.connect({ host: '127.0.0.1', port, timeout: 800 })
  sock.once('connect', () => { sock.destroy(); cb(true) })
  sock.once('error', () => cb(false))
  sock.once('timeout', () => { sock.destroy(); cb(false) })
}
function parseStatus () {
  const lines = tailFile(state.logFile, 400)
  const coreLines = tailFile(path.join(settings.coreDir, 'bot.log'), 200)
  const all = lines.length ? lines : coreLines
  let pos = null, hp = null, food = null, mode = '', spawned = false
  const chat = []
  for (const l of all) {
    const hb = l.match(/\[heartbeat\]\s*(-?\d+),(-?\d+),(-?\d+)\s+hp\s+([\d.]+)\s+food\s+(\d+)\s*(.*)/)
    if (hb) { pos = [hb[1], hb[2], hb[3]].map(Number); hp = Number(hb[4]); food = Number(hb[5]); mode = hb[6] || '' }
    if (l.includes('spawned as')) spawned = true
    const c = l.match(/\[chat\]\s*<([^>]+)>\s*(.*)/)
    if (c) chat.push({ player: c[1], text: c[2] })
  }
  let plan = ''
  try {
    const mem = JSON.parse(fs.readFileSync(path.join(settings.coreDir, 'memory.json'), 'utf8'))
    const plans = mem.plans || []
    plan = Array.isArray(plans) && plans.length ? String(plans[plans.length - 1].text || plans[plans.length - 1]) : ''
    if (!plan && mem.development) plan = '发育阶段 ' + (mem.development.stage || settings.behavior.developmentStage)
  } catch {}
  return {
    running: !!state.botProc, spawned, pos, hp, food, mode,
    startedAt: state.startedAt, lastError: state.lastError,
    chat: chat.slice(-30), plan,
    inventoryNote: '背包由机器人核心管理, 面板显示位置/血量/饥饿/计划; 问它“你有什么”可在游戏里查看。',
    aiMode: settings.aiEnabled && settings.aiApiKey ? 'AI 大脑已启用' : '基础模式（没填云端 API 密钥也能玩）'
  }
}

// ---------- AI 大脑 ----------
async function aiChat (messages, timeoutMs = 20000) {
  if (!settings.aiApiKey) throw new Error('还没填云端 AI 密钥, 现在是基础模式')
  const base = (settings.aiBaseUrl || '').replace(/\/+$/, '')
  if (!/^https?:\/\//.test(base)) throw new Error('AI 接口地址不对, 要以 http:// 或 https:// 开头')
  if (/^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(base)) throw new Error('不支持本地运行 AI: 接口地址不能是本机地址, 请选云端服务商')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.aiApiKey },
      body: JSON.stringify({ model: settings.aiModel, messages, temperature: 0.8, max_tokens: 300 }),
      signal: ctrl.signal
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`AI 接口返回 ${res.status}: ${text.slice(0, 160)}`)
    const data = JSON.parse(text)
    const out = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content
    if (!out) throw new Error('AI 接口没返回内容, 检查模型名对不对')
    return out.trim()
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('AI 接口超时, 检查地址和网络')
    throw new Error('AI 接口连不上: ' + e.message)
  } finally { clearTimeout(timer) }
}
function personalityText () {
  return (PERSONALITIES[settings.personality] || PERSONALITIES.playful) +
    (settings.personalityCustom ? ' 玩家自定义: ' + settings.personalityCustom : '')
}
async function aiReply (player, message) {
  const st = parseStatus()
  const sys = `你是 Minecraft 陪玩机器人 ${settings.botName}。性格: ${personalityText()}
规矩: 保命第一; 没定固定家地点不建房; 求助直接喊玩家名字或问“谁有……”; 不破坏建筑、不拿别人东西、不攻击玩家。
你只能聊天和下达白名单动作。回复用中文, 一两句话, 像真玩家。需要动作时在最后一行写 ACTION: follow|come|stop|survival|goto x z 之一, 不需要就不写。
你的状态: 位置 ${st.pos ? st.pos.join(',') : '未知'}, 血量 ${st.hp ?? '未知'}, 饥饿 ${st.food ?? '未知'}, 标记地点 ${settings.behavior.markX},${settings.behavior.markZ}。`
  const out = await aiChat([
    { role: 'system', content: sys },
    { role: 'user', content: `玩家 ${player} 说: ${message}` }
  ])
  const lines = out.split('\n').filter(Boolean)
  let action = ''
  const kept = []
  for (const l of lines) {
    const m = l.match(/^ACTION:\s*(follow|come|stop|survival|goto\s+-?\d+\s+-?\d+)\s*$/i)
    if (m) action = m[1].toLowerCase(); else kept.push(l)
  }
  return { reply: kept.join(' ').slice(0, 180), action }
}
// 监听游戏聊天 -> 云端 AI 回复 (基础生存逻辑已处理指令, AI 只补聊天/计划理解, 防刷屏冷却)
let chatOffset = 0, lastAiAt = 0
setInterval(async () => {
  if (!state.botProc || !settings.aiEnabled || !settings.aiApiKey) return
  let size = 0
  try { size = fs.statSync(state.logFile).size } catch { return }
  if (size < chatOffset) chatOffset = 0
  if (size === chatOffset) return
  const fd = fs.openSync(state.logFile, 'r')
  const buf = Buffer.alloc(size - chatOffset)
  fs.readSync(fd, buf, 0, buf.length, chatOffset); fs.closeSync(fd)
  chatOffset = size
  const freq = Math.max(1, Number(settings.behavior.chatFrequency) || 5)
  const cooldown = Math.max(4000, 60000 / freq)
  for (const line of buf.toString('utf8').split('\n')) {
    const m = line.match(/\[chat\]\s*<([^>]+)>\s*(.*)/)
    if (!m || m[1] === settings.botName) continue
    const msg = m[2].trim()
    const addressed = msg.includes(settings.botName) || /[?？]|计划|我们|帮|怎么|需要|去|来|跟/.test(msg)
    if (!addressed || Date.now() - lastAiAt < cooldown) continue
    lastAiAt = Date.now()
    try {
      const { reply, action } = await aiReply(m[1], msg)
      if (reply) sendCommand('say ' + reply)
      if (action === 'follow') sendCommand('follow ' + m[1])
      else if (action === 'come') sendCommand('come ' + m[1])
      else if (action === 'stop') sendCommand('stop')
      else if (action === 'survival') sendCommand('survival')
      else if (action.startsWith('goto')) { const [, x, z] = action.split(/\s+/); sendCommand(`travel ${x} ${z}`) }
      state.aiLog.push({ at: new Date().toISOString(), player: m[1], msg, reply, action })
    } catch (e) {
      appendLog('云端 AI 回复失败, 退回基础模式: ' + e.message)
    }
  }
}, 3000)

function sendCommand (cmd) {
  fs.appendFileSync(state.cmdFile, cmd + '\n')
  appendLog('面板指令: ' + cmd)
}

// ---------- 启停机器人 ----------
function startBot (cb) {
  if (state.botProc) return cb(null, '机器人已经在运行')
  if (!settings.serverHost) return cb(new Error('先填服务器地址再启动'))
  coreBotAlive((alive, pid) => {
    if (alive) return cb(new Error(`已有机器人在运行（旧双击启动, pid ${pid}）, 先停掉它再用面板启动, 避免同名顶号`))
    const launch = () => {
      const env = {
        ...process.env,
        MC_HOST: settings.useViaProxy ? '127.0.0.1' : settings.serverHost,
        MC_PORT: String(settings.useViaProxy ? settings.viaProxyPort : settings.serverPort),
        MC_VERSION: '26.1', MC_USERNAME: settings.botName || 'Muse',
        MC_CMD_FILE: state.cmdFile, MC_LOG_FILE: state.logFile
      }
      if (settings.ownerName) env.MC_OWNER = settings.ownerName
      if (!settings.behavior.autoSurvival) env.MC_NO_AUTO = '1'
      fs.writeFileSync(state.cmdFile, '')
      chatOffset = 0
      const proc = spawn('node', [path.join(settings.coreDir, 'bot.js')], {
        cwd: settings.coreDir, env, windowsHide: true
      })
      state.botProc = proc; state.startedAt = new Date().toISOString(); state.lastError = ''
      proc.stdout.on('data', d => { try { fs.appendFileSync(state.logFile, d) } catch {} })
      proc.stderr.on('data', d => { try { fs.appendFileSync(state.logFile, '[stderr] ' + d) } catch {} })
      proc.on('exit', code => {
        appendLog(`机器人进程退出 code=${code}`)
        if (state.botProc === proc) state.botProc = null
      })
      appendLog(`面板启动机器人 ${settings.botName} -> ${settings.useViaProxy ? 'ViaProxy 127.0.0.1:' + settings.viaProxyPort : settings.serverHost + ':' + settings.serverPort}`)
      cb(null, '机器人启动中, 看状态是否进服')
    }
    if (!settings.useViaProxy) return launch()
    portListening(settings.viaProxyPort, listening => {
      if (listening) return launch() // 复用已在跑的 ViaProxy
      const jar = path.join(settings.coreDir, 'viaproxy', 'ViaProxy-3.5.0.jar')
      if (!fs.existsSync(jar)) return cb(new Error('找不到 ViaProxy: ' + jar))
      const args = ['-Xms128M', '-Xmx512M', '-jar', jar, 'cli',
        '--bind-address', '127.0.0.1:' + settings.viaProxyPort,
        '--backend-address', `${settings.serverHost}:${settings.serverPort}`,
        '--backend-version', `"${settings.serverVersion}"`,
        '--auth-method', 'NONE', '--frontend-online-mode', 'false', '--log-ips', 'false']
      state.viaProc = spawn('java', args, { cwd: path.join(settings.coreDir, 'viaproxy'), windowsHide: true })
      state.viaProc.on('exit', () => { state.viaProc = null })
      let tries = 0
      const wait = setInterval(() => {
        portListening(settings.viaProxyPort, ok => {
          if (ok) { clearInterval(wait); launch() }
          else if (++tries > 30) { clearInterval(wait); cb(new Error('翻译工具 ViaProxy 没起来, 检查服务器地址和 Java')) }
        })
      }, 1000)
    })
  })
}
function stopBot (cb) {
  if (!state.botProc) return cb(null, '机器人没在运行（面板启动的）')
  try { sendCommand('quit') } catch {}
  const proc = state.botProc
  setTimeout(() => { try { proc.kill() } catch {} }, 1500)
  state.botProc = null
  if (state.viaProc) { try { state.viaProc.kill() } catch {}; state.viaProc = null }
  cb(null, '已停止机器人')
}

// ---------- HTTP ----------
function json (res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(body)
}
function readBody (req) {
  return new Promise(resolve => {
    let data = ''
    req.on('data', c => { data += c; if (data.length > 3e6) req.destroy() })
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')) } catch { resolve({}) } })
  })
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' }
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  try {
    if (url.pathname === '/api/settings' && req.method === 'GET') return json(res, 200, publicSettings(settings))
    if (url.pathname === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req)
      const key = body.aiApiKey
      settings = { ...settings, ...body, behavior: { ...settings.behavior, ...(body.behavior || {}) } }
      // 脱敏回填的密钥不覆盖真密钥
      if (!key || key.startsWith('••••')) settings.aiApiKey = loadSettings().aiApiKey
      saveSettings(settings)
      return json(res, 200, { ok: true, settings: publicSettings(settings) })
    }
    if (url.pathname === '/api/status') return json(res, 200, parseStatus())
    if (url.pathname === '/api/start' && req.method === 'POST') {
      return startBot((err, msg) => err ? json(res, 400, { ok: false, error: err.message }) : json(res, 200, { ok: true, message: msg }))
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      return stopBot((err, msg) => json(res, 200, { ok: true, message: msg }))
    }
    if (url.pathname === '/api/command' && req.method === 'POST') {
      const { command } = await readBody(req)
      const allowed = /^(say .+|follow \S+|come \S+|stop|survival|jump|status|needs|travel -?\d+ -?\d+|goto -?\d+ -?\d+ -?\d+)$/
      if (!allowed.test(command || '')) return json(res, 400, { ok: false, error: '指令不在白名单' })
      if (!state.botProc) return json(res, 400, { ok: false, error: '机器人没运行, 先启动' })
      sendCommand(command)
      return json(res, 200, { ok: true })
    }
    if (url.pathname === '/api/ai/test' && req.method === 'POST') {
      const body = await readBody(req)
      const backup = { ...settings }
      if (body.aiBaseUrl) settings.aiBaseUrl = body.aiBaseUrl
      if (body.aiModel) settings.aiModel = body.aiModel
      if (body.aiApiKey && !body.aiApiKey.startsWith('••••')) settings.aiApiKey = body.aiApiKey
      try {
        const out = await aiChat([{ role: 'user', content: '用一句话介绍你自己, 你是 Minecraft 陪玩机器人。' }], 15000)
        return json(res, 200, { ok: true, reply: out })
      } catch (e) {
        return json(res, 200, { ok: false, error: e.message })
      } finally { settings = { ...backup, aiApiKey: settings.aiApiKey } }
    }
    if (url.pathname === '/api/ai/chat' && req.method === 'POST') {
      const { message } = await readBody(req)
      try {
        const { reply, action } = await aiReply('面板玩家', message || '你好')
        return json(res, 200, { ok: true, reply, action })
      } catch (e) { return json(res, 200, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/skins' && req.method === 'GET') {
      const files = fs.readdirSync(SKIN_DIR).filter(f => f.endsWith('.png'))
      return json(res, 200, { skins: files, current: settings.skin })
    }
    if (url.pathname === '/api/skins/import' && req.method === 'POST') {
      const { name, dataUrl } = await readBody(req)
      const m = /^data:image\/png;base64,(.+)$/.exec(dataUrl || '')
      if (!m) return json(res, 400, { ok: false, error: '只支持 PNG 皮肤文件' })
      const buf = Buffer.from(m[1], 'base64')
      // PNG IHDR 宽高校验: 皮肤须 64x64 或 64x32
      const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20)
      if (w % 64 !== 0 || (h !== w && h !== w / 2)) return json(res, 400, { ok: false, error: `这不是 Minecraft 皮肤格式: ${w}x${h}, 要 64x64 新格式或 64x32 旧格式` })
      const safe = (name || 'custom').replace(/[^\w\- ]/g, '').trim().replace(/\s+/g, '-') || 'custom'
      const file = safe + '.png'
      fs.writeFileSync(path.join(SKIN_DIR, file), buf)
      settings.skin = file; saveSettings(settings)
      return json(res, 200, { ok: true, file })
    }
    if (url.pathname.startsWith('/skins/')) {
      const file = path.join(SKIN_DIR, path.basename(url.pathname))
      if (fs.existsSync(file)) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(fs.readFileSync(file)) }
      res.writeHead(404); return res.end('not found')
    }
    // 静态面板
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
    const file = path.join(APP_DIR, 'public', rel)
    if (file.startsWith(path.join(APP_DIR, 'public')) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/plain' })
      return res.end(fs.readFileSync(file))
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('没找到这个页面')
  } catch (e) {
    json(res, 500, { ok: false, error: e.message })
  }
})
server.listen(PORT, '127.0.0.1', () => {
  console.log(`BlockBuddy 方块伙伴面板: http://127.0.0.1:${PORT}`)
})
