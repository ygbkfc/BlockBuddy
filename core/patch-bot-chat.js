const fs = require('fs')
const f = process.env.BLOCKBUDDY_BOT_JS || require('path').join(__dirname, 'bot.js')
let t = fs.readFileSync(f, 'utf8')
if (!t.includes('sayCatAt')) fs.copyFileSync(f, f + '.bak-chatfix') // 已打过说话补丁就别用新版覆盖旧备份
const rep = (a, b) => { if (!t.includes(a)) console.log('MISS', a.slice(0, 60)); t = t.split(a).join(b) }
rep('memory.lastSpawnGreetAt = Date.now(); saveMemory()',
  'memory.lastSpawnGreetAt = Date.now(); memory.greetedAt = memory.greetedAt || {}; others.forEach(n => memory.greetedAt[n] = Date.now()); saveMemory()')
rep('if (/在干嘛|干什么/.test(msg) && mentionsMe) {', 'if (/在干嘛|干什么|做什么/.test(msg)) {')
rep("if (/你好|hello|hi/.test(low) && mentionsMe) { reply(`你好 ${player}，我是 Muse，喊我跟着你、过来、停下、去坐标、自己玩都行`); return }",
  "if (/你是谁|你叫什么|介绍一下你/.test(msg)) { reply(`你好 ${player}，我是 BlockBuddy 方块伙伴，AI陪玩机器人，我会自己生存发育，也能陪你们玩、聊天、跟随帮忙`); return }\n  if (/你好|hello|hi/.test(low)) { reply(`你好 ${player}，我是 BlockBuddy 方块伙伴，AI陪玩机器人。喊我跟着你、过来、停下、去坐标、自己玩都行，你在干嘛呀`); return }")
rep('sayGame(`你好 ${name}，我是 Muse，我在自己生存学习，你在干嘛呀`, true)',
  'sayGame(`你好 ${name}，我是 BlockBuddy 方块伙伴，AI陪玩机器人，我在自己生存学习，你在干嘛呀`, true)')
rep('if (Date.now() - (memory.greetedAt[name] || 0) < 4 * 3600000)',
  'if (Date.now() - Math.max(memory.greetedAt[name] || 0, memory.lastSpawnGreetAt || 0) < 4 * 3600000)')
const aiCode = `
const aiChatCooldown = {}
async function aiChatReply (player, msg, reply) {
  if (Date.now() - (aiChatCooldown[player] || 0) < 10000) return
  aiChatCooldown[player] = Date.now()
  try {
    const s = JSON.parse(require('fs').readFileSync(process.env.BLOCKBUDDY_SETTINGS || require('path').join(__dirname, '..', 'settings.json'), 'utf8'))
    if (!s.aiEnabled || !s.aiApiKey) throw new Error('ai off')
    const key = String(s.aiApiKey).replace(/[\\s\\u0000-\\u001F\\u007F]/g, '')
    const res = await fetch(String(s.aiBaseUrl).replace(/\\/$/, '') + '/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: s.aiModel, max_tokens: 120, messages: [
        { role: 'system', content: '你是 BlockBuddy 方块伙伴，Minecraft AI陪玩机器人。像真人随口聊天: 一两句短中文接玩家话题, 偶尔调皮, 不要自我介绍不要汇报状态不要模板话。只输出人话纯文本, 绝不输出JSON/代码/markdown。怪物物品全中文名(phantom=幻翼,creeper=苦力怕)，不夹英文。当前状态:' + statusText() },
        { role: 'user', content: player + '说: ' + msg }
      ] })
    })
    const j = await res.json()
    const text = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content
    if (!text) throw new Error('empty ai reply')
    reply(cleanChatText(text))
  } catch (e) {
    slog('[AI聊天] 云端回复失败用本地兜底', e.message)
    reply(['在呢 ' + player + ', 刚忙着发育, 你那边怎么样', player + ' 我听着呢, 说吧', '嗯嗯, 我在, 你想干嘛'][Math.floor(Math.random() * 3)])
  }
}
`
if (!t.includes('aiChatReply')) rep("bot.on('chat', (player, message) => {", aiCode + "\nbot.on('chat', (player, message) => {")
rep("if (mentionsMe) reply('在呢，我能听懂：跟着我、过来、停下、去 x z、自己玩、建房子、打怪、你在哪')",
  'if (mentionsMe || /[?？]|吗|呢$/.test(msg)) aiChatReply(player, msg, reply)')
const suff = `
setInterval(async () => {
  try {
    if (!bot.entity) return
    const feet = bot.entity.position.floored()
    const head = bot.blockAt(feet.offset(0, 1, 0))
    const solid = b => b && !['air','cave_air','water','lava'].includes(b.name) && b.boundingBox === 'block'
    if (solid(head)) {
      slog('[窒息脱困] 头顶有方块', head.name, posStr(bot.entity.position))
      try { bot.pathfinder.setGoal(null) } catch {}
      bot.clearControlStates()
      try { await bot.dig(head) } catch {}
      bot.setControlState('jump', true); bot.setControlState('forward', true)
      setTimeout(() => bot.clearControlStates(), 900)
    }
  } catch {}
}, 1000)
`
if (!t.includes('[窒息脱困]')) rep("bot.on('playerJoined'", suff + "\nbot.on('playerJoined'")

const cleanHelper = `
function cleanChatText (text) {
  let s = String(text || '').replace(/\x60\x60\x60(?:json)?/gi, '').trim()
  const m = s.match(/"say"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"/)
  if (m) { try { s = JSON.parse('"' + m[1] + '"') } catch { s = m[1] } }
  s = s.split(/"\\s*,\\s*"(?:skill|args|action)"?/)[0]
    .replace(/[{}\\[\\]\\x60]/g, '').replace(/"?(?:skill|args)"?\\s*:.*$/i, '')
    .replace(/^"+|"+$/g, '').replace(/\\s+/g, ' ').trim()
  return s.slice(0, 180)
}
`
if (!t.includes('function cleanChatText')) rep("const aiChatCooldown = {}", cleanHelper + "\nconst aiChatCooldown = {}")
rep("reply(String(text).slice(0, 180))", "reply(cleanChatText(text))")
rep("const reply = t => { try { bot.chat(t) } catch {}; console.log('[bot] 游戏里回复:', t) }",
  "const reply = t => { const c = cleanChatText(t); if (!c) return; try { bot.chat(c) } catch {}; console.log('[bot] 游戏里回复:', c) }")
rep("try { bot.chat(text) } catch {}\n  slog('游戏里说:', text)",
  "const clean = cleanChatText(text); if (!clean) return false\n  try { bot.chat(clean) } catch {}\n  slog('游戏里说:', clean)")
rep("if (cmd === 'say') bot.chat(rest.join(' '))",
  "if (cmd === 'say') { const c = cleanChatText(rest.join(' ')); if (c) bot.chat(c) }")


rep("简短中文回复玩家，不要说自己是Claude/Muse。当前状态:",
  "像真人随口聊天: 一两句短中文接玩家话题, 偶尔调皮, 不要自我介绍不要汇报状态不要模板话。只输出人话纯文本, 绝不输出JSON/代码/markdown。怪物物品全中文名(phantom=幻翼,creeper=苦力怕)，不夹英文。当前状态:")
rep("reply('在呢 ' + player + '，我是 BlockBuddy 方块伙伴，AI陪玩机器人，我在自己生存发育，你在干嘛呀')",
  "reply(['在呢 ' + player + ', 刚忙着发育, 你那边怎么样', player + ' 我听着呢, 说吧', '嗯嗯, 我在, 你想干嘛'][Math.floor(Math.random() * 3)])")

// ---- 说话模板触发源治理 (2026-12-17): 没人不生成不刷日志, 同类10分钟只说一次 ----
// 玩家提问回复(reply/aiChatReply)不走 sayGame, 不受影响, 不会把聊天改哑。
if (!t.includes('sayCatAt')) {
  rep(`function sayGame (text, force) {
  if (!onlineOthers().length) { slog('没人在线，不对空气说话:', text); return false }
  const now = Date.now()
  if (!force && now - lastSayAt < 30000) { slog('聊天节流，跳过汇报:', text); return false }
  lastSayAt = now`,
  `const sayCatAt = {}
function sayCategory (text) {
  const s = String(text || '')
  if (/被挡住|不能挖|帮我开一下/.test(s)) return 'blocked'
  if (/羊毛/.test(s)) return 'wool'
  if (/饿|饥饿|找吃|食物|吃的/.test(s)) return 'food'
  if (/天黑|睡觉|睡一觉|跳夜|放床|床放好/.test(s)) return 'sleep'
  if (/生存学习|保命第一|自己生存|先发育/.test(s)) return 'survival'
  return 'exact:' + s.replace(/[\\s，。！？!?、,.…~～]/g, '')
}
function sayGame (text, force, key) {
  const now = Date.now()
  const cat = key || sayCategory(text)
  const exact = 'exact:' + String(text || '').replace(/[\\s，。！？!?、,.…~～]/g, '')
  if (now - (sayCatAt[cat] || 0) < 600000) return false // 同类10分钟只说一次, 静默不刷日志
  if (!force && cat !== exact && now - (sayCatAt[exact] || 0) < 600000) return false
  sayCatAt[cat] = now; sayCatAt[exact] = now // 先记账: 没人时的尝试也进冷却, 不反复生成
  if (!onlineOthers().length) return false // 没人静默, 不对空气说话也不刷日志
  if (!force && now - lastSayAt < 30000) return false
  lastSayAt = now`)
  // 生存学习模板句: 进生存模式不再主动汇报, 有玩家时打招呼已覆盖
  rep(`if (Date.now() - (memory.lastSurvivalSayAt || 0) > 1800000) { memory.lastSurvivalSayAt = Date.now(); saveMemory(); sayGame('我自己生存学习啦：保命第一，找吃的做床，没定好家地点先不建房', true) }`,
    `if (Date.now() - (memory.lastSurvivalSayAt || 0) > 1800000) { memory.lastSurvivalSayAt = Date.now(); saveMemory() } // 不再主动发模板汇报`)
  // 随机模板4句: 整段删除, 改为纯事件驱动说话(危险/完成/睡觉/求助等真实事件才说)
  rep(`      if (Date.now() - lastChatAt > 180000) {
        lastChatAt = Date.now()
        sayGame(['我自己生存中，保命第一', '我在找吃的和羊毛做床', '附近有怪我来打', '没定家地点先不建房，我先发育'][Math.floor(Math.random() * 4)])
      }`,
    `      // 随机模板句已删: 没事件不说话, 只在真实事件时说一句`)
  // 恢复自主模板句删除
  rep(`    sayGame('我继续自己生存学习啦')\n`, '')
  // needs 需求句: 没人不生成(不算需求不打日志), 同类10分钟一次(原2分钟)
  rep(`function expressNeeds (force) {
  const now = Date.now()
  if (!force && now - lastNeedSay < 120000) return`,
  `function expressNeeds (force) {
  const now = Date.now()
  if (!force && now - lastNeedSay < 600000) return
  if (!force && !onlineOthers().length) { lastNeedSay = now; return } // 没人不生成需求句, 尝试记账防反复触发`)
}

// ---- 标记点/位置询问单通道 (2026-12-17): server快速通道独家派发+回复(坐标/距标记点/储备),
// bot.js 不抢答、不让AI乱承诺; 「Block buddy」带空格也算喊它。
if (!t.includes('标记点/位置询问单通道')) {
  rep("const mentionsMe = low.includes('blockbuddy') || low.includes('muse')",
    "const mentionsMe = low.replace(/\\s+/g, '').includes('blockbuddy') || low.includes('muse') // 标记点/位置询问单通道")
  rep("  if (/你是谁|你叫什么|介绍一下你/.test(msg)) {",
    "  if (/到哪|你在哪|在哪了|你来了没有|来了没|报位置|报坐标/.test(msg)) return // server快速通道回坐标+距标记点, 这里不抢答\n" +
    "  if (/(来|去|到|往|出发|赶).{0,6}标记(点|地点)?/.test(msg) && !/标记(这里|这儿|一下)/.test(msg)) return // server快速通道派travel/报储备, 这里不嘴上承诺\n" +
    "  if (/你是谁|你叫什么|介绍一下你/.test(msg)) {")
}

// ---- 有床不问羊毛 (2026-12-17): 需求生成只看羊毛数, 营地已有床还问羊毛/编床在地牢 ----
// 真实状态判定: 背包有床/32格内有床方块/记忆营地或家/箱子有床 任一成立 = 有床, 不生成羊毛需求。
if (!t.includes('[hasKnownBed]')) {
  rep("function currentNeeds () {",
`function hasKnownBed () { // [hasKnownBed] 有床不问羊毛, 聊天只说真实状态不编造
  try {
    if (invItem(/_bed$/)) return true
    if (typeof findBedBlock === 'function' && bot.registry && findBedBlock()) return true
    if (memory && memory.campBed && memory.campBed.x != null) return true
    const places = (memory && memory.places) || []
    if (places.some(p => p && (p.category === 'bed' || (p.bed && p.bed.x != null)))) return true // 备注写床不算真有床
    const chests = (memory && memory.chests) || []
    if (chests.some(c => c && c.items && Object.keys(c.items).some(n => /_bed$/.test(n) && c.items[n] > 0))) return true
  } catch {}
  return false
}
function currentNeeds () {`)
  rep("if (woolCount() < 3) needs.push('谁有羊毛吗，我想做床睡觉保存重生点')",
    "if (woolCount() < 3 && !hasKnownBed()) needs.push('谁有羊毛吗，我想做床睡觉保存重生点') // [hasKnownBed] 有床不问羊毛")
}

// [hasKnownBed-v2] 营地备注写"床"不等于真有床(营地扫床0): 只认结构化床坐标/床地点
if (!t.includes('[hasKnownBed-v2]')) {
  rep("    const places = (memory && memory.places) || []\n    if (places.some(p => p && (/survival_base|home/.test(String(p.category || '')) || /床/.test(String(p.note || ''))))) return true",
    "    if (memory && memory.campBed && memory.campBed.x != null) return true // [hasKnownBed-v2]\n    const places = (memory && memory.places) || []\n    if (places.some(p => p && (p.category === 'bed' || (p.bed && p.bed.x != null)))) return true // 备注写床不算真有床")
}


// ---- 骂+问合并一句/状态不报坐标/喊睡觉单通道 (2026-12-20截图牛头不对马嘴) ----
if (!t.includes('publicStatusText')) {
  rep("function statusText () {",
`function publicStatusText () { // 状态汇报不报坐标/听过谁/赶路目标坐标
  return \`血量 \${bot.health == null ? '?' : Math.round(bot.health)} 饥饿 \${bot.food == null ? '?' : Math.round(bot.food)}\${following ? \` 跟随 \${following}\` : ''}\${travelOn ? ' 赶路中' : ''}\${survivalOn ? ' 生存模式' : ''}\`
}
function statusText () {`)
}
if (!t.includes('骂+其他问题')) {
  rep("const reply = t => { const c = cleanChatText(t); if (!c) return; try { bot.chat(c) } catch {}; console.log('[bot] 游戏里回复:', c) }",
`const reply = t => { let c = cleanChatText(t); if (!c) return
    // 骂+其他问题: 先答问题再带回骂合并一句(共享冷却), 不与skills回骂连发; 骂+在干嘛/状态由skills合并答
    if (/(你他妈|他妈的你|操你|草你|肏你|日你|干你娘|你妈的|尼玛|草泥马|超你妈|操你妈|草你妈|肏你妈|二瘤子|瘤子|二流子|二愣子|愣子|憨批|瓜娃子|龟儿子|狗日的|妈卖批|扑街|你大爷的|傻子|二傻子|傻瓜|傻蛋|傻帽|傻缺|傻叉|傻逼|傻比|傻币|傻屄|沙比|煞笔|傻b|(?<![a-z])sb(?![a-z])|蠢货|蠢猪|蠢驴|蠢蛋|蠢材|蠢逼|蠢b|笨蛋|笨猪|你真笨|你好笨|废物|废柴|废人|饭桶|窝囊废|没用的东西|没用玩意|狗东西|狗玩意|猪狗不如|畜生|牲口|王八蛋|混蛋|混账|白痴|智障|脑残|弱智|低能儿|没脑子|没长脑子|脑子有病|脑子进水|猪脑子|滚蛋|滚犊子|去死|找死|不要脸|贱人|贱货|贱逼|婊子|人渣|败类|你个垃圾|垃圾玩意|垃圾东西|垃圾人|臭垃圾|你真垃圾|你好垃圾)/i.test(msg.toLowerCase()) &&
        !/在干嘛|干什么|做什么|状态怎么样|你状态/.test(msg) && !(bot.health <= 6)) {
      const map = bot.__lastInsultReplyAt || (bot.__lastInsultReplyAt = new Map())
      if (Date.now() - (map.get(player) || 0) >= 6000 && !/你他妈|废物先管好/.test(c)) { c += ', 你他妈先骂的, 有本事比挖矿'; map.set(player, Date.now()) }
    }
    try { bot.chat(c) } catch {}; console.log('[bot] 游戏里回复:', c) }`)
  // 在干嘛: 骂时skills合并答这里不抢; 不骂只报活动+血饥饿不报坐标
  t = t.replace(/reply\(travelOn \? `我在赶路去 [^`]*` : `我在自己生存，\$\{statusText\(\)\}`\); return/,
    "if (/(你他妈|他妈的你|操你|草你|肏你|日你|干你娘|你妈的|尼玛|草泥马|超你妈|操你妈|草你妈|肏你妈|二瘤子|瘤子|二流子|二愣子|愣子|憨批|瓜娃子|龟儿子|狗日的|妈卖批|扑街|你大爷的|傻子|二傻子|傻瓜|傻蛋|傻帽|傻缺|傻叉|傻逼|傻比|傻币|傻屄|沙比|煞笔|傻b|(?<![a-z])sb(?![a-z])|蠢货|蠢猪|蠢驴|蠢蛋|蠢材|蠢逼|蠢b|笨蛋|笨猪|你真笨|你好笨|废物|废柴|废人|饭桶|窝囊废|没用的东西|没用玩意|狗东西|狗玩意|猪狗不如|畜生|牲口|王八蛋|混蛋|混账|白痴|智障|脑残|弱智|低能儿|没脑子|没长脑子|脑子有病|脑子进水|猪脑子|滚蛋|滚犊子|去死|找死|不要脸|贱人|贱货|贱逼|婊子|人渣|败类|你个垃圾|垃圾玩意|垃圾东西|垃圾人|臭垃圾|你真垃圾|你好垃圾)/i.test(msg.toLowerCase())) return; reply(travelOn ? '我在赶路安家' : `我在自己生存发育，${publicStatusText()}`); return")
  rep("reply(`我在 ${statusText()}`); return",
    "if (/(你他妈|他妈的你|操你|草你|肏你|日你|干你娘|你妈的|尼玛|草泥马|超你妈|操你妈|草你妈|肏你妈|二瘤子|瘤子|二流子|二愣子|愣子|憨批|瓜娃子|龟儿子|狗日的|妈卖批|扑街|你大爷的|傻子|二傻子|傻瓜|傻蛋|傻帽|傻缺|傻叉|傻逼|傻比|傻币|傻屄|沙比|煞笔|傻b|(?<![a-z])sb(?![a-z])|蠢货|蠢猪|蠢驴|蠢蛋|蠢材|蠢逼|蠢b|笨蛋|笨猪|你真笨|你好笨|废物|废柴|废人|饭桶|窝囊废|没用的东西|没用玩意|狗东西|狗玩意|猪狗不如|畜生|牲口|王八蛋|混蛋|混账|白痴|智障|脑残|弱智|低能儿|没脑子|没长脑子|脑子有病|脑子进水|猪脑子|滚蛋|滚犊子|去死|找死|不要脸|贱人|贱货|贱逼|婊子|人渣|败类|你个垃圾|垃圾玩意|垃圾东西|垃圾人|臭垃圾|你真垃圾|你好垃圾)/i.test(msg.toLowerCase())) return; reply(`我在自己生存，${publicStatusText()}`); return")
  rep("当前状态:' + statusText() }",
    "当前状态:' + publicStatusText() + '。玩家先骂才可回骂且先答问题合并一句不连发, 没骂绝不骂玩家, 不报坐标' }")
  // 喊睡觉server快速通道真派sleep, bot不抢答
  rep("  if (/在干嘛|干什么|做什么/.test(msg)) {",
    "  if (/(去睡觉|睡觉去|睡一觉|上床|快睡觉|赶紧睡觉|你睡觉|睡觉吧|睡吧|去睡吧|^睡觉$)/.test(msg) && !/我.*睡觉|睡了吗|别睡觉/.test(msg)) return // server快速通道真派sleep+如实回应\n  if (/在干嘛|干什么|做什么/.test(msg)) {")
}

// ---- 骂人词库扩充v2: 傻子/蠢货/废物/垃圾变体谐音, 已装bot.js原地升级旧正则 ----
if (!t.includes('[insult-lexicon-v2]')) {
  const NEW_RE = "/(你他妈|他妈的你|操你|草你|肏你|日你|干你娘|你妈的|尼玛|草泥马|超你妈|操你妈|草你妈|肏你妈|二瘤子|瘤子|二流子|二愣子|愣子|憨批|瓜娃子|龟儿子|狗日的|妈卖批|扑街|你大爷的|傻子|二傻子|傻瓜|傻蛋|傻帽|傻缺|傻叉|傻逼|傻比|傻币|傻屄|沙比|煞笔|傻b|(?<![a-z])sb(?![a-z])|蠢货|蠢猪|蠢驴|蠢蛋|蠢材|蠢逼|蠢b|笨蛋|笨猪|你真笨|你好笨|废物|废柴|废人|饭桶|窝囊废|没用的东西|没用玩意|狗东西|狗玩意|猪狗不如|畜生|牲口|王八蛋|混蛋|混账|白痴|智障|脑残|弱智|低能儿|没脑子|没长脑子|脑子有病|脑子进水|猪脑子|滚蛋|滚犊子|去死|找死|不要脸|贱人|贱货|贱逼|婊子|人渣|败类|你个垃圾|垃圾玩意|垃圾东西|垃圾人|臭垃圾|你真垃圾|你好垃圾)/i.test(msg.toLowerCase().replace(/[\\s\\-_·.。!！?？,，~～*]/g,'').replace(/废物利用|垃圾桶|垃圾分类|傻瓜式/g,''))" // [insult-lexicon-v2]
  t = t.split("/(你他妈|他妈的你|操你|草你|你妈的|尼玛|傻逼|煞笔|废物|狗东西|畜生|白痴|脑残|弱智|蠢货|滚蛋|去死吧|不要脸|贱人|你个垃圾|垃圾玩意)/.test(msg)").join(NEW_RE)
  t = t.split("/(你他妈|操你|傻逼|废物|滚蛋)/.test(msg)").join(NEW_RE)
  if (!t.includes('[insult-lexicon-v2]')) t += '\n// [insult-lexicon-v2] 傻子等词库已升级\n'
}

// ---- 骂人词库v3+冷却6秒: 二瘤子/超你妈等(15:54二瘤子没回), 已装bot.js原地升级 ----
if (!t.includes('[insult-lexicon-v3]')) {
  t = t.split('草泥马|你大爷的|').join('草泥马|超你妈|操你妈|草你妈|肏你妈|二瘤子|瘤子|二流子|二愣子|愣子|憨批|瓜娃子|龟儿子|狗日的|妈卖批|扑街|你大爷的|')
  t = t.split('>= 20000 && !/你他妈|废物先管好/').join('>= 6000 && !/你他妈|废物先管好/')
  t += '\n// [insult-lexicon-v3] 二瘤子/超你妈词库+回骂冷却6秒已升级\n'
}

// ---- 聊天全中文v1: 已装bot.js注入中文名映射, cleanChatText出口换名(zombie=僵尸) ----
if (!t.includes('[zh-names-v1]')) {
  const ZH_SNIPPET = "// 聊天全中文: 怪物/动物/物品英文id换中文名(zombie=僵尸), AI回复与直发都过这里不夹英文\nconst ZH_CHAT_NAMES = {\n  phantom:'幻翼', zombie:'僵尸', skeleton:'骷髅', creeper:'苦力怕', spider:'蜘蛛', cave_spider:'洞穴蜘蛛',\n  enderman:'末影人', witch:'女巫', slime:'史莱姆', drowned:'溺尸', husk:'尸壳', stray:'流浪者',\n  pillager:'掠夺者', vindicator:'卫道士', evoker:'唤魔者', ravager:'劫掠兽', warden:'监守者',\n  blaze:'烈焰人', ghast:'恶魂', magma_cube:'岩浆怪', wither_skeleton:'凋灵骷髅', piglin:'猪灵',\n  piglin_brute:'猪灵蛮兵', hoglin:'疣猪兽', zoglin:'僵尸疣猪兽', endermite:'末影螨', silverfish:'蠹虫',\n  guardian:'守卫者', elder_guardian:'远古守卫者', shulker:'潜影贝', vex:'恼鬼', zombie_villager:'僵尸村民',\n  sheep:'羊', pig:'猪', cow:'牛', chicken:'鸡', rabbit:'兔子', horse:'马', donkey:'驴', mule:'骡子',\n  wolf:'狼', cat:'猫', ocelot:'豹猫', fox:'狐狸', bee:'蜜蜂', villager:'村民', iron_golem:'铁傀儡',\n  snow_golem:'雪傀儡', squid:'鱿鱼', glow_squid:'发光鱿鱼', cod:'鳕鱼', salmon:'鲑鱼', tropical_fish:'热带鱼',\n  pufferfish:'河豚', turtle:'海龟', dolphin:'海豚', axolotl:'美西螈', goat:'山羊', llama:'羊驼',\n  trader_llama:'行商羊驼', wandering_trader:'流浪商人', bat:'蝙蝠', frog:'青蛙', camel:'骆驼', sniffer:'嗅探兽',\n  cooked_beef:'熟牛肉', cooked_porkchop:'熟猪排', cooked_chicken:'熟鸡肉', cooked_mutton:'熟羊肉',\n  cooked_rabbit:'熟兔肉', cooked_cod:'熟鳕鱼', cooked_salmon:'熟鲑鱼', beef:'生牛肉', porkchop:'生猪排',\n  chicken:'生鸡肉', mutton:'生羊肉', rabbit:'生兔肉', bread:'面包', baked_potato:'烤土豆', potato:'土豆',\n  carrot:'胡萝卜', apple:'苹果', golden_apple:'金苹果', sweet_berries:'甜浆果', melon_slice:'西瓜片',\n  cookie:'曲奇', pumpkin_pie:'南瓜派', mushroom_stew:'蘑菇煲', dried_kelp:'干海带',\n  diamond:'钻石', iron_ingot:'铁锭', raw_iron:'粗铁', gold_ingot:'金锭', raw_gold:'粗金', copper_ingot:'铜锭',\n  coal:'煤炭', charcoal:'木炭', redstone:'红石', lapis_lazuli:'青金石', emerald:'绿宝石', quartz:'下界石英',\n  netherite_ingot:'下界合金锭', obsidian:'黑曜石', cobblestone:'圆石', stone:'石头', dirt:'泥土',\n  grass_block:'草方块', sand:'沙子', gravel:'沙砾', glass:'玻璃', torch:'火把', crafting_table:'工作台',\n  furnace:'熔炉', blast_furnace:'高炉', smoker:'烟熏炉', chest:'箱子', ender_chest:'末影箱', barrel:'木桶',\n  anvil:'铁砧', enchanting_table:'附魔台', brewing_stand:'酿造台', shield:'盾牌', bow:'弓', crossbow:'弩',\n  arrow:'箭', stick:'木棍', string:'线', bone:'骨头', gunpowder:'火药', ender_pearl:'末影珍珠',\n  blaze_rod:'烈焰棒', nether_wart:'地狱疣', wheat:'小麦', wheat_seeds:'小麦种子', egg:'鸡蛋', milk_bucket:'牛奶桶',\n  water_bucket:'水桶', lava_bucket:'岩浆桶', bucket:'铁桶', saddle:'鞍', lead:'拴绳', name_tag:'命名牌',\n  white_wool:'白羊毛', black_wool:'黑羊毛', white_bed:'白床', black_bed:'黑床', bed:'床',\n  oak_log:'橡木原木', birch_log:'白桦原木', spruce_log:'云杉原木', dark_oak_log:'深色橡木原木',\n  jungle_log:'丛林原木', acacia_log:'金合欢原木', cherry_log:'樱花原木', mangrove_log:'红树原木',\n  oak_planks:'橡木木板', birch_planks:'白桦木板', spruce_planks:'云杉木板', dark_oak_planks:'深色橡木木板',\n  jungle_planks:'丛林木板', acacia_planks:'金合欢木板', cherry_planks:'樱花木板', mangrove_planks:'红树木板',\n  wooden_pickaxe:'木镐', stone_pickaxe:'石镐', iron_pickaxe:'铁镐', diamond_pickaxe:'钻石镐', netherite_pickaxe:'下界合金镐',\n  wooden_axe:'木斧', stone_axe:'石斧', iron_axe:'铁斧', diamond_axe:'钻石斧',\n  wooden_sword:'木剑', stone_sword:'石剑', iron_sword:'铁剑', diamond_sword:'钻石剑',\n  wooden_shovel:'木锹', stone_shovel:'石锹', iron_shovel:'铁锹', diamond_shovel:'钻石锹',\n  iron_helmet:'铁头盔', iron_chestplate:'铁胸甲', iron_leggings:'铁护腿', iron_boots:'铁靴子',\n  diamond_helmet:'钻石头盔', diamond_chestplate:'钻石胸甲', diamond_leggings:'钻石护腿', diamond_boots:'钻石靴子',\n  coal_ore:'煤矿', iron_ore:'铁矿', gold_ore:'金矿', diamond_ore:'钻石矿', deepslate_diamond_ore:'深层钻石矿',\n  deepslate_iron_ore:'深层铁矿', deepslate_coal_ore:'深层煤矿', copper_ore:'铜矿', redstone_ore:'红石矿',\n  lapis_ore:'青金石矿', emerald_ore:'绿宝石矿', nether_gold_ore:'下界金矿', ancient_debris:'远古残骸',\n  breeze:'旋风人', bogged:'沼骸', zombie_horse:'僵尸马', skeleton_horse:'骷髅马', wither:'凋灵', ender_dragon:'末影龙', elder:'远古守卫者',\n}\nfunction zhChatText (text) {\n  let out = String(text || '')\n  for (const [en, zh] of Object.entries(ZH_CHAT_NAMES).sort((a, b) => b[0].length - a[0].length)) {\n    out = out.replace(new RegExp('\\\\b' + en + '\\\\b', 'gi'), zh)\n    out = out.replace(new RegExp('\\\\b' + en.replace(/_/g, ' ') + '\\\\b', 'gi'), zh)\n  }\n  return out\n}\n" + '// [zh-names-v1]\n'
  t = t.replace('function cleanChatText (text) {', ZH_SNIPPET + 'function cleanChatText (text) {')
  t = t.replace('return s.slice(0, 180)', 'return zhChatText(s).slice(0, 180)')
}

fs.writeFileSync(f, t)
console.log('patched chat/greet/suffocation/say-templates/hasKnownBed')
