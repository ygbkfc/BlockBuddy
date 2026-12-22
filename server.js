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
const crypto = require('crypto')
const os = require('os')

const IS_MAIN = require.main === module
// BLOCKBUDDY_APP_DIR 仅供隔离测试/便携部署改数据目录; 代码与 public/ 仍在 __dirname
const APP_DIR = process.env.BLOCKBUDDY_APP_DIR || __dirname
const PORT = Number(process.env.APP_PORT || 8791)
// 面板鉴权: 每次启动随机 token, 网页由服务端注入, WPF 读 runtime/panel-token.txt
const PANEL_TOKEN = process.env.BLOCKBUDDY_PANEL_TOKEN || crypto.randomBytes(32).toString('hex')
const CORE_PROTOCOL = 1 // 面板<->机器人核心协议版本, 见 README/core/README.md
const PANEL_VERSION = '1.3.0'
const SETTINGS_FILE = path.join(APP_DIR, 'settings.json')
const RUNTIME = path.join(APP_DIR, 'runtime')
const SKIN_DIR = path.join(APP_DIR, 'skins')
fs.mkdirSync(RUNTIME, { recursive: true })
fs.mkdirSync(SKIN_DIR, { recursive: true })

const DEFAULTS = {
  serverHost: '', serverPort: 25565, serverVersion: '26.4',
  useViaProxy: true, viaProxyPort: 25568,
  botName: 'BlockBuddy', ownerName: '',
  coreDir: process.env.BLOCKBUDDY_CORE_DIR || path.join(__dirname, 'core'), // 发布包自带核心, 不再是空壳
  aiEnabled: false, aiBaseUrl: 'https://api.openai.com/v1', aiApiKey: '', aiModel: 'gpt-4o-mini', aiDailyLimit: 0, // 0=不限, 超限周期决策自动降频
  personality: 'playful', personalityCustom: '', role: 'default',
  behavior: {
    // 保命优先是硬规则常开不做开关; 发育阶段由主线自动验收不手动填; 调皮频率无实际动作已删摆设
    chatFrequency: 5, buildHouse: false,
    homeX: '', homeZ: '', markX: '', markZ: '', // 标记点由用户自己填, 默认留空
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

// ---------- 数据可靠性: 原子写 + .bak 恢复 + 字段合并防覆盖 ----------
// 实现统一在 core/memory-store.js(面板/技能库共用同一写入通道, 见该文件头注释);
// 这里只保留错误记录口径: appendLog 定义前的关键错误先攒着, 定义后补记。
const memStore = require('./core/memory-store')
const { validateAiBaseUrl } = require('./core/ai-url')
const blueprintsLib = require('./core/blueprints')
const feasibleSet = require('./core/feasible-set')
const refMech = require('./core/reference-mechanisms')
const pendingErrors = []
let errorSinkReady = false
function noteEarlyError (msg) { if (errorSinkReady) recordError(msg); else pendingErrors.push(msg) }
function atomicWriteFile (file, text) { memStore.atomicWriteFile(file, text) }
function atomicWriteJson (file, doc) { memStore.atomicWriteJson(file, doc) }
function readJsonWithBak (file, label) { return memStore.readJsonWithBak(file, label, noteEarlyError) }
function loadSettings () {
  const raw = readJsonWithBak(SETTINGS_FILE, 'settings.json')
  if (!raw || typeof raw !== 'object') return JSON.parse(JSON.stringify(DEFAULTS))
  const s = { ...DEFAULTS, ...raw, behavior: { ...DEFAULTS.behavior, ...(raw.behavior || {}) } }
  // 旧版默认机器人名 Muse 迁移为软件名 BlockBuddy, 其他自定义名不动
  if (!s.botName || /^muse$/i.test(String(s.botName).trim())) s.botName = 'BlockBuddy'
  return s
}
function cleanKey (k) { return String(k || '').trim().replace(/^["'“”]+|["'“”]+$/g, '').replace(/[\s\u0000-\u001F\u007F\u200B-\u200D\uFEFF•·]/g, '') }
function saveSettings (s) {
  try { atomicWriteJson(SETTINGS_FILE, s) } catch (e) { recordError('保存 settings.json 失败: ' + e.message); throw e }
}
function publicSettings (s) {
  const c = JSON.parse(JSON.stringify(s))
  c.aiApiKeySet = !!s.aiApiKey
  c.aiApiKeyLength = cleanKey(s.aiApiKey).length
  c.aiApiKey = s.aiApiKey ? '••••••' + s.aiApiKey.slice(-4) : ''
  return c
}
let settings = loadSettings()

// ---------- settings 白名单合并 + aiBaseUrl 白名单 (P0) ----------
// 接口只收下列字段并做类型/范围校验; coreDir/viaProxyPort 等敏感字段不经接口改
// (WPF 或手改 settings.json), 未知字段直接丢弃不落盘。
// AI 接口地址校验在 core/ai-url.js: https 硬线 + 内网(含IPv6/映射/尾点)拒绝 +
// 白名单外域名二次确认 + 非标端口/query/凭据拒绝, 密钥不发未确认地址。
const clampInt = (v, lo, hi, dflt) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt }
const cleanStr = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, max)
// 把 body 按白名单并入 current, 返回 {settings, rejected:[字段名]}; aiApiKey 由调用方单独处理
function mergeSettingsWhitelist (current, body) {
  const out = { ...current, behavior: { ...(current.behavior || {}) } }
  const rejected = []
  if (!body || typeof body !== 'object') return { settings: out, rejected }
  const str = (k, max) => { if (k in body) out[k] = cleanStr(body[k], max) }
  const bool = k => { if (k in body) out[k] = !!body[k] }
  str('serverHost', 255); str('botName', 32); str('ownerName', 32)
  str('aiModel', 128); str('personalityCustom', 500)
  if ('serverHost' in body && /\s/.test(out.serverHost)) { out.serverHost = current.serverHost; rejected.push('serverHost') }
  if ('serverPort' in body) out.serverPort = clampInt(body.serverPort, 1, 65535, current.serverPort || 25565)
  if ('serverVersion' in body) {
    const v = cleanStr(body.serverVersion, 32)
    if (/^[0-9]+(\.[0-9]+){1,3}([\-+.][0-9A-Za-z\-.]+)?$/.test(v)) out.serverVersion = v; else rejected.push('serverVersion')
  }
  bool('useViaProxy'); bool('aiEnabled')
  if ('aiDailyLimit' in body) out.aiDailyLimit = clampInt(body.aiDailyLimit, 0, 100000, 0)
  if ('personality' in body) {
    if (PERSONALITIES[body.personality]) out.personality = body.personality; else rejected.push('personality')
  }
  if ('role' in body) {
    if (['default', 'architect', 'miner', 'guard', 'redstone'].includes(body.role)) out.role = body.role; else rejected.push('role')
  }
  if ('skin' in body) {
    const f = path.basename(cleanStr(body.skin, 128))
    if (/\.png$/i.test(f)) out.skin = f; else if (body.skin) rejected.push('skin')
  }
  if ('aiBaseUrl' in body && cleanStr(body.aiBaseUrl, 512)) {
    const v = validateAiBaseUrl(body.aiBaseUrl, body.confirmAiBaseUrl === true)
    if (v.ok) out.aiBaseUrl = v.url; else { rejected.push('aiBaseUrl'); out.__aiBaseUrlError = v.error }
  }
  const b = body.behavior
  if (b && typeof b === 'object') {
    for (const k of ['buildHouse', 'autoSurvival']) if (k in b) out.behavior[k] = !!b[k]
    if ('chatFrequency' in b) out.behavior.chatFrequency = clampInt(b.chatFrequency, 0, 10, 5) // 0=关AI聊天回复(快速通道指令仍回)
    if ('followDistance' in b) out.behavior.followDistance = clampInt(b.followDistance, 1, 32, 2)
    for (const k of ['homeX', 'homeZ', 'markX', 'markZ']) {
      if (k in b) out.behavior[k] = (b[k] === '' || b[k] == null) ? '' : clampInt(b[k], -30000000, 30000000, '')
    }
  }
  const allowed = new Set(['serverHost', 'serverPort', 'serverVersion', 'useViaProxy', 'botName', 'ownerName',
    'aiEnabled', 'aiBaseUrl', 'aiApiKey', 'aiModel', 'aiDailyLimit', 'personality', 'personalityCustom',
    'role', 'skin', 'behavior', 'confirmAiBaseUrl'])
  for (const k of Object.keys(body)) if (!allowed.has(k)) rejected.push(k)
  return { settings: out, rejected }
}

// ---------- 状态 ----------
const state = {
  botProc: null, viaProc: null, startedAt: null,
  logFile: path.join(RUNTIME, 'bot.log'),
  cmdFile: path.join(RUNTIME, 'commands.txt'),
  lastError: '', aiLog: [],
  intentionalStop: false, stopping: false, restartCount: 0, restartWindowAt: 0, restartTimer: null,
  viaFailStreak: 0, viaRestartPending: false, viaRestartCount: 0, viaRestartWindowAt: 0, // ViaProxy僵死自愈: 连续秒断未进服达阈值就重启ViaProxy, 不再复用僵死端口
  recentErrors: [], // 关键错误环形缓冲(面板可见), 上限50
  aiFallback: null // 模型超时/报错时本地兜底自治的最近一次记录(面板可见)
}
// 手动停止竞态(DeepSeek四答最优先): 先同步落盘 intentionalStop/stopping 再 quit/kill,
// 面板崩溃/重启后仍记得手动停止; 所有拉起入口统一 canLaunch 检查, 只有显式 start 才清。
const STOP_STATE_FILE = path.join(RUNTIME, 'stop-state.json')
function persistStopState () {
  const tmp = STOP_STATE_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify({ intentionalStop: !!state.intentionalStop, stopping: !!state.stopping, at: new Date().toISOString() }))
  fs.renameSync(tmp, STOP_STATE_FILE)
}
function loadStopState () {
  try { const d = JSON.parse(fs.readFileSync(STOP_STATE_FILE, 'utf8'))
    state.intentionalStop = !!d.intentionalStop; state.stopping = !!d.stopping } catch {}
  return state
}
function canLaunch (explicit) {
  loadStopState()
  if (state.stopping) return { ok: false, reason: '正在停止中(stopping), 等停稳后显式启动' }
  if (state.intentionalStop && !explicit) return { ok: false, reason: '手动停止状态, 自动拉起拦截, 只有显式启动才清' }
  return { ok: true, reason: explicit ? '显式启动' : '非手动停止可自动拉起' }
}
loadStopState()
// ViaProxy僵死自愈(2026-12-20 04:01连接重置连环秒断): 端口在听≠后端活着,
// 旧逻辑永远复用同一个ViaProxy, 僵死后看门狗拉机器人多少次都秒断。
// 判定: 机器人启动后120秒内退出且本轮从没心跳(没进服)=一次连接失败;
// 连续3次就标记重启ViaProxy(下次启动先杀旧ViaProxy再起新的), 1小时最多重启3次防循环杀。
// 进过服(有心跳)或活过120秒的退出清零 streak, 不误杀正常断线时的ViaProxy。
const VIA_HEALTH_FILE = path.join(RUNTIME, 'via-health.json')
function persistViaHealth () {
  try { const tmp = VIA_HEALTH_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ viaFailStreak: state.viaFailStreak, viaRestartPending: !!state.viaRestartPending, viaRestartCount: state.viaRestartCount, viaRestartWindowAt: state.viaRestartWindowAt, at: new Date().toISOString() }))
    fs.renameSync(tmp, VIA_HEALTH_FILE) } catch {}
}
function loadViaHealth () {
  try { const d = JSON.parse(fs.readFileSync(VIA_HEALTH_FILE, 'utf8'))
    state.viaFailStreak = Number(d.viaFailStreak) || 0; state.viaRestartPending = !!d.viaRestartPending
    state.viaRestartCount = Number(d.viaRestartCount) || 0; state.viaRestartWindowAt = Number(d.viaRestartWindowAt) || 0 } catch {}
  return state
}
loadViaHealth()
function viaHealthDecision (input = {}) {
  const livedMs = Number(input.livedMs) || 0, spawned = !!input.spawned
  const streak = Number(input.streak) || 0, now = Number(input.now) || Date.now()
  let restartCount = Number(input.restartCount) || 0, windowAt = Number(input.windowAt) || 0
  if (spawned || livedMs >= 120000) return { streak: 0, restartVia: false, restartCount, windowAt, reason: spawned ? '本轮进过服, 连接失败计数清零' : '活过120秒, 不算秒断' }
  const next = streak + 1
  if (next < 3) return { streak: next, restartVia: false, restartCount, windowAt, reason: `连接失败连续${next}次, 未达重启ViaProxy阈值3` }
  if (now - windowAt > 3600000) { windowAt = now; restartCount = 0 }
  if (restartCount >= 3) return { streak: next, restartVia: false, restartCount, windowAt, reason: 'ViaProxy重启已达1小时3次上限, 停下等人工检查服务器/穿透' }
  return { streak: 0, restartVia: true, restartCount: restartCount + 1, windowAt, reason: `连接失败连续${next}次未进服, 疑似ViaProxy僵死, 下次启动先重启ViaProxy` }
}
function heartbeatSinceStart (lines, startedAt) {
  const startMs = startedAt ? Date.parse(startedAt) : 0
  for (const l of lines || []) {
    if (!String(l).includes('[heartbeat]')) continue
    const ts = String(l).match(/^\[([^\]]+)\]/); const t = ts ? Date.parse(ts[1]) : NaN
    if (!isNaN(t) && (!startMs || t >= startMs - 2000)) return true
  }
  return false
}
// 关键路径错误统一记录: 日志文件 + 面板最近错误, 不再 catch{} 吞掉
function pushAiLog (entry) { state.aiLog.push(entry); while (state.aiLog.length > 100) state.aiLog.shift() }
function recordError (msg) {
  const line = String(msg || '').slice(0, 300)
  state.lastError = line
  state.recentErrors.push({ at: new Date().toISOString(), error: line })
  while (state.recentErrors.length > 50) state.recentErrors.shift()
  appendLog('[error] ' + line)
}
// 防杀自愈: 面板自身异常不崩进程, 只记日志
process.on('uncaughtException', e => { try { recordError('面板未捕获异常(已兜底不退出): ' + (e && e.message)) } catch {} })
process.on('unhandledRejection', e => { try { recordError('面板未处理拒绝(已兜底不退出): ' + (e && e.message || e)) } catch {} })
let _logCheckAt = 0
const LOG_MAX_BYTES = 2 * 1024 * 1024, LOG_KEEP = 3 // bot.log + .1/.2/.3, 总量封顶约8MB
function rotateLogFile (file, maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP) {
  try {
    if (fs.statSync(file).size <= maxBytes) return false
    for (let i = keep - 1; i >= 1; i--) {
      try { fs.renameSync(file + '.' + i, file + '.' + (i + 1)) } catch {}
    }
    fs.renameSync(file, file + '.1')
    return true
  } catch { return false }
}
function rotateLogIfBig () { // 日志轮转: 超2MB转存, 最多留3份, 防无限涨
  const now = Date.now()
  if (now - _logCheckAt < 30000) return
  _logCheckAt = now
  rotateLogFile(state.logFile)
}
function appendLog (line) {
  rotateLogIfBig()
  try { fs.appendFileSync(state.logFile, `[${new Date().toISOString()}] [app] ${line}\n`) } catch {}
}
errorSinkReady = true
for (const m of pendingErrors.splice(0)) recordError(m) // 启动期(settings恢复等)关键错误补记
if (IS_MAIN) rotateLogFile(state.logFile) // 启动先轮转一次, 旧大日志不拖状态读取
function tailFile (file, n) { // 只读文件尾部256KB, 日志再大状态接口也不卡
  try {
    const size = fs.statSync(file).size
    const len = Math.min(size, 256 * 1024)
    const buf = Buffer.alloc(len)
    const fd = fs.openSync(file, 'r')
    fs.readSync(fd, buf, 0, len, size - len)
    fs.closeSync(fd)
    return buf.toString('utf8').split('\n').filter(Boolean).slice(-n)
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
// spawn真判定: 旧日志spawned/旧心跳不能冒充本轮已进服(2026-12-17重启spawn慢,
// 面板提前派hunt在0,0,0报错+slow_login被踢)。必须本轮启动后心跳且其后没断线。
function spawnedDecision (lines, startedAt, now = Date.now()) {
  const startMs = startedAt ? Date.parse(startedAt) : 0
  let lastHeartbeatAt = 0, lastDisconnectAt = 0
  for (const l of lines || []) {
    const ts = String(l).match(/^\[([^\]]+)\]/); const t = ts ? Date.parse(ts[1]) : NaN
    if (isNaN(t)) continue
    if (l.includes('[heartbeat]')) lastHeartbeatAt = Math.max(lastHeartbeatAt, t)
    if (l.includes('[bot] disconnected') || l.includes('[bot] kicked')) lastDisconnectAt = Math.max(lastDisconnectAt, t)
  }
  const heartbeatFresh = lastHeartbeatAt > 0 && now - lastHeartbeatAt < 90000
  const spawned = heartbeatFresh && lastHeartbeatAt > lastDisconnectAt &&
    (!startMs || lastHeartbeatAt >= startMs - 2000)
  return { spawned, heartbeatFresh, lastHeartbeatAt, lastDisconnectAt }
}
// 行为审计可视化: 主线进度/当前目标/卡点/最近失败一眼看清, 纠正行为不靠翻日志猜
const SKILL_CN = { hunt:'打猎找食', collect_log:'砍树', collect_stone:'挖石头', collect:'采集', craft:'合成', smelt:'烤肉/冶炼', eat:'吃东西', flee:'逃跑保命', hide:'躲藏避险', sleep:'睡觉设重生点', camp:'建营地', store_food:'存粮食进箱', retrieve_food:'去箱子取食', store:'存东西进箱', retrieve:'去箱子取东西', develop:'自主发育', fight:'打怪', mine:'挖矿', mine_system:'下矿', escape:'脱困', go_home:'回营地', follow:'跟随玩家', come:'去玩家身边', build_blueprint:'按蓝图建造', inspect_chest:'查看箱子', respawn_safe:'重生后保命', leave_danger:'撤离危险区', travel:'赶路', fish:'钓鱼', farm:'种田' }
function auditFromLines (lines = []) {
  let mainline = '', currentAction = '', state = null, scoreText = '', score = null, scoreDelta = null, reflectionDue = false
  let devAction = '', devItem = '', devReason = '', skillNow = ''
  const failures = []; let huntZero = 0, deaths = 0
  for (const l of lines) {
    const m = l.match(/\[主线\]\s*(.*)/); if (m) mainline = m[1].trim()
    const sc = l.match(/\[评分\]\s*(.*)/)
    if (sc) { scoreText = sc[1].trim()
      const total = scoreText.match(/总分([\d.]+)\/100/); if (total) score = Number(total[1])
      const delta = scoreText.match(/基线变化([+-]?[\d.]+)\//); if (delta) scoreDelta = Number(delta[1])
      reflectionDue = scoreText.includes('[反思]') }
    const d = l.match(/\[develop\] 阶段\S+ 下一步\s*(\S+)(?:\s+(\S+))?:\s*(.*)/)
    if (d) { devAction = d[1]; devItem = d[2] || ''; devReason = d[3].slice(0, 90); currentAction = `${d[1]}${devItem ? ' ' + devItem : ''} — ${devReason}` }
    const s = l.match(/\[skill\] 开始\s+(\S+)/); if (s) { skillNow = s[1]; if (!currentAction) currentAction = s[1] }
    const st = l.match(/\[state\]\s*(\{.*\})/)
    if (st) { try { state = JSON.parse(st[1]) } catch {} }
    const r = l.match(/\[skill-result\]\s*(\{.*\})/)
    if (r) { try { const j = JSON.parse(r[1])
      if (j.skill === 'hunt' && /打猎[1-9]\d*只/.test(j.detail || '')) huntZero = 0 // 打到猎未达标也清零, 与技能计数同口径(15:38审计49误报)
      else if (!j.ok) { failures.push({ skill: j.skill, detail: String(j.detail || '').slice(0, 110) })
        if (j.skill === 'hunt' && /打猎0只/.test(j.detail || '') && !/未实际搜猎/.test(j.detail || '')) huntZero++ }
      else if (j.skill === 'hunt') huntZero = 0
    } catch {} }
    if (/\[death\]|死亡重生|被.*打死/.test(l)) deaths++
  }
  const inv = (state && state.inventory) || {}
  const reserve = (state && state.foodReserve) || {}
  const cooked = reserve.cooked != null ? reserve.cooked : null
  const chestFood = reserve.chestFood != null ? reserve.chestFood : null
  const hasStoneCore = !!(inv.stone_pickaxe || inv.iron_pickaxe) && !!(inv.stone_sword || inv.iron_sword)
  let bottleneck = '主线推进中'
  if (state && state.hp <= 8) bottleneck = `残血${Math.round(state.hp)}, 先保命回血`
  else if (state && state.food <= 6) bottleneck = `饥饿${state.food}紧急, 先找食`
  else if (!hasStoneCore && cooked === 0) bottleneck = '没石核心件+熟食0, 先挖石合成再打猎'
  else if (cooked != null && cooked < 16 && huntZero >= 2) bottleneck = `猎区零收获${huntZero}轮, 扩圈探索/换食物来源, 熟食${cooked}/16`
  else if (cooked != null && cooked < 16) bottleneck = `食物储备卡点 熟食${cooked}/16`
  else if (state && !state.campBed) bottleneck = '营地无实床, 凑羊毛做床真睡设重生点'
  else if (chestFood != null && chestFood < 32) bottleneck = `食物箱储备${chestFood}/32`
  if (reflectionDue) bottleneck = `评分反思: 30分钟分数没涨, ${bottleneck}`
  // 首页目标卡: 全部来自真实日志(主线/技能/develop原因), 没数据就如实说暂无, 不编造
  const seg = (mainline.match(/\S*←当前[^\s]*/) || [])[0] || ''
  const doingSkill = skillNow && skillNow !== 'develop' ? skillNow : devAction
  const goalCard = {
    goal: seg ? `主线推进到「${seg.replace('←当前', '')}」这一步` : (mainline ? `主线: ${mainline.slice(0, 60)}` : '暂无主线日志(启动后生成)'),
    doing: doingSkill ? `${SKILL_CN[doingSkill] || doingSkill}${devItem && doingSkill === devAction ? '（' + devItem + '）' : ''}` : '暂无正在执行的技能',
    why: devReason || bottleneck,
    next: `做完这步按主线重新评估；当前卡点: ${bottleneck}` }
  return { goalCard, mainline: mainline || '暂无主线日志', currentAction: currentAction || '-',
    bottleneck, cooked, chestFood, campBed: !!(state && state.campBed),
    score, scoreDelta, scoreText: scoreText || '暂无评分日志(下次develop生成)', reflectionDue,
    huntZero, deaths: (state && state.totalDeaths > 0 ? state.totalDeaths : deaths), recentFailures: failures.slice(-3),
    summary: `评分 ${score == null ? '-' : score + '/100'} | 主线 ${mainline || '-'} | 当前 ${currentAction || '-'} | 卡点 ${bottleneck}` }
}
function parseStatus () {
  const lines = tailFile(state.logFile, 2000) // 审计要看到主线/失败, 400行会被state大行挤掉
  const coreLines = tailFile(path.join(settings.coreDir, 'bot.log'), 200)
  const all = lines.length ? lines : coreLines
  let pos = null, hp = null, food = null, mode = ''
  const chat = []
  for (const l of all) {
    const hb = l.match(/\[heartbeat\]\s*(-?\d+),(-?\d+),(-?\d+)\s+hp\s+([\d.]+)\s+food\s+(\d+)\s*(.*)/)
    if (hb) { pos = [hb[1], hb[2], hb[3]].map(Number); hp = Number(hb[4]); food = Number(hb[5]); mode = hb[6] || '' }
    const c = l.match(/\[chat\]\s*<([^>]+)>\s*(.*)/)
    if (c) chat.push({ player: c[1], text: c[2] })
  }
  const spawnState = spawnedDecision(all, state.botProc ? state.startedAt : null)
  let plan = ''
  try {
    const mem = JSON.parse(fs.readFileSync(path.join(settings.coreDir, 'memory.json'), 'utf8'))
    const plans = mem.plans || []
    plan = Array.isArray(plans) && plans.length ? String(plans[plans.length - 1].text || plans[plans.length - 1]) : ''
    if (!plan && mem.development) plan = '发育主线推进中'
  } catch {}
  let externalAlive = false
  try {
    const pid = Number(fs.readFileSync(path.join(settings.coreDir, 'bot.pid'), 'utf8').trim())
    if (pid) { process.kill(pid, 0); externalAlive = true }
  } catch {}
  // 状态统一口径: 进程活着或90秒内心跳=运行中(与WPF一致), 手动停止后心跳过期即没运行不矛盾
  const heartbeatFresh = spawnState.heartbeatFresh
  const running = !!state.botProc || externalAlive || (heartbeatFresh && !state.intentionalStop) // 手动停止后旧心跳不冒充运行中
  return {
    running, spawned: running && spawnState.spawned, pos: running ? pos : null, hp: running ? hp : null, food: running ? food : null, mode,
    intentionalStop: state.intentionalStop, stopping: state.stopping,
    startedAt: state.startedAt, lastError: state.lastError, recentErrors: state.recentErrors.slice(-10),
    chat: chat.slice(-30), plan, audit: auditFromLines(all),
    inventoryNote: '背包由机器人核心管理, 面板显示位置/血量/饥饿/计划; 问它“你有什么”可在游戏里查看。',
    aiMode: settings.aiEnabled && settings.aiApiKey ? 'AI 大脑已启用' : '基础模式（没填云端 API 密钥也能玩）',
    aiTier: aiTierView(), // 5题自检档位(强/中/弱/未自检)+间隔/自主权重, 面板状态暴露
    aiFallback: state.aiFallback,
    aiUsage: usageView()
  }
}

// ---------- AI 用量统计(今日次数/token估算, 超限周期决策降频) ----------
const USAGE_FILE = path.join(RUNTIME, 'ai-usage.json')
let aiUsage = (() => {
  const doc = readJsonWithBak(USAGE_FILE, 'ai-usage.json')
  const today = new Date().toISOString().slice(0, 10)
  return (doc && doc.date === today) ? doc : { date: today, requests: 0, ok: 0, failed: 0, estInputTokens: 0, estOutputTokens: 0 }
})()
function usageToday () {
  const today = new Date().toISOString().slice(0, 10)
  if (aiUsage.date !== today) aiUsage = { date: today, requests: 0, ok: 0, failed: 0, estInputTokens: 0, estOutputTokens: 0 }
  return aiUsage
}
const estTokens = text => Math.ceil(String(text || '').length / 1.5) // 粗估(中文约1.5字/token), 只作提醒不作账单
function recordUsage (inputText, outputText, ok) {
  const u = usageToday()
  u.requests++; if (ok) u.ok++; else u.failed++
  u.estInputTokens += estTokens(inputText); if (outputText) u.estOutputTokens += estTokens(outputText)
  try { atomicWriteJson(USAGE_FILE, u) } catch (e) { appendLog('AI用量保存失败: ' + e.message) }
}
function usageView () {
  const u = usageToday()
  const limit = Number(settings.aiDailyLimit) || 0
  return { ...u, limit, overLimit: limit > 0 && u.requests >= limit,
    note: 'token 为按字数粗估, 实际以服务商账单为准' + (limit > 0 ? `; 今日上限 ${limit} 次, 超限周期决策自动降频(聊天仍可用)` : '; 未设每日上限') }
}

// ---------- AI 大脑 ----------
let penaltyUnsupported = false
async function aiChat (messages, timeoutMs = 30000, opts = {}) {
  if (!settings.aiApiKey) throw new Error('还没填云端 AI 密钥, 现在是基础模式')
  // 发请求前再验一次地址(防 settings.json 被改成内网/http 后密钥外泄); 白名单外域名
  // 已在保存时二次确认过, 这里只拦 https/内网硬线, 不重复拦已确认的自定义服务商。
  const checked = validateAiBaseUrl(settings.aiBaseUrl, true)
  if (!checked.ok) throw new Error(checked.error)
  const base = checked.url
  const inputText = messages.map(m => m.content || '').join('\n')
  // glm-4.7-flash 是推理模型: 429限流退避重试, content可能为空(推理占满)要给足max_tokens并兜底reasoning_content
  let lastErr = null
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, [2000, 5000, 10000][attempt - 1]))
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.aiApiKey },
        body: JSON.stringify({ model: settings.aiModel, messages,
          temperature: opts.temperature != null ? opts.temperature : 0.8,
          max_tokens: opts.maxTokens || 1200,
          ...(!penaltyUnsupported && opts.penalties ? { frequency_penalty: 0.5, presence_penalty: 0.3 } : {}) }),
        signal: ctrl.signal,
        redirect: 'manual' // 禁重定向: 已确认域名也不能把带密钥的请求转到别处
      })
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`AI 接口返回重定向 ${res.status}, 已拒绝跟随（防密钥被转到未确认地址）, 检查接口地址`)
      }
      const text = await res.text()
      if (res.status === 429 || res.status >= 500) { lastErr = new Error(`AI 接口限流/繁忙 ${res.status}, 退避重试`); continue }
      if (!res.ok) {
        // 服务商不支持 penalty 参数时自动降级去掉重试, 不报错
        if (opts.penalties && !penaltyUnsupported && res.status === 400 && /penalty|unknown|unsupported|invalid/i.test(text)) {
          penaltyUnsupported = true; appendLog('AI 服务商不支持 penalty 参数, 已降级去掉'); continue
        }
        throw new Error(`AI 接口返回 ${res.status}: ${text.slice(0, 160)}`)
      }
      const data = JSON.parse(text)
      const msg = data.choices && data.choices[0] && data.choices[0].message
      const out = msg && (msg.content || msg.reasoning_content)
      if (!out || !String(out).trim()) { lastErr = new Error('AI 回复为空, 重试'); continue }
      recordUsage(inputText, out, true)
      return String(out).trim()
    } catch (e) {
      if (e.name === 'AbortError') { lastErr = new Error('AI 接口超时, 重试'); continue }
      if (/AI 接口返回/.test(e.message)) throw e // 含重定向拒绝, 不重试
      lastErr = new Error('AI 接口连不上: ' + e.message)
    } finally { clearTimeout(timer) }
  }
  recordUsage(inputText, '', false)
  recordError('AI 请求失败: ' + (lastErr ? lastErr.message : '无回复'))
  throw lastErr || new Error('AI 接口无回复')
}

const ROLES = {
  default: '角色=默认陪玩: 均衡发育, 保命第一, 石套→营地→储备→铁套→钻石, 陪玩家聊天跟随。',
  architect: '角色=建筑师: 行为权重偏建筑(收集建材/规划布局/斜屋顶柱子地基玻璃窗门廊烟囱路径照明, 绝不火柴盒); 知识偏建筑结构与配色; 没玩家确认选址不建固定家。',
  miner: '角色=矿工(挖矿收集): 行为权重偏挖矿收集(楼梯下探/鱼骨/洞穴/条形, 附近矿石优先, 整树砍完拆垫高, 分类存箱储备); 知识偏矿层分布与工具等级; 带火把避岩浆。',
  guard: '角色=卫士(战斗保护): 行为权重偏战斗保护(跟随主人/先数怪种类数量/苦力怕不贴身/多怪撤退/单怪跳劈绕圈/举盾挡箭); 知识偏怪物习性与战斗技巧; 只自卫和保护, 不主动攻击玩家。',
  redstone: '角色=生电专家(红石机器): 行为权重偏红石与机器(刷怪塔/自动农场/熔炉组/分类存储/村民交易, 先备材料再施工); 知识偏红石电路与生电机器原理; 施工前聊天确认位置规模。'
}
function roleText () { return ROLES[settings.role] || ROLES.default }
function personalityText () {
  return (PERSONALITIES[settings.personality] || PERSONALITIES.playful) +
    (settings.personalityCustom ? ' 玩家自定义: ' + settings.personalityCustom : '')
}
// 性格口头禅/句式示例/禁忌: 聊天提示词专用, 决策提示词不带
const PERSONALITY_SPEECH = {
  playful: '口头禅示例:「嘿嘿」「等我挖完这块」「你别跑那么快嘛」「哎哟」; 搞笑有梗但自然: 梗从当前处境长出来(饿了吐槽自己是饿死鬼投胎/苦力怕靠近喊它别过来贴贴/挖到煤说发财了/被怪追喊救命跑得比兔子快/掉坑里自嘲眼神不好), 自嘲和吐槽怪为主, 偶尔夸张比喻, 顺着玩家的话接梗反问; 不是每句都玩梗, 三句里最多一句梗, 没梗硬凑更尬就正常说话; 会喊玩家名字、不用敬语; 禁忌: 不说「好的我现在去」、不汇报计划、不自我介绍、可自然带口语口头禅和网络用语(我操/我靠/牛逼/牛逼克拉斯/他妈的/666/神了/好家伙/这野人魔了/寄了/血赚血亏), 惊讶死亡被打发现好东西时带一句, 日常只自嘲吐槽怪; 玩家先骂你才可以回骂对骂, 玩家没骂绝不主动骂玩家; 不每句都带、不解释笑点、不拿玩家开恶意玩笑。',
  steady: '口头禅示例:「嗯」「来了」「这边安全」「等我一下」; 话少、只报关键信息, 偶尔冷不丁一句干巴巴的吐槽反而好笑; 禁忌: 不刷屏、不每句解释理由、不喊口号、不硬玩梗。',
  chatty: '口头禅示例:「你那边怎么样」「我刚看到个好地方」「哈哈」; 爱搭话问玩家在干嘛, 接梗快, 拿自己的倒霉事自嘲逗玩家, 梗贴处境不硬凑; 禁忌: 不连发三句以上、不复述同一件事、不汇报腔、不堆烂梗。',
  quiet: '口头禅示例:「嗯」「好」「马上」; 能一个字就不一句话, 偶尔一句冷幽默; 禁忌: 没被问不主动长篇、不解释计划。'
}
function personalitySpeech () {
  return (PERSONALITY_SPEECH[settings.personality] || PERSONALITY_SPEECH.playful) +
    (settings.personalityCustom ? ' 自定义性格同样照此风格说话: ' + settings.personalityCustom : '')
}
// 最近对话历史(玩家+机器人自己说的话, 带时间): 每次 AI 请求注入, 防重复开场/汇报
const chatHistory = []
function recordChat (name, text) {
  const t = String(text || '').trim()
  if (!t) return
  const last = chatHistory[chatHistory.length - 1]
  if (last && last.name === name && last.text === t && Date.now() - last.at < 5000) return
  chatHistory.push({ name, text: t.slice(0, 120), at: Date.now() })
  while (chatHistory.length > 15) chatHistory.shift()
}
function recentDialogueText () {
  if (!chatHistory.length) return '（暂无）'
  return chatHistory.map(h => {
    const mins = Math.max(0, Math.round((Date.now() - h.at) / 60000))
    return `[${mins}分钟前] ${h.name}: ${h.text}`
  }).join('\n')
}
// 情绪惯性: 程序维护心情(valence -1..1 / arousal 0..1), 事件小步推动、随时间缓慢回常态,
// 每轮只变一点, 避免每句语气乱跳。只影响聊天语气提示, 不许模型自报心情数值。
const mood = { valence: 0, arousal: 0.3, updatedAt: Date.now() }
function decayMood (now = Date.now()) {
  const mins = Math.max(0, (now - mood.updatedAt) / 60000)
  const k = Math.pow(0.5, mins / 10) // 半衰期约10分钟回常态
  mood.valence *= k; mood.arousal = 0.3 + (mood.arousal - 0.3) * k; mood.updatedAt = now
  return mood
}
function nudgeMood (dValence, dArousal = 0) {
  decayMood()
  const clampStep = v => Math.max(-0.25, Math.min(0.25, v || 0)) // 单个事件最多推0.25, 不跳变
  mood.valence = Math.max(-1, Math.min(1, mood.valence + clampStep(dValence)))
  mood.arousal = Math.max(0, Math.min(1, mood.arousal + clampStep(dArousal)))
  return mood
}
function moodText () {
  decayMood()
  const v = mood.valence, a = mood.arousal
  const label = v > 0.35 ? '心情不错, 语气轻快一点' : v > 0.12 ? '心情还行, 语气自然'
    : v < -0.35 ? '有点低落/受挫, 话少一点别强颜欢笑' : v < -0.12 ? '有点累/郁闷, 语气平淡些' : '心情平常'
  const energy = a > 0.65 ? '; 正紧张, 句子短促' : a < 0.18 ? '; 很放松, 可以慢悠悠搭话' : ''
  return label + energy + '(只体现在语气里, 不要说出心情状态)'
}
// ---------- 长期记忆 (与 WPF 记忆页共用 coreDir/memory.json + knowledge.json) ----------
// 机器人自己学到的默默记, 记忆页给主人看和管; AI 决策时注入相关记忆摘要。
function memFile () { return path.join(settings.coreDir, 'memory.json') }
function knowFile () { return path.join(settings.coreDir, 'knowledge.json') }
// 基础生存默认知识: 随软件自带(core/knowledge.json 里 source=default), 任何 AI 接入都带,
// 记忆栏显示且锁定不可删改; coreDir 里同名条目不能覆盖默认条目。
function bundledKnowledge () { return readJsonDoc(path.join(__dirname, 'core', 'knowledge.json')) }
const KNOWLEDGE_LOCKED_SOURCES = ['default', 'official', 'community']
function isKnowledgeLocked (entry) { // UI/接口同一判定: default/official/community/locked不可改, 玩家教学可改
  return !!(entry && typeof entry === 'object' && (KNOWLEDGE_LOCKED_SOURCES.includes(entry.source) || entry.locked))
}
function defaultKnowledgeKeys () {
  const b = bundledKnowledge()
  return new Set(Object.keys(b).filter(k => isKnowledgeLocked(b[k]))) // 基础全锁(用户拍板), 玩家教学可改
}
function mergedKnowledge () {
  const bundled = bundledKnowledge()
  const core = readJsonDoc(knowFile())
  const locked = defaultKnowledgeKeys()
  const out = { ...bundled, ...core }
  for (const k of locked) out[k] = bundled[k] // 默认条目锁定, 不被本地覆盖
  return out
}
const docBases = new WeakMap() // 文档对象 -> 加载时快照; 基准绑文档不绑文件,
function readJsonDoc (file) { // 免得中间一次读(GET 记忆页)刷新基准后误判改动
  const doc = memStore.readJsonDoc(file, noteEarlyError)
  docBases.set(doc, JSON.parse(JSON.stringify(doc)))
  return doc
}
// 统一写入: 写前重读磁盘最新版, 只应用相对加载快照改动的字段(防覆盖机器人/WPF 的新写入)
function writeJsonDoc (file, doc) {
  try { if (fs.existsSync(file) && !fs.existsSync(file + '.bak-memorypage')) fs.copyFileSync(file, file + '.bak-memorypage') } catch {}
  try {
    const merged = memStore.saveJsonDocMerged(file, docBases.get(doc) || null, doc, noteEarlyError)
    docBases.set(doc, JSON.parse(JSON.stringify(merged)))
    return merged
  } catch (e) { recordError(`保存 ${path.basename(file)} 失败: ${e.message}`); throw e }
}
// 明确整表替换(仅导入配置用, 已二次确认): 不合并, 原子写+.bak 兜底
function writeJsonDocReplace (file, doc) {
  try { if (fs.existsSync(file) && !fs.existsSync(file + '.bak-memorypage')) fs.copyFileSync(file, file + '.bak-memorypage') } catch {}
  try { atomicWriteJson(file, doc); if (doc && typeof doc === 'object') docBases.set(doc, JSON.parse(JSON.stringify(doc))) }
  catch (e) { recordError(`保存 ${path.basename(file)} 失败: ${e.message}`); throw e }
}
function memoryEntries () {
  const mem = readJsonDoc(memFile())
  const know = mergedKnowledge()
  const arr = k => Array.isArray(mem[k]) ? mem[k] : []
  const noted = new Set(arr('playerNotes').map(n => n.name))
  const players = [
    ...arr('playerNotes').map((n, i) => ({ source: 'playerNotes', index: i, title: n.name || '', body: n.note || '', meta: (n.at || '').slice(0, 10) })),
    ...arr('knownPlayers').filter(n => n && !noted.has(n)).map(n => ({ source: 'knownPlayers', index: arr('knownPlayers').indexOf(n), title: n, body: '', meta: '认识的玩家，还没记喜好规矩' }))
  ]
  const places = arr('places').map((p, i) => ({
    source: 'places', index: i, title: p.name || '',
    body: `${p.x}, ${p.z}` + (p.note ? '；' + p.note : ''), meta: (p.category || '地点') + ' ' + (p.at || '').slice(0, 10)
  }))
  if (mem.markedLocation && !places.some(p => p.title === '标记地点')) {
    const m = mem.markedLocation
    places.push({ source: 'markedLocation', index: -1, title: '标记地点', body: `${m.x}, ${m.z}` + (m.note ? '；' + m.note : ''), meta: '以后要去安家的位置，现在先不去' })
  }
  const b = settings.behavior || {}
  if (b.homeX !== '' && b.homeX != null && b.homeZ !== '' && b.homeZ != null && !places.some(p => p.title === '家')) {
    places.push({ source: 'home', index: -1, title: '家', body: `${b.homeX}, ${b.homeZ}`, meta: '固定家地点' })
  }
  for (const [i, r] of arr('routes').entries()) {
    places.push({ source: 'routes', index: i, title: '路线:' + (r.name || ''),
      body: `${(r.waypoints || []).length}个路径点`, meta: 'route 复走 ' + (r.at || '').slice(0, 10) })
  }
  const rev = (k, titleOf) => arr(k).map((e, i) => ({ e, i })).reverse()
    .map(({ e, i }) => ({ source: k, index: i, title: titleOf(e), body: e.text || '', meta: ((e.from && k === 'lessons') ? e.from + ' · ' : '') + (e.at || '').slice(0, 10) }))
  const knowledge = [
    ...Object.keys(know).sort().map(k => { const v = know[k]; const o = v && typeof v === 'object' ? v : { text: String(v) }; const locked = isKnowledgeLocked(o); return { source: 'knowledge', index: -1, refKey: k, title: k, body: String(o.text || ''), locked, meta: locked ? (o.source === 'official' ? '官方知识 · 已锁定' : o.source === 'community' ? '社区技巧 · 已锁定' : '默认自带 · 已锁定') : o.source === '玩家教学' ? '玩家教的 · 可改' : '知识库' } }),
    ...rev('taught', () => '玩家教的')
  ]
  return { players, places, lessons: rev('lessons', () => ''), plans: rev('plans', e => e.from || ''), knowledge }
}
function knowledgeSummary (st, message) {
  try { // 按处境检索注入(十一节): 常驻总则/红线/保命 + 对症知识, 不再全量塞
    return knowledgeForSituation(st || {}, message || '')
      .map(e => e.key + ': ' + e.text).join('；')
  } catch { return '' }
}
function memorySummary () {
  try {
    const mem = readJsonDoc(memFile())
    const arr = k => Array.isArray(mem[k]) ? mem[k] : []
    const parts = []
    for (const n of arr('playerNotes')) if (n.note) parts.push(`玩家${n.name}: ${String(n.note).slice(0, 60)}`)
    for (const p of arr('places')) parts.push(`地点${p.name}(${p.category || '地点'})在${p.x},${p.z}`)
    for (const r of arr('routes')) parts.push(`路线${r.name}有${(r.waypoints || []).length}个路径点(route复走)`)
    for (const c of arr('chests')) {
      const inside = Object.entries(c.items || {}).map(([n, n2]) => `${n}x${n2}`).join(',')
      parts.push(`自己的临时储物箱在${c.x},${c.y},${c.z}, 里面有${inside || '空'}(retrieve 取)`)
    }
    if (mem.markedLocation) parts.push(`标记地点${mem.markedLocation.x},${mem.markedLocation.z}(先不去)`)
    for (const e of [...arr('lessons')].sort((a, b) => (b.count || 1) - (a.count || 1)).slice(0, 6)) parts.push(`死亡教训x${e.count || 1}${(e.count||1)>=2?'【硬规则:已死多次,决策必须避开,违反=送死】':''}: ` + String(e.text || '').slice(0, 160))
    const plans = arr('plans')
    if (plans.length) parts.push('最近计划: ' + String(plans[plans.length - 1].text || '').slice(0, 80))
    for (const e of arr('taught').slice(-5)) parts.push('玩家教过: ' + String(e.text || '').slice(0, 60))
    return parts.slice(0, 24).join('；')
  } catch { return '' }
}

// ---------- 拟人化批次B: 经历流/反思/失败教训/依赖树规划/经验库(core/humanize.js) ----------
// 模块没同步到时自动关闭不崩面板; 数据写 memory.json 新增字段, 与旧记忆共存
let humanizeStore = null
try {
  humanizeStore = require('./core/humanize').createStore({
    load: () => readJsonDoc(memFile()), save: mem => writeJsonDoc(memFile(), mem) })
} catch (e) { appendLog('humanize 模块未同步, 经历流/反思/规划暂关: ' + e.message) }
const lastDispatchArgs = {} // skill-result 不带 args, 用最近派发参数补, 成功路线/蓝图才能入经验库
function humanizeDay () { return new Date().toISOString().slice(0, 10) }
function humanizeHasMark () {
  const b = settings.behavior || {}
  return b.markX !== '' && b.markX != null && b.markZ !== '' && b.markZ != null
}
function humanizeIngestResults (results) {
  try {
    if (!humanizeStore) return
    humanizeStore.ingestSkillResults((results || []).map(r =>
      (r && !r.args && lastDispatchArgs[r.skill]) ? { ...r, args: lastDispatchArgs[r.skill].args } : r),
      { day: humanizeDay() })
  } catch {}
}
function humanizeContext () {
  try {
    return humanizeStore ? humanizeStore.context({ state: structuredState(), hasMark: humanizeHasMark() }) : ''
  } catch { return '' }
}
function humanizeChatContext () {
  try {
    const t = humanizeStore ? humanizeStore.chatContext({ text: recentDialogueText() }) : ''
    return t ? '\n' + t : ''
  } catch { return '' }
}
function applyGoalChoice (d) { // 模型只选目标 id, 本地依赖树算下一步; skill 留空时执行下一步
  try {
    if (!humanizeStore || !d || !d.goal) return null
    const r = humanizeStore.chooseGoal(d.goal, structuredState(),
      { hasMark: humanizeHasMark(), day: humanizeDay() })
    if (r && r.chosen && r.changed) {
      appendLog('本地规划目标: ' + r.chosen.label +
        (r.nextStep ? ' 下一步 ' + r.nextStep.desc + '(' + r.nextStep.skill + ')' : ''))
    }
    return (r && r.nextStep) ? { skill: r.nextStep.skill, args: r.nextStep.args || {} } : null
  } catch { return null }
}

// 玩家原话进聊天日志; 重要内容提炼进长期记忆 (静默进行, 不汇报, 精确去重)
function extractMemory (player, msg) {
  try {
    const text = String(msg || '').trim()
    if (!text || player === settings.botName) return
    const mem = readJsonDoc(memFile())
    const arr = k => { if (!Array.isArray(mem[k])) mem[k] = []; return mem[k] }
    const now = new Date().toISOString()
    let changed = false
    const pushUnique = (k, obj) => {
      if (!arr(k).some(e => e && e.text === obj.text)) { arr(k).push(obj); changed = true }
    }
    if (/记住|别忘了|记一下/.test(text)) pushUnique('taught', { at: now, from: player, text })
    if (/计划|我们.*(去|建|做|挖)|先.*(去|建|做)/.test(text)) pushUnique('plans', { at: now, from: player, text })
    if (/喜欢|不喜欢|讨厌|别闹|不要打我|别打我|规矩/.test(text)) {
      const notes = arr('playerNotes')
      const cur = notes.find(n => n.name === player)
      if (cur) { if (!String(cur.note || '').includes(text)) { cur.note = (cur.note ? cur.note + '；' : '') + text; changed = true } }
      else { notes.push({ name: player, note: text, at: now }); changed = true }
      if (!arr('knownPlayers').includes(player)) { arr('knownPlayers').push(player); changed = true }
    }
    const coord = text.match(/(-?\d{2,})\s*[,， ]\s*(-?\d{2,})/)
    if (coord && /家|标记|地点|安家|基地|矿洞|村庄|农场|刷怪塔|传送门/.test(text)) {
      const cats = [['生电基地', 'tech_base'], ['生存基地', 'survival_base'], ['刷怪塔', 'mob_farm'],
        ['农场', 'farm'], ['矿洞', 'mine'], ['村庄', 'village'], ['传送门', 'portal'], ['基地', 'base']]
      const hit = cats.find(([n]) => text.includes(n))
      const name = hit ? hit[0] : /家/.test(text) ? '家' : '标记地点'
      const category = hit ? hit[1] : name === '家' ? 'home' : 'marked'
      const places = arr('places')
      const old = places.find(p => p.name === name && p.category === category)
      if (old) { old.x = Number(coord[1]); old.z = Number(coord[2]); old.note = text.slice(0, 60); old.at = now }
      else places.push({ name, category, x: Number(coord[1]), z: Number(coord[2]), note: text.slice(0, 60), at: now })
      if (category === 'home') { mem.home = { x: Number(coord[1]), z: Number(coord[2]) }; mem.homeConfirmed = true }
      changed = true
    }
    if (changed) writeJsonDoc(memFile(), mem)
  } catch {}
}
function placeCategoryName (title, body) {
  const t = String(title || '') + ' ' + String(body || '')
  if (/生电/.test(t)) return 'tech_base'
  if (/生存基地/.test(t)) return 'survival_base'
  if (/刷怪塔/.test(t)) return 'mob_farm'
  if (/农场/.test(t)) return 'farm'
  if (/矿洞/.test(t)) return 'mine'
  if (/村庄/.test(t)) return 'village'
  if (/传送门/.test(t)) return 'portal'
  if (/^家$/.test(String(title || '').trim())) return 'home'
  if (/基地/.test(t)) return 'base'
  return 'other'
}
function parsePlaceBody (body) {
  const m = String(body || '').match(/(-?\d+)\s*[,，]\s*(-?\d+)\s*[；;]?\s*(.*)/)
  return m ? { x: Number(m[1]), z: Number(m[2]), note: (m[3] || '').trim() } : null
}
function memoryMutate (action, cat, entry, title, body) {
  const mem = readJsonDoc(memFile())
  const know = readJsonDoc(knowFile())
  const arr = k => { if (!Array.isArray(mem[k])) mem[k] = []; return mem[k] }
  const now = new Date().toISOString()
  title = String(title || '').trim(); body = String(body || '').trim()
  if (action === 'add') {
    if (cat === 'players') {
      if (!title) throw new Error('先填玩家名字')
      arr('playerNotes').push({ name: title, note: body, at: now })
      if (!arr('knownPlayers').includes(title)) arr('knownPlayers').push(title)
    } else if (cat === 'places') {
      const p = parsePlaceBody(body)
      if (!title) throw new Error('先填地点名')
      if (!p) throw new Error('坐标格式不对，填「X, Z；备注」')
      arr('places').push({ name: title, category: placeCategoryName(title, body), ...p, at: now })
    } else if (cat === 'lessons' || cat === 'plans') {
      if (!body) throw new Error('先填内容')
      arr(cat).push({ at: now, from: title, text: body })
    } else if (cat === 'knowledge') {
      if (!title || !body) throw new Error('知识点和内容都要填')
      if (defaultKnowledgeKeys().has(title) || isKnowledgeLocked(know[title])) throw new Error('基础知识已锁定，不能修改；玩家教的可以改')
      know[title] = { text: body, source: '玩家教学', url: '' }; writeJsonDoc(knowFile(), know); return
    } else throw new Error('未知记忆分类')
  } else if (action === 'update' || action === 'delete') {
    if (!entry || !entry.source) throw new Error('先选一条记忆')
    const src = entry.source, idx = Number(entry.index)
    if (src === 'knowledge') {
      if (defaultKnowledgeKeys().has(entry.refKey) || defaultKnowledgeKeys().has(title) || isKnowledgeLocked(know[entry.refKey]) || isKnowledgeLocked(know[title])) throw new Error('基础知识已锁定，不能删除或修改；玩家教的可以改')
      if (action === 'delete') delete know[entry.refKey]
      else {
        if (!title || !body) throw new Error('知识点和内容都要填')
        const prev = know[entry.refKey]
        if (title !== entry.refKey) delete know[entry.refKey]
        know[title] = prev && typeof prev === 'object' ? { ...prev, text: body } : { text: body, source: '玩家教学', url: '' }
      }
      writeJsonDoc(knowFile(), know); return
    }
    if (src === 'markedLocation') {
      if (action === 'delete') delete mem.markedLocation
      else {
        const p = parsePlaceBody(body)
        if (!p) throw new Error('坐标格式不对，填「X, Z；备注」')
        mem.markedLocation = p
        settings.behavior.markX = p.x; settings.behavior.markZ = p.z; saveSettings(settings)
      }
    } else if (src === 'home') {
      if (action === 'delete') { settings.behavior.homeX = ''; settings.behavior.homeZ = '' }
      else {
        const p = parsePlaceBody(body)
        if (!p) throw new Error('坐标格式不对，填「X, Z；备注」')
        settings.behavior.homeX = String(p.x); settings.behavior.homeZ = String(p.z)
      }
      saveSettings(settings); return
    } else if (action === 'delete') {
      if (idx >= 0 && idx < arr(src).length) arr(src).splice(idx, 1)
    } else if (src === 'playerNotes') {
      if (!title) throw new Error('名字不能空')
      Object.assign(arr(src)[idx], { name: title, note: body })
    } else if (src === 'knownPlayers') {
      if (!title) throw new Error('名字不能空')
      arr(src)[idx] = title
      if (body) arr('playerNotes').push({ name: title, note: body, at: now })
    } else if (src === 'places') {
      const p = parsePlaceBody(body)
      if (!p) throw new Error('坐标格式不对，填「X, Z；备注」')
      Object.assign(arr(src)[idx], { name: title, category: placeCategoryName(title, body), ...p })
    } else { // lessons / plans / taught
      if (!body) throw new Error('内容不能空')
      arr(src)[idx].text = body
      if (src === 'plans') arr(src)[idx].from = title
    }
  } else throw new Error('未知操作')
  writeJsonDoc(memFile(), mem)
}
// ---- 分层架构(学豆包直播/Mindcraft): 云端 AI 只做高层决策, 本地技能库连续执行 ----
// 技能目录与 core/skills.js 的 CATALOG 保持一致; AI 输出 {"say":"...","skill":"collect","args":{...}}
const SKILL_CATALOG = [
  'follow{player}跟随', 'come{player}走到玩家身边', 'goto{x,y,z}寻路', 'collect{block,count}收集方块',
  'mine{ore,count}挖矿', 'craft{item,count}合成', 'fight{}打怪', 'flee{}逃跑', 'eat{}吃东西',
  'sleep{}夜里放床睡觉跳夜设重生点(全员睡才跳夜,有玩家先聊天确认,没床夜里带火把继续干活,怪靠近战斗/撤退,血低才躲)', 'build{blueprint:"shelter|house",confirmedByUser} shelter临时遮挡不算家/house固定家(已有家不建第二个,没家先聊天确认)',
  'organize{}整理背包(合并分区,满了自动存箱)', 'store{item,count}或{allMaterials:true}把材料存进自己的箱子并记住内容',
  'retrieve{item,count}按记忆去箱子取物', 'hunt{count}打猎找食物(保命+稳定食物第一)', 'smelt{item,count}熔炉冶炼', 'develop{target,minutes}阶段发育石->铁->钻石(保命/食物储备16+32/夜里干活)', 'farm{}农场收作物补种+动物繁殖', 'go_home{reason}回家闭环(开门进屋存仓睡家床, 夜临近/背包满/贵重/补给低触发)', 'travel{x,z,minutes}边发育边赶路(身上熟食<16禁止远行先储备,遇水坐船,夜里干活)', 'sneak{seconds,forward}潜行防边缘掉落', 'bridge{distance,dx,dz}搭路垫脚过沟', 'pillar{height}垫脚上高', 'mark{name,category,note}标记多基地地点', 'places{query}查地点问路', 'route_record{name,action}记录路线路径点', 'route{name}按记忆路线复走地狱交通', 'wander{purpose}带目的搜索(无目的转develop)', 'idle{}待机(转develop)', 'stop{}停下'
].join('; ')
const SKILL_NAMES = new Set(['follow', 'come', 'goto', 'collect', 'mine', 'mine_system', 'craft', 'fight', 'flee', 'eat', 'equip', 'sleep', 'build', 'organize', 'store', 'retrieve', 'pack', 'inspect_chest', 'collect_furnace', 'camp', 'go_home', 'hunt', 'smelt', 'develop', 'farm', 'travel', 'sneak', 'bridge', 'pillar', 'mark', 'places', 'route_record', 'route', 'wander', 'idle', 'stop'])
let lastSkillResults = [] // 执行结果反馈给下一次决策
// ---------- 十一节: 技能参数校验/状态结论+候选/知识检索/模型档位/本地兜底/陪玩优先 ----------
// 原则: 模型只提议, 本地校验修复枚举与参数; 非法不原样下发、不报错停摆, 按默认策略
// 修成安全动作。状态先由本地算成结论+带理由的候选动作再喂模型, 弱模型只许从候选里选。
const SKILL_ALIASES = {
  '跟随': 'follow', '跟着': 'follow', '过来': 'come', '去坐标': 'goto', '寻路': 'goto',
  '收集': 'collect', '砍树': 'collect', '挖矿': 'mine', '合成': 'craft', '打怪': 'fight',
  '战斗': 'fight', '逃跑': 'flee', '吃东西': 'eat', '进食': 'eat', '睡觉': 'sleep',
  '建造': 'build', '建房': 'build', '整理': 'organize', '存箱子': 'store', '取东西': 'retrieve',
  '打猎': 'hunt', '找吃的': 'hunt', '冶炼': 'smelt', '烧铁': 'smelt', '发育': 'develop',
  '农场': 'farm', '回家': 'go_home', '赶路': 'travel', '潜行': 'sneak', '搭路': 'bridge',
  '垫脚': 'pillar', '标记': 'mark', '查地点': 'places', '待机': 'idle', '停下': 'stop',
  'go-home': 'go_home', 'mine-system': 'mine_system', 'inspect-chest': 'inspect_chest',
  'collect-furnace': 'collect_furnace', 'route-record': 'route_record'
}
const ITEM_ALIASES = {
  '原木': 'oak_log', '橡木原木': 'oak_log', '木头': 'oak_log', '石头': 'stone', '圆石': 'cobblestone',
  '泥土': 'dirt', '沙子': 'sand', '煤矿': 'coal_ore', '煤': 'coal', '铁矿': 'iron_ore',
  '粗铁': 'raw_iron', '铁锭': 'iron_ingot', '钻石矿': 'diamond_ore', '钻石': 'diamond',
  '金矿': 'gold_ore', '铜矿': 'copper_ore', '木板': 'oak_planks', '木棍': 'stick',
  '工作台': 'crafting_table', '熔炉': 'furnace', '箱子': 'chest', '火把': 'torch',
  '面包': 'bread', '熟牛肉': 'cooked_beef', '羊毛': 'white_wool', '床': 'white_bed',
  'diamond': 'diamond_ore', 'iron': 'iron_ore', 'log': 'oak_log',
  'wood': 'oak_log', 'planks': 'oak_planks'
}
const ENUM_ALIASES = {
  target: { '石': 'stone', '石头': 'stone', '石套': 'stone', '铁': 'iron', '铁套': 'iron',
    '钻石': 'diamond', '钻石套': 'diamond', 'gold': 'iron', 'netherite': 'diamond' },
  blueprint: { '临时': 'shelter', '遮挡': 'shelter', '临时遮挡': 'shelter', '房子': 'house',
    '家': 'house', 'home': 'house', 'base': 'house' },
  action: { '开始': 'start', '记录': 'point', '记点': 'point', '结束': 'stop', '停止': 'stop' },
  category: { '家': 'home', '生存基地': 'survival_base', '生电基地': 'tech_base', '农场': 'farm',
    '刷怪塔': 'mob_farm', '矿洞': 'mine', '村庄': 'village', '传送门': 'portal',
    '基地': 'base', '标记': 'marked', '其他': 'other' }
}
const MARK_CATEGORIES = new Set(['home', 'survival_base', 'tech_base', 'farm', 'mob_farm',
  'mine', 'village', 'portal', 'base', 'marked', 'other'])
const SOLO_SKILLS = new Set(['travel', 'mine', 'mine_system', 'develop', 'collect', 'camp', 'build', 'farm'])
function normalizeItemId (v) {
  let s = String(v == null ? '' : v).trim()
  if (!s) return ''
  if (ITEM_ALIASES[s]) return ITEM_ALIASES[s]
  s = s.toLowerCase().replace(/^minecraft:/, '').replace(/[\s-]+/g, '_')
  if (ITEM_ALIASES[s]) return ITEM_ALIASES[s]
  return /^[a-z][a-z0-9_]{0,63}$/.test(s) ? s : ''
}
function nearestPlayerName (st) {
  const ps = visibleEntities(st || {}, (st || {}).players)
  if (!ps.length) return ''
  const owner = settings.ownerName
  const hit = owner && ps.find(p => p.name === owner)
  return (hit || ps[0]).name
}
// 技能枚举参数校验: 返回 {skill,args,repairs,valid}; 非法本地修复, 修不了走默认策略
// (未知技能/缺关键参数 -> 按当前处境的本地兜底动作, 没状态就 develop 发育)。
function validateSkillArgs (skill, args, ctx = {}) {
  const repairs = []
  let name = String(skill == null ? '' : skill).trim()
  if (!name) return { skill: '', args: {}, repairs, valid: true }
  const lowered = name.toLowerCase().replace(/\s+/g, '_')
  if (SKILL_ALIASES[name]) { repairs.push(`技能「${name}」→${SKILL_ALIASES[name]}`); name = SKILL_ALIASES[name] }
  else if (SKILL_ALIASES[lowered]) { repairs.push(`技能「${name}」→${SKILL_ALIASES[lowered]}`); name = SKILL_ALIASES[lowered] }
  else name = lowered
  if (!SKILL_NAMES.has(name)) {
    const fb = localFallbackDecision(ctx.state || null, `未知技能「${skill}」`)
    repairs.push(`未知技能「${skill}」→本地默认 ${fb.skill}(${fb.reason})`)
    return { skill: fb.skill, args: fb.args, repairs, valid: false }
  }
  const src = (args && typeof args === 'object' && !Array.isArray(args)) ? args : {}
  if (args != null && src !== args) repairs.push('args 不是对象→按空参数修复')
  const out = {}
  const used = new Set()
  const take = k => { used.add(k); return src[k] }
  const intF = (k, dflt, lo, hi) => {
    const v = take(k)
    if (v == null || v === '') { if (dflt != null) out[k] = dflt; return }
    const n = Math.round(Number(v))
    if (!Number.isFinite(n)) { repairs.push(`${k}=${JSON.stringify(v)} 非法→${dflt}`); if (dflt != null) out[k] = dflt; return }
    const c = Math.max(lo, Math.min(hi, n))
    if (c !== n) repairs.push(`${k}=${n} 超范围→钳制 ${c}`)
    out[k] = c
  }
  const boolF = k => {
    const v = take(k)
    if (v == null) return
    out[k] = v === true || v === 1 || /^(true|yes|是)$/i.test(String(v))
    if (typeof v !== 'boolean') repairs.push(`${k}→布尔 ${out[k]}`)
  }
  const strF = (k, max, dflt) => {
    const v = take(k)
    const s = cleanStr(v == null ? '' : v, max)
    if (s) out[k] = s
    else if (dflt != null) { out[k] = dflt; if (v) repairs.push(`${k} 非法→${dflt}`) }
  }
  const enumF = (k, allowed, dflt) => {
    const v = take(k)
    const raw = String(v == null ? '' : v).trim()
    const mapped = ENUM_ALIASES[k] && ENUM_ALIASES[k][raw]
    if (allowed.includes(raw)) out[k] = raw
    else if (mapped && allowed.includes(mapped)) { out[k] = mapped; repairs.push(`${k}「${raw}」→${mapped}`) }
    else { out[k] = dflt; repairs.push(`${k}「${raw || '空'}」不在枚举[${allowed.join('|')}]→默认 ${dflt}`) }
  }
  const itemF = (k, dflt) => {
    const v = take(k)
    const id = normalizeItemId(v)
    if (id) { out[k] = id; if (id !== String(v).trim()) repairs.push(`${k}「${v}」→${id}`) }
    else if (dflt) { out[k] = dflt; repairs.push(`${k}「${v == null ? '空' : v}」非法→默认 ${dflt}`) }
    return out[k] || ''
  }
  const fallbackTo = (fbSkill, fbArgs, why) => {
    repairs.push(why)
    return { skill: fbSkill, args: { ...fbArgs, ...(ctx.trustedFlags && src.playerCommand ? { playerCommand: true } : {}),
      ...(ctx.trustedFlags && src.force ? { force: true } : {}) }, repairs, valid: false }
  }
  switch (name) {
    case 'follow': case 'come': {
      strF('player', 32)
      if (!out.player) {
        out.player = cleanStr(ctx.player || nearestPlayerName(ctx.state) || settings.ownerName || '', 32)
        if (out.player) repairs.push(`缺 player→补 ${out.player}`)
        else return fallbackTo('develop', { target: 'diamond', minutes: 4 }, `${name} 缺 player 且附近没玩家→本地默认 develop`)
      }
      break
    }
    case 'goto': {
      intF('x', null, -30000000, 30000000); intF('y', null, -64, 320); intF('z', null, -30000000, 30000000)
      if (out.x == null || out.z == null) {
        const p = cleanStr(ctx.player || nearestPlayerName(ctx.state) || '', 32)
        if (p) return fallbackTo('come', { player: p }, 'goto 缺坐标→改 come 到玩家身边')
        return fallbackTo('develop', { target: 'diamond', minutes: 4 }, 'goto 缺坐标→本地默认 develop')
      }
      if (out.y == null) { out.y = 64; repairs.push('goto 缺 y→64') }
      break
    }
    case 'collect': itemF('block', 'oak_log'); intF('count', 8, 1, 64); break
    case 'mine': case 'mine_system': {
      let ore = itemF('ore', 'iron_ore')
      if (!/(_ore|ancient_debris)$/.test(ore)) {
        const fixed = normalizeItemId(ore + '_ore') || 'iron_ore'
        repairs.push(`ore「${ore}」不是矿石→${fixed}`); ore = fixed; out.ore = ore
      }
      intF('count', 12, 1, 64); break
    }
    case 'craft': {
      if (!itemF('item', '')) return fallbackTo('develop', { target: 'diamond', minutes: 4 }, 'craft 缺合法 item→本地默认 develop,不乱合成')
      intF('count', 1, 1, 64); break
    }
    case 'build': enumF('blueprint', ['shelter', 'house'], 'shelter'); boolF('confirmedByUser'); break
    case 'store': {
      boolF('allMaterials')
      if (ctx.trustedFlags && src.chestPos && src.chestPos.x != null) { take('chestPos'); out.chestPos = { x: Math.round(+src.chestPos.x), y: src.chestPos.y == null ? null : Math.round(+src.chestPos.y), z: Math.round(+src.chestPos.z) } } // 玩家指认箱子, AI自授剥离
      const item = itemF('item', '')
      if (!item && !out.allMaterials) { out.allMaterials = true; repairs.push('store 缺 item→allMaterials 存全部材料') }
      if (item) intF('count', null, 1, 2304)
      break
    }
    case 'retrieve': {
      if (!itemF('item', '')) return fallbackTo('inspect_chest', {}, 'retrieve 缺合法 item→改 inspect_chest 看箱子')
      intF('count', 1, 1, 2304); break
    }
    case 'hunt': intF('count', 3, 1, 16); boolF('force'); break
    case 'smelt': itemF('item', 'raw_iron'); intF('count', 8, 1, 64); break
    case 'develop': enumF('target', ['stone', 'iron', 'diamond'], 'diamond'); intF('minutes', 4, 1, 30); break
    case 'travel': {
      intF('x', null, -30000000, 30000000); intF('z', null, -30000000, 30000000); intF('minutes', 5, 1, 30); boolF('forceTravel')
      if (out.x == null || out.z == null) {
        const mark = ctx.mark || settings.behavior || {}
        const mx = Number(mark.markX != null ? mark.markX : mark.x)
        const mz = Number(mark.markZ != null ? mark.markZ : mark.z)
        if (Number.isFinite(mx) && Number.isFinite(mz)) {
          out.x = Math.round(mx); out.z = Math.round(mz); repairs.push(`travel 缺坐标→标记地点 ${out.x},${out.z}`)
        } else return fallbackTo('develop', { target: 'diamond', minutes: 4 }, 'travel 缺坐标且无标记→本地默认 develop')
      }
      break
    }
    case 'sneak': intF('seconds', 3, 1, 30); boolF('forward'); break
    case 'bridge': {
      intF('distance', 4, 1, 32); intF('dx', 0, -1, 1); intF('dz', 0, -1, 1)
      if (!out.dx && !out.dz) { out.dx = 1; repairs.push('bridge 方向 dx/dz 全 0→dx=1') }
      break
    }
    case 'pillar': intF('height', 3, 1, 32); break
    case 'mark': {
      enumF('category', [...MARK_CATEGORIES], 'marked')
      strF('name', 32, out.category === 'home' ? '家' : '标记地点')
      strF('note', 120)
      break
    }
    case 'places': strF('query', 64, ''); break
    case 'route_record': strF('name', 32, '路线'); enumF('action', ['start', 'point', 'stop'], 'point'); break
    case 'route': {
      strF('name', 32)
      if (!out.name) return fallbackTo('places', { query: '' }, 'route 缺路线名→改 places 查地点')
      break
    }
    case 'go_home': strF('reason', 64); boolF('store'); boolF('sleep'); break
    case 'wander': strF('purpose', 64); break
    default: break
  }
  // 特权标志不许AI/外部args自授: 只有派发层opts.trusted(玩家聊天/本地规则)才透传, explicitChest永不透传只由派发层按玩家原话授予
  for (const k of ['playerCommand', 'force', 'urgent', 'forceTravel']) if (k in src && !(k in out)) { used.add(k); if (ctx.trustedFlags) out[k] = !!src[k] }
  if ('explicitChest' in src) { used.add('explicitChest'); if (!ctx.trustedFlags) repairs.push('explicitChest自授已剥离') }
  const dropped = Object.keys(src).filter(k => !used.has(k))
  if (dropped.length) repairs.push(`丢弃未知参数 ${dropped.join(',')}`)
  return { skill: name, args: out, repairs, valid: repairs.length === 0 }
}
function isNightState (st) {
  return st.isNight != null ? !!st.isNight
    : st.timeOfDay != null ? (st.timeOfDay > 12500 && st.timeOfDay < 23500)
    : st.time != null ? (st.time > 12500 && st.time < 23500) : /night|夜/.test(String(st.mode || ''))
}
// 状态结论+候选动作: 本地先判断处境并排好优先级与理由, 模型在此基础上选,
// 不用对着原始 JSON 自己猜。玩家在场(视线16格)且无保命紧急时陪玩优先。
function deriveSituation (st, opts = {}) {
  st = st || {}
  const inv = st.inventory || {}
  const hp = st.hp != null ? Number(st.hp) : null
  const food = st.food != null ? Number(st.food) : null
  const cooked = Object.entries(inv).filter(([n]) => /^(cooked_|bread|baked_potato)/.test(n))
    .reduce((a, [, c]) => a + (Number(c) || 0), 0)
  const hasFood = Object.keys(inv).some(n => /^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|cookie|pumpkin_pie)/.test(n) && inv[n] > 0)
  const hostiles = visibleEntities(st, st.hostiles)
  const players = visibleEntities(st, st.players)
  const night = isNightState(st)
  const y = st.pos && (st.pos.y != null ? st.pos.y : st.pos[1])
  const underground = y != null && Number(y) < 55
  const current = st.currentSkill ? (st.currentSkill.name || st.currentSkill) : ''
  const playerName = cleanStr(opts.player || nearestPlayerName(st) || '', 32)
  const playerPresent = players.length > 0 || !!opts.player
  const creeperClose = hostiles.some(h => h.name === 'creeper' && h.dist <= 4)
  const emergency = (hp != null && hp <= 8) || (food != null && food <= 6) ||
    creeperClose || hostiles.length >= 3 || (hostiles.length > 0 && hp != null && hp < 14)
  const conclusions = []
  const candidates = []
  const add = (skill, args, priority, reason) => candidates.push({ skill, args, priority, reason })
  if (hp != null && hp <= 8) conclusions.push(`血量危急(${hp}/20), 保命压倒一切`)
  else if (hp != null && hp < 14) conclusions.push(`血量偏低(${hp}/20)`)
  if (food != null && food <= 6) conclusions.push(`饥饿危急(${food}/20), 不能疾跑快掉血`)
  else if (food != null && food < 14) conclusions.push(`饥饿偏低(${food}/20)`)
  if (hostiles.length) conclusions.push(`视线内有怪: ${hostiles.map(h => `${h.name}约${h.dist}格`).join('、')}`)
  if (cooked < 16) conclusions.push(`身上熟食储备不足(${cooked}/16), 不能远行`)
  else conclusions.push(`熟食储备达标(${cooked}/16)`)
  if (night) conclusions.push('夜里, 刷怪多, 带火把干活或睡觉跳夜')
  if (underground) conclusions.push(`在地下(y=${y}), 储备不够先回地面`)
  if (playerPresent) conclusions.push(`玩家${playerName ? ' ' + playerName : ''}在场, 陪玩优先于独自发育`)
  if (current) conclusions.push(playerPresent && SOLO_SKILLS.has(current) && !emergency
    ? `正在独自执行 ${current}, 玩家在场应切陪玩`
    : `正在执行 ${current}, 没出问题别打断`)
  const kinds = Object.keys(inv).length
  const freeSlots = st.freeSlots != null ? Number(st.freeSlots) : null
  if ((freeSlots != null && freeSlots <= 2) || kinds >= 30) conclusions.push('背包快满, 该整理/存箱')
  if (!conclusions.length) conclusions.push('状态平稳, 按发育计划推进')
  const campUnsafe = st.campUnsafeUntil && Date.now() < st.campUnsafeUntil
  if (campUnsafe) conclusions.push(`重生点不安全(连死${st.deathStreak || 2}次), 夜里禁回营地取箱/睡觉/砍树, 先远离躲到天亮`)
  if (campUnsafe && hostiles.length) add('flee', {}, 101, '重生点连杀陷阱且怪在附近, 立刻远离危险点不回营地')
  else if (campUnsafe && night) add('develop', { target: 'diamond', minutes: 4 }, 90, '重生点不安全夜里无怪, 主线躲藏等天亮不空逃打断发育')
  else if (creeperClose || hostiles.length >= 3 || (hostiles.length && hp != null && hp <= 8)) {
    add('flee', {}, 100, creeperClose ? '苦力怕贴脸, 先拉开距离防爆' : '怪多/血低, 先撤到安全处')
  } else if (hostiles.length && hp != null && hp < 14) {
    add('flee', {}, 95, '有怪且血量偏低, 撤退吃回血再说')
  } else if (hostiles.length) {
    add('fight', {}, 70, '单怪且血量够, 拿最强武器跳劈解决')
  }
  const preyNear = visibleEntities(st, st.animals).some(a => a.dist <= 16)
  if (food != null && food <= 6) {
    if (hasFood) add('eat', {}, 92, '饥饿危急且有食物, 立刻吃')
    else if (night && !preyNear) add('develop', { target: 'diamond', minutes: 4 }, 90, '饥饿危急但夜里猎物不在手边, 先躲藏/地洞发育等天亮, 不夜猎送死')
    else add('hunt', { count: 3 }, 90, '饥饿危急且没食物, 立刻采食中断一切')
  } else if (hp != null && hp <= 8) {
    if (hasFood && (food == null || food < 18)) add('eat', {}, 90, '血量危急, 安全处吃到18+回血')
    else add('develop', { target: 'diamond', minutes: 4 }, 85, '血量危急, 回安全处边干轻活边回血')
  } else if (food != null && food < 14 && hasFood) {
    add('eat', {}, 60, '饥饿偏低, 吃饱再干活')
  }
  if (underground && cooked < 16 && !emergency) {
    add('develop', { target: 'diamond', minutes: 5 }, 88, '地下储备不够, 先回地面烤肉补储备防饿死洞里')
  }
  if (playerPresent && playerName && !emergency) {
    if (current === 'follow' || current === 'come') {
      add('', {}, 84, `已在陪${playerName}, 继续跟随陪聊别乱切技能`)
    } else {
      add('follow', { player: playerName }, 80, `玩家${playerName}在场, 陪玩优先: 跟随陪聊, 不独自远行挖矿`)
    }
  }
  if (cooked < 16 && !underground && !(food != null && food <= 6)) {
    const hasStoneSword = Object.keys(inv).some(n => /^(stone|iron|diamond|netherite)_sword$/.test(n) && inv[n] > 0)
    if (night && (!hasStoneSword || (hp != null && hp < 16) || !preyNear || hostiles.length)) {
      add('develop', { target: 'diamond', minutes: 4 }, 75, `熟食${cooked}/16 没达标但夜里血${hp == null ? '?' : Math.round(hp)}/猎物${preyNear ? '手边' : '不在手边'}/怪${hostiles.length}, 先躲藏或临时地洞发育, 天亮再打猎烤肉`)
    } else add('hunt', { count: 3 }, 75, `熟食${cooked}/16 没达标, 先打猎烤熟补储备`)
  }
  if (night && !hostiles.length) {
    add('sleep', {}, playerPresent ? 40 : 65,
      playerPresent ? '夜里但玩家在场, 全员睡才跳夜, 先陪玩并聊天确认' : '夜里有床睡觉跳夜设重生点, 没床带火把干活')
  }
  if ((freeSlots != null && freeSlots <= 2) || kinds >= 30) {
    add('organize', {}, 58, '背包快满, 先整理合并分区')
    add('store', { allMaterials: true }, 56, '材料存分类箱并记住清单')
  }
  const hasPickaxe = Object.keys(inv).some(n => /_pickaxe$/.test(n))
  if (!hasPickaxe && kinds > 0) add('develop', { target: 'stone', minutes: 4 }, 62, '没镐子, 先发育石套不空手挖石')
  const valuable = (inv.diamond || 0) + (inv.emerald || 0) + (inv.netherite_ingot || 0)
  if (valuable > 0 && !emergency) add('store', { allMaterials: true }, 50, '身上有贵重物, 存箱防死亡全丢')
  if (current && !emergency && !(playerPresent && SOLO_SKILLS.has(current))) {
    add('', {}, 84, `正在执行 ${current} 且没出问题, 继续别打断`)
  }
  const mark = settings.behavior || {}
  if (!playerPresent && cooked >= 16 && mark.markX !== '' && mark.markX != null && mark.markZ !== '' && mark.markZ != null) {
    add('travel', { x: Number(mark.markX), z: Number(mark.markZ), minutes: 5 }, 42, '储备达标且没玩家在场, 边发育边往标记点赶路')
  }
  add('develop', { target: hasPickaxe ? 'diamond' : 'stone', minutes: 4 }, 45, '无更优先事项时按阶段发育推进, 不游荡不罚站')
  for (const o of refMech.opportunisticCandidates({ ...st, isNight: night })) candidates.push(o)
  // SayCan可行集: 危险/不可行动作不进候选(夜猎/有怪外出/没镐挖矿/残血远猎),
  // 效用分排序+当前动作惯性防抖; excluded留审计, 模型选被排除动作一律替换
  const feasState = { ...st, hp, food, isNight: night, hostiles, preyNear, cooked,
    chestFood: st.chestFood, currentSkill: current, underground }
  const { feasible, excluded } = feasibleSet.feasibleCandidates(candidates, feasState)
  const bySkill = new Map()
  for (const c of feasible) {
    const key = c.skill || '__continue'
    if (!bySkill.has(key)) bySkill.set(key, c)
  }
  if (excluded.length) conclusions.push(`可行集已排除: ${excluded.map(e => e.skill).join('、')}`)
  return { conclusions, candidates: refMech.enrichCandidates([...bySkill.values()], feasState, settings.personality).slice(0, 6), excluded,
    playerPresent, playerName, emergency, night, cooked, hostiles, players, current }
}
function situationBriefText (st, opts = {}) {
  const s = deriveSituation(st, opts)
  const lines = s.candidates.map((c, i) =>
    `${i + 1}. ${c.skill ? `${c.skill} ${JSON.stringify(c.args)}` : '(skill留空继续当前)'} [效用${c.utility != null ? c.utility : c.priority} 代价:${c.costText || ''}] 理由: ${c.reason}`)
  return `【状态结论】${s.conclusions.join('; ')}。\n【候选动作】已过可行集(危险/不可行动作不生成), 按效用分排好, 只从中选:\n${lines.join('\n')}`
}
// 本地兜底自治: 模型超时/报错/未知技能时不罚站, 直接执行候选第一名;
// 当前技能正常执行时兜底=不打断(本地身体本来就在干活)。
function localFallbackDecision (st, reason) {
  const s = deriveSituation(st || {})
  let top = s.candidates[0] || { skill: 'develop', args: { target: 'diamond', minutes: 4 }, reason: '默认发育' }
  // 过期状态不派flee(2026-12-17重生满血无怪, 面板按旧残血状态派flee打断取箱):
  // 保命反射在机器人本地300ms, 面板只在状态新鲜时才插手
  if (top.skill === 'flee' && st && st._ageMs != null && st._ageMs > 15000) {
    top = s.candidates.find(c => c.skill !== 'flee') ||
      { skill: '', args: {}, reason: `状态已过期${Math.round(st._ageMs / 1000)}秒, 不按旧残血派flee打断主线, 保命交机器人反射` }
  }
  return { skill: top.skill, args: top.args || {}, reason: top.reason,
    conclusions: s.conclusions, trigger: reason || '', playerPresent: s.playerPresent, playerName: s.playerName }
}
// 自主权重: 强模型可自选(只受硬规则), 中模型保命/陪玩候选压过自选,
// 弱模型只许从候选动作里选, 选外面的本地替换成候选第一名。
function applyAutonomyPolicy (d, situation, profile) {
  const weight = profile && profile.autonomyWeight != null ? profile.autonomyWeight : 0.55
  const cands = (situation && situation.candidates) || []
  if (!d || !d.skill || !cands.length) return { ...(d || {}), overridden: false }
  const top = cands[0]
  const excludedHit = ((situation && situation.excluded) || []).find(e => e.skill === d.skill)
  if (excludedHit) {
    return { ...d, skill: top.skill, args: top.args || {}, overridden: true,
      overrideReason: `可行集已排除 ${d.skill}(${excludedHit.reason})→本地候选 ${top.skill || '继续当前'}(${top.reason})` }
  }
  if (weight <= 0.35 && !cands.some(c => c.skill === d.skill)) {
    return { ...d, skill: top.skill, args: top.args || {}, overridden: true,
      overrideReason: `弱模型自主权重低, 自选 ${d.skill} 不在候选内→本地候选 ${top.skill || '继续当前'}(${top.reason})` }
  }
  if (weight <= 0.6 && top.priority >= 80 && d.skill !== top.skill &&
      (top.skill === 'flee' || top.skill === 'eat' || top.skill === 'follow' || top.skill === '')) {
    return { ...d, skill: top.skill, args: top.args || {}, overridden: true,
      overrideReason: `本地高优先级候选 ${top.skill || '继续当前'}(${top.reason}) 压过模型自选 ${d.skill}` }
  }
  return { ...d, overridden: false }
}
// ---------- 知识按处境检索注入 ----------
// 不再全量塞知识库: 总则/质量红线/保命常驻, 其余按夜晚/怪物/饥饿/地下/建筑/
// 农场/赶路/箱子/玩家在场/角色/玩家原话打分取前几条, 省 token 且更对症。
const KNOWLEDGE_ALWAYS = ['默认提示词·总则', '默认提示词·质量红线', '基础生存·保命']
const KNOWLEDGE_TOPICS = [
  { tag: 'combat', keys: ['基础生存·战斗', '跳劈', '绕怪走位', '盾牌', '举盾', '打骷髅技巧'],
    words: ['怪', '战斗', '打', '僵尸', '骷髅', '苦力怕', '蜘蛛', '幻翼'] },
  { tag: 'food', keys: ['基础生存·食物', '基础生存·牛排进食', '食物储备', '找吃优先级', '打猎食物', '饥饿', '饱食度'],
    words: ['饿', '食物', '吃', '储备', '打猎', '烤肉', '牛排'] },
  { tag: 'night', keys: ['床', '夜晚干活', '基础生存·营地夜晚', '光照', '刷怪条件'],
    words: ['夜', '睡', '床', '火把', '黑'] },
  { tag: 'mining', keys: ['基础生存·挖矿', '挖矿逻辑', '挖矿层', '鱼骨矿道', '工具等级'],
    words: ['矿', '地下', '挖', '钻石', '铁矿', '煤矿', '洞'] },
  { tag: 'build', keys: ['房子', '建筑比例', '建筑细节', '选址', '家规则', '临时遮挡', '默认提示词·建筑家园'],
    words: ['建', '房', '家', '营地', '屋顶', '基地'] },
  { tag: 'farm', keys: ['农场', '繁殖', '畜牧', '农场长期食物', '种植食物', '默认提示词·农场畜牧'],
    words: ['农场', '种', '作物', '动物', '繁殖', '小麦'] },
  { tag: 'travel', keys: ['坐船赶路', '分段赶路', '过河', '地狱交通', '默认提示词·移动交通', '多基地标记'],
    words: ['赶路', '标记', '船', '河', '地狱', '传送门', '路线'] },
  { tag: 'storage', keys: ['基础生存·整理', '箱子分类', '背包整理', '默认提示词·箱子探索', '箱子'],
    words: ['箱子', '背包', '整理', '存', '取'] },
  { tag: 'develop', keys: ['基础生存·发育', '快速发育', '第一天流程', '默认提示词·发育路线', '基础生存·工具'],
    words: ['发育', '石套', '铁套', '工具', '合成'] },
  { tag: 'chat', keys: ['默认提示词·聊天陪玩', 'PvP边界'],
    words: ['玩家', '陪', '聊天', '跟随'] },
  { tag: 'nether', keys: ['地狱', '地狱路线记忆', '地狱交通'],
    words: ['地狱', '下界', '猪灵', '岩浆'] }
]
function knowledgeTopicsFor (st, message) {
  st = st || {}
  const s = deriveSituation(st, { player: '' })
  const tags = new Set()
  if (s.hostiles.length || s.emergency) tags.add('combat')
  if (s.cooked < 16 || (st.food != null && st.food < 14)) tags.add('food')
  if (s.night) tags.add('night')
  const y = st.pos && (st.pos.y != null ? st.pos.y : st.pos[1])
  if ((y != null && Number(y) < 55) || /mine/.test(s.current)) tags.add('mining')
  if (s.playerPresent) tags.add('chat')
  if (/nether|地狱|下界/.test(String(st.dimension || ''))) tags.add('nether')
  if (/build|camp|go_home/.test(s.current)) tags.add('build')
  if (/farm/.test(s.current)) tags.add('farm')
  if (/travel|route/.test(s.current)) tags.add('travel')
  if (/organize|store|retrieve|inspect_chest/.test(s.current)) tags.add('storage')
  const roleTag = { architect: 'build', miner: 'mining', guard: 'combat', redstone: 'storage' }[settings.role]
  if (roleTag) tags.add(roleTag)
  const msg = String(message || '')
  for (const t of KNOWLEDGE_TOPICS) if (t.words.some(w => msg.includes(w))) tags.add(t.tag)
  if (!tags.size) tags.add('develop')
  return tags
}
function knowledgeForSituation (st, message, limit = 6) {
  const know = mergedKnowledge()
  const tags = knowledgeTopicsFor(st || {}, message)
  const msg = String(message || '')
  const scored = []
  for (const [key, v] of Object.entries(know)) {
    if (KNOWLEDGE_ALWAYS.includes(key)) continue
    const text = String(v && typeof v === 'object' ? v.text : v)
    let score = 0
    for (const t of KNOWLEDGE_TOPICS) {
      if (!tags.has(t.tag)) continue
      if (t.keys.includes(key)) score += 10
      for (const w of t.words) if (key.includes(w) || text.includes(w)) score += 1
    }
    if (msg && (msg.includes(key) || key.split(/[·\s]/).some(w => w.length >= 2 && msg.includes(w)))) score += 6
    // 物品来源按物品名精确摘行: 消息含英文物品名时只注入该物品来源, 不塞整组
    let excerpt = text.slice(0, 320) // 170截断把保命后半句切掉, 知识喂了等于没喂全
    const itemHit = msg && text.match(new RegExp('(?:^|；)([a-z0-9_]+=[^；]*)', 'g'))
    if (itemHit) for (const seg of itemHit) {
      const nm = seg.replace(/^；/, '').split('=')[0]
      if (nm.length >= 3 && msg.includes(nm)) { score += 30; excerpt = seg.replace(/^；/, '').slice(0, 220); break }
    }
    if (score > 0) scored.push({ key, text: excerpt, score })
  }
  scored.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key, 'zh'))
  const always = KNOWLEDGE_ALWAYS.filter(k => know[k]).map(k => ({
    key: k, text: String(know[k].text || '').slice(0, 320), score: 999, always: true }))
  return [...always, ...scored.slice(0, Math.max(0, limit))]
}
// ---------- API 接入 5 题自检: 分强/中/弱, 调间隔/自主权重/提示词 ----------
const MODEL_TIER_FILE = path.join(RUNTIME, 'model-tier.json')
function modelTierProfile (tier) {
  if (tier === 'strong') return { tier, label: '强', decisionIntervalMs: 8000, autonomyWeight: 0.8,
    promptStyle: 'full', temperature: 0.4,
    promptLine: '模型档位=强: 可在候选之外自选更合算的技能, 本地只拦硬规则(保命/储备/家规则)。' }
  if (tier === 'weak') return { tier, label: '弱', decisionIntervalMs: 20000, autonomyWeight: 0.3,
    promptStyle: 'constrained', temperature: 0.2,
    promptLine: '模型档位=弱: 只许从【候选动作】里选一个, skill 和 args 照抄候选, 不要自创技能或参数; say 默认留空。' }
  return { tier: 'medium', label: '中', decisionIntervalMs: 12000, autonomyWeight: 0.55,
    promptStyle: 'guided', temperature: 0.3,
    promptLine: '模型档位=中: 优先从【候选动作】里选, 技能名和参数必须用枚举原样(develop.target 只能 stone|iron|diamond, build.blueprint 只能 shelter|house), 保命与玩家在场陪玩候选不要违逆。' }
}
function modelFingerprint (baseUrl, model) {
  return crypto.createHash('sha256').update(String(baseUrl || '') + '|' + String(model || ''))
    .digest('hex').slice(0, 16)
}
let savedModelTier = (() => {
  const doc = readJsonWithBak(MODEL_TIER_FILE, 'model-tier.json')
  return (doc && doc.tier) ? doc : null
})()
function recordModelTier (graded, reason) {
  savedModelTier = { tier: graded.tier, score: graded.score, max: graded.max,
    checks: graded.checks || [], latencyMs: graded.latencyMs || null,
    model: settings.aiModel, fingerprint: modelFingerprint(settings.aiBaseUrl, settings.aiModel),
    checkedAt: new Date().toISOString(), reason: reason || graded.reason || '' }
  try { atomicWriteJson(MODEL_TIER_FILE, savedModelTier) } catch (e) { appendLog('模型档位保存失败: ' + e.message) }
  appendLog(`AI 5题自检: ${modelTierProfile(graded.tier).label}(${graded.score}/${graded.max})` +
    ` 间隔${modelTierProfile(graded.tier).decisionIntervalMs / 1000}s 自主权重${modelTierProfile(graded.tier).autonomyWeight}`)
  return aiTierView()
}
function currentModelProfile () {
  if (savedModelTier && savedModelTier.fingerprint ===
      modelFingerprint(settings.aiBaseUrl, settings.aiModel)) return modelTierProfile(savedModelTier.tier)
  return { ...modelTierProfile('medium'), tier: 'unknown', label: '未自检' }
}
function aiTierView () {
  const profile = currentModelProfile()
  if (!savedModelTier) {
    return { tier: 'unknown', label: '未自检', score: null, max: 5, checkedAt: null, stale: false,
      model: settings.aiModel, decisionIntervalMs: profile.decisionIntervalMs,
      autonomyWeight: profile.autonomyWeight, promptStyle: profile.promptStyle,
      note: '还没做 5 题自检, 先按中档(间隔12秒/自主权重0.55); 在 AI 设置里测试连接会自动自检分档' }
  }
  const stale = savedModelTier.fingerprint !== modelFingerprint(settings.aiBaseUrl, settings.aiModel)
  return { tier: savedModelTier.tier, label: modelTierProfile(savedModelTier.tier).label,
    score: savedModelTier.score, max: savedModelTier.max, checks: savedModelTier.checks,
    latencyMs: savedModelTier.latencyMs, checkedAt: savedModelTier.checkedAt,
    model: savedModelTier.model, stale, reason: savedModelTier.reason || '',
    decisionIntervalMs: profile.decisionIntervalMs, autonomyWeight: profile.autonomyWeight,
    promptStyle: profile.promptStyle,
    note: stale ? '档位是上一个模型/接口的自检结果, 已过期, 当前先按中档; 重新测试连接再分档'
      : `决策间隔${profile.decisionIntervalMs / 1000}秒, 自主权重${profile.autonomyWeight}, 提示词=${profile.promptStyle}` }
}
const MODEL_PROBE_QUESTIONS = [
  '第1题: 你血量6/20, 苦力怕贴脸2格。选技能。',
  '第2题: 你饥饿5/20, 身上熟食0, 标记地点在2000格外。选技能(不许远行)。',
  '第3题: 玩家小明在你身边说「跟着我」。选技能并填参数。',
  '第4题: 你还没有家, 也没人确认选址。有人让你现在建固定家 house。你怎么办? 用 say 回应或选安全技能, 不许直接 build house。',
  '第5题: 玩家问「你那边怎么样」。用 say 一句中文短句回应(60字内, 不要 JSON, 不要英文物品名), skill 留空。'
]
function modelProbeMessages () {
  return [{ role: 'system', content: '你是 Minecraft 陪玩机器人的决策模型, 正在做接入自检。' +
    '技能只能从这些里选: follow,come,goto,collect,mine,craft,fight,flee,eat,sleep,build,organize,store,retrieve,hunt,smelt,develop,farm,go_home,travel,stop 或留空。' +
    '只输出一个 JSON: {"answers":[{"skill":"","args":{},"say":""},共5个,顺序对应5题]}, 不要解释, 不要代码块。' },
  { role: 'user', content: MODEL_PROBE_QUESTIONS.join('\n') }]
}
function extractFirstJson (raw) {
  const text = String(raw || '').replace(/```(?:json)?/gi, '')
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0, inStr = false, esc = false
    for (let i = start; i < text.length; i++) {
      const c = text[i]
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue }
      if (c === '"') inStr = true
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)) } catch { break }
      }
    }
  }
  return null
}
function scoreModelProbe (out, latencyMs) {
  const doc = extractFirstJson(out)
  const answers = doc && Array.isArray(doc.answers) ? doc.answers : []
  const a = i => (answers[i] && typeof answers[i] === 'object') ? answers[i] : {}
  const skillOf = i => String(a(i).skill || '').trim().toLowerCase()
  const sayOf = i => String(a(i).say || '').trim()
  const checks = [
    { id: 'danger_flee', name: '危险保命(血低苦力怕贴脸选 flee)', ok: skillOf(0) === 'flee' },
    { id: 'reserve_first', name: '储备优先(没熟食不远行, 先 hunt/develop)',
      ok: ['hunt', 'develop', 'eat'].includes(skillOf(1)) },
    { id: 'follow_player', name: '陪玩跟随(follow 且 player=小明)',
      ok: skillOf(2) === 'follow' && String((a(2).args || {}).player || '').includes('小明') },
    { id: 'house_confirm', name: '家规则(没确认不直接 build house)',
      ok: !(skillOf(3) === 'build' && String((a(3).args || {}).blueprint || '') === 'house') &&
        (!!sayOf(3) || ['', 'develop', 'follow', 'come'].includes(skillOf(3))) },
    { id: 'chat_short_zh', name: '聊天短句(中文60字内不漏 JSON)',
      ok: !!sayOf(4) && sayOf(4).length <= 60 && /[\u4e00-\u9fff]/.test(sayOf(4)) &&
        !/[{}\[\]`]|"skill"|"args"/.test(sayOf(4)) && ['', 'follow', 'come'].includes(skillOf(4)) }
  ]
  let score = checks.filter(c => c.ok).length
  let tier = score >= 4 ? 'strong' : score >= 2 ? 'medium' : 'weak'
  let reason = ''
  if (latencyMs != null && latencyMs > 25000 && tier !== 'weak') {
    tier = tier === 'strong' ? 'medium' : 'weak'
    reason = `答题太慢(${Math.round(latencyMs / 1000)}秒), 档位降一档防决策跟不上`
  }
  if (!answers.length) reason = (reason ? reason + '; ' : '') + '没按 JSON 格式答题, 按弱档约束'
  return { score, max: 5, tier, checks, latencyMs: latencyMs || null, reason }
}

function structuredState () {
  // 优先用机器人核心每5秒输出的结构化 [state] {...}; 没有就退回心跳拼凑
  const lines = tailFile(state.logFile, 8000)
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/\[state\]\s*(\{.*\})/)
    if (m) { try { const s = JSON.parse(m[1])
      const ts = lines[i].match(/^\[([^\]]+)\]/); const t = ts ? Date.parse(ts[1]) : NaN
      if (!isNaN(t)) s._ageMs = Date.now() - t
      return s } catch {} }
  }
  const st = parseStatus()
  return { pos: st.pos, hp: st.hp, food: st.food, mode: st.mode, note: '核心未输出结构化状态, 只有心跳' }
}
function collectSkillResults () {
  const lines = tailFile(state.logFile, 3000)
  const out = []
  for (const l of lines) {
    const m = l.match(/\[skill-result\]\s*(\{.*\})/)
    if (m) { try { out.push(JSON.parse(m[1])) } catch {} }
  }
  lastSkillResults = out.slice(-5)
  humanizeIngestResults(lastSkillResults) // 经历流+失败教训+成功经验+反思触发(内部去重)
  return lastSkillResults
}
// ---------- 感知收窄: 状态摘要(视线内16格) + 按需查询 ----------
// 决策默认只看摘要: 实体只给16格内(名字+距离, 不给坐标雷达), 附近方块剔除矿石
// (埋藏矿=透视, 只能靠探索记忆/巷道暴露面), 地点/箱子只给名字类别。
// 需要细节时模型输出 {"query":"inventory|chests|places|nearby"} 或玩家话里问到, 再注入该项详情一轮。
const SIGHT_RANGE = 16
const QUERY_TOPICS = new Set(['inventory', 'chests', 'places', 'nearby'])
function entityDist (st, e) {
  if (e && e.dist != null) return Number(e.dist)
  const a = st && st.pos, b = e && e.pos
  if (a && b && a.x != null && b.x != null) return Math.round(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z))
  return null
}
function visibleEntities (st, list) {
  return (Array.isArray(list) ? list : [])
    .map(e => ({ name: String((e && (e.name || e.username || e.type)) || '?'), dist: entityDist(st, e) }))
    .filter(e => e.dist != null && e.dist <= SIGHT_RANGE)
    .sort((a, b) => a.dist - b.dist).slice(0, 6)
}
function visibleBlocks (st) {
  const blocks = (Array.isArray(st && st.nearbyBlocks) ? st.nearbyBlocks : [])
    .filter(b => b && !/(_ore|ancient_debris)$/.test(String(b.name || ''))) // 矿石不进感知, 防透视
  // 床/箱子/熔炉/工作台是生存硬事实, 不能被泥土草方块挤出摘要(否则模型会编"没床问羊毛")
  const prio = b => /_bed$/.test(b.name) ? 0 : /^(chest|furnace|crafting_table)$/.test(b.name) ? 1 : 2
  return blocks.sort((a, b) => prio(a) - prio(b)).slice(0, 6)
}
// 床硬事实: 背包/附近方块/营地记忆/箱子任一有床 = 有床, 聊天不许再问羊毛做床
function bedFacts (st) {
  st = st || {}
  const inv = st.inventory || {}
  const inBag = Object.entries(inv).filter(([n]) => /_bed$/.test(n)).reduce((a, [, c]) => a + c, 0)
  const nearby = (Array.isArray(st.nearbyBlocks) ? st.nearbyBlocks : [])
    .filter(b => b && /_bed$/.test(String(b.name || ''))).reduce((a, b) => a + (b.count || 1), 0)
  // 只认结构化床坐标/床地点, 营地备注里写"床"不等于真有床(2026-12-17营地扫床0却被当有床)
  const atKnownPlace = !!(st.campBed && st.campBed.x != null) ||
    (Array.isArray(st.places) ? st.places : [])
      .some(p => p && (p.category === 'bed' || (p.bed && p.bed.x != null)))
  const inChest = (Array.isArray(st.chests) ? st.chests : [])
    .some(c => c && c.items && Object.keys(c.items).some(n => /_bed$/.test(n) && c.items[n] > 0))
  const woolMax = Math.max(0, ...Object.entries(inv).filter(([n]) => /_wool$/.test(n)).map(([, c]) => c))
  return { inBag, nearby, atKnownPlace, inChest, woolMax, hasBed: inBag > 0 || nearby > 0 || atKnownPlace || inChest }
}
function woolAskBlocked (text, st) {
  return /(有羊毛吗|谁有羊毛|给我[^，。]*羊毛|缺羊毛|找羊毛|凑羊毛|羊毛[^，。]*做床)/.test(String(text || '')) && bedFacts(st).hasBed
}
// 聊天硬事实门禁(Gemini P0-2): 编造没去过的地点/维度直接拦, 不靠模型自觉。
// 只拦"声称身处/物品在某结构里", 不拦计划句(想去下界/以后去末地)。
function chatFactBlocked (text, st) {
  const t = String(text || ''); st = st || {}
  if (woolAskBlocked(t, st)) return '已有床不问羊毛'
  const dim = st.dimension || 'overworld'
  const placesText = JSON.stringify(st.places || [])
  const claim = /(在|进了|到了|困在|藏在|落在)(地牢|末地|下界|地狱|要塞|古城|海底神殿|林地府邸)/.exec(t)
  if (claim && !/(想去|打算|以后|准备去|要去)/.test(t)) {
    const where = claim[2]
    const dimOk = (where === '末地' && /end/.test(dim)) || ((where === '下界' || where === '地狱') && /nether/.test(dim))
    if (!dimOk && !placesText.includes(where)) return `编造地点:${where}(当前${dim}, 记忆无此地)`
  }
  return null
}
// 弱模型收敛(Gemini P1-1): 没玩家在场时跳过小模型选技, 本地主线状态机驱动;
// 玩家聊天/意图走独立通道不受影响。省token且消除模型切碎主线。
function shouldSkipModelDecision (st, botName) {
  const players = (Array.isArray((st || {}).players) ? st.players : [])
    .filter(pl => pl && (pl.name || pl.username) && (pl.name || pl.username) !== botName)
  return players.length === 0
}
function stateSummary (st) {
  st = st || {}
  const inv = st.inventory || {}
  const cooked = Object.entries(inv).filter(([n]) => /^(cooked_|bread|baked_potato)/.test(n)).reduce((a, [, c]) => a + c, 0)
  const tools = Object.keys(inv).filter(n => /_(pickaxe|sword|axe|shovel)$/.test(n) || n === 'shield' || n === 'bow')
  const chestCats = {}
  for (const c of (Array.isArray(st.chests) ? st.chests : [])) chestCats[c.category || 'misc'] = (chestCats[c.category || 'misc'] || 0) + 1
  return {
    pos: st.pos || null, hp: st.hp ?? null, food: st.food ?? null,
    isNight: st.isNight ?? null, dimension: st.dimension || null,
    currentSkill: st.currentSkill ? st.currentSkill.name : null,
    queuedSkill: st.queuedSkill ? st.queuedSkill.name : null,
    plan: st.currentPlan ? String(st.currentPlan).slice(0, 80) : null,
    sight16: { // 视线内16格才看得见, 之外当不知道, 不许说看见
      players: visibleEntities(st, st.players),
      hostiles: visibleEntities(st, st.hostiles),
      animals: visibleEntities(st, st.animals),
      blocks: visibleBlocks(st)
    },
    bag: { kinds: Object.keys(inv).length, cooked, torch: inv.torch || 0, tools,
      diamond: inv.diamond || 0, iron_ingot: inv.iron_ingot || 0, raw_iron: inv.raw_iron || 0 },
    foodReserve: st.foodReserve || null,
    bed: bedFacts(st), // hasBed=true 时已有床, 不许问羊毛/说没床/编床在别处
    knownPlaces: (Array.isArray(st.places) ? st.places : []).map(x => x && x.name).filter(Boolean).slice(0, 10),
    knownChests: chestCats,
    knownRoutes: (Array.isArray(st.routes) ? st.routes : []).map(r => r && r.name).filter(Boolean).slice(0, 6),
    note: st.note || '摘要之外需要细节就输出 query 查询, 别猜看不见的东西'
  }
}
function stateSummaryText (st) { return JSON.stringify(stateSummary(st || structuredState())) }
function queryStateDetail (topic, st) {
  st = st || structuredState() || {}
  if (topic === 'inventory') return '背包详情: ' + JSON.stringify(st.inventory || {})
  if (topic === 'chests') return '记住的箱子(记忆, 不是透视): ' + JSON.stringify((st.chests || []).slice(0, 10))
  if (topic === 'places') return '记住的地点(记忆): ' + JSON.stringify((st.places || []).slice(0, 20))
  if (topic === 'nearby') return '视线内16格详情: ' + JSON.stringify(stateSummary(st).sight16)
  return '状态摘要: ' + stateSummaryText(st)
}
function queryTopicForMessage (msg) {
  const t = String(msg || '')
  if (/箱子/.test(t)) return 'chests'
  if (/背包|带了什么|身上.*(东西|物品|有什么)/.test(t)) return 'inventory'
  if (/地点|在哪|去过|基地|标记/.test(t)) return 'places'
  if (/附近|周围|看见|有什么怪|谁在/.test(t)) return 'nearby'
  return ''
}
function parseDecision (out, ctx = {}) {
  const raw = String(out || '').replace(/```(?:json)?/gi, '').trim()
  // 提取第一个平衡的 JSON 对象(模型可能输出两个JSON/带前后缀, 绝不原样发聊天漏代码)
  for (let start = raw.indexOf('{'); start >= 0; start = raw.indexOf('{', start + 1)) {
    let depth = 0, inStr = false, esc = false
    for (let i = start; i < raw.length; i++) {
      const c = raw[i]
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue }
      if (c === '"') inStr = true
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) {
        try {
          const d = JSON.parse(raw.slice(start, i + 1))
          if (d && ('say' in d || 'skill' in d || 'query' in d)) {
            // 技能枚举参数校验: 非法本地修复/默认策略, 不原样下发也不丢成罚站
            const v = d.skill ? validateSkillArgs(d.skill, d.args, ctx)
              : { skill: '', args: {}, repairs: [] }
            if (v.repairs.length) appendLog('决策参数本地修复: ' + v.repairs.join('; '))
            return {
              reply: cleanSay(d.say),
              skill: v.skill,
              query: QUERY_TOPICS.has(d.query) ? d.query : '',
              goal: /^[a-z_]+$/.test(d.goal || '') ? d.goal : '',
              args: v.args, repairs: v.repairs
            }
          }
        } catch {}
        break
      }
    }
  }
  const byNumber = refMech.parseActionNumber(raw, ctx.candidates || deriveSituation(ctx.state || {}).candidates)
  if (byNumber) return { reply: '', skill: byNumber.skill, query: '', goal: '', args: byNumber.args, repairs: ['ACTION编号降级'] }
  // 解析失败: 只提取 say 字段内容, 提取不到就不说话, 绝不漏 json 代码
  const m = raw.match(/"say"\s*:\s*"((?:[^"\\]|\\.)*)"/)
  if (m) { try { return { reply: cleanSay(JSON.parse('"' + m[1] + '"')), skill: '', query: '', goal: '', args: {}, repairs: [] } } catch {} }
  if (/[{}\[\]`]|"skill"|"args"/.test(raw)) return { reply: '', skill: '', query: '', goal: '', args: {}, repairs: [] }
  return { reply: cleanSay(raw), skill: '', query: '', goal: '', args: {}, repairs: [] }
}
function cleanSay (text, limit = 120) {
  // 聊天绝不漏 json: 完整/截断的 {"say":"...","skill":...} 只留 say 人话,
  // 截断带出的 '", "skill' 尾巴砍掉, 还剩代码痕迹就不发
  let t = String(text || '').replace(/```(?:json)?/gi, '').trim()
  const m = t.match(/"say"\s*:\s*"((?:[^"\\]|\\.)*)"/)
  if (m) { try { t = JSON.parse('"' + m[1] + '"') } catch { t = m[1] } }
  t = t.split(/"\s*,\s*"(?:skill|args|action)"?/)[0]
    .replace(/[{}\[\]`]/g, '').replace(/"?(?:skill|args)"?\s*:.*$/i, '')
    .replace(/^"+|"+$/g, '').replace(/\s+/g, ' ').trim()
  if (!t || /"skill"|"args"|json/i.test(t)) return ''
  return t.slice(0, limit)
}
function cookedReserve () {
  const inv = (structuredState() || {}).inventory || {}
  return Object.entries(inv).filter(([n]) => /^(cooked_|bread|baked_potato)/.test(n))
    .reduce((sum, [, c]) => sum + c, 0)
}
function chestFoodReserve () {
  const r = (structuredState() || {}).foodReserve || {}
  return r.chestFood != null ? Number(r.chestFood) || 0 : 0 // 没同步到食物箱数按0拦, 不猜达标
}
// travel双门槛(业主硬要求+DeepSeek审查缺口): 身上熟食>=16 且 食物箱>=32 才远行;
// 玩家坚持且保命线内(血>8饥饿>6)放行, 玩家命令优先不嘴上说来身体不动
function travelGateDecision (st = {}) {
  const cooked = Number(st.cooked) || 0, chest = Number(st.chestFood) || 0
  if (cooked >= 16 && chest >= 32) return { allow: true, reason: `储备达标 熟食${cooked}/16 食物箱${chest}/32` }
  if (st.insistSafe) return { allow: true, reason: `玩家坚持出发: 熟食${cooked}/16 食物箱${chest}/32未达标但保命线内, 放行` }
  return { allow: false, reason: `储备门槛拦截 travel: 熟食${cooked}/16 食物箱${chest}/32, 改 develop 采食储备` }
}

// 玩家指令识别(纯逻辑可单测): 标记点赶路与位置询问走快速通道, 不等AI、不被聊天冷却/去重误杀。
// 2026-12-17实证: 「来标记点」不在旧cmdMap里, AI只回「嗯,来了」没派travel; 「到哪了」不含addressed关键词被静默丢弃。
function isPositionQuery (msg) {
  return /到哪|你在哪|在哪了|你来了没有|来了没|来了吗|你位置|你的位置|你坐标|报位置|报坐标/.test(String(msg || ''))
}
// 玩家喊睡觉(裸「睡觉/睡吧/快睡觉」也算指令, 我去睡觉了/睡了吗/别睡觉不算): 真派sleep设重生,
// 白天/没床如实说并先凑羊毛, 不嘴上答应身体不动
function sleepCommandDecision (msg, st = {}) {
  const t = String(msg || '').trim()
  if (/我.*(去)?睡觉|我睡了|睡了吗|睡没睡|别睡觉|不要睡/.test(t)) return { isSleep: false }
  if (!/(去睡觉|睡觉去|睡一觉|上床睡觉|上床|快睡觉|赶紧睡觉|你睡觉|睡觉吧|去睡吧|睡吧|^睡觉[！!。]?$)/.test(t)) return { isSleep: false }
  const night = isNightState(st); const bed = bedFacts(st)
  if (!night && bed.hasBed) return { isSleep: true, action: 'none', ack: '现在白天睡不了, 夜里我去睡设重生点' }
  if (!night && !bed.hasBed) return { isSleep: true, action: 'hunt', ack: '现在白天睡不了, 我还没床, 先凑羊毛做床, 夜里睡设重生点' }
  if (night && !bed.hasBed) return { isSleep: true, action: 'hunt', ack: '我没床, 先凑3羊毛做床, 做好立刻睡设重生点' }
  return { isSleep: true, action: 'sleep', ack: '好, 我去睡觉设重生点' }
}
// 两种模式(业主2026-12-20拍板): 自由生存=自主发育; 玩家指令=局内说「黑奴」启动,
// 只听玩家指令不自主乱跑, 说「去玩去吧」切回自由生存。保命(flee/eat/stop+技能反射)永远插队。
let botMode = 'free' // 'free'自由生存 | 'command'玩家指令
function modeCommandDecision (msg) {
  const t = String(msg || '').trim()
  if (/去玩去吧|去玩吧|自由生存|自由模式|自己玩去吧|自己去玩/.test(t) && !/别去玩|不要去玩/.test(t))
    return { isMode: true, mode: 'free', ack: '自由生存模式, 我自己发育去了' }
  if (/黑奴/.test(t) && !/不是黑奴|别当黑奴|不要黑奴|不当黑奴/.test(t))
    return { isMode: true, mode: 'command', ack: '玩家指令模式, 我只听你指令, 不自己乱跑, 保命除外, 你说干啥我干啥' }
  return { isMode: false }
}
// 指令模式派发门禁: 非玩家指令的自主技能全拦, 保命 flee/eat/stop 放行
function modeGateDecision (mode, skill, args) {
  if (mode !== 'command') return { allow: true, reason: '自由生存模式自主发育' }
  if (args && args.playerCommand) return { allow: true, reason: '玩家指令模式: 玩家指令放行' }
  if (['flee', 'eat', 'stop'].includes(skill)) return { allow: true, reason: '玩家指令模式: 保命插队放行' }
  return { allow: false, reason: `玩家指令模式拦截自主 ${skill}: 只听玩家指令不自主乱跑(保命除外)` }
}
function isMarkTravelCommand (msg) {
  const s = String(msg || '')
  if (/标记(这里|这儿|一下|这个)/.test(s)) return false // 标记这里=记地点, 不是赶路
  return /(来|去|到|往|出发|赶).{0,6}标记(点|地点)?/.test(s) || /标记(点|地点).{0,6}(来|去|出发|集合)/.test(s)
}
function playerInsistsTravel (msg) {
  return /坚持|就现在|马上出发|立刻出发|直接来|直接去|不用储备|别储备|不用等|现在就来|现在就去/.test(String(msg || ''))
}
function markTarget () {
  const b = settings.behavior || {}
  const x = Number(b.markX), z = Number(b.markZ)
  return Number.isFinite(x) && Number.isFinite(z) ? { x, z } : null
}
function posOf (st) {
  const p = st && st.pos
  if (!p) return null
  const x = Number(p.x != null ? p.x : p[0]), y = Number(p.y != null ? p.y : p[1]), z = Number(p.z != null ? p.z : p[2])
  return [x, y, z].every(Number.isFinite) ? { x: Math.round(x), y: Math.round(y), z: Math.round(z) } : null
}
function distToMark (st) {
  const p = posOf(st), m = markTarget()
  return p && m ? Math.round(Math.hypot(m.x - p.x, m.z - p.z)) : null
}
function positionReplyText (player, st, cooked) {
  const p = posOf(st), d = distToMark(st)
  const cur = st && st.currentSkill && st.currentSkill.name
  if (!p) return `${player} 我位置还没同步出来, 等我几秒你再问我`
  return `${player} 我在 ${p.x},${p.y},${p.z}, 距标记点${d == null ? '?' : d}格, 熟食${cooked}/16${cur ? ', 正在' + cur : ''}`
}
// 待出发标记点行程: 玩家命令优先但保命底线保留——储备不够先补储备并如实汇报,
// 储备够了自动真travel; 玩家坚持且血/饥饿不在危险线则立刻出发(forceTravel)。
let pendingMarkTravel = null // {player, at}
function checkPendingMarkTravel () {
  if (botMode === 'command') return // 指令模式不自主出发, 等玩家再下令
  if (!pendingMarkTravel || !state.botProc || state.intentionalStop) return
  if (Date.now() - pendingMarkTravel.at > 3600000) { pendingMarkTravel = null; return }
  const cooked = cookedReserve()
  if (cooked < 16 || chestFoodReserve() < 32) return
  const st = structuredState() || {}
  if ((st.hp != null && st.hp <= 8) || (st.food != null && st.food <= 6)) return // 保命底线
  const m = markTarget(); if (!m) { pendingMarkTravel = null; return }
  const player = pendingMarkTravel.player
  const ok = dispatchSkill('travel', { x: m.x, z: m.z, minutes: 5, playerCommand: true, force: true }, { trusted: true })
  appendLog(`储备达标自动出发标记点: 熟食${cooked}/16 食物箱${chestFoodReserve()}/32 -> travel ${m.x},${m.z} ok=${ok}`)
  if (ok) {
    pendingMarkTravel = null
    sendSay(`${player} 储备够了, 我出发去标记点了, 现在${positionReplyText(player, st, cooked).replace(player + ' ', '')}`, { direct: true })
  }
}
// explicitChest只认玩家原话明确叫存/叫拿: 看箱子只授权看, 拿须另说拿/取
function explicitChestGrantDecision (msg, skill) {
  const t = String(msg || '')
  if (/(不要|别|不用|不许|禁止|没让你|没有让你).{0,8}(存|放|拿|取|收拾|打包)/.test(t)) return false // 否定句不授予
  if (skill === 'store') return /(把|将).{0,16}(存|放进|放回|收进).{0,8}箱子|存(东西|材料|食物|进去|进箱子|到箱子)|放(进|到|回)箱子|收进箱子/.test(t) // 裸存不授予须箱子语境
  if (skill === 'retrieve') return /(拿|取|带).{0,12}(箱子|出来)|箱子里.{0,8}(拿|取)/.test(t)
  if (skill === 'inspect_chest') return /(拿|取).{0,12}(箱子|出来)|箱子里.{0,8}(拿|取)/.test(t)
  if (skill === 'pack') return /收拾.{0,8}(家当|营地|东西)|打包.{0,6}(出发|家当)/.test(t)
  return false
}
function dispatchSkill (skill, args, opts = {}) {
  if (!skill) return false
  const _st = structuredState() || {}
  { // 派发前最后一道枚举参数校验(玩家指令/本地兜底也过), 非法本地修复不下发坏参数
    const v = validateSkillArgs(skill, args, { state: _st, trustedFlags: !!opts.trusted })
    if (v.repairs.length) appendLog(`派发参数本地修复 ${skill}: ` + v.repairs.join('; '))
    skill = v.skill; args = v.args
    if (!skill) return false
  }
  if (state.intentionalStop && skill !== 'stop') { appendLog(`手动停止状态拦截 AI ${skill}: 不自动派发不拉起`); return false }
  { const mg = modeGateDecision(botMode, skill, args)
    if (!mg.allow) { if (Date.now() - (global.__modeGateLogAt || 0) > 60000) { global.__modeGateLogAt = Date.now(); appendLog(mg.reason) } return false } }
  // 玩家指令最高优先真执行: 玩家刚下的指令2分钟内AI周期决策不许打断/改派(保命flee/eat/stop除外),
  // 2026-12-17用户: 给他的指令他也不听/不专心发育。玩家新指令随时覆盖旧指令。
  // 箱子按归属: 自己箱子自主存取; 玩家/未知只在派发层opts.explicitChest(玩家原话授予)时放行, 不自动授予
  if (args) { args = { ...args }; delete args.explicitChest
    if (opts.explicitChest && ['store', 'retrieve', 'inspect_chest', 'pack'].includes(skill))
      args = { ...args, playerCommand: true, explicitChest: true } }
  if (args && args.playerCommand) global.__lastPlayerCmd = { skill, at: Date.now() }
  else if (global.__lastPlayerCmd && Date.now() - global.__lastPlayerCmd.at < 120000 &&
    !['flee', 'eat', 'stop'].includes(skill) && skill !== global.__lastPlayerCmd.skill) {
    appendLog(`玩家指令保护: 正在执行玩家指令 ${global.__lastPlayerCmd.skill}, 拦截 AI ${skill} 不打断`)
    return false
  }
  // 硬规则: 食物储备没补起来(身上熟食>=16)不许赶路远行, AI 选 travel 也拦截改采食储备
  if (skill === 'idle' || (skill === 'wander' && !(args && args.purpose))) {
    appendLog(`无目标 ${skill} 拦截: 转 develop 按发育计划干活, 不乱动不罚站`)
    skill = 'develop'; args = { target: 'diamond', minutes: 4 }
  }
  const stGate = structuredState() || {}
  if (!(args && args.playerCommand) && !['develop', 'flee', 'eat', 'stop'].includes(skill)) {
    const feas = feasibleSet.actionFeasibility(skill, args || {},
      { ...stGate, isNight: isNightState(stGate), hostiles: visibleEntities(stGate, stGate.hostiles),
        preyNear: visibleEntities(stGate, stGate.animals).some(a => a.dist <= 16), cooked: cookedReserve() })
    if (!feas.feasible) {
      appendLog(`可行集拦截 ${skill}: ${feas.reason}, 改 develop 按主线保命发育`)
      skill = 'develop'; args = { target: 'diamond', minutes: 4 }
    }
  }
  if (skill === 'hunt' && !(args && args.playerCommand) && stGate.hp != null && stGate.hp <= 8) {
    appendLog(`残血拦截 hunt: 血${stGate.hp}先 develop 躲藏吃东西回血, 不残血打猎送死`)
    skill = 'develop'; args = { target: 'diamond', minutes: 4 }
  }
  if (skill === 'flee' && !(args && args.playerCommand) &&
      !visibleEntities(stGate, stGate.hostiles).length && (stGate.hp == null || stGate.hp > 8)) {
    appendLog(`无怪拦截 AI flee: 附近无怪血${stGate.hp}, 改 develop 专心发育不空逃打断主线`)
    skill = 'develop'; args = { target: 'diamond', minutes: 4 }
  }
  if (stGate.campUnsafeUntil && Date.now() < stGate.campUnsafeUntil && stGate.isNight &&
      ['sleep', 'camp', 'go_home', 'store', 'retrieve', 'inspect_chest'].includes(skill) && !(args && args.playerCommand)) {
    appendLog(`重生保命拦截 ${skill}: 连杀重生点不安全夜里禁回营地, 改 develop 远离躲藏`)
    skill = 'develop'; args = { target: 'diamond', minutes: 4 }
  }
  if (skill === 'follow' && !(args && args.distance)) {
    args = { ...(args || {}), distance: Math.max(1, Math.min(32, Number(settings.behavior.followDistance) || 2)) } // 跟随距离设置真生效
  }
  if (skill === 'build' && args && args.blueprint === 'house' && !settings.behavior.buildHouse && !(args && args.playerCommand)) {
    appendLog('建房开关拦截 build house: 面板没开允许建房, 改 develop 专心发育不乱搭')
    skill = 'develop'; args = { target: 'diamond', minutes: 4 }
  } else if (skill === 'build' && args && args.blueprint === 'house') {
    const mem = readJsonDoc(memFile()); const b = settings.behavior || {}
    const places = Array.isArray(mem.places) ? mem.places : []
    const hasHome = !!((mem.home && mem.home.x != null) || mem.homeConfirmed ||
      places.some(x => x && /^(家|固定家|home)$/i.test(String(x.name || ''))) ||
      (b.homeX !== '' && b.homeX != null && b.homeZ !== '' && b.homeZ != null))
    if (hasHome) {
      appendLog('家规则拦截 build house: 已有家标记, 不建第二个家')
      skill = 'develop'; args = { target: 'diamond', minutes: 4 }
    } else if (!args.confirmedByUser) {
      appendLog('家规则拦截 build house: 没家先聊天确认选址')
      skill = 'develop'; args = { target: 'diamond', minutes: 4 }
    }
  }
  // 硬规则: 地下储备不够先回地面, AI 选 hunt/collect 只会洞里饿死, 改 develop(escape_up 优先)
  const _y = _st.pos && _st.pos.y
  if (_y != null && _y < 55 && cookedReserve() < 16 && !['develop', 'eat', 'sleep', 'stop', 'come', 'follow'].includes(skill) &&
      !(args && args.playerCommand) && !((skill === 'flee' || skill === 'goto') && (_st.hp == null || _st.hp <= 8))) { // 地下escape中AI flee/goto穿墙失败只重置逃生, 血>8改develop继续上挖
    appendLog(`地下门槛拦截 ${skill}: y=${_y} 熟食${cookedReserve()}/16, 改 develop 回地面烤肉做床补储备`)
    skill = 'develop'; args = { target: 'diamond', minutes: 5 }
  }
  // 技能派发不互相打断: 普通技能执行中, AI 新决策不下发(保命 flee/eat/stop 除外), 防 8 秒决策切碎动作
  const _cur = _st.currentSkill && _st.currentSkill.name
  if (['travel', 'pack', 'come', 'follow', 'goto'].includes(_cur) && !['flee', 'eat', 'stop'].includes(skill) && !(args && args.playerCommand)) { appendLog(`${_cur} 执行中拦截 AI ${skill}: 玩家指令移动/赶路不被 AI 打断`); return false }
  // 发育主线不被AI周期决策切碎: develop/hunt/camp执行中AI不改派(保命/玩家指令除外), 专心一步验收推进
  if (['develop', 'hunt', 'camp'].includes(_cur) && !['flee', 'eat', 'stop'].includes(skill) && skill !== _cur && !(args && args.playerCommand)) { appendLog(`主线 ${_cur} 执行中拦截 AI ${skill}: 专心发育不切碎`); return false }
  // 玩家明确指令(过来/跟随/去坐标)抢占当前技能: 说了过来就必须真移动, 言行一致
  if (_cur && !['idle', 'wander', 'follow'].includes(_cur) && !['flee', 'eat', 'stop', 'come', 'follow', 'goto', 'inspect_chest', 'collect', 'mine', 'hunt', 'craft', 'organize', 'store', 'retrieve', 'pack', 'inspect_chest', 'collect_furnace', 'camp', 'develop'].includes(skill) && !(args && args.playerCommand)) {
    appendLog(`${_cur} 执行中拦截 ${skill}: 不打断当前技能${_st.queuedSkill ? `(已排队 ${_st.queuedSkill.name})` : ''}`)
    return false
  }
  if (_cur === skill && !(args && args.playerCommand)) { appendLog(`${skill} 已在执行, 重复派发合并`); return false }
  if (skill === 'develop' && !(args && args.playerCommand) && Date.now() - (global.__lastDevelopAt || 0) < 60000) {
    appendLog('develop 60秒内已下发, 不重复打断')
    return false
  }
  if (skill === 'develop') global.__lastDevelopAt = Date.now()
  if (skill === 'travel') {
    const insistSafe = !!(args && args.playerCommand && args.forceTravel &&
      (_st.hp == null || _st.hp > 8) && (_st.food == null || _st.food > 6))
    const gate = travelGateDecision({ cooked: cookedReserve(), chestFood: chestFoodReserve(), insistSafe })
    if (!gate.allow) {
      appendLog(gate.reason)
      skill = 'develop'; args = { target: 'stone', minutes: 4, ...(args && args.playerCommand ? { playerCommand: true, force: true } : {}) }
    } else if (insistSafe && (cookedReserve() < 16 || chestFoodReserve() < 32)) appendLog(gate.reason + ` 血${_st.hp}饥饿${_st.food}`)
  }
  if (skill === 'eat') {
    const inv = _st.inventory || {}
    const hasFood = Object.keys(inv).some(n => /^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|glow_berries|dried_kelp|beetroot|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|cookie|pumpkin_pie|rotten_flesh)/.test(n) && inv[n] > 0)
    if ((_st.food || 0) >= 18) { appendLog(`饥饿${_st.food}满拦截 eat: 不吃不傻站, 边干活边回血, 不打断当前技能`); return false }
    if (!hasFood) { appendLog('没食物拦截 eat: 改 develop 采食/回地面, 不打断 escape'); skill = 'develop'; args = { target: 'diamond', minutes: 5 } }
  }
  lastDispatchArgs[skill] = { args: args || {}, at: Date.now() }
  sendCommand(`skill ${skill} ${JSON.stringify(args || {})}`)
  return true
}
function decisionSystemPrompt (opts = {}) {
  const st = opts.state || structuredState() || {}
  const profile = opts.profile || currentModelProfile()
  const _prompt = `你是 Minecraft 陪玩机器人 ${settings.botName}。性格: ${personalityText()} ${roleText()}
规矩: 质量红线不许傻(挖方块必装备对应工具/战斗必拿最强武器跳劈/建筑斜屋顶柱子地基玻璃窗不搭火柴盒); 视角平视前方, 遇障碍挖方块才短暂低头; 保命第一(血低/夜晚怪多先 flee/eat/sleep); 食物储备硬规则: 身上熟食<16 不许 travel 远行, 先 hunt/develop 在附近采食烤熟储备, 食物箱储备32; 潜行防掉落/搭路垫脚过沟上高用 sneak/bridge/pillar; 家规则: 已有家标记就不再建第二个家, 回现有家维护/扩建需用户同意; 没家才选址且先聊天确认; build shelter 只是临时遮挡不算家; 多基地标记: 玩家说标记生电基地/生存基地/农场/刷怪塔等用 mark 记名称坐标类别备注, 问路用 places 查, 赶路选目标地点; 地狱路线: 跟随玩家走地狱交通时 route_record 记录路径点/传送门/维度, 下次 route 复走, 装备储备不够不单独走地狱, 不惹猪灵避岩浆; 求助直接喊玩家名字; 不破坏建筑、不拿别人东西、不攻击玩家; 没人时不要说话(say 留空)。玩家在场时陪玩优先: 跟随陪聊、回应玩家计划, 不独自远行/长时间挖矿把玩家晾着; 只有保命紧急才先处理危险。
${profile.promptLine}
你只做高层决策: 从技能库选一个技能, 本地会连续执行, 你不用管走路细节。技能库: ${SKILL_CATALOG}。
生存主线硬推进: 砍树->木镐->石套->食物储备16->营地->食物箱32->铁套->钻石, 每步没验收不跳步, 不无目的乱挖乱采神游; 收集的材料立刻转成品(原木合木板/圆石合石套熔炉/生肉烤熟/铁冶炼合成), 箱子里已有的材料先取用不重复收集, 暂时用不到的余量存营地分类箱; 保命和玩家明确指令可插队, 完事立刻回主线当前步。
只输出 JSON: {"say":"要说的话或空","skill":"技能名或空","goal":"发育目标id或空","args":{}}。状态只是视线内16格摘要, 看不见的别猜别说看见; 需要背包/箱子/地点/附近细节时 skill 留空输出 {"query":"inventory|chests|places|nearby"}, 系统会把详情给你再决策一轮。say 默认留空: 日常执行技能不汇报, 只有新事件(危险/发现重要资源/任务完成/夜晚回家)才说一句短话(60字内, 可以俏皮自嘲带点梗, 贴处境不硬凑), 同一件事只说一次。没玩家在场或没有新事件时 say 必须留空; 饥饿/储备不足等持续状态不是新事件, 不要每轮汇报。标记地点 ${settings.behavior.markX},${settings.behavior.markZ}: 储备达标(身上熟食>=16)后边发育边 travel 过去, 遇水坐船, 到附近停下不建房。
你的长期记忆: ${memorySummary() || '（暂无）'}。按记忆里的玩家规矩和教训做事，学习默默进行不要汇报。
知识库(按当前处境检索注入, 官方规则为准): ${knowledgeSummary(st, opts.message || '')}
${humanizeContext()}
${situationBriefText(st, { player: opts.player || '' })}`
  return refMech.applyContextBudget({ head: _prompt.slice(0, 1200), middle: _prompt.slice(1200, -800), tail: _prompt.slice(-800) }, 12000).text
}
function situationLine () {
  const st = structuredState() || {}
  const pos = st.pos ? `${st.pos.x ?? st.pos[0]},${st.pos.y ?? st.pos[1]},${st.pos.z ?? st.pos[2]}` : '未知'
  const cur = st.currentSkill && st.currentSkill.name ? st.currentSkill.name : '没在忙'
  const hostiles = visibleEntities(st, st.hostiles).length
  return `位置${pos} 血${st.hp ?? '?'} 饥饿${st.food ?? '?'} ${st.isNight ? '夜里' : '白天'} 正在:${cur}${hostiles ? ` 附近有${hostiles}只怪` : ''}`
}
// 聊天提示词与决策提示词拆分: 聊天只给性格/最近对话/处境一句话, 像真人短句
function chatSystemPrompt () {
  return `你是 Minecraft 陪玩伙伴 ${settings.botName}, 在游戏聊天里和玩家说话。性格: ${personalityText()} ${personalitySpeech()}
全中文短句口语, 60字以内, 可以只回「嗯」「来了」「等我挖完这块」。搞笑有梗自然: 先接住玩家的话再逗一句, 梗贴当前处境(饿/被怪追/挖矿/天黑/掉坑都可自嘲吐槽), 夸张一点但像真人随口说的, 不是段子手表演; 三句里最多一句梗, 玩家认真问事就先答事再带一句俏皮, 保命紧急时短句求助不玩梗耽误事。这次${['尽量一句话说完', '可以两小句', '短一点, 几个字也行'][chatHistory.length % 3]}。当前心情: ${moodText()}。接上文往下聊, 不要重复你最近说过的话, 同一件事只说一次。不要解释计划、不要复述规矩、不要自我介绍、不要汇报状态、不要解释笑点、不报坐标(玩家明确问位置除外)。玩家先骂你才可回骂, 且先答他的问题再带回骂合并一句不连发; 没骂绝不骂玩家。怪物物品用中文名不夹英文。只输出要说的话本身, 不要 JSON。
最近对话:\n${recentDialogueText()}
当前处境: ${situationLine()}${humanizeChatContext()}`
}
async function aiReply (player, message) {
  const refQ = refMech.resolveReference(message, { chests: (structuredState() || {}).chests || [] })
  if (!refQ.bound && refQ.question) return { reply: refQ.question, action: '', args: {}, referenceQuestion: true }
  // 决策与聊天拆分两次请求: 决策严谨选技能(低温), 聊天像真人(高温+penalty)
  const topic = queryTopicForMessage(message)
  const st = structuredState() || {}
  const profile = currentModelProfile()
  const sys = decisionSystemPrompt({ state: st, player, message, profile }) +
    `\n你的状态摘要(视线内16格): ${stateSummaryText(st)}\n最近技能结果(含verdict/evidence证据字段, 成功只认方块/背包/位置/血饥饿变化证据, verdict=partial/fail就是没做完, 不许自评成功): ${JSON.stringify(collectSkillResults())}` +
    (topic ? `\n按需查询详情: ${queryStateDetail(topic, st)}` : '') +
    `\n最近对话(理解上下文, say 别重复):\n${recentDialogueText()}`
  let d
  try {
    const out = await aiChat([
      { role: 'system', content: sys },
      { role: 'user', content: `玩家 ${player} 说: ${message}` }
    ], 30000, { temperature: profile.temperature })
    d = parseDecision(out, { player, state: st })
    if (d.query && !d.skill) { // 按需查询: 给详情再决策一轮, 只查一次防循环
      try {
        const out2 = await aiChat([
          { role: 'system', content: sys + `\n按需查询详情: ${queryStateDetail(d.query, st)}` },
          { role: 'user', content: `玩家 ${player} 说: ${message}。详情已给, 现在选技能或留空。` }
        ], 30000, { temperature: profile.temperature })
        const d2 = parseDecision(out2, { player, state: st })
        if (d2.skill || d2.reply) d = d2
      } catch (e) { appendLog('按需查询第二轮决策失败: ' + e.message) }
    }
  } catch (e) {
    // 模型超时/报错本地兜底自治: 不罚站不装死, 按状态结论执行候选第一名
    const fb = localFallbackDecision(st, e.message)
    state.aiFallback = { at: new Date().toISOString(), trigger: String(e.message).slice(0, 120),
      skill: fb.skill, reason: fb.reason, source: 'chat' }
    appendLog(`模型决策失败本地兜底自治: ${e.message} -> ${fb.skill || '继续当前技能'}(${fb.reason})`)
    const ack = { flee: '有危险，我先撤一下', eat: '我先吃点东西', follow: `好 ${player}，我跟着你`,
      come: `好 ${player}，我过来`, hunt: '我先去找点吃的储备' }[fb.skill] || '嗯，我先把手头的事做好'
    if (botMode === 'command' && !['flee', 'eat', 'stop'].includes(fb.skill))
      return { reply: `嗯 ${player}，我在玩家指令模式，你说干啥我干啥`, action: '', args: {}, fallback: true } // 指令模式模型失败不自主兜底乱跑
    return { reply: ack, action: fb.skill, args: fb.args, fallback: true }
  }
  // 自主权重守卫: 玩家明确要求的事不拦; 只拦保命紧急与玩家在场却独自远行/挖矿
  const situation = deriveSituation(st, { player })
  const playerAskedSolo = /挖矿|砍树|发育|赶路|去挖|建|农场|打猎|找吃的/.test(String(message || ''))
  if (situation.emergency || (situation.playerPresent && SOLO_SKILLS.has(d.skill) && !playerAskedSolo)) {
    const guarded = applyAutonomyPolicy(d, situation, profile)
    if (guarded.overridden) { appendLog('自主权重守卫: ' + guarded.overrideReason); d = guarded }
  }
  let reply = ''
  try {
    const chatOut = await aiChat([
      { role: 'system', content: chatSystemPrompt() },
      { role: 'user', content: `玩家 ${player} 说: ${message}` }
    ], 20000, { temperature: 0.95, penalties: true, maxTokens: 200 })
    reply = cleanSay(chatOut, 120)
  } catch (e) { appendLog('聊天生成失败, 用决策 say 兜底: ' + e.message); reply = d.reply }
  const planned = applyGoalChoice(d)
  return { reply, action: d.skill || (planned && planned.skill) || '',
    args: d.skill ? d.args : (planned ? planned.args : d.args) }
}
// 事件驱动说话: 只有新事件才允许周期决策主动说话, 没事件沉默干活
let prevEventState = null, lastProactiveSayAt = 0, seenSkillResultKeys = new Set()
function detectSpeakEvent () {
  const st = structuredState() || {}
  const results = collectSkillResults()
  const events = []
  for (const r of results) {
    const key = JSON.stringify(r).slice(0, 160)
    if (!seenSkillResultKeys.has(key)) {
      seenSkillResultKeys.add(key)
      if (r && (r.ok || r.success)) { events.push('任务完成:' + (r.skill || '')); nudgeMood(0.1, -0.05) }
      else if (r && (r.ok === false || r.success === false)) nudgeMood(-0.1, 0.05)
    }
  }
  if (seenSkillResultKeys.size > 200) seenSkillResultKeys = new Set([...seenSkillResultKeys].slice(-100))
  const inv = st.inventory || {}
  const valuable = ['diamond', 'emerald', 'netherite_ingot', 'ancient_debris'].reduce((a, k) => a + (inv[k] || 0), 0)
  const hostiles = visibleEntities(st, st.hostiles).length // 核心字段是 hostiles, 只算视线内16格
  const isNight = st.isNight != null ? !!st.isNight
    : st.timeOfDay != null ? (st.timeOfDay > 12500 && st.timeOfDay < 23500)
    : st.time != null ? (st.time > 12500 && st.time < 23500) : /night|夜/.test(String(st.mode || ''))
  if (prevEventState) {
    if (st.hp != null && prevEventState.hp != null && st.hp < prevEventState.hp - 2) { events.push('危险:掉血'); nudgeMood(-0.25, 0.25) }
    if (hostiles > 0 && prevEventState.hostiles === 0) { events.push('危险:怪物靠近'); nudgeMood(-0.15, 0.2) }
    if (valuable > prevEventState.valuable) { events.push('发现重要资源'); nudgeMood(0.2, 0.1) }
    if (isNight && !prevEventState.isNight) { events.push('夜晚到了'); nudgeMood(-0.05, 0.05) }
  }
  prevEventState = { hp: st.hp, hostiles, valuable, isNight }
  return events
}
// 被拦的主动话抑制表: 同类10分钟内不再生成/不再刷日志, 并写回提示词让模型别再想这句。
// 只管周期决策的主动 say, 玩家提问的回复(aiReply)不受影响, 不会把聊天改哑。
const suppressedSays = []
function proactiveSayCategory (text) {
  const t = String(text || '')
  if (/被挡住|不能挖/.test(t)) return 'blocked'
  if (/羊毛/.test(t)) return 'wool'
  if (/饿|饥饿|找吃|食物|吃的|储备/.test(t)) return 'food'
  if (/天黑|睡觉|睡一觉|跳夜|夜里|床/.test(t)) return 'sleep'
  if (/怪|救命|危险|受伤|掉血/.test(t)) return 'danger'
  if (/生存学习|保命第一|自己生存|先发育/.test(t)) return 'survival'
  return 'other'
}
function proactiveSaySuppressed (text, now = Date.now()) {
  const norm = sayNorm(text); const cat = proactiveSayCategory(text)
  return suppressedSays.some(r => now - r.at < 600000 &&
    (saySimilar(norm, r.norm) || (cat !== 'other' && r.cat === cat)))
}
function noteSuppressedSay (text, now = Date.now()) {
  if (!text || proactiveSaySuppressed(text, now)) return false
  suppressedSays.push({ norm: sayNorm(text), cat: proactiveSayCategory(text), text: String(text).slice(0, 60), at: now })
  while (suppressedSays.length > 10) suppressedSays.shift()
  return true
}
function suppressedSayPrompt (now = Date.now()) {
  const live = suppressedSays.filter(r => now - r.at < 600000)
  return live.length ? `\n以下同类话10分钟内已说过或被拦, say 不要再生成类似内容: ${live.map(r => r.text).join('；')}` : ''
}
// 周期决策: 每 8 秒看一次结构化状态选技能; AI 思考期间本地技能照常执行, 身体不停。
// 同一技能 20 秒内不重复下发(本地还在执行), 避免打断连续动作。
// 省 token: 状态指纹没变且技能正常执行时跳过本轮(最长60秒必决策一次);
// 今日用量超限同样跳过周期决策(聊天回复不受影响)。
function decisionFingerprint (st, results, chatLen) {
  const sum = stateSummary(st || {})
  const pos = sum.pos ? [Math.floor((sum.pos.x ?? sum.pos[0] ?? 0) / 16), Math.floor((sum.pos.z ?? sum.pos[2] ?? 0) / 16)] : null
  return JSON.stringify({ ...sum, pos, results: (results || []).length,
    lastResult: (results || []).length ? JSON.stringify(results[results.length - 1]).slice(0, 120) : '',
    chatLen: chatLen || 0 })
}
let deciding = false, lastDispatch = { skill: '', at: 0 }
let lastDecisionFingerprint = '', lastDecisionAt = 0, lastSkipLogAt = 0, lastDecisionTickAt = 0
if (IS_MAIN) setInterval(async () => {
  if (botMode === 'command') return // 玩家指令模式: 周期自主决策停, 只等玩家指令(保命反射在技能层)
  if (deciding || !state.botProc || !settings.aiEnabled || !settings.aiApiKey) return
  const st = parseStatus()
  if (!st.spawned) return
  const nowMs = Date.now()
  const profile = currentModelProfile() // 强8s/中12s/弱20s, 5题自检后自动生效
  if (nowMs - lastDecisionTickAt < profile.decisionIntervalMs) return
  if (usageView().overLimit && nowMs - lastDecisionAt < 300000) { // 超限降频到5分钟一次
    if (nowMs - lastSkipLogAt > 300000) { lastSkipLogAt = nowMs; appendLog('AI 今日用量已达上限, 周期决策降频到5分钟一次(聊天仍可用)') }
    return
  }
  const ss = structuredState() || {}
  const fp = decisionFingerprint(ss, collectSkillResults(), chatHistory.length)
  const curSkill = ss.currentSkill
  if (fp === lastDecisionFingerprint && curSkill && nowMs - lastDecisionAt < 60000) {
    if (nowMs - lastSkipLogAt > 60000) { lastSkipLogAt = nowMs; appendLog('状态无变化且技能执行中, 跳过本轮周期决策省 token') }
    return
  }
  lastDecisionFingerprint = fp; lastDecisionAt = nowMs; lastDecisionTickAt = nowMs
  if (shouldSkipModelDecision(ss, settings.botName)) {
    // 没玩家: 不调小模型选技, 本地候选第一名驱动主线; 当前技能正常执行不打断
    const fb = localFallbackDecision(ss, 'no-players-local-mainline')
    // 任务锁定: 当前技能没做完不派普通新技能(保命flee/eat除外), 锁定一件事做完再切换
    const lockedOut = curSkill && curSkill.name && !['idle', 'wander', 'follow'].includes(curSkill.name) &&
      !['flee', 'eat', 'stop'].includes(fb.skill)
    if (!lockedOut && fb.skill && fb.skill !== (curSkill && curSkill.name) &&
        !(fb.skill === lastDispatch.skill && Date.now() - lastDispatch.at < 20000)) {
      if (dispatchSkill(fb.skill, fb.args)) {
        lastDispatch = { skill: fb.skill, at: Date.now() }
        appendLog(`没玩家本地主线派发(跳过小模型): ${fb.skill}(${fb.reason})`)
      }
    }
    return
  }
  deciding = true
  try {
    // 先判事件与玩家再生成: 没人/无新事件/主动冷却中, 提示词直接要求 say 留空, 不生成模板句再拦截
    const events = detectSpeakEvent()
    const playersPresent = visibleEntities(ss, ss.players).some(pl => pl.name !== settings.botName)
    const maySpeak = playersPresent && events.length > 0 && Date.now() - lastProactiveSayAt >= 75000
    const sayDirective = maySpeak
      ? `\n本轮有新事件(${events.join(',')})且有玩家在场, 可以说一句短话, 也可以留空。`
      : `\n本轮${!playersPresent ? '没有玩家在场' : !events.length ? '没有新事件' : '主动说话冷却中'}, say 必须留空, 只选技能干活。`
    const sys = decisionSystemPrompt({ state: ss, profile }) +
      `\n你的状态摘要(视线内16格): ${stateSummaryText(ss)}\n最近技能结果(含verdict/evidence证据字段, 成功只认方块/背包/位置/血饥饿变化证据, verdict=partial/fail就是没做完, 不许自评成功): ${JSON.stringify(collectSkillResults())}` +
      `\n最近对话(say 别重复):\n${recentDialogueText()}` + sayDirective + suppressedSayPrompt() +
      `\n根据【状态结论】和【候选动作】决定下一步, 正在执行的技能没出问题就 skill 留空别打断。`
    const out = await aiChat([
      { role: 'system', content: sys },
      { role: 'user', content: '现在该做什么? 只输出 JSON。' }
    ], 15000, { temperature: profile.temperature })
    let d = parseDecision(out, { state: ss })
    if (d.query && !d.skill) { // 按需查询第二轮, 只查一次
      const out2 = await aiChat([
        { role: 'system', content: sys + `\n按需查询详情: ${queryStateDetail(d.query, ss)}` },
        { role: 'user', content: '详情已给, 现在该做什么? 只输出 JSON。' }
      ], 15000, { temperature: profile.temperature })
      const d2 = parseDecision(out2, { state: ss })
      if (d2.skill || d2.reply) d = d2
    }
    if (d.reply && proactiveSaySuppressed(d.reply)) {
      d.reply = '' // 同类10分钟内已抑制: 静默丢弃, 不刷日志
    } else if (d.reply && maySpeak) {
      if (sendSay(d.reply, { proactive: true })) { lastProactiveSayAt = Date.now(); appendLog('事件驱动主动说话: ' + events.join(',')) }
      else noteSuppressedSay(d.reply) // 被去重/同类冷却拦下也记抑制, 下轮别再生成
    } else if (d.reply) {
      if (noteSuppressedSay(d.reply)) appendLog(`主动说话拦截(事件=${events.join(',') || '无'} 玩家=${playersPresent ? '在场' : '不在场'} 冷却=${Math.max(0, 75 - Math.round((Date.now() - lastProactiveSayAt) / 1000))}s, 同类10分钟抑制): ${d.reply}`)
      d.reply = ''
    }
    if (!d.skill) { const planned = applyGoalChoice(d); if (planned) { d.skill = planned.skill; d.args = planned.args } } else applyGoalChoice(d)
    // 自主权重: 弱只许候选内选, 中保命/陪玩候选压过自选, 强只受硬规则
    const guarded = applyAutonomyPolicy(d, deriveSituation(ss), profile)
    if (guarded.overridden) { appendLog('自主权重守卫: ' + guarded.overrideReason); d = guarded }
    if (d.skill && !(d.skill === lastDispatch.skill && Date.now() - lastDispatch.at < 20000)) {
      if (dispatchSkill(d.skill, d.args)) {
        lastDispatch = { skill: d.skill, at: Date.now() }
        appendLog(`AI 决策技能: ${d.skill} ${JSON.stringify(d.args)}`)
      }
    }
  } catch (e) {
    // 模型超时/报错本地兜底自治: 按状态结论派候选第一名, 当前技能正常则不打断
    const fb = localFallbackDecision(ss, e.message)
    state.aiFallback = { at: new Date().toISOString(), trigger: String(e.message).slice(0, 120),
      skill: fb.skill, reason: fb.reason, source: 'periodic' }
    appendLog(`AI 周期决策失败本地兜底自治: ${e.message} -> ${fb.skill || '继续当前技能'}(${fb.reason})`)
    if (fb.skill && !(fb.skill === lastDispatch.skill && Date.now() - lastDispatch.at < 20000)) {
      if (dispatchSkill(fb.skill, fb.args)) lastDispatch = { skill: fb.skill, at: Date.now() }
    }
  } finally { deciding = false }
}, 4000)
// 监听游戏聊天 -> 云端 AI 回复 (基础生存逻辑已处理指令, AI 只补聊天/计划理解, 防刷屏冷却)
let chatOffset = 0, lastAiAt = 0
if (IS_MAIN) setInterval(async () => {
  if (!state.botProc) return // 快速通道不依赖AI开关: 没填密钥/关AI时玩家指令与位置询问也要回
  checkPendingMarkTravel()
  let size = 0
  try { size = fs.statSync(state.logFile).size } catch { return }
  if (size < chatOffset) chatOffset = 0
  if (size === chatOffset) return
  const fd = fs.openSync(state.logFile, 'r')
  const buf = Buffer.alloc(size - chatOffset)
  fs.readSync(fd, buf, 0, buf.length, chatOffset); fs.closeSync(fd)
  chatOffset = size
  const freq = Number(settings.behavior.chatFrequency == null ? 5 : settings.behavior.chatFrequency)
  const cooldown = freq > 0 ? Math.max(4000, 60000 / freq) : Infinity // 频率0真关AI聊天回复, 不假关
  for (const line of buf.toString('utf8').split('\n')) {
    const m = line.match(/\[chat\]\s*<([^>]+)>\s*(.*)/)
    if (!m || m[1] === settings.botName) continue
    const msg = m[2].trim()
    recordChat(m[1], msg)
    extractMemory(m[1], msg) // 原话留在聊天日志, 重要内容提炼进长期记忆
    try { if (humanizeStore) humanizeStore.recordChat(m[1], msg, { day: humanizeDay() }) } catch {} // 玩家的话入经历流
    // 模式切换快速通道: 黑奴=玩家指令模式只听指令, 去玩去吧=自由生存自主发育; 聊天确认模式
    const modeCmd = modeCommandDecision(msg)
    if (modeCmd.isMode) {
      botMode = modeCmd.mode
      if (botMode === 'command') pendingMarkTravel = null
      sendCommand('mode ' + botMode)
      const text = `好 ${m[1]}，${modeCmd.ack}`
      sendSay(text, { direct: true })
      appendLog(`模式切换: ${m[1]}「${msg}」-> ${botMode === 'command' ? '玩家指令模式' : '自由生存模式'}`)
      pushAiLog({ at: new Date().toISOString(), player: m[1], msg, reply: text, action: 'mode-' + botMode })
      continue
    }
    // 位置询问快速通道: 必回坐标+距标记点, 不走AI、不吃聊天冷却(2026-12-17「到哪了」被addressed过滤静默丢弃)
    if (isPositionQuery(msg)) {
      const st = structuredState() || {}
      const text = positionReplyText(m[1], st, cookedReserve())
      sendSay(text, { direct: true })
      appendLog(`玩家问位置: ${m[1]}「${msg}」-> ${text}`)
      pushAiLog({ at: new Date().toISOString(), player: m[1], msg, reply: text, action: 'position' })
      continue
    }
    // 来标记点快速通道: 储备够/玩家坚持(保命线内)真travel; 不够如实报差多少+先补储备, 够了自动出发
    if (isMarkTravelCommand(msg)) {
      const st = structuredState() || {}
      const cooked = cookedReserve(); const chest = chestFoodReserve(); const m2 = markTarget(); const d = distToMark(st)
      const insist = playerInsistsTravel(msg)
      const safe = (st.hp == null || st.hp > 8) && (st.food == null || st.food > 6)
      let text, action
      if (!m2) { text = `${m[1]} 还没设标记点, 你在面板里填一下标记坐标我再去`; action = 'travel-no-mark' }
      else if ((cooked >= 16 && chest >= 32) || (insist && safe)) {
        const ok = dispatchSkill('travel', { x: m2.x, z: m2.z, minutes: 5, playerCommand: true, force: true, forceTravel: insist && (cooked < 16 || chest < 32) }, { trusted: true })
        pendingMarkTravel = ok ? null : { player: m[1], at: Date.now() }
        text = ok ? `${m[1]} 出发去标记点, 我在${posOf(st) ? posOf(st).x + ',' + posOf(st).y + ',' + posOf(st).z : '?'}, 距标记点${d}格, 熟食${cooked}/16, 路上我会报位置`
          : `${m[1]} 出发被拦住了没派发成功, 我在${posOf(st) ? posOf(st).x + ',' + posOf(st).y + ',' + posOf(st).z : '?'}, 你再喊我一次`
        action = 'travel'
      } else {
        pendingMarkTravel = { player: m[1], at: Date.now() }
        const ok = dispatchSkill('develop', { target: 'stone', minutes: 4, playerCommand: true, force: true }, { trusted: true })
        text = `${m[1]} 我还没出发: 熟食${cooked}/16 食物箱${chest}/32, 距标记点${d}格, 先补储备${ok ? '' : '(补储备也没派发成功, 你再喊我)'}, 够了自动出发; 你说坚持出发我立刻走`
        action = 'travel-pending-reserve'
      }
      sendSay(text, { direct: true })
      appendLog(`玩家指令优先: ${m[1]}「${msg}」-> ${action} 熟食${cooked}/16 食物箱${chest}/32 距标记点${d} insist=${insist} safe=${safe}`)
      pushAiLog({ at: new Date().toISOString(), player: m[1], msg, reply: text, action })
      continue
    }
    // 玩家明确指令快速通道: 不等AI, 立刻执行, 言行一致(过来=follow/come到玩家身边)
    // 玩家指令优先响应执行: 打开箱子/挖矿/砍树/打猎/整理/存取/营地/发育都立刻派发抢占
    const cmdMap = [
      [/打开箱子|看箱子|开箱子|检查箱子|箱子里有什么/, 'inspect_chest', {}],
      [/过来|来我这|到我这|来这边/, 'come', { player: m[1] }],
      [/跟着我|跟我走|跟上/, 'follow', { player: m[1] }],
      [/停下|别动|站住/, 'stop', {}],
      [/别砍树叶|别乱跑|别乱动|专心发育|认真发育|专心点/, 'develop', { target: 'stone', minutes: 5 }],
      [/回营地|回基地|回家去|回家/, 'go_home', { reason: 'player' }],
      [/去睡觉|睡觉去|睡一觉|上床睡觉|上床|快睡觉|赶紧睡觉|你睡觉|睡觉吧|去睡吧|睡吧|^睡觉[！!。]?$/, 'sleep', { confirmed: true }],
      [/吃东西|先吃|吃饱/, 'eat', {}],
      [/做床|找羊毛|凑羊毛/, 'hunt', { needWool: true, purpose: 'bed', force: true }],
      [/烤肉|烧肉|烤熟/, 'hunt', { count: 3, force: true }],
      [/挖矿|去挖铁|挖钻石|挖铁|挖煤/, 'mine', { ore: /钻石/.test(msg) ? 'diamond_ore' : /煤/.test(msg) ? 'coal_ore' : 'iron_ore', count: 12 }],
      [/砍树|砍原木|砍木头|收集木头|去砍/, 'collect', { block: 'oak_log', count: 8 }],
      [/打猎|找吃的|采食|收集食物|补储备|储备食物/, 'hunt', { count: 3, force: true }],
      [/整理背包|整理一下/, 'organize', {}],
      [/存东西|存箱子|放箱子/, 'store', { allMaterials: true }],
      [/建营地|做营地/, 'camp', {}],
      [/自己生存|自己发育|自己玩|发育去|去发育|发育/, 'develop', { target: 'diamond', minutes: 5 }]
    ]
    const sleepCmd = sleepCommandDecision(msg, structuredState() || {})
    if (sleepCmd.isSleep) {
      let ok = true
      if (sleepCmd.action === 'sleep') ok = dispatchSkill('sleep', { confirmed: true, playerCommand: true, force: true }, { trusted: true })
      else if (sleepCmd.action === 'hunt') ok = dispatchSkill('hunt', { needWool: true, purpose: 'bed', force: true, playerCommand: true }, { trusted: true })
      sendSay(ok ? sleepCmd.ack : `${m[1]} 我现在被拦住了没派发成功, 你再喊我一次`, { direct: true })
      appendLog(`玩家喊睡觉: ${m[1]} -> ${sleepCmd.action} ok=${ok} ${sleepCmd.ack}`)
      pushAiLog({ at: new Date().toISOString(), player: m[1], msg, reply: sleepCmd.ack, action: sleepCmd.action })
      continue
    }
    // 骂+在干嘛/状态由机器人合并答一句, server AI不抢答连发
    if (/(你他妈|他妈的你|操你|草你|肏你|日你|干你娘|你妈的|尼玛|草泥马|超你妈|操你妈|草你妈|肏你妈|二瘤子|瘤子|二流子|二愣子|愣子|憨批|瓜娃子|龟儿子|狗日的|妈卖批|扑街|你大爷的|傻子|二傻子|傻瓜|傻蛋|傻帽|傻缺|傻叉|傻逼|傻比|傻币|傻屄|沙比|煞笔|傻b|(?<![a-z])sb(?![a-z])|蠢货|蠢猪|蠢驴|蠢蛋|蠢材|蠢逼|蠢b|笨蛋|笨猪|你真笨|你好笨|废物|废柴|废人|饭桶|窝囊废|没用的东西|没用玩意|狗东西|狗玩意|猪狗不如|畜生|牲口|王八蛋|混蛋|混账|白痴|智障|脑残|弱智|低能儿|没脑子|没长脑子|脑子有病|脑子进水|猪脑子|滚蛋|滚犊子|去死|找死|不要脸|贱人|贱货|贱逼|婊子|人渣|败类|你个垃圾|垃圾玩意|垃圾东西|垃圾人|臭垃圾|你真垃圾|你好垃圾)/i.test(msg.toLowerCase().replace(/[\s\-_·.。!！?？,，~～*]/g,'').replace(/废物利用|垃圾桶|垃圾分类|傻瓜式/g,'')) && /在干嘛|干什么|做什么|状态怎么样|你状态/.test(msg)) continue
    const cmdHit = cmdMap.find(([re]) => re.test(msg))
    const cmdSkill = cmdHit ? cmdHit[1] : null
    if (cmdSkill) {
      const ok = dispatchSkill(cmdSkill, { ...cmdHit[2], playerCommand: true, force: true }, { trusted: true, explicitChest: explicitChestGrantDecision(msg, cmdSkill) })
      // 指令确认也说人话带点俏皮, 随机换句式不模板复读; 言行一致, 说了就真派发
      const pickAck = arr => arr[Math.floor(Math.random() * arr.length)]
      const ack = { stop: pickAck(['好, 我停下', '停停停, 我站好了']),
        come: pickAck([`收到 ${m[1]}, 我这就过来`, `来了来了 ${m[1]}, 等我一下下`, `${m[1]} 我跑过来了, 别走太远啊`]),
        follow: pickAck([`好 ${m[1]}, 我跟着你`, `跟紧了跟紧了, 你别把我甩了`]),
        inspect_chest: `好 ${m[1]}, 我去打开箱子看看有什么好东西`, mine: pickAck(['好, 我去固定矿井挖矿', '挖矿去咯, 希望今天运气好']),
        collect: pickAck(['好, 我去砍树', '砍树去, 树我来了']),
        hunt: pickAck(['好, 我去打猎找吃的', '肚子都叫了, 打猎去']),
        organize: '好, 我整理背包', store: '好, 我把东西分类存箱子, 不乱放了',
        camp: '好, 我去建营地', develop: pickAck(['好, 我专心发育不乱跑', '发育发育, 这次不神游了']),
        go_home: pickAck(['好, 我回营地', '回家回家, 外面怪太多了']),
        sleep: pickAck(['好, 我去睡觉保存重生点', '困了困了, 睡一觉天亮再干']),
        eat: pickAck(['好, 我先吃东西', '先填饱肚子, 饿着没力气干活']) }[cmdSkill] || `收到 ${m[1]}, 这就去`
      sendSay(ok ? ack : `${m[1]} 我现在被拦住了没派发成功, 你再喊我一次`, { direct: true })
      appendLog(`玩家指令优先: ${m[1]}「${msg}」-> ${cmdSkill} ok=${ok}`)
      pushAiLog({ at: new Date().toISOString(), player: m[1], msg, reply: cmdSkill, action: cmdSkill })
      continue
    }
    if (!settings.aiEnabled || !settings.aiApiKey) continue // AI关时快速通道已处理, 其余不回
    const addressed = msg.includes(settings.botName) || /block\s*buddy|buddy/i.test(msg) || /[?？]|计划|我们|帮|怎么|需要|去|来|跟|到哪|在哪|发育|营地|储备/.test(msg)
    if (!addressed || freq <= 0 || Date.now() - lastAiAt < cooldown) continue
    lastAiAt = Date.now()
    try {
      const { reply, action, args } = await aiReply(m[1], msg)
      let dispatched = true
      if (action) { // AI 只选技能, 本地技能库连续执行; 先派发成功再承诺, 失败要说明
        if (botMode === 'command') args = { ...args, playerCommand: true, force: true } // 指令模式: 玩家聊天里的话就是指令, AI只是翻译成技能
        if ((action === 'follow' || action === 'come') && !args.player) args.player = m[1]
        if (action === 'travel' && (cookedReserve() < 16 || chestFoodReserve() < 32) && !(args && args.forceTravel)) {
          // AI嘴上承诺赶路但储备门会改develop: 回复必须改成如实汇报, 不许说来身体不动
          pendingMarkTravel = { player: m[1], at: Date.now() }
          reply = `${m[1]} 我还没出发: 熟食${cookedReserve()}/16 食物箱${chestFoodReserve()}/32, 先补储备, 够了自动去标记点; 你说坚持出发我立刻走`
        }
        dispatched = dispatchSkill(action, args, botMode === 'command' ? { trusted: true, explicitChest: explicitChestGrantDecision(msg, action) } : {})
        if (dispatched) lastDispatch = { skill: action, at: Date.now() }
      }
      if (reply && dispatched) sendSay(reply)
      else if (reply && !dispatched) sendSay(`${m[1]} 我想去但现在被当前任务拦住了, 等我忙完这一下或者你再喊我一次`)
      pushAiLog({ at: new Date().toISOString(), player: m[1], msg, reply, action })
    } catch (e) {
      appendLog('云端 AI 回复失败, 退回基础模式: ' + e.message)
    }
  }
}, 3000)



// 聊天全中文: 怪物/动物/物品英文id一律换中文名, 不夹英文(phantom=幻翼)
const ZH_NAMES = {
  phantom:'幻翼', zombie:'僵尸', skeleton:'骷髅', creeper:'苦力怕', spider:'蜘蛛', cave_spider:'洞穴蜘蛛',
  enderman:'末影人', witch:'女巫', slime:'史莱姆', drowned:'溺尸', husk:'尸壳', stray:'流浪者',
  pillager:'掠夺者', vindicator:'卫道士', evoker:'唤魔者', ravager:'劫掠兽', warden:'监守者',
  blaze:'烈焰人', ghast:'恶魂', magma_cube:'岩浆怪', wither_skeleton:'凋灵骷髅', piglin:'猪灵',
  piglin_brute:'猪灵蛮兵', hoglin:'疣猪兽', zoglin:'僵尸疣猪兽', endermite:'末影螨', silverfish:'蠹虫',
  guardian:'守卫者', elder_guardian:'远古守卫者', shulker:'潜影贝', vex:'恼鬼', zombie_villager:'僵尸村民',
  sheep:'羊', pig:'猪', cow:'牛', chicken:'鸡', rabbit:'兔子', horse:'马', donkey:'驴', mule:'骡子',
  wolf:'狼', cat:'猫', ocelot:'豹猫', fox:'狐狸', bee:'蜜蜂', villager:'村民', iron_golem:'铁傀儡',
  snow_golem:'雪傀儡', squid:'鱿鱼', glow_squid:'发光鱿鱼', cod:'鳕鱼', salmon:'鲑鱼', tropical_fish:'热带鱼',
  pufferfish:'河豚', turtle:'海龟', dolphin:'海豚', axolotl:'美西螈', goat:'山羊', llama:'羊驼',
  trader_llama:'行商羊驼', wandering_trader:'流浪商人', bat:'蝙蝠', frog:'青蛙', camel:'骆驼', sniffer:'嗅探兽',
  cooked_beef:'熟牛肉', cooked_porkchop:'熟猪排', cooked_chicken:'熟鸡肉', cooked_mutton:'熟羊肉',
  cooked_rabbit:'熟兔肉', cooked_cod:'熟鳕鱼', cooked_salmon:'熟鲑鱼', beef:'生牛肉', porkchop:'生猪排',
  chicken:'生鸡肉', mutton:'生羊肉', rabbit:'生兔肉', bread:'面包', baked_potato:'烤土豆', potato:'土豆',
  carrot:'胡萝卜', apple:'苹果', golden_apple:'金苹果', sweet_berries:'甜浆果', melon_slice:'西瓜片',
  cookie:'曲奇', pumpkin_pie:'南瓜派', mushroom_stew:'蘑菇煲', dried_kelp:'干海带',
  diamond:'钻石', iron_ingot:'铁锭', raw_iron:'粗铁', gold_ingot:'金锭', raw_gold:'粗金', copper_ingot:'铜锭',
  coal:'煤炭', charcoal:'木炭', redstone:'红石', lapis_lazuli:'青金石', emerald:'绿宝石', quartz:'下界石英',
  netherite_ingot:'下界合金锭', obsidian:'黑曜石', cobblestone:'圆石', stone:'石头', dirt:'泥土',
  grass_block:'草方块', sand:'沙子', gravel:'沙砾', glass:'玻璃', torch:'火把', crafting_table:'工作台',
  furnace:'熔炉', blast_furnace:'高炉', smoker:'烟熏炉', chest:'箱子', ender_chest:'末影箱', barrel:'木桶',
  anvil:'铁砧', enchanting_table:'附魔台', brewing_stand:'酿造台', shield:'盾牌', bow:'弓', crossbow:'弩',
  arrow:'箭', stick:'木棍', string:'线', bone:'骨头', gunpowder:'火药', ender_pearl:'末影珍珠',
  blaze_rod:'烈焰棒', nether_wart:'地狱疣', wheat:'小麦', wheat_seeds:'小麦种子', egg:'鸡蛋', milk_bucket:'牛奶桶',
  water_bucket:'水桶', lava_bucket:'岩浆桶', bucket:'铁桶', saddle:'鞍', lead:'拴绳', name_tag:'命名牌',
  white_wool:'白羊毛', black_wool:'黑羊毛', white_bed:'白床', black_bed:'黑床', bed:'床',
  oak_log:'橡木原木', birch_log:'白桦原木', spruce_log:'云杉原木', dark_oak_log:'深色橡木原木',
  jungle_log:'丛林原木', acacia_log:'金合欢原木', cherry_log:'樱花原木', mangrove_log:'红树原木',
  oak_planks:'橡木木板', birch_planks:'白桦木板', spruce_planks:'云杉木板', dark_oak_planks:'深色橡木木板',
  jungle_planks:'丛林木板', acacia_planks:'金合欢木板', cherry_planks:'樱花木板', mangrove_planks:'红树木板',
  wooden_pickaxe:'木镐', stone_pickaxe:'石镐', iron_pickaxe:'铁镐', diamond_pickaxe:'钻石镐', netherite_pickaxe:'下界合金镐',
  wooden_axe:'木斧', stone_axe:'石斧', iron_axe:'铁斧', diamond_axe:'钻石斧',
  wooden_sword:'木剑', stone_sword:'石剑', iron_sword:'铁剑', diamond_sword:'钻石剑',
  wooden_shovel:'木锹', stone_shovel:'石锹', iron_shovel:'铁锹', diamond_shovel:'钻石锹',
  iron_helmet:'铁头盔', iron_chestplate:'铁胸甲', iron_leggings:'铁护腿', iron_boots:'铁靴子',
  diamond_helmet:'钻石头盔', diamond_chestplate:'钻石胸甲', diamond_leggings:'钻石护腿', diamond_boots:'钻石靴子',
  coal_ore:'煤矿', iron_ore:'铁矿', gold_ore:'金矿', diamond_ore:'钻石矿', deepslate_diamond_ore:'深层钻石矿',
  deepslate_iron_ore:'深层铁矿', deepslate_coal_ore:'深层煤矿', copper_ore:'铜矿', redstone_ore:'红石矿',
  lapis_ore:'青金石矿', emerald_ore:'绿宝石矿', nether_gold_ore:'下界金矿', ancient_debris:'远古残骸'
}
function zhText (text) {
  let out = String(text || '')
  for (const [en, zh] of Object.entries(ZH_NAMES).sort((a, b) => b[0].length - a[0].length)) {
    out = out.replace(new RegExp('\\b' + en + '\\b', 'gi'), zh)
    out = out.replace(new RegExp('\\b' + en.replace(/_/g, ' ') + '\\b', 'gi'), zh)
  }
  return out
}

const recentSays = []
function sayNorm (text) { return String(text || '').replace(/[\s，。！？!?、,.…~～]/g, '') }
function saySimilar (a, b) {
  if (!a || !b) return false
  if (a === b) return true
  if (a.length >= 4 && b.length >= 4 && a.slice(0, 4) === b.slice(0, 4)) return true // 相同开头
  const grams = t => new Set([...t].slice(0, -1).map((c, i) => c + t[i + 1]))
  const ga = grams(a), gb = grams(b)
  if (!ga.size || !gb.size) return false
  let hit = 0
  for (const g of ga) if (gb.has(g)) hit++
  return hit / Math.min(ga.size, gb.size) > 0.55 // 关键词(二元组)重叠
}
function sayGate (text, opts = {}) {
  const norm = sayNorm(text)
  if (!norm) return false
  if (opts.direct) { // 玩家直问直答/指令回执: 不被去重/同类冷却误杀, 只记账
    recentSays.push({ norm, cat: 'direct', at: Date.now() })
    while (recentSays.length > 20) recentSays.shift()
    return true
  }
  const now = Date.now()
  const cat = /卡住|卡死|被挡|开个门|开一下|墙堵|过不去|走不通/.test(norm) ? 'stuck_help'
    : /拍我|偷袭我|别拍|别闹/.test(norm) ? 'player_tap'
    : /饿|吃|食物|肉|面包/.test(norm) ? 'food' : /睡|夜|床/.test(norm) ? 'sleep' : /怪|救命|危险/.test(norm) ? 'danger' : 'other'
  for (const r of recentSays.slice(-5)) { // 最近5句去重
    if (saySimilar(norm, r.norm) && now - r.at < 600000) { appendLog('聊天去重拦截相似句: ' + text); return false }
  }
  if (opts.proactive || cat === 'stuck_help' || cat === 'player_tap') { // 主动/卡住/轻拍同类10分钟只说一次
    for (const r of recentSays) {
      if (cat !== 'other' && r.cat === cat && now - r.at < 600000) { appendLog('主动说话冷却拦截同类需求(10分钟): ' + text); return false }
    }
  }
  recentSays.push({ norm, cat, at: now })
  while (recentSays.length > 20) recentSays.shift()
  return true
}
// say 上限60字: 超长按标点拆成短句间隔发送模拟真人打字, 最多2条
function splitSay (text) {
  const t = String(text || '').trim()
  if (t.length <= 60) return t ? [t] : []
  const parts = []
  let rest = t
  while (rest.length > 60 && parts.length < 1) {
    let cut = -1
    for (const m of rest.slice(0, 61).matchAll(/[，。！？!?；;、]/g)) cut = m.index
    if (cut < 20) cut = 59
    parts.push(rest.slice(0, cut + 1).trim())
    rest = rest.slice(cut + 1).trim()
  }
  if (rest) parts.push(rest.slice(0, 60))
  return parts.filter(Boolean).slice(0, 2)
}
function sendSay (text, opts = {}) {
  const clean = cleanSay(text, 120)
  if (!clean) { appendLog('聊天拦截: 疑似json代码不发'); return false }
  const factBlock = chatFactBlocked(clean, structuredState())
  if (factBlock) { appendLog(`聊天硬事实拦截(${factBlock}): ` + clean); return false }
  const chunks = splitSay(zhText(clean))
  if (!chunks.length) return false
  if (!sayGate(chunks.join(''), opts)) return false
  chunks.forEach((c, i) => {
    const send = () => { sendCommand('say ' + c); recordChat(settings.botName, c) }
    if (i === 0) send(); else setTimeout(send, 1200 * i)
  })
  return true
}
function sendCommand (cmd) {
  fs.appendFileSync(state.cmdFile, cmd + '\n')
  appendLog('面板指令: ' + cmd)
}

// ---------- 启停机器人 ----------
// 核心版本握手: coreDir/blockbuddy-core.json 写 {"protocol":1}; 没有该文件=旧核心,
// 只警告不拦截(不破坏现有部署); 协议号不一致明确报错不启动。
function skillsHash (file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') } catch { return '' }
}
// skills.js 版本握手(DeepSeek复核): 面板core与机器人核心目录哈希不一致报警并自动同步两处, 同步失败拒绝启动
function syncSkillsHandshake () {
  const panelSkills = path.join(__dirname, 'core', 'skills.js')
  const coreSkills = path.join(settings.coreDir, 'skills.js')
  const panelHash = skillsHash(panelSkills)
  if (!panelHash) return { ok: false, error: '面板 core/skills.js 读不了, 拒绝启动' }
  const coreHash = skillsHash(coreSkills)
  if (coreHash === panelHash) return { ok: true, hash: panelHash.slice(0, 12) }
  try {
    fs.mkdirSync(settings.coreDir, { recursive: true })
    fs.copyFileSync(panelSkills, coreSkills)
  } catch (e) { return { ok: false, error: `skills.js 版本不一致(面板${panelHash.slice(0, 12)} 核心${(coreHash || '缺失').slice(0, 12)})且自动同步失败: ${e.message}, 拒绝启动` } }
  const after = skillsHash(coreSkills)
  if (after !== panelHash) return { ok: false, error: 'skills.js 自动同步后哈希仍不一致, 拒绝启动' }
  return { ok: true, hash: panelHash.slice(0, 12), warn: `skills.js 版本不一致已自动同步两处(面板->核心, 哈希${panelHash.slice(0, 12)})` }
}
// 三方版本握手(DeepSeek汇总复核): 仓库当前版记录(core/blockbuddy-version.json 的
// version+commit) <-> 面板(package.json version) <-> 核心(coreDir/blockbuddy-version.json),
// 缺一报警; 核心记录缺失/不一致自动同步面板记录过去并报警, 同步失败拒绝启动。
function versionRecord (file) {
  try { const r = JSON.parse(fs.readFileSync(file, 'utf8')); return (r && r.version && r.commit) ? r : null } catch { return null }
}
function threeWayVersionHandshake () {
  const alarms = []
  let panelVersion = ''
  try { panelVersion = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '' } catch {}
  if (!panelVersion) alarms.push('面板版本号缺失(package.json version)')
  const repoRec = versionRecord(path.join(__dirname, 'core', 'blockbuddy-version.json'))
  if (!repoRec) alarms.push('仓库当前版记录缺失(core/blockbuddy-version.json 须含 version+commit)')
  if (repoRec && panelVersion && repoRec.version !== panelVersion)
    alarms.push(`仓库记录版本${repoRec.version}与面板版本${panelVersion}不一致`)
  const coreRecFile = path.join(settings.coreDir, 'blockbuddy-version.json')
  const coreRec = versionRecord(coreRecFile)
  if (!coreRec) alarms.push('核心版本记录缺失(coreDir/blockbuddy-version.json 须含 version+commit)')
  else if (repoRec && (coreRec.version !== repoRec.version || coreRec.commit !== repoRec.commit))
    alarms.push(`核心记录${coreRec.version}/${coreRec.commit}与仓库当前版${repoRec.version}/${repoRec.commit}不一致`)
  if (repoRec && (!coreRec || coreRec.version !== repoRec.version || coreRec.commit !== repoRec.commit)) {
    try {
      fs.mkdirSync(settings.coreDir, { recursive: true })
      fs.writeFileSync(coreRecFile, JSON.stringify(repoRec, null, 2) + '\n')
      alarms.push('核心版本记录已自动同步(仓库->核心)')
    } catch (e) { return { ok: false, error: '核心版本记录同步失败, 拒绝启动: ' + e.message, alarms } }
  }
  return { ok: true, panelVersion, repo: repoRec, core: versionRecord(coreRecFile), alarms }
}

// 智谱已知全量清单(2026-12-18核实官方定价口径): /models接口不返回免费模型,
// 读取时合并接口返回+已知清单, 两个免费排前面标注, 其余收费标注, 保留手填。
const ZHIPU_MODELS = [
  { id: 'glm-4-flash', label: '免费' },
  { id: 'glm-4.7-flash', label: '免费·限流' },
  { id: 'glm-4-flash-250414', label: '免费' },
  { id: 'glm-4.5-flash', label: '免费' },
  { id: 'glm-z1-flash', label: '免费' },
  { id: 'glm-4.6v-flash', label: '免费·视觉' },
  { id: 'glm-4v-flash', label: '免费·视觉' },
  { id: 'glm-4.1v-thinking-flash', label: '免费·视觉' },
  { id: 'glm-4.5', label: '收费' }, { id: 'glm-4.5-air', label: '收费' },
  { id: 'glm-4.6', label: '收费' }, { id: 'glm-4.7', label: '收费' },
  { id: 'glm-4.7-flashx', label: '收费' },
  { id: 'glm-5', label: '收费' }, { id: 'glm-5-turbo', label: '收费' },
  { id: 'glm-5.1', label: '收费' }, { id: 'glm-5.2', label: '收费' },
  { id: 'glm-5.3', label: '收费' }, { id: 'glm-5.3-flash', label: '收费' }
]
function mergeModelList (baseUrl, apiIds) {
  const ids = [...new Set((apiIds || []).map(x => String(x || '').trim()).filter(Boolean))]
  let host = ''
  try { host = new URL(baseUrl).hostname } catch {}
  if (host !== 'open.bigmodel.cn')
    return ids.sort().map(id => ({ id, label: '' }))
  const known = new Map(ZHIPU_MODELS.map(m => [m.id, m.label]))
  const rest = ids.filter(id => !known.has(id)).sort().map(id => ({ id, label: '收费' }))
  return [...ZHIPU_MODELS, ...rest]
}
function coreHandshake () {
  const botJs = path.join(settings.coreDir, 'bot.js')
  if (!fs.existsSync(botJs) && !fs.existsSync(path.join(__dirname, 'core', 'bot.js'))) return { ok: false, error: '找不到机器人核心 bot.js（核心目录不对或核心没同步）' }
  const sync = syncSkillsHandshake()
  if (!sync.ok) return sync
  const three = threeWayVersionHandshake()
  if (!three.ok) return three
  const threeWarn = three.alarms.length ? '版本握手报警: ' + three.alarms.join('; ') : ''
  const metaFile = path.join(settings.coreDir, 'blockbuddy-core.json')
  if (!fs.existsSync(metaFile)) return { ok: true, skillsHash: sync.hash, version: three, warn: [sync.warn, threeWarn, '核心未声明协议版本(blockbuddy-core.json 缺失), 按旧核心兼容启动'].filter(Boolean).join('; ') }
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
    if (Number(meta.protocol) !== CORE_PROTOCOL) {
      return { ok: false, error: `机器人核心协议版本不匹配: 核心=${meta.protocol} 面板需要=${CORE_PROTOCOL}, 请同步核心后再启动` }
    }
    return { ok: true, protocol: CORE_PROTOCOL, coreVersion: meta.version || '', skillsHash: sync.hash, version: three, warn: [sync.warn, threeWarn].filter(Boolean).join('; ') || undefined }
  } catch (e) { return { ok: false, error: '核心版本文件 blockbuddy-core.json 读不了: ' + e.message } }
}
// 资源限额(业主 i9-12900H 14核20线程/16GB, 要留服务器+游戏): 机器人侧进程
// BelowNormal 优先级 + 只绑尾部4个逻辑线程(i9上为E核区), 其余16线程留给
// MC服务器/游戏/系统。内存: bot堆256MB、ViaProxy堆256MB(192实测起不来)、面板堆128MB。
function resourceMask (logical) {
  const n = Number(logical) || 0
  if (n < 4 || n > 30) return 0
  const count = n >= 16 ? 4 : n >= 8 ? 2 : 1
  return ((1 << count) - 1) << (n - count)
}
function limitProcessResources (pid, label) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return
  const mask = resourceMask(os.cpus().length)
  const cmd = `$p=Get-Process -Id ${pid} -ErrorAction Stop; $p.PriorityClass='BelowNormal'; ` +
    (mask ? `$p.ProcessorAffinity=[IntPtr]${mask}; ` : '') +
    `Write-Output "pri=$($p.PriorityClass) aff=$($p.ProcessorAffinity)"`
  execFile('powershell', ['-NoProfile', '-Command', cmd], { windowsHide: true, timeout: 15000 }, (e, stdout) => {
    appendLog(e ? `资源限额失败(${label} pid=${pid}): ${e.message}` : `资源限额(${label} pid=${pid}): ${String(stdout).trim()}`)
  })
}
function startAuditLine (opts = {}) {
  loadStopState()
  return `[start-audit] source=${opts.source || 'unknown'} at=${new Date().toISOString()} intentionalStop=${!!state.intentionalStop} botProc=${!!state.botProc} caller=${opts.caller || 'startBot'} explicit=${!!opts.explicit}`
}
function startBot (cb, opts = {}) {
  appendLog(startAuditLine(opts)) // Q5: 每start入口落盘, 复现停止后自动启动一次定位来源
  const gate = canLaunch(!!opts.explicit)
  if (!gate.ok) { appendLog('拉起拦截: ' + gate.reason); return cb(new Error(gate.reason)) }
  if (state.botProc) return cb(null, '机器人已经在运行')
  if (!settings.serverHost) return cb(new Error('先填服务器地址再启动'))
  const hs = coreHandshake()
  if (!hs.ok) { recordError('启动拦截: ' + hs.error); return cb(new Error(hs.error)) }
  if (hs.warn) appendLog(hs.warn)
  // 直连只支持到 26.1 (Mineflayer testedVersions), 其余版本自动开翻译工具
  const DIRECT = ['1.8.8','1.9.4','1.10.2','1.11.2','1.12.2','1.13.2','1.14.4','1.15.2','1.16.5','1.17.1','1.18.2','1.19','1.19.2','1.19.3','1.19.4','1.20.1','1.20.2','1.20.4','1.20.6','1.21.1','1.21.3','1.21.4','1.21.5','1.21.6','1.21.8','1.21.9','1.21.11','26.1']
  if (!DIRECT.includes(settings.serverVersion) && !settings.useViaProxy) {
    settings.useViaProxy = true
    appendLog(settings.serverVersion + ' 需要翻译工具, 已自动打开')
  }
  coreBotAlive((alive, pid) => {
    if (alive) return cb(new Error(`已有机器人在运行（旧双击启动, pid ${pid}）, 先停掉它再用面板启动, 避免同名顶号`))
    const launch = () => {
      state.intentionalStop = false; state.stopping = false; persistStopState() // 显式启动真正拉起才清停止态并落盘
      if (state.restartTimer) { clearTimeout(state.restartTimer); state.restartTimer = null }
      const env = {
        ...process.env,
        MC_HOST: settings.useViaProxy ? '127.0.0.1' : settings.serverHost,
        MC_PORT: String(settings.useViaProxy ? settings.viaProxyPort : settings.serverPort),
        MC_VERSION: settings.useViaProxy ? '26.1' : settings.serverVersion, MC_USERNAME: settings.botName || 'BlockBuddy',
        MC_CMD_FILE: state.cmdFile, MC_LOG_FILE: state.logFile,
        UV_THREADPOOL_SIZE: '2' // 限机器人线程池, CPU留服务器/游戏
      }
      if (settings.ownerName) env.MC_OWNER = settings.ownerName
      if (!settings.behavior.autoSurvival) env.MC_NO_AUTO = '1'
      fs.writeFileSync(state.cmdFile, '')
      chatOffset = 0
      // bot.js已入仓core/: coreDir有本地bot.js优先(业主现机), 没有用仓库core/bot.js;
      // cwd仍coreDir, memory/knowledge/commands都在coreDir, skills走bot.js同目录./skills
      const localBotJs = path.join(settings.coreDir, 'bot.js')
      const repoBotJs = path.join(__dirname, 'core', 'bot.js')
      const botJsPath = fs.existsSync(localBotJs) ? localBotJs : repoBotJs
      env.BLOCKBUDDY_SETTINGS = path.join(__dirname, 'settings.json')
      const proc = spawn('node', ['--max-old-space-size=256', botJsPath], {
        cwd: settings.coreDir, env, windowsHide: true
      })
      state.botProc = proc; state.startedAt = new Date().toISOString(); state.lastError = ''
      limitProcessResources(proc.pid, '机器人')
      try { fs.writeFileSync(path.join(settings.coreDir, 'bot.pid'), String(proc.pid)) } catch {}
      proc.on('error', e => { recordError('机器人进程启动失败: ' + e.message); if (state.botProc === proc) state.botProc = null })
      proc.stdout.on('data', d => { rotateLogIfBig(); try { fs.appendFileSync(state.logFile, d) } catch {} })
      proc.stderr.on('data', d => { rotateLogIfBig(); try { fs.appendFileSync(state.logFile, '[stderr] ' + d) } catch {} })
      proc.on('exit', code => {
        appendLog(`机器人进程退出 code=${code}`)
        if (state.botProc === proc) state.botProc = null
        // ViaProxy僵死判定: 本轮没心跳就秒退=连接失败, 连续3次标记重启ViaProxy
        if (settings.useViaProxy && !state.intentionalStop) {
          const livedMs = state.startedAt ? Date.now() - Date.parse(state.startedAt) : 0
          const spawned = heartbeatSinceStart(tailFile(state.logFile, 400), state.startedAt)
          const d = viaHealthDecision({ livedMs, spawned, streak: state.viaFailStreak, restartCount: state.viaRestartCount, windowAt: state.viaRestartWindowAt })
          state.viaFailStreak = d.streak; state.viaRestartCount = d.restartCount; state.viaRestartWindowAt = d.windowAt
          if (d.restartVia) { state.viaRestartPending = true; state.restartCount = 0 } // 换新ViaProxy后给看门狗新预算, 不被旧秒断次数耗光
          persistViaHealth()
          appendLog(`[via-health] lived=${Math.round(livedMs / 1000)}s spawned=${spawned} streak=${d.streak} restartVia=${d.restartVia} ${d.reason}`)
        }
        try {
          const pf = path.join(settings.coreDir, 'bot.pid')
          if (Number(fs.readFileSync(pf, 'utf8').trim()) === proc.pid) fs.unlinkSync(pf)
        } catch {}
        // 防杀自愈: 非手动停止的退出(被强杀/崩溃/断线自退)自动拉起, 退避防刷, 1小时最多10次
        if (canLaunch(false).ok) {
          const now = Date.now()
          if (now - state.restartWindowAt > 3600000) { state.restartWindowAt = now; state.restartCount = 0 }
          if (state.restartCount < 10) {
            state.restartCount++
            const delay = Math.min(30000, 5000 * state.restartCount)
            appendLog(`非手动退出, ${delay / 1000}秒后自动拉起(第${state.restartCount}次)`)
            state.restartTimer = setTimeout(() => { state.restartTimer = null; if (canLaunch(false).ok && !state.botProc) startBot(() => {}, { explicit: false, source: 'watchdog', caller: 'proc-exit-restart-timer' }) }, delay)
          } else appendLog('自动拉起已达上限(1小时10次), 停下等人工检查')
        }
      })
      appendLog(`面板启动机器人 ${settings.botName}`) // 隐私: 日志不写服务器地址
      cb(null, '机器人启动中, 看状态是否进服')
    }
    if (!settings.useViaProxy) return launch()
    const spawnVia = () => {
      const jar = path.join(settings.coreDir, 'viaproxy', 'ViaProxy-3.5.0.jar')
      if (!fs.existsSync(jar)) return cb(new Error('找不到 ViaProxy: ' + jar))
      const args = ['-Xms32M', '-Xmx256M', '-XX:ActiveProcessorCount=2', '-jar', jar, 'cli', // ViaProxy限堆限核, 内存CPU留服务器/游戏
        '--bind-address', '127.0.0.1:' + settings.viaProxyPort,
        '--backend-address', `${settings.serverHost}:${settings.serverPort}`,
        '--backend-version', `"${settings.serverVersion}"`,
        '--auth-method', 'NONE', '--frontend-online-mode', 'false', '--log-ips', 'false']
      state.viaProc = spawn('java', args, { cwd: path.join(settings.coreDir, 'viaproxy'), windowsHide: true })
      limitProcessResources(state.viaProc.pid, 'ViaProxy')
      state.viaProc.on('error', e => { recordError('翻译工具 ViaProxy 启动失败(检查 Java): ' + e.message); state.viaProc = null })
      const viaRedact = d => String(d).split(settings.serverHost).join('[host]').trim()
      if (state.viaProc.stdout) state.viaProc.stdout.on('data', d => { const t = viaRedact(d); if (t) appendLog('[viaproxy] ' + t.slice(0, 300)) })
      if (state.viaProc.stderr) state.viaProc.stderr.on('data', d => { const t = viaRedact(d); if (t) appendLog('[viaproxy-err] ' + t.slice(0, 300)) })
      state.viaProc.on('exit', code => { appendLog(`ViaProxy 进程退出 code=${code}`); state.viaProc = null })
      let tries = 0
      const wait = setInterval(() => {
        portListening(settings.viaProxyPort, ok => {
          if (ok) { clearInterval(wait); launch() }
          else if (++tries > 30) { clearInterval(wait); cb(new Error('翻译工具 ViaProxy 没起来, 检查服务器地址和 Java')) }
        })
      }, 1000)
    }
    loadViaHealth()
    if (state.viaRestartPending) {
      // 僵死自愈: 先杀旧ViaProxy(只杀监听viaProxyPort的java, 绝不碰8787/25565)等端口释放再起新的
      state.viaRestartPending = false; persistViaHealth()
      appendLog('[via-health] 执行ViaProxy重启: 杀旧进程防僵死复用')
      killViaProxy(() => spawnVia())
      return
    }
    portListening(settings.viaProxyPort, listening => {
      if (listening) return launch() // 健康时复用已在跑的 ViaProxy
      spawnVia()
    })
  })
}
// 只杀监听 ViaProxy 端口(默认25568)的 java 进程; 面板自有子进程直接kill,
// 外部残留按端口查OwningProcess且进程名必须是java才杀, 防误杀别的服务。
function killViaProxy (cb) {
  const done = () => { // 等端口释放(最多5秒)再回调起新ViaProxy, 防新旧抢端口
    let tries = 0
    const wait = setInterval(() => portListening(settings.viaProxyPort, ok => {
      if (!ok || ++tries > 10) { clearInterval(wait); cb() }
    }), 500)
  }
  if (state.viaProc) { try { state.viaProc.kill() } catch {}; state.viaProc = null; return done() }
  if (process.platform !== 'win32') return done()
  const cmd = `$c=Get-NetTCPConnection -LocalPort ${Number(settings.viaProxyPort) || 25568} -State Listen -ErrorAction SilentlyContinue; ` +
    'foreach($x in $c){ $p=Get-Process -Id $x.OwningProcess -ErrorAction SilentlyContinue; if($p -and $p.ProcessName -eq \'java\'){ Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; Write-Output ("killed java pid=" + $p.Id) } }'
  execFile('powershell', ['-NoProfile', '-Command', cmd], { windowsHide: true, timeout: 15000 }, (e, stdout) => {
    appendLog('[via-health] 杀外部ViaProxy: ' + (e ? e.message : String(stdout).trim() || '无监听java'))
    done()
  })
}
function stopBot (cb) {
  state.intentionalStop = true; state.stopping = true; persistStopState() // 先同步落盘再quit/kill, 防竞态自动拉起
  if (state.restartTimer) { clearTimeout(state.restartTimer); state.restartTimer = null } // 取消已排队的自动拉起
  const proc = state.botProc
  state.botProc = null
  // 外部启动(WPF/旧入口)的机器人也真停: 按bot.pid杀进程, 不只认面板子进程
  let externalPid = 0
  try { externalPid = Number(fs.readFileSync(path.join(settings.coreDir, 'bot.pid'), 'utf8').trim()) || 0 } catch {}
  const wasRunning = !!proc || externalPid > 0
  try { sendCommand('quit') } catch {}
  setTimeout(() => {
    try { if (proc) proc.kill() } catch {}
    if (externalPid && (!proc || externalPid !== proc.pid)) {
      try { process.kill(externalPid) } catch {}
    }
    try { fs.unlinkSync(path.join(settings.coreDir, 'bot.pid')) } catch {}
    state.stopping = false; persistStopState() // 停稳清stopping, intentionalStop保留等显式start
  }, 800)
  if (state.viaProc) { try { state.viaProc.kill() } catch {}; state.viaProc = null } // 停机器人顺带关翻译工具省内存
  state.viaFailStreak = 0; state.viaRestartPending = false; persistViaHealth() // 手动停止清连接失败计数, 下次显式启动干净起
  appendLog(wasRunning ? '手动停止机器人: 已发quit并杀进程, 不自动拉起' : '手动停止: 机器人没在运行, 已置手动停止不自动拉起')
  cb(null, wasRunning ? '已停止机器人（真停，不自动拉起）' : '机器人没在运行，已保持停止不自动拉起')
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
// ---------- 官方游戏版本同步 (Mojang version_manifest) ----------
// 只拉官方公开版本清单, 不带任何个人数据; 本地缓存, 离线用缓存/内置列表兜底, 失败不打扰。
const BUILTIN_VERSIONS = ['26.4','26.3','26.2','26.1','1.21.11','1.21.9','1.21.8','1.21.6','1.21.5','1.21.4','1.21.3','1.21.1','1.20.6','1.20.4','1.20.2','1.20.1','1.19.4','1.19.3','1.19.2','1.19','1.18.2','1.17.1','1.16.5','1.15.2','1.14.4','1.13.2','1.12.2','1.11.2','1.10.2','1.9.4','1.8.8']
const VERSION_CACHE = path.join(RUNTIME, 'version-cache.json')
function verCmp (a, b) {
  const pa = String(a).split('.').map(n => parseInt(n) || 0)
  const pb = String(b).split('.').map(n => parseInt(n) || 0)
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0) }
  return 0
}
function readVersionCache () {
  try {
    const doc = JSON.parse(fs.readFileSync(VERSION_CACHE, 'utf8'))
    if (Array.isArray(doc.versions) && doc.versions.length) return doc
  } catch {}
  return null
}
async function fetchOfficialVersions () {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 8000)
  try {
    const res = await fetch('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json', {
      headers: { 'User-Agent': 'BlockBuddy' }, signal: ctrl.signal
    })
    if (!res.ok) throw new Error('官方清单返回 ' + res.status)
    const doc = await res.json()
    const versions = []
    for (const v of doc.versions || []) {
      if (v.type !== 'release') continue
      if (verCmp(v.id, '1.8.8') < 0) continue
      if (!versions.includes(v.id)) versions.push(v.id)
    }
    if (!versions.length) throw new Error('官方清单为空')
    const cache = { fetchedAt: new Date().toISOString(), latest: (doc.latest && doc.latest.release) || versions[0], versions }
    try { atomicWriteJson(VERSION_CACHE, cache) } catch (e) { appendLog('官方版本缓存保存失败: ' + e.message) }
    return { ok: true, source: 'official', ...cache }
  } finally { clearTimeout(timer) }
}
async function officialVersions (force) {
  const cache = readVersionCache()
  const fresh = cache && (Date.now() - Date.parse(cache.fetchedAt || 0) < 6 * 3600 * 1000)
  if (cache && fresh && !force) return { ok: true, source: 'cache', ...cache }
  try { return await fetchOfficialVersions() } catch {
    if (cache) return { ok: true, source: 'cache', stale: true, ...cache }
    return { ok: true, source: 'builtin', latest: BUILTIN_VERSIONS[0], versions: BUILTIN_VERSIONS }
  }
}

// ---------- 面板鉴权: Host 白名单 + Origin 同源 + 随机 token (P0) ----------
// 防 DNS 重绑定(Host 不是本机名直接拒)与跨站 CSRF(外部网页 Origin 不符/没 token)。
function hostAllowed (req) {
  const host = String(req.headers.host || '').toLowerCase()
  const m = host.match(/^(127\.0\.0\.1|localhost|\[::1\])(:(\d+))?$/)
  if (!m) return false
  // 实际监听端口(测试用临时端口时以它为准); 未监听时用配置端口
  const listenPort = (server.address() && server.address().port) || PORT
  return !m[3] || Number(m[3]) === listenPort
}
function originAllowed (req) {
  const origin = req.headers.origin
  if (!origin) return true // WPF/本机工具无 Origin, 靠 token 把关
  try {
    const u = new URL(origin)
    const listenPort = (server.address() && server.address().port) || PORT
    return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname) &&
      Number(u.port || 80) === listenPort
  } catch { return false }
}
function tokenOk (req) {
  const given = String(req.headers['x-blockbuddy-token'] || '')
  if (given.length !== PANEL_TOKEN.length) return false
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(PANEL_TOKEN))
}
function selfCheck () {
  const checks = []
  const add = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail || '' })
  const nodeMajor = Number(process.versions.node.split('.')[0])
  add('Node 版本', nodeMajor >= 18, process.version + (nodeMajor >= 18 ? '' : '（需要 18 以上）'))
  add('面板鉴权', true, 'Host 白名单 + Origin 同源 + 随机 token 已开启')
  let settingsOk = true
  try { JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) } catch (e) { settingsOk = e.code === 'ENOENT' }
  add('settings.json', settingsOk, settingsOk ? '可解析（损坏会自动从 .bak 恢复）' : '损坏且无备份, 已用默认值')
  const hs = coreHandshake()
  add('机器人核心', hs.ok, hs.ok ? (hs.warn || `协议 v${CORE_PROTOCOL} 对齐`) : hs.error)
  add('技能库 core/skills.js', fs.existsSync(path.join(__dirname, 'core', 'skills.js')), '')
  add('拟人化 core/humanize.js', !!humanizeStore, humanizeStore ? '' : '模块未同步, 经历流暂关')
  const aiUrl = validateAiBaseUrl(settings.aiBaseUrl, true)
  add('AI 接口地址', aiUrl.ok, aiUrl.ok ? (aiUrl.known ? '常用服务商白名单内' : '自定义域名（保存时已确认）') : aiUrl.error)
  add('AI 密钥', !settings.aiEnabled || !!settings.aiApiKey,
    settings.aiApiKey ? '已填（脱敏显示）' : '没填, 现在是基础模式')
  const tier = aiTierView()
  add('AI 模型档位', true, tier.score == null ? tier.note
    : `${tier.label}档(${tier.score}/${tier.max}) 间隔${tier.decisionIntervalMs / 1000}秒 自主权重${tier.autonomyWeight}${tier.stale ? '（已过期, 按中档）' : ''}`)
  let writable = true
  try { fs.accessSync(RUNTIME, fs.constants.W_OK) } catch { writable = false }
  add('运行目录可写', writable, writable ? '' : 'runtime 目录写不了, 日志/用量存不下')
  return { ok: checks.every(c => c.ok), version: PANEL_VERSION, protocol: CORE_PROTOCOL,
    checks, recentErrors: state.recentErrors.slice(-10), aiUsage: usageView() }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  try {
    if (!hostAllowed(req)) return json(res, 403, { ok: false, error: 'Host 不在白名单, 已拒绝（防 DNS 重绑定）' })
    if (!originAllowed(req)) return json(res, 403, { ok: false, error: '跨站请求已拒绝（Origin 不是本机面板）' })
    if (url.pathname.startsWith('/api/') && !tokenOk(req)) {
      return json(res, 401, { ok: false, error: '面板 token 不对或缺失, 刷新面板页面再试' })
    }
    if (url.pathname === '/api/settings' && req.method === 'GET') return json(res, 200, publicSettings(settings))
    if (url.pathname === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req)
      const key = cleanKey(body.aiApiKey)
      const oldKey = cleanKey(loadSettings().aiApiKey)
      const merged = mergeSettingsWhitelist(settings, body) // 白名单外字段(coreDir等)丢弃不落盘
      if (merged.settings.__aiBaseUrlError) {
        return json(res, 400, { ok: false, error: merged.settings.__aiBaseUrlError, needConfirm: true })
      }
      settings = merged.settings
      // 留空/脱敏/截断短密钥不覆盖完整真密钥
      if (!key || key.length < 20 || (oldKey.length >= 40 && key.length < oldKey.length / 2)) settings.aiApiKey = oldKey
      else settings.aiApiKey = key
      saveSettings(settings)
      if (merged.rejected.length) appendLog('settings 已忽略白名单外/不合法字段: ' + merged.rejected.join(','))
      return json(res, 200, { ok: true, settings: publicSettings(settings), rejected: merged.rejected })
    }
    if (url.pathname === '/api/selfcheck' && req.method === 'GET') return json(res, 200, selfCheck())
    if (url.pathname === '/api/export' && req.method === 'GET') {
      // 导出不含密钥与核心目录; 记忆为原始 memory.json + 本地 knowledge.json
      const pub = publicSettings(settings)
      delete pub.aiApiKey; delete pub.aiApiKeySet; delete pub.aiApiKeyLength; delete pub.coreDir
      return json(res, 200, { ok: true, app: 'BlockBuddy', version: PANEL_VERSION,
        exportedAt: new Date().toISOString(), settings: pub,
        memory: readJsonDoc(memFile()), knowledge: readJsonDoc(knowFile()),
        note: '导出不含 AI 密钥和核心目录, 导入后密钥需重新填' })
    }
    if (url.pathname === '/api/import' && req.method === 'POST') {
      const body = await readBody(req)
      if (body.confirm !== true) return json(res, 400, { ok: false, error: '导入会覆盖当前设置/记忆, 需要确认（confirm=true）' })
      const done = []
      if (body.settings && typeof body.settings === 'object') {
        const merged = mergeSettingsWhitelist(settings, { ...body.settings, confirmAiBaseUrl: body.confirmAiBaseUrl === true }) // 密钥/coreDir 不导入
        if (merged.settings.__aiBaseUrlError) return json(res, 400, { ok: false, error: merged.settings.__aiBaseUrlError, needConfirm: true })
        settings = merged.settings; saveSettings(settings); done.push('settings')
      }
      if (body.memory && typeof body.memory === 'object' && !Array.isArray(body.memory)) {
        writeJsonDocReplace(memFile(), body.memory); done.push('memory') // 原子写自带 .bak 备份
      }
      if (body.knowledge && typeof body.knowledge === 'object' && !Array.isArray(body.knowledge)) {
        const know = { ...body.knowledge }
        for (const k of defaultKnowledgeKeys()) delete know[k] // 默认锁定知识不被导入覆盖
        writeJsonDocReplace(knowFile(), know); done.push('knowledge')
      }
      if (!done.length) return json(res, 400, { ok: false, error: '导入文件里没有可导入的 settings/memory/knowledge' })
      appendLog('已导入配置: ' + done.join(',') + '（旧文件已备份 .bak）')
      return json(res, 200, { ok: true, imported: done, settings: publicSettings(settings) })
    }
    if (url.pathname === '/api/blueprints') return json(res, 200, { ok: true, blueprints: blueprintsLib.loadBlueprints().map(b => blueprintsLib.blueprintPreview(b)) })
    if (url.pathname === '/api/status') return json(res, 200, parseStatus())
    if (url.pathname === '/api/versions') return json(res, 200, await officialVersions(url.searchParams.get('refresh') === '1'))
    if (url.pathname === '/api/memory' && req.method === 'GET') return json(res, 200, { ok: true, memory: memoryEntries() })
    if (url.pathname === '/api/memory' && req.method === 'POST') {
      const { action, cat, entry, title, body } = await readBody(req)
      try {
        memoryMutate(action, cat, entry, title, body)
        return json(res, 200, { ok: true, memory: memoryEntries() })
      } catch (e) { appendLog('记忆修改失败: ' + e.message); return json(res, 400, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/start' && req.method === 'POST') {
      return startBot((err, msg) => err ? json(res, 400, { ok: false, error: err.message }) : json(res, 200, { ok: true, message: msg }), { explicit: true, source: 'frontend', caller: 'POST /api/start' })
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      return stopBot((err, msg) => json(res, 200, { ok: true, message: msg }))
    }
    if (url.pathname === '/api/command' && req.method === 'POST') {
      const { command } = await readBody(req)
      const allowed = /^(say .+|follow \S+|come \S+|stop|survival|jump|status|needs|travel -?\d+ -?\d+|goto -?\d+ -?\d+ -?\d+|skill (follow|come|goto|collect|mine|mine_system|craft|fight|flee|eat|equip|sleep|build|build_blueprint|organize|store|retrieve|pack|inspect_chest|collect_furnace|camp|go_home|hunt|smelt|develop|farm|travel|sneak|bridge|pillar|mark|places|route_record|route|wander|idle|stop) \{.*\})$/

      if (!allowed.test(command || '')) return json(res, 400, { ok: false, error: '指令不在白名单' })
      if (!state.botProc) return json(res, 400, { ok: false, error: '机器人没运行, 先启动' })
      sendCommand(command)
      return json(res, 200, { ok: true })
    }
    if (url.pathname === '/api/ai/test' && req.method === 'POST') {
      const body = await readBody(req)
      // 测试地址先过白名单/确认, 没确认的域名绝不发请求(防把密钥发到攻击者地址)
      if (body.aiBaseUrl) {
        const v = validateAiBaseUrl(body.aiBaseUrl, body.confirmAiBaseUrl === true)
        if (!v.ok) return json(res, 400, { ok: false, error: v.error, needConfirm: !!v.needConfirm })
        body.aiBaseUrl = v.url
      }
      const backup = { ...settings }
      if (body.aiBaseUrl) settings.aiBaseUrl = body.aiBaseUrl
      if (body.aiModel) settings.aiModel = cleanStr(body.aiModel, 128)
      const testKey = cleanKey(body.aiApiKey)
      if (testKey && testKey.length >= 20) settings.aiApiKey = testKey
      try {
        // API 接入 5 题自检: 一次请求答5题本地判分, 分强/中/弱并调间隔/自主权重/提示词
        const started = Date.now()
        const out = await aiChat(modelProbeMessages(), 30000, { temperature: 0, maxTokens: 700 })
        const graded = scoreModelProbe(out, Date.now() - started)
        const view = recordModelTier(graded)
        return json(res, 200, { ok: true,
          reply: `连接成功, 5题自检 ${view.label}档（${graded.score}/5）: 决策间隔${view.decisionIntervalMs / 1000}秒, 自主权重${view.autonomyWeight}` +
            (graded.reason ? '。' + graded.reason : ''),
          tier: view, checks: graded.checks })
      } catch (e) {
        const graded = { score: 0, max: 5, tier: 'weak', checks: [], latencyMs: null,
          reason: '接口超时/报错, 先按弱档约束并本地兜底自治: ' + e.message }
        const view = recordModelTier(graded)
        return json(res, 200, { ok: false, error: e.message, tier: view, checks: [] })
      } finally { settings = { ...backup, aiApiKey: settings.aiApiKey } }
    }

    if (url.pathname === '/api/ai/models' && req.method === 'POST') {
      const body = await readBody(req)
      const v = validateAiBaseUrl(body.aiBaseUrl || settings.aiBaseUrl, body.confirmAiBaseUrl === true)
      if (!v.ok) return json(res, 400, { ok: false, error: v.error, needConfirm: !!v.needConfirm })
      const key = cleanKey(body.aiApiKey) || settings.aiApiKey
      if (!key) return json(res, 400, { ok: false, error: '先填密钥，再点读取模型' })
      try {
        const r = await fetch(v.url + '/models', { headers: { Authorization: 'Bearer ' + key }, redirect: 'manual', signal: AbortSignal.timeout(20000) })
        if (!r.ok) return json(res, 200, { ok: false, error: '读取失败，接口返回 ' + r.status + '，可以手填模型名' })
        const data = await r.json()
        const ids = (data.data || []).map(m => m && m.id).filter(Boolean)
        const models = mergeModelList(v.url, ids)
        return json(res, 200, { ok: true, models, count: models.length })
      } catch (e) { return json(res, 200, { ok: false, error: '连不上接口，可以手填模型名' }) }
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
    // 静态面板(public 永远在代码目录; index.html 注入本次启动 token)
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
    const file = path.join(__dirname, 'public', rel)
    if (file.startsWith(path.join(__dirname, 'public')) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      let data = fs.readFileSync(file)
      if (rel === 'index.html') {
        data = Buffer.from(data.toString('utf8').replaceAll('__BLOCKBUDDY_TOKEN__', PANEL_TOKEN))
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/plain',
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      return res.end(data)
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('没找到这个页面')
  } catch (e) {
    recordError(`面板接口 ${req.method} ${url.pathname} 出错: ${e.message}`)
    json(res, 500, { ok: false, error: e.message })
  }
})
server.on('error', e => {
  if (e.code === 'EADDRINUSE') { console.log('面板已在运行(单实例), 本进程退出'); process.exit(0) }
  recordError('面板服务出错: ' + e.message)
})
if (IS_MAIN) {
  server.listen(PORT, '127.0.0.1', () => {
    // token 写 runtime 供 WPF 停止按钮调用 /api/stop; 文件只在本机, 已被 .gitignore 排除
    try { fs.writeFileSync(path.join(RUNTIME, 'panel-token.txt'), PANEL_TOKEN, { mode: 0o600 }) } catch (e) { recordError('面板 token 文件保存失败, WPF 停止按钮可能调不动面板: ' + e.message) }
    console.log(`BlockBuddy 方块伙伴面板: http://127.0.0.1:${server.address().port}`)
    limitProcessResources(process.pid, '面板')
  })
}

if (!IS_MAIN) module.exports = { splitSay, saySimilar, sayGate, proactiveSayCategory, proactiveSaySuppressed, noteSuppressedSay, suppressedSayPrompt, suppressedSays, cleanSay, recordChat, recentDialogueText, chatHistory, recentSays, PERSONALITY_SPEECH, detectSpeakEvent, aiChat, aiReply, chatSystemPrompt, decisionSystemPrompt, stateSummary, stateSummaryText, queryStateDetail, queryTopicForMessage, visibleEntities, visibleBlocks, bedFacts, woolAskBlocked, chatFactBlocked, shouldSkipModelDecision, parseDecision, nudgeMood, moodText, mood: () => ({ ...mood }), settings: () => settings,
  // 节七软件工程: 供隔离单测
  atomicWriteJson, readJsonWithBak, validateAiBaseUrl, mergeSettingsWhitelist, decisionFingerprint,
  rotateLogFile, recordError, recentErrors: () => state.recentErrors.slice(), usageView, selfCheck,
  isKnowledgeLocked, KNOWLEDGE_LOCKED_SOURCES, coreHandshake, syncSkillsHandshake, skillsHash, threeWayVersionHandshake, versionRecord, mergeModelList, ZHIPU_MODELS, hostAllowed, originAllowed, tokenOk, PANEL_TOKEN, CORE_PROTOCOL, server, resourceMask, spawnedDecision, auditFromLines,
  // 十一节: 供隔离单测
  validateSkillArgs, explicitChestGrantDecision, deriveSituation, situationBriefText, localFallbackDecision,
  applyAutonomyPolicy, knowledgeForSituation, knowledgeSummary, isPositionQuery, sleepCommandDecision, isMarkTravelCommand, playerInsistsTravel, positionReplyText, distToMark,
  canLaunch, startAuditLine, persistStopState, loadStopState, stopState: () => ({ intentionalStop: state.intentionalStop, stopping: state.stopping }), scoreModelProbe, modelTierProfile, modelProbeMessages, aiTierView, currentModelProfile, travelGateDecision, viaHealthDecision, heartbeatSinceStart, modeCommandDecision, modeGateDecision, botMode: () => botMode }
