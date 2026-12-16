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
  botName: 'BlockBuddy', ownerName: '',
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
    const s = { ...DEFAULTS, ...raw, behavior: { ...DEFAULTS.behavior, ...(raw.behavior || {}) } }
    // 旧版默认机器人名 Muse 迁移为软件名 BlockBuddy, 其他自定义名不动
    if (!s.botName || /^muse$/i.test(String(s.botName).trim())) s.botName = 'BlockBuddy'
    return s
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
async function aiChat (messages, timeoutMs = 30000) {
  if (!settings.aiApiKey) throw new Error('还没填云端 AI 密钥, 现在是基础模式')
  const base = (settings.aiBaseUrl || '').replace(/\/+$/, '')
  if (!/^https?:\/\//.test(base)) throw new Error('AI 接口地址不对, 要以 http:// 或 https:// 开头')
  if (/^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(base)) throw new Error('不支持本地运行 AI: 接口地址不能是本机地址, 请选云端服务商')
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
        body: JSON.stringify({ model: settings.aiModel, messages, temperature: 0.8, max_tokens: 1200 }),
        signal: ctrl.signal
      })
      const text = await res.text()
      if (res.status === 429 || res.status >= 500) { lastErr = new Error(`AI 接口限流/繁忙 ${res.status}, 退避重试`); continue }
      if (!res.ok) throw new Error(`AI 接口返回 ${res.status}: ${text.slice(0, 160)}`)
      const data = JSON.parse(text)
      const msg = data.choices && data.choices[0] && data.choices[0].message
      const out = msg && (msg.content || msg.reasoning_content)
      if (!out || !String(out).trim()) { lastErr = new Error('AI 回复为空, 重试'); continue }
      return String(out).trim()
    } catch (e) {
      if (e.name === 'AbortError') { lastErr = new Error('AI 接口超时, 重试'); continue }
      if (/AI 接口返回/.test(e.message)) throw e
      lastErr = new Error('AI 接口连不上: ' + e.message)
    } finally { clearTimeout(timer) }
  }
  throw lastErr || new Error('AI 接口无回复')
}
function personalityText () {
  return (PERSONALITIES[settings.personality] || PERSONALITIES.playful) +
    (settings.personalityCustom ? ' 玩家自定义: ' + settings.personalityCustom : '')
}
// ---------- 长期记忆 (与 WPF 记忆页共用 coreDir/memory.json + knowledge.json) ----------
// 机器人自己学到的默默记, 记忆页给主人看和管; AI 决策时注入相关记忆摘要。
function memFile () { return path.join(settings.coreDir, 'memory.json') }
function knowFile () { return path.join(settings.coreDir, 'knowledge.json') }
function readJsonDoc (file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || {} } catch { return {} }
}
function writeJsonDoc (file, doc) {
  try { if (fs.existsSync(file) && !fs.existsSync(file + '.bak-memorypage')) fs.copyFileSync(file, file + '.bak-memorypage') } catch {}
  fs.writeFileSync(file, JSON.stringify(doc, null, 2))
}
function memoryEntries () {
  const mem = readJsonDoc(memFile())
  const know = readJsonDoc(knowFile())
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
    ...Object.keys(know).sort().map(k => { const v = know[k]; const o = v && typeof v === 'object' ? v : { text: String(v) }; return { source: 'knowledge', index: -1, refKey: k, title: k, body: String(o.text || ''), meta: o.source === 'official' ? '官方知识' : o.source === 'community' ? '社区技巧' : '知识库' } }),
    ...rev('taught', () => '玩家教的')
  ]
  return { players, places, lessons: rev('lessons', () => ''), plans: rev('plans', e => e.from || ''), knowledge }
}
function knowledgeSummary () {
  try {
    const know = readJsonDoc(knowFile())
    const pick = ['饥饿','第一天流程','工具等级','光照','挖矿层','鱼骨矿道','床','盾牌']
    return pick.filter(k => know[k]).map(k => { const v = know[k]; return k + ': ' + String(v && typeof v === 'object' ? v.text : v).slice(0, 70) }).join('；')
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
    for (const e of arr('lessons').slice(-5)) parts.push('教训: ' + String(e.text || '').slice(0, 60))
    const plans = arr('plans')
    if (plans.length) parts.push('最近计划: ' + String(plans[plans.length - 1].text || '').slice(0, 80))
    for (const e of arr('taught').slice(-5)) parts.push('玩家教过: ' + String(e.text || '').slice(0, 60))
    return parts.slice(0, 24).join('；')
  } catch { return '' }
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
      know[title] = { text: body, source: 'community', url: '' }; writeJsonDoc(knowFile(), know); return
    } else throw new Error('未知记忆分类')
  } else if (action === 'update' || action === 'delete') {
    if (!entry || !entry.source) throw new Error('先选一条记忆')
    const src = entry.source, idx = Number(entry.index)
    if (src === 'knowledge') {
      if (action === 'delete') delete know[entry.refKey]
      else {
        if (!title || !body) throw new Error('知识点和内容都要填')
        const prev = know[entry.refKey]
        if (title !== entry.refKey) delete know[entry.refKey]
        know[title] = prev && typeof prev === 'object' ? { ...prev, text: body } : { text: body, source: 'community', url: '' }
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
  'sleep{}夜里放床睡觉跳夜设重生点(全员睡才跳夜,有玩家先聊天确认,没床才躲夜;白天优先集羊毛做床)', 'build{blueprint:"shelter|house",confirmedByUser} shelter临时遮挡不算家/house固定家(已有家不建第二个,没家先聊天确认)',
  'organize{}整理背包(合并分区,满了自动存箱)', 'store{item,count}或{allMaterials:true}把材料存进自己的箱子并记住内容',
  'retrieve{item,count}按记忆去箱子取物', 'hunt{count}打猎找食物(保命+稳定食物第一)', 'smelt{item,count}熔炉冶炼', 'develop{target,minutes}阶段发育石->铁->钻石(保命/食物储备16+32/夜躲)', 'farm{}农场收作物补种+动物繁殖', 'travel{x,z,minutes}边发育边赶路(身上熟食<16禁止远行先储备,遇水坐船,夜躲)', 'sneak{seconds,forward}潜行防边缘掉落', 'bridge{distance,dx,dz}搭路垫脚过沟', 'pillar{height}垫脚上高', 'mark{name,category,note}标记多基地地点', 'places{query}查地点问路', 'route_record{name,action}记录路线路径点', 'route{name}按记忆路线复走地狱交通', 'wander{}探索', 'idle{}待机', 'stop{}停下'
].join('; ')
const SKILL_NAMES = new Set(['follow', 'come', 'goto', 'collect', 'mine', 'craft', 'fight', 'flee', 'eat', 'sleep', 'build', 'organize', 'store', 'retrieve', 'hunt', 'smelt', 'develop', 'farm', 'travel', 'sneak', 'bridge', 'pillar', 'mark', 'places', 'route_record', 'route', 'wander', 'idle', 'stop'])
let lastSkillResults = [] // 执行结果反馈给下一次决策
function structuredState () {
  // 优先用机器人核心每5秒输出的结构化 [state] {...}; 没有就退回心跳拼凑
  const lines = tailFile(state.logFile, 8000)
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/\[state\]\s*(\{.*\})/)
    if (m) { try { return JSON.parse(m[1]) } catch {} }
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
  return lastSkillResults
}
function parseDecision (out) {
  const m = out.match(/\{[\s\S]*\}/)
  if (m) {
    try {
      const d = JSON.parse(m[0])
      return {
        reply: String(d.say || '').slice(0, 180),
        skill: SKILL_NAMES.has(d.skill) ? d.skill : '',
        args: (d.args && typeof d.args === 'object') ? d.args : {}
      }
    } catch {}
  }
  return { reply: out.replace(/\s+/g, ' ').slice(0, 180), skill: '', args: {} }
}
function cookedReserve () {
  const inv = (structuredState() || {}).inventory || {}
  return Object.entries(inv).filter(([n]) => /^(cooked_|bread|baked_potato)/.test(n))
    .reduce((sum, [, c]) => sum + c, 0)
}
function dispatchSkill (skill, args) {
  if (!skill) return
  // 硬规则: 食物储备没补起来(身上熟食>=16)不许赶路远行, AI 选 travel 也拦截改采食储备
  if (skill === 'build' && args && args.blueprint === 'house') {
    const mem = readJsonDoc(memFile()); const b = settings.behavior || {}
    const places = Array.isArray(mem.places) ? mem.places : []
    const hasHome = !!((mem.home && mem.home.x != null) || mem.homeConfirmed ||
      places.some(x => x && /^(家|固定家|home)$/i.test(String(x.name || ''))) ||
      (b.homeX !== '' && b.homeX != null && b.homeZ !== '' && b.homeZ != null))
    if (hasHome) {
      appendLog('家规则拦截 build house: 已有家标记, 不建第二个家')
      skill = 'idle'; args = {}
    } else if (!args.confirmedByUser) {
      appendLog('家规则拦截 build house: 没家先聊天确认选址')
      skill = 'idle'; args = {}
    }
  }
  if (skill === 'travel' && cookedReserve() < 16) {
    appendLog(`储备门槛拦截 travel: 身上熟食${cookedReserve()}/16, 改 develop 采食储备`)
    skill = 'develop'; args = { target: 'stone', minutes: 4 }
  }
  sendCommand(`skill ${skill} ${JSON.stringify(args || {})}`)
}
function decisionSystemPrompt () {
  return `你是 Minecraft 陪玩机器人 ${settings.botName}。性格: ${personalityText()}
规矩: 保命第一(血低/夜晚怪多先 flee/eat/sleep); 食物储备硬规则: 身上熟食<16 不许 travel 远行, 先 hunt/develop 在附近采食烤熟储备, 食物箱储备32; 潜行防掉落/搭路垫脚过沟上高用 sneak/bridge/pillar; 家规则: 已有家标记就不再建第二个家, 回现有家维护/扩建需用户同意; 没家才选址且先聊天确认; build shelter 只是临时遮挡不算家; 多基地标记: 玩家说标记生电基地/生存基地/农场/刷怪塔等用 mark 记名称坐标类别备注, 问路用 places 查, 赶路选目标地点; 地狱路线: 跟随玩家走地狱交通时 route_record 记录路径点/传送门/维度, 下次 route 复走, 装备储备不够不单独走地狱, 不惹猪灵避岩浆; 求助直接喊玩家名字; 不破坏建筑、不拿别人东西、不攻击玩家; 没人时不要说话(say 留空)。
你只做高层决策: 从技能库选一个技能, 本地会连续执行, 你不用管走路细节。技能库: ${SKILL_CATALOG}。
只输出 JSON: {"say":"要说的话或空","skill":"技能名或空","args":{}}。标记地点 ${settings.behavior.markX},${settings.behavior.markZ}: 储备达标(身上熟食>=16)后边发育边 travel 过去, 遇水坐船, 到附近停下不建房。
你的长期记忆: ${memorySummary() || '（暂无）'}。按记忆里的玩家规矩和教训做事，学习默默进行不要汇报。\n知识库(官方规则为准, 社区技巧为辅): ${knowledgeSummary()}`
}
async function aiReply (player, message) {
  const sys = decisionSystemPrompt() +
    `\n你的结构化状态: ${JSON.stringify(structuredState())}\n最近技能结果: ${JSON.stringify(collectSkillResults())}`
  const out = await aiChat([
    { role: 'system', content: sys },
    { role: 'user', content: `玩家 ${player} 说: ${message}` }
  ])
  const d = parseDecision(out)
  return { reply: d.reply, action: d.skill, args: d.args }
}
// 周期决策: 每 8 秒看一次结构化状态选技能; AI 思考期间本地技能照常执行, 身体不停。
// 同一技能 20 秒内不重复下发(本地还在执行), 避免打断连续动作。
let deciding = false, lastDispatch = { skill: '', at: 0 }
setInterval(async () => {
  if (deciding || !state.botProc || !settings.aiEnabled || !settings.aiApiKey) return
  const st = parseStatus()
  if (!st.spawned) return
  deciding = true
  try {
    const sys = decisionSystemPrompt() +
      `\n你的结构化状态: ${JSON.stringify(structuredState())}\n最近技能结果: ${JSON.stringify(collectSkillResults())}` +
      `\n根据状态决定下一步: 饿了 eat, 夜晚 sleep, 有怪 fight/flee, 缺材料 collect/mine/craft, 背包乱或快满 organize, 材料多 store 存箱子, 需要箱子里的东西 retrieve(看状态 chests 里记的内容), 没事 wander 或跟随玩家。正在执行的技能没出问题就 skill 留空别打断。`
    const out = await aiChat([
      { role: 'system', content: sys },
      { role: 'user', content: '现在该做什么? 只输出 JSON。' }
    ], 15000)
    const d = parseDecision(out)
    if (d.reply && structuredState().players && structuredState().players.length) sendCommand('say ' + d.reply)
    if (d.skill && !(d.skill === lastDispatch.skill && Date.now() - lastDispatch.at < 20000)) {
      dispatchSkill(d.skill, d.args)
      lastDispatch = { skill: d.skill, at: Date.now() }
      appendLog(`AI 决策技能: ${d.skill} ${JSON.stringify(d.args)}`)
    }
  } catch (e) {
    appendLog('AI 周期决策失败, 本地技能继续执行: ' + e.message)
  } finally { deciding = false }
}, 8000)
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
    extractMemory(m[1], msg) // 原话留在聊天日志, 重要内容提炼进长期记忆
    const addressed = msg.includes(settings.botName) || /[?？]|计划|我们|帮|怎么|需要|去|来|跟/.test(msg)
    if (!addressed || Date.now() - lastAiAt < cooldown) continue
    lastAiAt = Date.now()
    try {
      const { reply, action, args } = await aiReply(m[1], msg)
      if (reply) sendCommand('say ' + reply)
      if (action) { // AI 只选技能, 本地技能库连续执行
        if ((action === 'follow' || action === 'come') && !args.player) args.player = m[1]
        dispatchSkill(action, args)
        lastDispatch = { skill: action, at: Date.now() }
      }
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
  // 直连只支持到 26.1 (Mineflayer testedVersions), 其余版本自动开翻译工具
  const DIRECT = ['1.8.8','1.9.4','1.10.2','1.11.2','1.12.2','1.13.2','1.14.4','1.15.2','1.16.5','1.17.1','1.18.2','1.19','1.19.2','1.19.3','1.19.4','1.20.1','1.20.2','1.20.4','1.20.6','1.21.1','1.21.3','1.21.4','1.21.5','1.21.6','1.21.8','1.21.9','1.21.11','26.1']
  if (!DIRECT.includes(settings.serverVersion) && !settings.useViaProxy) {
    settings.useViaProxy = true
    appendLog(settings.serverVersion + ' 需要翻译工具, 已自动打开')
  }
  coreBotAlive((alive, pid) => {
    if (alive) return cb(new Error(`已有机器人在运行（旧双击启动, pid ${pid}）, 先停掉它再用面板启动, 避免同名顶号`))
    const launch = () => {
      const env = {
        ...process.env,
        MC_HOST: settings.useViaProxy ? '127.0.0.1' : settings.serverHost,
        MC_PORT: String(settings.useViaProxy ? settings.viaProxyPort : settings.serverPort),
        MC_VERSION: settings.useViaProxy ? '26.1' : settings.serverVersion, MC_USERNAME: settings.botName || 'BlockBuddy',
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
      appendLog(`面板启动机器人 ${settings.botName}`) // 隐私: 日志不写服务器地址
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
    try { fs.writeFileSync(VERSION_CACHE, JSON.stringify(cache, null, 2)) } catch {}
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
    if (url.pathname === '/api/versions') return json(res, 200, await officialVersions(url.searchParams.get('refresh') === '1'))
    if (url.pathname === '/api/memory' && req.method === 'GET') return json(res, 200, { ok: true, memory: memoryEntries() })
    if (url.pathname === '/api/memory' && req.method === 'POST') {
      const { action, cat, entry, title, body } = await readBody(req)
      try {
        memoryMutate(action, cat, entry, title, body)
        return json(res, 200, { ok: true, memory: memoryEntries() })
      } catch (e) { return json(res, 400, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/start' && req.method === 'POST') {
      return startBot((err, msg) => err ? json(res, 400, { ok: false, error: err.message }) : json(res, 200, { ok: true, message: msg }))
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      return stopBot((err, msg) => json(res, 200, { ok: true, message: msg }))
    }
    if (url.pathname === '/api/command' && req.method === 'POST') {
      const { command } = await readBody(req)
      const allowed = /^(say .+|follow \S+|come \S+|stop|survival|jump|status|needs|travel -?\d+ -?\d+|goto -?\d+ -?\d+ -?\d+|skill (follow|come|goto|collect|mine|craft|fight|flee|eat|sleep|build|organize|store|retrieve|hunt|smelt|develop|farm|travel|sneak|bridge|pillar|mark|places|route_record|route|wander|idle|stop) \{.*\})$/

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
