const fs = require('fs')
const f = 'D:\\ygb13\\Documents\\work\\muse-bot\\bot.js'
fs.copyFileSync(f, f + '.bak-chatfix')
let t = fs.readFileSync(f, 'utf8')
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
    const s = JSON.parse(require('fs').readFileSync('D:\\\\ygb13\\\\Documents\\\\work\\\\muse-bot-app\\\\settings.json', 'utf8'))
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

fs.writeFileSync(f, t)
console.log('patched chat/greet/suffocation')
