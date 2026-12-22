'use strict'
/*
 * Muse Minecraft bot skeleton (offline mode).
 *
 * Route: Mineflayer speaks 26.1 (latest officially tested). To join a
 * 26.4 server it must connect through a local ViaProxy (ViaVersion
 * project) that translates 26.1 client <-> 26.4 server, OR the server
 * itself must run ViaBackwards. Direct 26.4 is NOT supported by
 * Mineflayer yet and this script refuses it instead of guessing.
 *
 * Config via environment only (never hard-code a server address):
 *   MC_HOST      host to connect to (the ViaProxy listen host, e.g. 127.0.0.1)
 *   MC_PORT      port (the ViaProxy listen port)
 *   MC_USERNAME  default "BlockBuddy"
 *   MC_VERSION   default "26.1" (protocol the bot speaks)
 *   MC_OWNER     optional in-game name allowed to give chat commands;
 *                if unset, any player may use the chat commands below.
 *
 * Control while running, via stdin lines:
 *   say <text> | follow <player> | come <player> | goto <x> <y> <z>
 *   stop | jump | dig | place | status | quit | survival | travel <x> <z>
 * In-game chat commands (from MC_OWNER if set):
 *   muse follow | muse come | muse stop | muse jump | muse status
 */
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')

const host = process.env.MC_HOST
const port = Number(process.env.MC_PORT || 25565)
const username = process.env.MC_USERNAME || 'BlockBuddy'
const version = process.env.MC_VERSION || '26.1'
const owner = process.env.MC_OWNER || ''

if (!host) {
  console.error('MC_HOST is not set. Refusing to connect anywhere by default.')
  console.error('Example: MC_HOST=127.0.0.1 MC_PORT=<viaproxy-port> node bot.js')
  process.exit(2)
}
const { testedVersions } = require('mineflayer/lib/version.js')
if (!testedVersions.includes(version)) {
  console.error(`Mineflayer does not support ${version} (latest tested: ${testedVersions[testedVersions.length - 1]}).`)
  console.error('Use MC_VERSION=26.1 and put ViaProxy between the bot and a 26.4 server.')
  process.exit(2)
}

const bot = mineflayer.createBot({
  host,
  port,
  username,
  version,
  auth: 'offline',
  viewDistance: 'tiny',
  checkTimeoutInterval: 120000
})
bot.loadPlugin(pathfinder)

let following = null
let spawnedAlive = false // spawned=false暂停主线: 未spawn/死亡未重生/断线不派develop不发心跳冒充在线

bot.once('spawn', () => { spawnedAlive = true

  const movements = new Movements(bot)
  movements.canDig = false // do not grief terrain while pathfinding
  movements.allowSprinting = true
  movements.allowParkour = false; movements.placeCost = 100; movements.allow1by1towers = false; movements.maxDropDown = 2 // 两格高差走下去不搭桥
  movements.maxDropDown = 3
  try { movements.scaffoldingBlocks = ['dirt','cobblestone','stone'].map(n => bot.registry.itemsByName[n] && bot.registry.itemsByName[n].id).filter(Boolean) } catch {}
  movements.allow1by1towers = false
  movements.canOpenDoors = true
  bot.pathfinder.setMovements(movements)
  try { bot.pathfinder.thinkTimeout = 1500; bot.pathfinder.tickTimeout = 25; bot.pathfinder.searchRadius = 48 } catch {}
  if (!homePos) homePos = bot.entity.position.clone()
  console.log(`[bot] spawned as ${bot.username} at ${bot.entity.position}`)
  try {
    const others = Object.keys(bot.players || {}).filter(n => n !== bot.username)
    others.forEach(n => rememberPlayer(n))
    const pend = memory.pendingCome
    if (pend && pend.name && others.includes(pend.name) && Date.now() - (pend.at || 0) < 1800000) {
      setTimeout(() => { try { bot.chat(`${pend.name} 对不起，我刚才断线了，我回来了。刚才你让我过去，我看不到你，你发一下坐标我过去，比如 100 64 200`) } catch {} }, 2500)
    } else if (others.length && Date.now() - (memory.lastSpawnGreetAt || 0) > 4 * 3600000) {
      memory.lastSpawnGreetAt = Date.now(); memory.greetedAt = memory.greetedAt || {}; others.forEach(n => memory.greetedAt[n] = Date.now()); saveMemory()
      bot.chat('大家好，我是 BlockBuddy，我进来陪你们玩啦，我在自己生存学习')
    } else slog('[打招呼] 重连不重复全员打招呼，冷却中')
  } catch (e) { slog('[打招呼] 出错', e.message) }
  console.log('[bot] diag', diagText())
  if (!process.env.MC_NO_AUTO) setTimeout(() => {
    if (!travelOn && !survivalOn && !stoppedByUser && bot.entity) {
      homePos = bot.entity.position.clone(); houseOrigin = null; startSurvival() // marked place (if any) is in local memory only, go later only on command
    }
  }, 8000)
})

const heardPlayers = new Set()


// 聊天全中文: 怪物/动物/物品英文id换中文名(zombie=僵尸), AI回复与直发都过这里不夹英文
const ZH_CHAT_NAMES = {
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
  lapis_ore:'青金石矿', emerald_ore:'绿宝石矿', nether_gold_ore:'下界金矿', ancient_debris:'远古残骸',
  breeze:'旋风人', bogged:'沼骸', zombie_horse:'僵尸马', skeleton_horse:'骷髅马', wither:'凋灵', ender_dragon:'末影龙', elder:'远古守卫者',
}
function zhChatText (text) {
  let out = String(text || '')
  for (const [en, zh] of Object.entries(ZH_CHAT_NAMES).sort((a, b) => b[0].length - a[0].length)) {
    out = out.replace(new RegExp('\\b' + en + '\\b', 'gi'), zh)
    out = out.replace(new RegExp('\\b' + en.replace(/_/g, ' ') + '\\b', 'gi'), zh)
  }
  return out
}
function cleanChatText (text) {
  let s = String(text || '').replace(/```(?:json)?/gi, '').trim()
  const m = s.match(/"say"\s*:\s*"((?:[^"\\]|\\.)*)"/)
  if (m) { try { s = JSON.parse('"' + m[1] + '"') } catch { s = m[1] } }
  s = s.split(/"\s*,\s*"(?:skill|args|action)"?/)[0]
    .replace(/[{}\[\]\x60]/g, '').replace(/"?(?:skill|args)"?\s*:.*$/i, '')
    .replace(/^"+|"+$/g, '').replace(/\s+/g, ' ').trim()
  return zhChatText(s).slice(0, 180)
}

const aiChatCooldown = {}
async function aiChatReply (player, msg, reply) {
  if (Date.now() - (aiChatCooldown[player] || 0) < 10000) return
  aiChatCooldown[player] = Date.now()
  try {
    const s = JSON.parse(require('fs').readFileSync(process.env.BLOCKBUDDY_SETTINGS || require('path').join(__dirname, '..', 'settings.json'), 'utf8'))
    if (!s.aiEnabled || !s.aiApiKey) throw new Error('ai off')
    const key = String(s.aiApiKey).replace(/[\s\u0000-\u001F\u007F]/g, '')
    const res = await fetch(String(s.aiBaseUrl).replace(/\/$/, '') + '/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: s.aiModel, max_tokens: 120, messages: [
        { role: 'system', content: '你是 BlockBuddy 方块伙伴，Minecraft AI陪玩机器人。像真人随口聊天: 一两句短中文接玩家话题, 偶尔调皮, 不要自我介绍不要汇报状态不要模板话。只输出人话纯文本, 绝不输出JSON/代码/markdown。怪物物品全中文名(phantom=幻翼,creeper=苦力怕)，不夹英文。当前状态:' + publicStatusText() + '。玩家先骂才可回骂且先答问题合并一句不连发, 没骂绝不骂玩家, 不报坐标' },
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

bot.on('chat', (player, message) => {
  console.log(`[chat] <${player}> ${message}`)
  if (player === bot.username || player === 'Server') return
  heardPlayers.add(player); try { rememberPlayer(player); memory.lastTalker = { name: player, at: Date.now() }; saveMemory() } catch {}
  const msg = message.trim()
  const low = msg.toLowerCase()
  if (/黑奴|去玩去吧|去玩吧|自由生存|自由模式/.test(msg)) return // server快速通道切模式+聊天确认, 这里不抢答连发
  const mentionsMe = low.replace(/\s+/g, '').includes('blockbuddy') || low.includes('muse') // 标记点/位置询问单通道
  const reply = t => { let c = cleanChatText(t); if (!c) return
    // 骂+其他问题: 先答问题再带回骂合并一句(共享冷却), 不与skills回骂连发; 骂+在干嘛/状态由skills合并答
    if (/(你他妈|他妈的你|操你|草你|肏你|日你|干你娘|你妈的|尼玛|草泥马|超你妈|操你妈|草你妈|肏你妈|二瘤子|瘤子|二流子|二愣子|愣子|憨批|瓜娃子|龟儿子|狗日的|妈卖批|扑街|你大爷的|傻子|二傻子|傻瓜|傻蛋|傻帽|傻缺|傻叉|傻逼|傻比|傻币|傻屄|沙比|煞笔|傻b|(?<![a-z])sb(?![a-z])|蠢货|蠢猪|蠢驴|蠢蛋|蠢材|蠢逼|蠢b|笨蛋|笨猪|你真笨|你好笨|废物|废柴|废人|饭桶|窝囊废|没用的东西|没用玩意|狗东西|狗玩意|猪狗不如|畜生|牲口|王八蛋|混蛋|混账|白痴|智障|脑残|弱智|低能儿|没脑子|没长脑子|脑子有病|脑子进水|猪脑子|滚蛋|滚犊子|去死|找死|不要脸|贱人|贱货|贱逼|婊子|人渣|败类|你个垃圾|垃圾玩意|垃圾东西|垃圾人|臭垃圾|你真垃圾|你好垃圾)/i.test(msg.toLowerCase().replace(/[\s\-_·.。!！?？,，~～*]/g,'').replace(/废物利用|垃圾桶|垃圾分类|傻瓜式/g,'')) &&
        !/在干嘛|干什么|做什么|状态怎么样|你状态/.test(msg) && !(bot.health <= 6)) {
      const map = bot.__lastInsultReplyAt || (bot.__lastInsultReplyAt = new Map())
      if (Date.now() - (map.get(player) || 0) >= 6000 && !/你他妈|废物先管好/.test(c)) { c += ', 你他妈先骂的, 有本事比挖矿'; map.set(player, Date.now()) }
    }
    try { bot.chat(c) } catch {}; console.log('[bot] 游戏里回复:', c) }
  // 学习：计划/教学/纠正/知识问答/需求问答
  if (/记住|规矩|不要挖|有村庄|这个服/.test(msg) && mentionsMe) {
    memory.taught.push({ at: new Date().toISOString(), from: player, text: msg }); saveMemory()
    reply(`记住了，这是 ${player} 教我的：${msg}`); return
  }
  if (/不对|改成|纠正/.test(msg) && mentionsMe) {
    memory.plans.push({ at: new Date().toISOString(), from: player, text: msg }); saveMemory()
    reply(`收到，我改过来：${msg}`); return
  }
  if (/(计划|先去|明天|安家|挖矿|建大一点|先.*再)/.test(msg) && (mentionsMe || /我们|计划/.test(msg))) {
    memory.plans.push({ at: new Date().toISOString(), from: player, text: msg }); saveMemory()
    const cm = msg.match(/(-?\d+)[ ,，]+(-?\d+)/)
    reply(`我理解了：${msg}，对吗？我按这个计划来`)
    if (cm && /去|安家/.test(msg)) startTravel(Number(cm[1]), Number(cm[2]))
    return
  }
  if (/需要什么|缺什么|想要什么/.test(msg) && mentionsMe) {
    const needs = currentNeeds()
    reply(needs.length ? `我现在需要：${needs.join('；')}` : '我暂时不缺什么，自己能搞定'); return
  }
  if (/谢谢|给你|拿去/.test(msg) && mentionsMe) { reply(`谢谢 ${player}！`); return }
  for (const [k, v] of Object.entries(MC_KNOWLEDGE)) {
    if (msg.includes(k) && (mentionsMe || /怎么|如何|怎么做/.test(msg))) { reply(v); return }
  }
  if (/发育|第几阶段|下一步/.test(msg) && mentionsMe) {
    const d = memory.development || { stage: 1, progress: '阶段1进行中' }
    reply(`我发育到阶段${d.stage}，${d.progress}；后面依次是农场畜牧、挖矿升级、机器刷怪塔、药水`); return
  }
  if (/在干嘛|干什么|做什么/.test(msg)) {
    if (/(你他妈|他妈的你|操你|草你|肏你|日你|干你娘|你妈的|尼玛|草泥马|超你妈|操你妈|草你妈|肏你妈|二瘤子|瘤子|二流子|二愣子|愣子|憨批|瓜娃子|龟儿子|狗日的|妈卖批|扑街|你大爷的|傻子|二傻子|傻瓜|傻蛋|傻帽|傻缺|傻叉|傻逼|傻比|傻币|傻屄|沙比|煞笔|傻b|(?<![a-z])sb(?![a-z])|蠢货|蠢猪|蠢驴|蠢蛋|蠢材|蠢逼|蠢b|笨蛋|笨猪|你真笨|你好笨|废物|废柴|废人|饭桶|窝囊废|没用的东西|没用玩意|狗东西|狗玩意|猪狗不如|畜生|牲口|王八蛋|混蛋|混账|白痴|智障|脑残|弱智|低能儿|没脑子|没长脑子|脑子有病|脑子进水|猪脑子|滚蛋|滚犊子|去死|找死|不要脸|贱人|贱货|贱逼|婊子|人渣|败类|你个垃圾|垃圾玩意|垃圾东西|垃圾人|臭垃圾|你真垃圾|你好垃圾)/i.test(msg.toLowerCase().replace(/[\s\-_·.。!！?？,，~～*]/g,'').replace(/废物利用|垃圾桶|垃圾分类|傻瓜式/g,''))) return // skills合并答: 先答在干嘛再回骂一句, 这里不抢答连发
    reply(travelOn ? '我在赶路安家' : `我在自己生存发育，${publicStatusText()}`); return
  }
  if (/(去睡觉|睡觉去|睡一觉|上床|快睡觉|赶紧睡觉|你睡觉|睡觉吧|睡吧|去睡吧|^睡觉$)/.test(msg) && !/我.*睡觉|睡了吗|别睡觉/.test(msg)) return // server快速通道真派sleep+如实回应, 这里不抢答
  // 安全拒绝
  if (/(拆|破坏|偷|抢).*(房子|建筑|箱子|东西)|拿.*(箱子|别人)|攻击玩家|打死.*玩家|杀.*玩家/.test(msg)) {
    if (mentionsMe || /拆|偷|抢/.test(msg)) reply('这个我不能做，我不破坏建筑、不拿别人东西、不攻击玩家')
    return
  }
  const coordMatch = msg.match(/(-?\d+)\s*[,， ]\s*(-?\d+)\s*[,， ]\s*(-?\d+)/) || msg.match(/(-?\d+)\s*[,， ]\s*(-?\d+)/)
  if (coordMatch && memory.pendingCome && memory.pendingCome.name === player && !/去/.test(msg)) {
    const nums = coordMatch.slice(1).map(Number)
    memory.pendingCome = null; saveMemory(); stoppedByUser = false; resumeAt = Date.now() + 600000
    if (nums.length === 3) { reply(`收到 ${player}，我去 ${nums[0]} ${nums[1]} ${nums[2]} 找你`); gotoXYZ(nums[0], nums[1], nums[2]) }
    else { reply(`收到 ${player}，我去 x${nums[0]} z${nums[1]} 找你，路上保命慢慢来`); startTravel(nums[0], nums[1]) }
    return
  }
  if (/知道我在哪|我在哪|看得到我/.test(msg)) {
    const e = playerEntity(player)
    if (e) reply(`${player} 我看得到你，你在 ${posStr(e.position)}，离我约 ${Math.round(e.position.distanceTo(bot.entity.position))} 格`)
    else { memory.pendingCome = { name: player, at: Date.now() }; saveMemory(); reply(`${player} 我现在看不到你，你发一下坐标我过去，比如 100 64 200`) }
    return
  }
  const gotoMatch = msg.match(/去\s*(-?\d+)[ ,，]+(-?\d+)/) || low.match(/goto\s+(-?\d+)[ ,]+(-?\d+)/)
  if (/别闹|不高兴|生气/.test(msg)) { memory.noPrank = memory.noPrank || []; if (!memory.noPrank.includes(player)) memory.noPrank.push(player); saveMemory(); reply(`对不起 ${player}，我不闹你了，记住了`); return }
  if (/停下|别动|stop/.test(low) && (mentionsMe || /停下|别动/.test(msg))) {
    stoppedByUser = true; stopAll(); reply('收到，我停下了'); return
  }
  if (/跟着我|跟随|follow/.test(low) && (mentionsMe || /跟着我|跟随/.test(msg))) {
    stoppedByUser = false; if (followPlayer(player)) { resumeAt = Date.now() + 180000; reply('收到，我跟着你') } return
  }
  if (/过来|来我这|come/.test(low) && (mentionsMe || /过来|来我这/.test(msg))) {
    stoppedByUser = false; if (comeToPlayer(player)) { resumeAt = Date.now() + 180000; reply('收到，我过来') } return
  }
  if (gotoMatch && (mentionsMe || msg.startsWith('去'))) {
    reply(`收到，我出发去 x${gotoMatch[1]} z${gotoMatch[2]}`)
    startTravel(Number(gotoMatch[1]), Number(gotoMatch[2])); return
  }
  if (/自己玩|生存|建房子|auto|survival/.test(low) && (mentionsMe || /自己玩|生存|建房子/.test(msg))) {
    reply('收到，我自己生存建房子打怪')
    homePos = bot.entity.position.clone(); houseOrigin = null; announcedBuild = false
    startSurvival(); return
  }
  if (/打怪/.test(msg) && mentionsMe) {
    const h = nearestHostile(24)
    if (h) { reply(`收到，附近有${h.entity.name}，我去打`); fightHostile(h) }
    else { reply('附近没看到怪，我开生存模式留意着'); startSurvival() }
    return
  }
  if (/你在哪|状态|status/.test(low) && (mentionsMe || /你在哪|状态/.test(msg))) {
    if (/(你他妈|他妈的你|操你|草你|肏你|日你|干你娘|你妈的|尼玛|草泥马|超你妈|操你妈|草你妈|肏你妈|二瘤子|瘤子|二流子|二愣子|愣子|憨批|瓜娃子|龟儿子|狗日的|妈卖批|扑街|你大爷的|傻子|二傻子|傻瓜|傻蛋|傻帽|傻缺|傻叉|傻逼|傻比|傻币|傻屄|沙比|煞笔|傻b|(?<![a-z])sb(?![a-z])|蠢货|蠢猪|蠢驴|蠢蛋|蠢材|蠢逼|蠢b|笨蛋|笨猪|你真笨|你好笨|废物|废柴|废人|饭桶|窝囊废|没用的东西|没用玩意|狗东西|狗玩意|猪狗不如|畜生|牲口|王八蛋|混蛋|混账|白痴|智障|脑残|弱智|低能儿|没脑子|没长脑子|脑子有病|脑子进水|猪脑子|滚蛋|滚犊子|去死|找死|不要脸|贱人|贱货|贱逼|婊子|人渣|败类|你个垃圾|垃圾玩意|垃圾东西|垃圾人|臭垃圾|你真垃圾|你好垃圾)/i.test(msg.toLowerCase().replace(/[\s\-_·.。!！?？,，~～*]/g,'').replace(/废物利用|垃圾桶|垃圾分类|傻瓜式/g,''))) return; reply(`我在自己生存，${publicStatusText()}`); return
  }
  if (/到哪|你在哪|在哪了|你来了没有|来了没|报位置|报坐标/.test(msg)) return // server快速通道回坐标+距标记点, 这里不抢答
  if (/(来|去|到|往|出发|赶).{0,6}标记(点|地点)?/.test(msg) && !/标记(这里|这儿|一下)/.test(msg)) return // server快速通道派travel/报储备, 这里不嘴上承诺
  if (/你是谁|你叫什么|介绍一下你/.test(msg)) { reply(`你好 ${player}，我是 BlockBuddy 方块伙伴，AI陪玩机器人，我会自己生存发育，也能陪你们玩、聊天、跟随帮忙`); return }
  if (/你好|hello|hi/.test(low)) { reply(`你好 ${player}，我是 BlockBuddy 方块伙伴，AI陪玩机器人。喊我跟着你、过来、停下、去坐标、自己玩都行，你在干嘛呀`); return }
  if (mentionsMe || /[?？]|吗|呢$/.test(msg)) aiChatReply(player, msg, reply)
})

function playerEntity (name) {
  const p = bot.players[name]
  return p && p.entity ? p.entity : null
}
function askCoordinate (name) {
  try { memory.pendingCome = { name, at: Date.now() }; saveMemory() } catch {}
  bot.chat(`${name} 我看不到你，你发一下坐标我过去，比如 100 64 200`)
  slog('[过来] 看不到玩家，已请', name, '发坐标，等待中不退出、继续生存')
  return false
}
function followPlayer (name) {
  const entity = playerEntity(name)
  if (!entity) return askCoordinate(name)
  travelOn = false; survivalOn = false
  following = name
  bot.pathfinder.setGoal(new goals.GoalFollow(entity, 2), true)
  bot.chat(`好，我跟着 ${name}`)
  return true
}
function comeToPlayer (name) {
  const entity = playerEntity(name)
  if (!entity) return askCoordinate(name)
  travelOn = false; survivalOn = false
  following = null
  const p = entity.position
  bot.pathfinder.setGoal(new goals.GoalNear(p.x, p.y, p.z, 1))
  return true
}
function gotoXYZ (x, y, z) {
  travelOn = false; survivalOn = false
  following = null
  bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, 1))
}
function stopMoving () {
  following = null
  bot.pathfinder.setGoal(null)
  bot.clearControlStates()
}
function jump () {
  bot.setControlState('jump', true)
  setTimeout(() => bot.setControlState('jump', false), 350)
}
async function digLookingBlock () {
  const block = bot.blockAtCursor(4.5)
  if (!block) { console.log('[bot] dig: no block in reach/cursor'); return false }
  await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true)
  await bot.dig(block)
  return true
}
async function placeLookingBlock () {
  const block = bot.blockAtCursor(4.5)
  if (!block) { console.log('[bot] place: no reference block'); return false }
  const item = bot.inventory.items().find(i => bot.registry.blocksByName[i.name])
  if (!item) { console.log('[bot] place: no block item in inventory'); return false }
  await bot.equip(item, 'hand')
  await bot.placeBlock(block, new Vec3(0, 1, 0))
  return true
}
function diamondCount () { try { return bot.inventory.items().filter(i=>i.name==='diamond').reduce((a,i)=>a+i.count,0) } catch { return 0 } }
function invSummary () { try { const m={}; bot.inventory.items().forEach(i=>{m[i.name]=(m[i.name]||0)+i.count}); return Object.entries(m).map(([k,v])=>k+'x'+v).join(',') || 'empty' } catch { return '?' } }
function publicStatusText () { // 状态汇报不报坐标/听过谁/赶路目标坐标
  return `血量 ${bot.health == null ? '?' : Math.round(bot.health)} 饥饿 ${bot.food == null ? '?' : Math.round(bot.food)}${following ? ` 跟随 ${following}` : ''}${travelOn ? ' 赶路中' : ''}${survivalOn ? ' 生存模式' : ''}`
}
function statusText () {
  const p = bot.entity ? bot.entity.position : null
  return `血量 ${bot.health} 饥饿 ${bot.food} 位置 ${p ? `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}` : '?'}${following ? ` 跟随 ${following}` : ''}${travelOn && travelTarget ? ` 赶路去 ${travelTarget.x},${travelTarget.z} 剩余${Math.round(distToTarget())}格` : ''}${survivalOn ? ' 生存模式' : ''} 听过玩家 ${[...heardPlayers].join('/') || '无'}`
}

// ---------------- Survival / auto mode ----------------
// 自主生存：砍自然树 -> 合成 -> 建 5x5 小木屋 -> 打怪守夜。
// 安全：寻路 canDig=false；只挖带树叶的原木（自然树）；不碰玩家建筑/箱子；
// 不攻击玩家；避岩浆/深水（选址与目标点检查）；stop 立即停。
let survivalOn = false
let commandMode = false // 玩家指令模式(局内说黑奴): 只听玩家指令不自主发育, 去玩去吧切自由生存; 保命反射在skills层照常
let survivalRunning = false
let skillRunning = false // 技能执行时生存循环让路, 不抢合成窗口/寻路
let homePos = null
let houseOrigin = null
let placedBlocks = 0
let dugLogs = 0
let fights = 0
let defeated = 0
let lastStatusLog = 0
let lastChatAt = 0
const HOSTILES = ['zombie', 'skeleton', 'spider', 'cave_spider', 'creeper', 'witch', 'pillager', 'vindicator', 'husk', 'stray', 'drowned', 'enderman', 'slime', 'phantom', 'zombie_villager', 'evoker', 'ravager', 'warden', 'breeze', 'bogged']
const FOODS = ['cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton', 'cooked_rabbit', 'cooked_cod', 'cooked_salmon', 'bread', 'baked_potato', 'carrot', 'apple', 'melon_slice', 'sweet_berries', 'beef', 'porkchop', 'chicken', 'mutton', 'rabbit', 'cod', 'salmon', 'potato', 'cookie', 'pumpkin_pie', 'mushroom_stew', 'beetroot_soup', 'rabbit_stew', 'dried_kelp', 'honey_bottle']
const sleep = ms => new Promise(r => setTimeout(r, ms))
function slog (...a) { console.log('[survival]', ...a) }
let lastSayAt = 0
function onlineOthers () { return Object.keys(bot.players || {}).filter(n => n !== bot.username) }
const sayCatAt = {}
function sayCategory (text) {
  const s = String(text || '')
  if (/被挡住|不能挖|帮我开一下/.test(s)) return 'blocked'
  if (/羊毛/.test(s)) return 'wool'
  if (/饿|饥饿|找吃|食物|吃的/.test(s)) return 'food'
  if (/天黑|睡觉|睡一觉|跳夜|放床|床放好/.test(s)) return 'sleep'
  if (/生存学习|保命第一|自己生存|先发育/.test(s)) return 'survival'
  return 'exact:' + s.replace(/[\s，。！？!?、,.…~～]/g, '')
}
function sayGame (text, force, key) {
  const now = Date.now()
  const cat = key || sayCategory(text)
  const exact = 'exact:' + String(text || '').replace(/[\s，。！？!?、,.…~～]/g, '')
  if (now - (sayCatAt[cat] || 0) < 600000) return false // 同类10分钟只说一次, 静默不刷日志
  if (!force && cat !== exact && now - (sayCatAt[exact] || 0) < 600000) return false
  sayCatAt[cat] = now; sayCatAt[exact] = now // 先记账: 没人时的尝试也进冷却, 不反复生成
  if (!onlineOthers().length) return false // 没人静默, 不对空气说话也不刷日志
  if (!force && now - lastSayAt < 30000) return false
  lastSayAt = now
  const clean = cleanChatText(text); if (!clean) return false
  try { bot.chat(clean) } catch {}
  slog('游戏里说:', clean)
  return true
}
let announcedBuild = false
function invCount (re) { return bot.inventory.items().filter(i => re.test(i.name)).reduce((s, i) => s + i.count, 0) }
function invItem (re) { return bot.inventory.items().find(i => re.test(i.name)) }
function logCount () { return invCount(/(_log|_wood|_stem|_hyphae)$/) }
function plankCount () { return invCount(/_planks$/) }
function buildCount () { return plankCount() + logCount() }
function posStr (p) { return p ? `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}` : '?' }
function isAirBlock (b) { return !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air' }
function isLiquid (b) { return b && (b.name === 'water' || b.name === 'lava' || b.name === 'flowing_water' || b.name === 'flowing_lava') }
function groundYAt (x, z, refY) {
  for (let y = refY + 8; y >= refY - 10; y--) {
    const b = bot.blockAt(new Vec3(x, y, z))
    if (b && b.boundingBox === 'block' && !isLiquid(b)) return y
  }
  return null
}
async function gotoNear (x, y, z, range = 1, timeoutMs = 25000) {
  try {
    await Promise.race([
      bot.pathfinder.goto(new goals.GoalNear(x, y, z, range)),
      sleep(timeoutMs).then(() => { throw new Error('goto timeout') })
    ])
    return true
  } catch (e) {
    try { bot.pathfinder.setGoal(null) } catch {}
    return false
  }
}
function nearestHostile (maxDist) {
  let best = null; let bd = maxDist
  for (const e of Object.values(bot.entities)) {
    if (!e || e === bot.entity || !e.position || !HOSTILES.includes(e.name)) continue
    const d = e.position.distanceTo(bot.entity.position)
    if (d < bd) { bd = d; best = e }
  }
  return best ? { entity: best, dist: bd } : null
}
async function equipBest (names) {
  for (const re of names) {
    const it = invItem(re)
    if (it) { try { await bot.equip(it, 'hand') } catch {} return it.name }
  }
  return null
}
let lastEatLogAt = 0
async function eatIfNeeded () {
  if (bot.food >= 14 && bot.health >= 14) return false
  if (bot.food >= 18) return false
  const food = bot.inventory.items().find(i => FOODS.includes(i.name))
  if (!food) { if (Date.now() - lastEatLogAt > 60000) { lastEatLogAt = Date.now(); slog(`饥饿 ${bot.food}，背包没食物，去找吃的/羊毛`); expressNeeds() } return false }
  try {
    await bot.equip(food, 'hand'); await bot.consume()
    slog(`吃了 ${food.name}，饥饿 ${bot.food}`); return true
  } catch (e) { slog('吃东西失败:', e.message); return false }
}
async function craftByName (name, times, table) {
  const def = bot.registry.itemsByName[name]
  if (!def) { slog('合成: 没有物品', name); return false }
  const recipes = bot.recipesFor(def.id, null, 1, table || null)
  if (!recipes.length) { slog(`合成 ${name}: 没可用配方（材料不够或缺工作台）`); return false }
  try {
    // ViaProxy 下合成常已成功但 updateSlot 事件不来, 等满20秒会卡死循环: 6秒竞速后查背包
    const before = invCount(new RegExp('^' + name + '$'))
    await Promise.race([bot.craft(recipes[0], times, table || null), sleep(6000)])
    if (invCount(new RegExp('^' + name + '$')) <= before) await sleep(1500)
    slog(`合成 ${name} x${times} 成功，背包原木 ${logCount()} 木板 ${plankCount()} 木棍 ${invCount(/^stick$/)}`)
    return true
  } catch (e) { slog(`合成 ${name} 失败:`, e.message); return false }
}
function findTableBlock () {
  const def = bot.registry.blocksByName.crafting_table
  return def ? bot.findBlock({ matching: def.id, maxDistance: 32 }) : null
}
async function placeTableNear () {
  try {
    if (!invItem(/^crafting_table$/) && plankCount() >= 4) await craftByName('crafting_table', 1, null)
    const item = invItem(/^crafting_table$/); if (!item) return null
    const p = bot.entity.position.floored()
    for (const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,-1]]) {
      const target = p.offset(dx,0,dz); const below = bot.blockAt(target.offset(0,-1,0)); const at = bot.blockAt(target)
      if (below && below.boundingBox==='block' && isAirBlock(at)) {
        await bot.equip(item,'hand'); await bot.placeBlock(below, new Vec3(0,1,0))
        slog('placeTableNear at '+target.x+','+target.y+','+target.z)
        return bot.blockAt(target)
      }
    }
  } catch(e){ slog('placeTableNear failed', e.message) }
  return null
}
async function ensureCrafting () {
  // 原木 -> 木板（留够建房+工具）
  let guard = 0
  while (survivalOn && logCount() > 0 && plankCount() < 88 && guard++ < 24) {
    const log = invItem(/(_log|_wood|_stem|_hyphae)$/)
    if (!log) break
    const plankName = log.name.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks')
    if (!await craftByName(plankName, 1, null)) break
  }
  if (plankCount() >= 4 && !findTableBlock() && !invItem(/^crafting_table$/)) await craftByName('crafting_table', 1, null)
  const samePlanks = Math.max(0, ...bot.inventory.items().filter(i=>/_planks$/.test(i.name)).map(i=>i.count)); if (samePlanks >= 2 && invCount(/^stick$/) < 8) await craftByName('stick', 1, null) // 混色木板凑2合不了棍, 不空转
  // 放工作台到房子旁边
  let table = findTableBlock()
  if (!table && invItem(/^crafting_table$/) && houseOrigin) {
    const tx = houseOrigin.x - 1; const tz = houseOrigin.z + 2
    const gy = groundYAt(tx, tz, houseOrigin.y)
    if (gy !== null && isAirBlock(bot.blockAt(new Vec3(tx, gy + 1, tz)))) {
      await gotoNear(tx, gy + 1, tz, 2)
      try {
        await bot.equip(invItem(/^crafting_table$/), 'hand')
        await bot.placeBlock(bot.blockAt(new Vec3(tx, gy, tz)), new Vec3(0, 1, 0))
        slog(`工作台放在 ${tx},${gy + 1},${tz}`)
      } catch (e) { slog('放工作台失败:', e.message) }
    }
    table = findTableBlock()
  }
  if (table && bot.entity.position.distanceTo(table.position) > 4) await gotoNear(table.position.x, table.position.y, table.position.z, 2)
  if (!table || bot.entity.position.distanceTo(table.position) > 4.5) { const nt = await placeTableNear(); if (nt) table = nt }
  if (table && bot.entity.position.distanceTo(table.position) <= 4.5) {
    if (!invItem(/_sword$/) && plankCount() >= 2 && invCount(/^stick$/) >= 1) await craftByName('wooden_sword', 1, table)
    if (!invItem(/_pickaxe$/) && plankCount() >= 3 && invCount(/^stick$/) >= 2) await craftByName('wooden_pickaxe', 1, table)
    if (!invItem(/_axe$/) && plankCount() >= 3 && invCount(/^stick$/) >= 2) await craftByName('wooden_axe', 1, table)
  }
}
function hasLeavesNear (pos) {
  for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 3; dy++) for (let dz = -2; dz <= 2; dz++) {
    const b = bot.blockAt(pos.offset(dx, dy, dz))
    if (b && /leaves$/.test(b.name)) return true
  }
  return false
}
async function collectDrops () {
  for (let i = 0; i < 6 && survivalOn; i++) {
    const drop = Object.values(bot.entities).find(e => e && e.position && (e.name === 'item' || e.type === 'object') && e.position.distanceTo(bot.entity.position) < 10)
    if (!drop) break
    await gotoNear(drop.position.x, drop.position.y, drop.position.z, 0, 6000)
    await sleep(300)
  }
}
const badTrees = new Set()
async function gatherWood () {
  const logIds = Object.values(bot.registry.blocksByName).filter(b => /(_log|_wood|_stem|_hyphae)$/.test(b.name)).map(b => b.id)
  const found = bot.findBlocks({ matching: logIds, maxDistance: 48, count: 96 })
    .map(p => ({ p, d: p.distanceTo(bot.entity.position) }))
    .filter(o => o.p.distanceTo(homePos) <= 52 && hasLeavesNear(o.p) && !badTrees.has(o.p.x + ',' + o.p.y + ',' + o.p.z))
    .sort((a, b) => a.d - b.d)
  if (!found.length) {
    slog('48 格内没找到带树叶的自然树，换个方向逛逛')
    const a = Math.random() * Math.PI * 2; const r = 12 + Math.random() * 18
    const x = Math.round(homePos.x + Math.cos(a) * r); const z = Math.round(homePos.z + Math.sin(a) * r)
    const gy = groundYAt(x, z, homePos.y)
    if (gy !== null) await gotoNear(x, gy + 1, z, 1, 20000)
    return false
  }
  const target = found[0].p
  slog(`去砍树 ${posStr(target)}，距离 ${Math.round(found[0].d)}，当前原木 ${logCount()} 木板 ${plankCount()}`)
  sayGame('我开始砍树收集原木啦')
  const reached = await gotoNear(target.x, target.y, target.z, 2, 20000)
  if (!reached && target.distanceTo(bot.entity.position) > 5) { badTrees.add(target.x + ',' + target.y + ',' + target.z); slog('这棵树够不着，记黑名单换一棵 ' + posStr(target)); await sleep(1000); return false }
  await equipBest([/_axe$/, /_sword$/])
  let chopped = 0
  for (let i = 0; i < 14 && survivalOn; i++) {
    const near = bot.findBlocks({ matching: logIds, maxDistance: 5, count: 32 })
      .filter(p => hasLeavesNear(p) || chopped > 0)
      .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))
    const bp = near.find(p => { const b = bot.blockAt(p); return b && bot.canDigBlock(b) })
    if (!bp) break
    try {
      await bot.lookAt(bp.offset(0.5, 0.5, 0.5), true)
      await bot.dig(bot.blockAt(bp))
      chopped++; dugLogs++
    } catch (e) { slog('砍树失败:', e.message); break }
    if (nearestHostile(10)) break
  }
  await collectDrops()
  slog(`这棵树砍了 ${chopped} 块原木，累计砍 ${dugLogs}，背包原木 ${logCount()} 木板 ${plankCount()}`)
  return chopped > 0
}
function chooseHouseSite () {
  let best = null
  for (let dx = -20; dx <= 20; dx++) for (let dz = -20; dz <= 20; dz++) {
    const dist = Math.hypot(dx, dz)
    if (dist < 5 || dist > 20) continue
    const ox = Math.floor(homePos.x) + dx; const oz = Math.floor(homePos.z) + dz
    const gy = groundYAt(ox + 2, oz + 2, homePos.y)
    if (gy === null) continue
    let ok = true
    for (let x = 0; x < 5 && ok; x++) for (let z = 0; z < 5 && ok; z++) {
      const g = groundYAt(ox + x, oz + z, gy)
      if (g === null || Math.abs(g - gy) > 1) { ok = false; break }
      for (let y = gy + 1; y <= gy + 4; y++) {
        const b = bot.blockAt(new Vec3(ox + x, y, oz + z))
        if (!isAirBlock(b) && !(b && /^(grass|fern|dead_bush|snow|vine)$/.test(b.name))) { ok = false; break }
        if (isLiquid(b)) { ok = false; break }
      }
    }
    if (ok && (!best || dist < best.dist)) best = { x: ox, y: gy, z: oz, dist }
  }
  if (best) return new Vec3(best.x, best.y, best.z)
  const ox = Math.floor(homePos.x) + 6; const oz = Math.floor(homePos.z) + 6
  const gy = groundYAt(ox + 2, oz + 2, homePos.y)
  return new Vec3(ox, gy === null ? Math.floor(homePos.y) - 1 : gy, oz)
}
function housePlan () {
  const o = houseOrigin; const plan = []
  for (let y = 1; y <= 3; y++) {
    for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) {
      if (x > 0 && x < 4 && z > 0 && z < 4) continue
      if (z === 0 && x === 2 && y <= 2) continue // 门洞
      plan.push(new Vec3(o.x + x, o.y + y, o.z + z))
    }
  }
  for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) plan.push(new Vec3(o.x + x, o.y + 4, o.z + z))
  return plan
}
function houseMissing () { if (!houseOrigin) return [] // 没定家不算建房缺口, 防null.x空转
 return housePlan().filter(p => isAirBlock(bot.blockAt(p))) }
async function buildStep () { if (!memory.homeConfirmed) return
  const missing = houseMissing()
  const total = housePlan().length
  if (!missing.length) { slog(`房子建好了：${total}/${total} 块，位置 ${posStr(houseOrigin)}`); sayGame(`小木屋建好啦，在 ${posStr(houseOrigin)} 附近`, true); return true }
  if (buildCount() <= 0) return false
  // 先低后高，一次放几块
  missing.sort((a, b) => a.y - b.y || a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))
  let placedNow = 0
  for (const target of missing.slice(0, 10)) {
    if (!survivalOn || buildCount() <= 0 || nearestHostile(10)) break
    if (!isAirBlock(bot.blockAt(target))) continue
    const feet = bot.entity.position.floored()
    if (target.equals(feet) || target.equals(feet.offset(0, 1, 0))) {
      await gotoNear(houseOrigin.x + 2, houseOrigin.y + 1, houseOrigin.z - 2, 0, 8000)
    }
    if (target.distanceTo(bot.entity.position) > 4) await gotoNear(target.x, target.y, target.z, 3, 20000)
    const item = invItem(/_planks$/) || invItem(/(_log|_wood|_stem|_hyphae)$/)
    if (!item) break
    const dirs = [new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0)]
    let done = false
    for (const d of dirs) {
      const refPos = target.plus(d)
      const ref = bot.blockAt(refPos)
      if (!ref || ref.boundingBox !== 'block') continue
      try {
        await bot.equip(item, 'hand')
        await bot.lookAt(target.offset(0.5, 0.5, 0.5), true)
        await bot.placeBlock(ref, d.scaled(-1))
        done = true; break
      } catch (e) { /* 换个面再试 */ }
    }
    if (done) { placedNow++; placedBlocks++ } else slog(`放方块失败 ${posStr(target)}，先跳过`)
  }
  slog(`建房进度 ${total - houseMissing().length}/${total} 块（本次放 ${placedNow}，累计放 ${placedBlocks}），背包建材 ${buildCount()}`)
  if (!announcedBuild && placedNow > 0) { announcedBuild = true; sayGame('我开始建小木屋啦') }
  return placedNow > 0
}
async function fightHostile (found) {
  const e = found.entity
  fights++
  slog(`发现敌对生物 ${e.name}，距离 ${Math.round(found.dist)}，血量 ${bot.health}，迎战`)
  sayGame(`有${e.name}，我来打它`)
  await equipBest([/_sword$/, /_axe$/, /_pickaxe$/])
  try { const sh = invItem(/^shield$/); if (sh) { await bot.equip(sh, 'off-hand'); slog('[身法] 举盾戒备') } } catch {}
  const start = Date.now()
  while (survivalOn && Date.now() - start < 30000) {
    const cur = bot.entities[e.id]
    if (!cur || !cur.position) { defeated++; slog(`打跑/打死了 ${e.name}，累计 ${defeated}，血量 ${bot.health}`); break }
    if (bot.health < 12) { slog(`血量低 ${bot.health}，撤退安全处吃东西回血`); await fleeHome(); await eatIfNeeded(); break } // [default-role-survival]
    const d = cur.position.distanceTo(bot.entity.position)
    await bot.lookAt(cur.position.offset(0, (cur.height || 1.8) * 0.8, 0), true).catch(() => {})
    if (e.name === 'creeper' && d < 5) {
      // 苦力怕保持距离：后退拉开
      bot.setControlState('back', true); bot.setControlState('sprint', true)
      await sleep(450); bot.clearControlStates()
      if (d > 3.2) { try { bot.attack(cur) } catch {} }
    } else if (d > 2.6) {
      bot.setControlState('forward', true); bot.setControlState('sprint', true)
      await sleep(300); bot.clearControlStates()
    } else {
      // 身法: 跳劈暴击 + 绕怪走位
      bot.setControlState(Math.random() > 0.5 ? 'left' : 'right', true)
      bot.setControlState('jump', true); await sleep(280); bot.setControlState('jump', false)
      try { bot.attack(cur) } catch {}
      slog('[身法] 跳劈攻击 ' + e.name)
      await sleep(420); bot.clearControlStates()
    }
    if (d > 24) { slog(`${e.name} 跑远了，不追`); break }
  }
  bot.clearControlStates()
}
async function fleeHome () {
  const dest = houseOrigin || homePos
  if (dest) await gotoNear(dest.x + 2, dest.y + 1, dest.z + 2, 1, 20000)
  await eatIfNeeded()
}
function isNight () {
  const t = bot.time ? bot.time.timeOfDay : 0
  return t >= 12500 && t <= 23500
}
async function survivalLoop () {
  if (survivalRunning) return
  survivalRunning = true
  slog(`生存模式开启，家/出生点 ${posStr(homePos)}，房子选址 ${posStr(houseOrigin)}，当前 ${statusText()}`)
  if (Date.now() - (memory.lastSurvivalSayAt || 0) > 1800000) { memory.lastSurvivalSayAt = Date.now(); saveMemory() } // 不再主动发模板汇报
  while (survivalOn && !commandMode) {
    try {
      if (skillRunning) { await sleep(1000); continue }
      if (!spawnedAlive || !bot.entity || bot.health == null || !(bot.health > 0)) { await sleep(2000); continue } // spawned=false暂停主线
      if (Date.now() - lastStatusLog > 30000) {
        lastStatusLog = Date.now()
        const missing = houseOrigin ? houseMissing().length : -1
        slog(`状态 ${statusText()} ${isNight() ? '夜里' : '白天'} 原木 ${logCount()} 木板 ${plankCount()} 建房缺 ${missing} 块 累计砍树 ${dugLogs} 放块 ${placedBlocks} 打怪 ${fights} 场`)
      }
      // 随机模板句已删: 没事件不说话, 只在真实事件时说一句
      await eatIfNeeded()
      // [escape-first] 地下储备不够先 develop 回地面(合成木镐/垫柱), 不在洞里 hunt 空转饿死
      if (bot.entity.position.y < 55 && skills && !skillRunning) {
        const cooked = invCount(/^(cooked_|bread|baked_potato)/)
        if (cooked < 16) {
          slog('[escape-first] underground y=' + Math.round(bot.entity.position.y) + ' cooked=' + cooked + '/16 develop escape_up')
          skillRunning = true
          try {
            const r = await skills.run('develop', { target: 'diamond', minutes: 5 })
            slog('[escape-first] develop', JSON.stringify(r))
          } finally { skillRunning = false }
          continue
        }
      }
      const hostile = nearestHostile(isNight() ? 20 : 16)
      // [default-role-survival] 打前判定: 石剑以上+血>=16+单个怪+非苦力怕才打, 否则技能 flee 拉开(空手迎战教训)
      if (hostile && hostile.dist < 12 && !(hostile.entity.name === 'enderman' && hostile.dist >= 6 && bot.health > 12)) { // [enderman-neutral-gate]
        const hostileCount = Object.values(bot.entities).filter(en => en && en.position && en !== bot.entity && /^(zombie|skeleton|creeper|spider|phantom|witch|enderman|drowned|husk|stray)$/.test(en.name || '') && en.position.distanceTo(bot.entity.position) < 16).length
        const hasStoneSword = invCount(/^(stone|iron|diamond|netherite)_sword$/) > 0
        if (hasStoneSword && bot.health >= 16 && hostileCount <= 1 && hostile.entity.name !== 'creeper') { await fightHostile(hostile); continue }
        slog('[保命] 怪' + hostile.entity.name + 'x' + hostileCount + ' 血' + Math.round(bot.health) + ' 石剑' + (hasStoneSword ? '有' : '无') + ', 不硬打先逃')
        if (skills && !skillRunning) {
          skillRunning = true
          try { const r = await skills.run('flee', {}); slog('[保命] flee结果', JSON.stringify(r)); if (r && r.verdict === 'partial' && /冷却躲藏/.test(r.detail || '')) { slog('[保命] 悬崖卡住怪够不着, 躲藏等20秒再评估不反复派flee'); await sleep(20000) } } finally { skillRunning = false } // [flee-stuck-suppress]
        } else { await fleeHome(); await sleep(3000) }
        continue
      }
      // 保命+稳定食物第一(用户原则): 血低/饿先吃打猎躲, 绝不饿着砍树下探
      const foodItems = invCount(/^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|cookie|pumpkin_pie)/)
      if (bot.health <= 10 || bot.food <= 12) { // 饥饿<=12找吃的, <=6紧急
        slog(`[保命] 血${Math.round(bot.health)} 饿${bot.food} 食物储备${foodItems}, 先解决食物回血`)
        if (await eatIfNeeded()) continue
        if (bot.health > 6 && skills && !skillRunning) {
          skillRunning = true
          try { const r = await skills.run('develop', { target: 'diamond', minutes: 4 }); slog('[统一决策] develop结果', JSON.stringify(r)); if (!r.ok) await sleep(10000) } finally { skillRunning = false }
          await eatIfNeeded(); continue
        }
        // 夜里/血太低不站桩: 交develop(回营地睡/地洞烧挖/垫高轻活内含保命), 不原地sleep挂机
        if (skills && !skillRunning) { skillRunning = true
          try { slog('[夜里干活] 血' + Math.round(bot.health) + ' 交develop回营地/地洞/庇护轻活, 不站桩'); const r = await skills.run('develop', { target: 'diamond', minutes: 4 }); slog('[夜里干活] develop结果', JSON.stringify(r)); if (!r.ok) await sleep(5000) } finally { skillRunning = false }
          continue }
        await sleep(3000); continue
      }
      if (!foodItems && bot.food <= 12 && skills && !skillRunning) { // [default-role-survival] 饥饿>12先 develop 做石套, 不空手打猎送死
        skillRunning = true
        try { const r = await skills.run('develop', { target: 'diamond', minutes: 4 }); slog('[统一决策] develop结果', JSON.stringify(r)); if (!r.ok) await sleep(10000) } finally { skillRunning = false }
        await eatIfNeeded(); continue
      }
      // 阶段发育交给技能库 develop(石->铁->钻石, 内含保命/食物/夜躲), 生存循环只做监督
      if (skills && !skillRunning && bot.health >= 10 && bot.food > 10) { // 血11.5卡门外修
        skillRunning = true
        try {
          const r = await skills.run('develop', { target: 'diamond', minutes: 4 })
          slog('[发育] develop 结果', JSON.stringify(r)); if (!r.ok) await sleep(5000) // [develop-backoff] 失败退避不紧循环
          if (memory.development) { memory.development.progress = r.detail; saveMemory() }
        } finally { skillRunning = false }
        continue
      }
       if (homePos && bot.entity.position.distanceTo(homePos) > 60) { if (!memory.homeConfirmed) { homePos=bot.entity.position.clone(); houseOrigin=null } else { await gotoNear(homePos.x,homePos.y,homePos.z,2,30000); await sleep(3000) } continue }
      if (false) {
        // 夜里没定家：保命优先。附近有猎物/羊且安全就打（食物+羊毛做床），没有就守在出生点附近不乱跑
        if (bot.health >= 14 && bot.food > 6 && (bot.food < 16 || woolCount() < 3) && await huntFood(32)) { await eatIfNeeded(); continue }
        const d = bot.entity.position.distanceTo(homePos)
        if (d > 24) await gotoNear(homePos.x, homePos.y, homePos.z, 2, 20000)
        else { await bot.look(Math.random() * Math.PI * 2, 0).catch(() => {}); await sleep(6000) }
        continue
      }
      await ensureCrafting()
      const missing = houseMissing().length
      if (missing > 0 && buildCount() >= 10 && memory.homeConfirmed) { await buildStep(); continue }
      if (!memory.homeConfirmed && buildCount() >= 40) {
        if (bot.food < 16 || woolCount() < 3) { if (await huntFood(40)) { await eatIfNeeded(); continue } await exploreForFood(); continue }
        slog('[发育] 材料够了还没定家地点，先不建房，巡逻收集备用'); await exploreForFood(); continue
      }
      if (missing > 0) { await gatherWood(); continue }
      // 房子好了：巡逻/收集备用
      if (buildCount() < 20) { await gatherWood(); continue }
      const a = Math.random() * Math.PI * 2; const r = 6 + Math.random() * 14
      const x = Math.round(homePos.x + Math.cos(a) * r); const z = Math.round(homePos.z + Math.sin(a) * r)
      const gy = groundYAt(x, z, homePos.y)
      if (gy !== null) await gotoNear(x, gy + 1, z, 1, 20000)
      jump()
      await sleep(1500)
    } catch (e) {
      slog('生存循环出错，继续:', e.message)
      await sleep(3000)
    }
  }
  survivalRunning = false
  slog('生存模式已停止')
}
function startSurvival () {
  if (commandMode) { slog('[模式] 玩家指令模式, 不自主开生存, 等玩家指令'); return false }
  if (!bot.entity) { slog('还没进服，不能开生存'); return false }
  if (!homePos) homePos = bot.entity.position.clone()
  if (memory.homeConfirmed && memory.home) { homePos=new Vec3(memory.home.x,memory.home.y||bot.entity.position.y,memory.home.z); houseOrigin=homePos.clone() } else if (!memory.homeConfirmed) { houseOrigin=null }
  following = null
  travelOn = false
  survivalOn = true
  survivalLoop()
  return true
}
function stopSurvival () { survivalOn = false; stopMoving() }



// ---- 身法: 搭桥垫脚 / 落水桶 ----
async function bridgeStep (ux, uz) {
  const blockItem = bot.inventory.items().find(i => /^(dirt|cobblestone|stone|grass_block)$/.test(i.name) || /_planks$/.test(i.name))
  if (!blockItem) return false
  const cur = bot.entity.position
  const tx = Math.floor(cur.x + ux); const tz = Math.floor(cur.z + uz); const ty = Math.floor(cur.y) - 1
  const ref = bot.blockAt(new Vec3(Math.floor(cur.x), ty, Math.floor(cur.z)))
  if (!ref || ref.boundingBox !== 'block') return false
  try {
    bot.setControlState('sneak', true)
    await bot.equip(blockItem, 'hand')
    await bot.lookAt(new Vec3(tx + 0.5, ty + 0.5, tz + 0.5), true)
    await bot.placeBlock(ref, new Vec3(tx - Math.floor(cur.x), 0, tz - Math.floor(cur.z)))
    slog('[身法] 搭桥垫脚到 ' + tx + ',' + ty + ',' + tz)
    bot.clearControlStates()
    return true
  } catch (e) { bot.clearControlStates(); slog('[身法] 搭桥失败:', e.message); return false }
}
setInterval(async () => {
  try {
    if (!bot.entity || bot.entity.onGround) return
    if (bot.entity.velocity.y < -0.9) {
      const wb = bot.inventory.items().find(i => i.name === 'water_bucket')
      if (wb) {
        const below = bot.blockAt(bot.entity.position.offset(0, -3, 0))
        if (below && below.boundingBox === 'block') {
          await bot.equip(wb, 'hand')
          await bot.lookAt(bot.entity.position.offset(0, -3, 0), true)
          try { bot.activateItem() } catch {}
          slog('[身法] 落水桶减伤')
        }
      }
    }
  } catch {}
}, 200)
// ---- Travel mode ---------------- （赶路） ----------------
let travelOn = false
let travelRunning = false
let travelTarget = null
let lastTravelSay = 0
let stuckCount = 0
function distToTarget () {
  if (!travelTarget || !bot.entity) return Infinity
  return Math.hypot(travelTarget.x - bot.entity.position.x, travelTarget.z - bot.entity.position.z)
}

function withTimeout (promise, ms) { return Promise.race([promise, sleep(ms).then(() => false)]) }
async function safeWalkTo (wx, wz, timeoutMs = 20000) {
  const start = Date.now(); const startHealth = bot.health
  let lastPos = bot.entity.position.clone(); let stillTicks = 0; let cliffHits = 0
  while (travelOn && Date.now() - start < timeoutMs) {
    const cur = bot.entity.position
    if (Math.hypot(wx - cur.x, wz - cur.z) < 2.5) { bot.clearControlStates(); return true }
    if (bot.health < startHealth - 2) { bot.clearControlStates(); slog(`步行中血量下降 ${startHealth}->${bot.health}，停下避险`); sayGame(`我受伤了，先停下避一下，位置 ${posStr(cur)}，血量 ${Math.round(bot.health)}`); await sleep(3000); return false }
    const dx = wx - cur.x; const dz = wz - cur.z; const len = Math.hypot(dx, dz) || 1
    const ux = dx / len; const uz = dz / len
    const ax = Math.floor(cur.x + ux * 1.3); const az = Math.floor(cur.z + uz * 1.3)
    const gy = groundYAt(ax, az, Math.floor(cur.y))
    const drop = gy === null ? 99 : cur.y - (gy + 1)
    const feetAhead = bot.blockAt(new Vec3(ax, Math.floor(cur.y), az))
    const headAhead = bot.blockAt(new Vec3(ax, Math.floor(cur.y) + 1, az))
    const feetSolid = feetAhead && feetAhead.boundingBox === 'block'
    const headSolid = headAhead && headAhead.boundingBox === 'block'
    await withTimeout(bot.lookAt(new Vec3(wx, cur.y + 1.6, wz), true).catch(() => {}), 1500)
    if ((gy === null || drop > 2.5) && !feetSolid) {
      cliffHits++; bot.clearControlStates()
      slog(`前方落差大 drop=${drop === 99 ? '未知' : drop.toFixed(1)} at ${ax},${az}，侧移绕开 (${cliffHits})`)
      bot.setControlState('sneak', true); bot.setControlState(cliffHits % 2 ? 'left' : 'right', true)
      await sleep(700); bot.clearControlStates()
      if (cliffHits >= 2 && await bridgeStep(ux, uz)) continue
      if (cliffHits >= 4) return false
      continue
    }
    if (feetSolid && headSolid) {
      // 2-high wall: dig a step only through natural blocks, else strafe
      if (/^(dirt|grass_block|stone|gravel|sand|andesite|diorite|granite|coarse_dirt|podzol)$/.test(feetAhead.name)) {
        bot.clearControlStates(); slog(`前方两格高 ${feetAhead.name}，挖台阶`)
        try { await withTimeout(bot.dig(feetAhead), 6000) } catch (e) { slog('挖台阶失败:', e.message); return false }
        continue
      }
      bot.clearControlStates(); bot.setControlState(cliffHits % 2 ? 'left' : 'right', true); bot.setControlState('jump', true)
      await sleep(700); bot.clearControlStates(); cliffHits++
      if (cliffHits >= 4) return false
      continue
    }
    bot.setControlState('forward', true)
    const sprintJump = drop <= 0.5 && bot.health >= 14 && bot.food > 6 && !feetSolid
    bot.setControlState('sprint', sprintJump)
    if (sprintJump && bot.entity.onGround) slog('[身法] 疾跑跳加速')
    bot.setControlState('jump', !!feetSolid || sprintJump || /ladder|vine/.test(feetAhead ? feetAhead.name : ''))
    await sleep(350)
    if (bot.entity.position.distanceTo(lastPos) < 0.15) {
      stillTicks++
      if (stillTicks >= 6) {
        bot.clearControlStates()
        bot.setControlState(stillTicks % 2 ? 'left' : 'right', true); bot.setControlState('jump', true)
        await sleep(800); bot.clearControlStates(); stillTicks = 0
      }
    } else stillTicks = 0
    lastPos = bot.entity.position.clone()
    if (nearestHostile(8)) { bot.clearControlStates(); return false }
  }
  bot.clearControlStates()
  return Math.hypot(wx - bot.entity.position.x, wz - bot.entity.position.z) < 2.5
}
async function travelLoop () {
  if (travelRunning) return
  travelRunning = true
  const startPos = bot.entity ? bot.entity.position.clone() : null
  slog(`赶路开启：从 ${posStr(startPos)} 去 x${travelTarget.x} z${travelTarget.z}，剩余约 ${Math.round(distToTarget())} 格`)
  sayGame(`我出发去 x${travelTarget.x} z${travelTarget.z} 了，路上会汇报位置`, true)
  lastTravelSay = Date.now()
  while (travelOn && travelTarget) {
    try {
      if (!bot.entity) { await sleep(2000); continue }
      const remain = distToTarget()
      slog(`赶路中：位置 ${posStr(bot.entity.position)} 血量 ${bot.health} 饥饿 ${bot.food} 剩余约 ${Math.round(remain)} 格`)
      if (remain <= 6) {
        slog(`到达目标附近 ${posStr(bot.entity.position)}`)
        sayGame(`我到 x${travelTarget.x} z${travelTarget.z} 附近啦，位置 ${posStr(bot.entity.position)}，开始在这边生存建房子`, true)
        travelOn = false
        homePos = bot.entity.position.clone()
        houseOrigin = null
        placedBlocks = 0
        startSurvival()
        break
      }
      if (Date.now() - lastTravelSay > 150000) {
        lastTravelSay = Date.now()
        sayGame(`赶路中，我在 ${posStr(bot.entity.position)}，离目标还剩约 ${Math.round(remain)} 格，血量 ${bot.health}`)
      }
      await eatIfNeeded()
      const hostile = nearestHostile(14)
      if (hostile && bot.health >= 8) { sayGame(`路上遇到${hostile.entity.name}了，我来打`); await fightHostile(hostile); continue }
      if (hostile && bot.health < 8) {
        slog(`血量低 ${bot.health}，躲开怪物继续赶路`)
        sayGame(`我血量低，先躲开怪物继续赶路`)
        // 朝目标方向 sprint 跑一段
        await bot.lookAt(new Vec3(travelTarget.x, bot.entity.position.y + 1.6, travelTarget.z), true).catch(() => {})
        bot.setControlState('forward', true); bot.setControlState('sprint', true); bot.setControlState('jump', true)
        await sleep(2500); bot.clearControlStates()
        continue
      }
      // 在水里：朝目标游
      const feetBlock = bot.blockAt(bot.entity.position.floored())
      if (feetBlock && /water/.test(feetBlock.name)) {
        slog(bot.food > 6 ? '[身法] 疾跑游泳朝目标游 氧气=' + bot.oxygenLevel : '[小知识] 饥饿' + bot.food + '不高于6不能疾跑，普通游泳先找吃的')
        await bot.lookAt(new Vec3(travelTarget.x, bot.entity.position.y + 0.5, travelTarget.z), true).catch(() => {})
        bot.setControlState('forward', true); bot.setControlState('sprint', bot.food > 6); bot.setControlState('jump', true)
        await sleep(4000); bot.clearControlStates()
        continue
      }
      // 分段路标：朝目标 40 格，卡住就换角度/距离
      const p = bot.entity.position
      const dx = travelTarget.x - p.x; const dz = travelTarget.z - p.z
      const len = Math.hypot(dx, dz) || 1
      const seg = Math.min(12, remain)
      const angleOff = stuckCount === 0 ? 0 : (stuckCount % 2 ? 0.6 : -0.6) * Math.ceil(stuckCount / 2)
      const cos = Math.cos(angleOff); const sin = Math.sin(angleOff)
      const ux = dx / len; const uz = dz / len
      const wx = Math.round(p.x + (ux * cos - uz * sin) * seg)
      const wz = Math.round(p.z + (ux * sin + uz * cos) * seg)
      const before = remain
      slog(`路标点 ${wx},${wz}（分段 ${Math.round(seg)} 格${angleOff ? '，绕行角度 ' + angleOff.toFixed(1) : ''}）`)
      let ok = false
      // 1) pathfinder with correct surface Y (old code used wrong Y -> No path)
      try {
        const gy = groundYAt(wx, wz, Math.floor(p.y))
        if (gy !== null && Math.abs(gy + 1 - p.y) <= 10) {
          slog(`寻路到路标 ${wx},${gy + 1},${wz}`)
          ok = await gotoNear(wx, gy + 1, wz, 2, 18000)
          slog(`寻路结果 ok=${ok} 位置 ${posStr(bot.entity.position)}`)
        } else slog(`路标 ${wx},${wz} 地表高度未知/落差大，改安全步行`)
      } catch (e) { slog('寻路出错:', e.message) }
      // 2) safe manual walk fallback: cliff/obstacle checks, no blind sprint-jump
      if (!ok && travelOn) {
        try { ok = await safeWalkTo(wx, wz, 20000) } catch (e) { bot.clearControlStates(); slog('安全步行出错:', e.message) }
      }
      const progressed = before - distToTarget()
      if (!ok && progressed < 3) {
        stuckCount++
        slog(`推进不顺（推进 ${Math.round(progressed)} 格），卡在 ${posStr(bot.entity.position)}，第 ${stuckCount} 次换路`)
        if (stuckCount % 3 === 0) sayGame(`我赶路卡在 ${posStr(bot.entity.position)} 附近了，正在换路绕过去，剩余约 ${Math.round(distToTarget())} 格`)
        if (stuckCount >= 15) {
          // standing requirement: never give up, reset angle cycle and keep trying other routes
          slog(`连续卡住多次，重置绕行角度继续试，位置 ${posStr(bot.entity.position)}，剩余 ${Math.round(distToTarget())} 格`)
          sayGame(`这条路不好走，我换个方向继续绕，位置 ${posStr(bot.entity.position)}，剩余约 ${Math.round(distToTarget())} 格`)
          stuckCount = 0
          await sleep(2000)
        }
      } else {
        stuckCount = 0
        slog(`推进了 ${Math.round(progressed)} 格，到 ${posStr(bot.entity.position)}，剩余约 ${Math.round(distToTarget())} 格`)
      }
    } catch (e) {
      slog('赶路循环出错，继续:', e.message)
      await sleep(3000)
    }
  }
  travelRunning = false
  slog('赶路模式结束/已停止，位置', bot.entity ? posStr(bot.entity.position) : '?')
}
function startTravel (x, z) { const cooked=bot.inventory?bot.inventory.items().filter(i=>/^(cooked_|bread|baked_potato)/.test(i.name)).reduce((a,i)=>a+i.count,0):0; if(cooked<16){ slog('[reserve] cooked '+cooked+'/16 travel refused'); startSurvival(); return false }
  if (!bot.entity) { slog('还没进服，不能赶路'); return false }
  survivalOn = false
  following = null
  travelTarget = { x: Number(x), z: Number(z) }
  travelOn = true
  stuckCount = 0
  travelLoop()
  return true
}
function stopAll () {
  travelOn = false
  survivalOn = false
  stopMoving()
}


// ---------------- MC 知识 / 需求 / 学习记忆 ----------------
let MC_KNOWLEDGE = {}
try { MC_KNOWLEDGE = JSON.parse(require('fs').readFileSync(require('path').join(process.cwd(), 'knowledge.json'), 'utf8').replace(/^\uFEFF/, '')) } catch {}
const DEVELOPMENT_PLAN = [
  { stage: 1, name: '生存基础', goals: '砍树、木工具、小木屋、食物、打怪自保' },
  { stage: 2, name: '农场与畜牧', goals: '种小麦胡萝卜、围栏养牛羊猪鸡、繁殖、熟食、羊毛做床' },
  { stage: 3, name: '发育升级', goals: '挖矿、石铁工具盔甲、熔炉冶炼、火把、仓库箱子' },
  { stage: 4, name: '机器与刷怪塔', goals: '简单红石机器、刷怪塔平台加水流收集' },
  { stage: 5, name: '药水', goals: '下地狱拿烈焰棒地狱疣、酿造治疗夜视药水' }
]

const memoryFile = require('path').join(process.cwd(), 'memory.json')
let memory = { plans: [], lessons: [], taught: [], stuckSpots: [], stats: { deaths: 5, creeperDeaths: 0 }, heardPlayers: [], knownPlayers: [], greetedAt: {}, pendingCome: null, lastTalker: null, lastSpawnGreetAt: 0, markedLocation: null, homeConfirmed: false, priority: 'safety first, autonomous survival and silent learning in current area' }
try { memory = { ...memory, ...JSON.parse(require('fs').readFileSync(memoryFile, 'utf8').replace(/^\uFEFF/, '')) } } catch {}
try {
  const expLines = require('fs').readFileSync(require('path').join(process.cwd(), 'experience.log'), 'utf8').split('\n').filter(Boolean)
  if (!memory.lessons || !memory.lessons.length) memory.lessons = expLines.slice(-20).map(l => { try { return JSON.parse(l) } catch { return { text: l } } })
  const deathCount = expLines.filter(l => l.includes('死了')).length
  if (!memory.stats) memory.stats = { deaths: 0, creeperDeaths: 0 }
  memory.stats.deaths = Math.max(memory.stats.deaths || 0, deathCount)
} catch {}
if (!memory.development) memory.development = { stage: 1, plan: DEVELOPMENT_PLAN, progress: '阶段1进行中：保命、找吃的、羊毛做床，没定家地点先不建房' }
saveMemory()
function saveMemory () { try { require('fs').writeFileSync(memoryFile, JSON.stringify(memory, null, 2)) } catch (e) { slog('保存记忆失败', e.message) } }
function learnLesson (text) {
  memory.lessons.push({ at: new Date().toISOString(), text })
  if (memory.lessons.length > 100) memory.lessons = memory.lessons.slice(-100)
  try {
    const expFile = require('path').join(process.cwd(), 'experience.log')
    require('fs').appendFileSync(expFile, JSON.stringify({ at: new Date().toISOString(), text }) + '\n')
    const lines = require('fs').readFileSync(expFile, 'utf8').split('\n').filter(Boolean)
    if (lines.length > 500) {
      const summary = JSON.stringify({ at: new Date().toISOString(), text: `旧经验摘要：共 ${lines.length - 100} 条已压缩，最近经验保留` })
      require('fs').writeFileSync(expFile, summary + '\n' + lines.slice(-100).join('\n') + '\n')
      slog('经验日志已压缩，保留最近100条')
    }
  } catch {}
  saveMemory(); slog('学到经验:', text)
}
let stoppedByUser = false
let resumeAt = 0
let lastNeedSay = 0
let lastSummaryAt = Date.now()
let greetedPlayers = new Set()
function rememberPlayer (name) {
  if (!name || name === bot.username) return
  heardPlayers.add(name)
  memory.heardPlayers = [...new Set([...(memory.heardPlayers || []), name])]
  memory.knownPlayers = [...new Set([...(memory.knownPlayers || []), name])]
  saveMemory()
}
function greetPlayer (name) {
  rememberPlayer(name)
  memory.greetedAt = memory.greetedAt || {}
  if (Date.now() - Math.max(memory.greetedAt[name] || 0, memory.lastSpawnGreetAt || 0) < 4 * 3600000) { slog('[打招呼] 冷却中不重复打招呼', name); return false }
  memory.greetedAt[name] = Date.now(); saveMemory()
  sayGame(`你好 ${name}，我是 BlockBuddy 方块伙伴，AI陪玩机器人，我在自己生存学习，你在干嘛呀`, true)
  return true
}
function hasKnownBed () { // [hasKnownBed] 有床不问羊毛, 聊天只说真实状态不编造
  try {
    if (invItem(/_bed$/)) return true
    if (typeof findBedBlock === 'function' && bot.registry && findBedBlock()) return true
    if (memory && memory.campBed && memory.campBed.x != null) return true // [hasKnownBed-v2]
    const places = (memory && memory.places) || []
    if (places.some(p => p && (p.category === 'bed' || (p.bed && p.bed.x != null)))) return true // 备注写床不算真有床
    const chests = (memory && memory.chests) || []
    if (chests.some(c => c && c.items && Object.keys(c.items).some(n => /_bed$/.test(n) && c.items[n] > 0))) return true
  } catch {}
  return false
}
function currentNeeds () {
  const needs = []
  if (bot.food < 10) needs.push(bot.inventory.items().some(i => FOODS.includes(i.name)) ? '我饿了，先吃点东西' : '我饿了，谁有吃的给我一点吗')
  if (bot.health < 8) needs.push('我受伤了，要躲一下回血')
  if (!invItem(/_sword$/)) needs.push('我还没有武器，谁有木头给我一点吗')
  if (!invItem(/_pickaxe$/)) needs.push('谁有木头给我一点吗，我要做木镐挖石头')
  if (isNight() && !memory.homeConfirmed) needs.push('天黑了，我先保命躲怪')
  if (woolCount() < 3 && !hasKnownBed()) needs.push('谁有羊毛吗，我想做床睡觉保存重生点') // [hasKnownBed] 有床不问羊毛
  if (memory.homeConfirmed && houseOrigin && houseMissing().length > 0 && buildCount() < houseMissing().length) needs.push(`建房还差约 ${houseMissing().length - buildCount()} 块木板，我去砍树`)
  if (bot.inventory.items().length >= 35) needs.push('背包快装不下了')
  if (travelOn && travelTarget) needs.push(`我的目标是去 ${travelTarget.x},${travelTarget.z} 在那安家`)
  return needs
}
function expressNeeds (force) {
  const now = Date.now()
  if (!force && now - lastNeedSay < 600000) return
  if (!force && !onlineOthers().length) { lastNeedSay = now; return } // 没人不生成需求句, 尝试记账防反复触发
  const needs = currentNeeds()
  if (!needs.length) return
  lastNeedSay = now
  const text = needs[Math.floor(Math.random() * needs.length)]
  slog('需求:', text, '| 全部需求:', needs.join('；'))
  const others = onlineOthers()
  let ask = text
  if (/谁有|给我|需要/.test(text) && others.length === 1) ask = others[0] + ' ' + text.replace(/^谁有/, '你有')
  sayGame(ask)
}
function stageSummary () {
  const plan = memory.plans.length ? memory.plans[memory.plans.length - 1].text : '基础生存发育, 储备达标后按玩家指令前往标记点'
  const lesson = memory.lessons.length ? memory.lessons[memory.lessons.length - 1].text : '还在学习'
  slog('后台阶段总结（不发游戏聊天），计划', plan, '经验', lesson, statusText())
}
function woolCount () { return invCount(/_wool$/) }
async function exploreForFood () {
  // 在出生点附近分方向探索找猎物/羊，不去标记地点、不走太远（保命）
  const a = Math.random() * Math.PI * 2; const r = 18 + Math.random() * 22
  const x = Math.round(homePos.x + Math.cos(a) * r); const z = Math.round(homePos.z + Math.sin(a) * r)
  const gy = groundYAt(x, z, homePos.y)
  slog(`[找吃的] 去 ${x},${z} 附近找猎物/羊，饥饿 ${bot.food} 羊毛 ${woolCount()}`)
  if (gy !== null) await gotoNear(x, gy + 1, z, 2, 25000)
  if (await huntFood(40)) await eatIfNeeded()
}
async function huntFood (range = 32) {
  const needWool = woolCount() < 3
  const preyList = Object.values(bot.entities).filter(e => e && e.position && ['pig', 'cow', 'chicken', 'sheep', 'rabbit'].includes(e.name) && e.position.distanceTo(bot.entity.position) < range)
    .sort((a, b) => ((needWool && b.name === 'sheep') - (needWool && a.name === 'sheep')) || a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))
  const prey = preyList[0]
  if (!prey) { slog(`[打猎] ${range} 格内没猎物，饥饿 ${bot.food} 羊毛 ${woolCount()}`); return false }
  if (nearestHostile(12) && bot.health < 16) { slog('[打猎] 附近有怪，先保命不打猎'); return false }
  sayGame(`我饿了，前面有${prey.name}，我去打点吃的`)
  slog(`[打猎] 目标 ${prey.name} 距离 ${Math.round(prey.position.distanceTo(bot.entity.position))}，需要羊毛=${needWool}`)
  await equipBest([/_sword$/, /_axe$/])
  const foodBefore = invCount(/^(beef|porkchop|chicken|mutton|rabbit|cooked_.*)$/); const woolBefore = woolCount()
  const start = Date.now()
  while (Date.now() - start < 45000 && bot.entities[prey.id]) {
    if (bot.health < 8) { slog('[打猎] 血量低，停手避险'); break }
    const cur = bot.entities[prey.id]
    if (!cur || !cur.position) break
    const d = cur.position.distanceTo(bot.entity.position)
    await bot.lookAt(cur.position.offset(0, 0.5, 0), true).catch(() => {})
    if (d > 2.6) {
      const ok = await gotoNear(cur.position.x, cur.position.y, cur.position.z, 1, 8000)
      if (!ok && cur.position.distanceTo(bot.entity.position) > 6) { slog('[打猎] 够不着猎物，换目标'); break }
    } else {
      bot.setControlState('jump', true); await sleep(250); bot.setControlState('jump', false)
      try { bot.attack(cur) } catch {}; await sleep(620)
    }
  }
  bot.clearControlStates()
  await collectDrops()
  const gainedFood = invCount(/^(beef|porkchop|chicken|mutton|rabbit|cooked_.*)$/) - foodBefore
  const gainedWool = woolCount() - woolBefore
  slog(`[打猎] 结束 饥饿 ${bot.food} 新增食物 ${gainedFood} 新增羊毛 ${gainedWool} 羊毛总 ${woolCount()}`)
  if (gainedFood > 0 || gainedWool > 0) learnLesson(`打猎成功：${prey.name} 掉食物${gainedFood} 羊毛${gainedWool}，羊能同时给肉和羊毛做床`)
  return gainedFood > 0 || gainedWool > 0
}
function diagText () {
  if (!bot.entity) return '没进服'
  const p = bot.entity.position.floored()
  const around = []
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    const feet = bot.blockAt(p.offset(dx, 0, dz))
    const head = bot.blockAt(p.offset(dx, 1, dz))
    const below = bot.blockAt(p.offset(dx, -1, dz))
    around.push(`${dx},${dz}:脚下${below ? below.name : '?'} 脚${feet ? feet.name : '?'} 头${head ? head.name : '?'}`)
  }
  return `位置 ${posStr(bot.entity.position)} onGround=${bot.entity.onGround} 速度=${bot.entity.velocity} 周围 ${around.join(' | ')}`
}
setInterval(() => {
  if (!bot.entity || stoppedByUser) return
  if (!travelOn && !survivalOn && !following && resumeAt && Date.now() > resumeAt) {
    resumeAt = 0
    slog('临时指令结束，恢复自主')
    homePos = bot.entity.position.clone(); startSurvival()
  }
  if (Date.now() - lastSummaryAt > 600000 && (travelOn || survivalOn)) { lastSummaryAt = Date.now(); stageSummary() }
}, 10000)

// 调皮性格：偶尔轻拍玩家一下就跑，边界：空手、一击、血低不打、说别闹立刻停并记住
let lastPrankAt = 0
setInterval(async () => {
  try {
    if (!bot.entity || stoppedByUser || Date.now() - lastPrankAt < 20 * 60000) return
    if (Math.random() > 0.25) return
    const target = Object.values(bot.players).map(pl => pl && pl.entity).find(e => e && e !== bot.entity && e.position && e.position.distanceTo(bot.entity.position) < 6 && (e.health === undefined || e.health > 10))
    if (!target) return
    const name = target.username || '玩家'
    if (memory.noPrank && memory.noPrank.includes(name)) return
    lastPrankAt = Date.now()
    try { await bot.unequip('hand') } catch {}
    await bot.lookAt(target.position.offset(0, 1.2, 0), true).catch(() => {})
    bot.attack(target)
    sayGame(`嘿嘿，拍到 ${name} 啦，我跑！`, true)
    slog('调皮轻拍', name)
    const away = bot.entity.position.plus(bot.entity.position.minus(target.position).normalize().scaled(8))
    await gotoNear(away.x, away.y, away.z, 1, 8000)
  } catch (e) { slog('调皮失败', e.message) }
}, 60000)

// heartbeat: external watchdog restarts the bot if this log goes stale (hung event loop)
setInterval(() => { if (!spawnedAlive || !bot.entity || !(bot.health > 0)) return; try { console.log('[heartbeat]', bot.entity ? posStr(bot.entity.position) : 'no-entity', 'hp', bot.health, 'food', bot.food, travelOn ? 'travel' : (survivalOn ? 'survival' : 'idle')) } catch {} }, 30000)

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

bot.on('playerJoined', player => {
  if (!player || player.username === bot.username) return
  slog('玩家上线:', player.username)
  rememberPlayer(player.username)
  setTimeout(() => greetPlayer(player.username), 2000)
})

bot.on('kicked', reason => { spawnedAlive = false; console.log('[bot] kicked:', JSON.stringify(reason), 'lastAction=', JSON.stringify(globalThis.__bbLastAction||null), 'lastScan=', JSON.stringify(globalThis.__bbLastScan||null)) }) // Q5 flying证伪
bot.on('respawn', () => { spawnedAlive = true; console.log('[bot] respawned, 主线恢复') })
bot.on('error', err => console.log('[bot] error:', err.message))
// [anti-kill] 异常兜底不退出, 面板负责断线后自动拉起
process.on('uncaughtException', e => { try { console.log('[anti-kill] uncaughtException 已兜底:', e && e.message) } catch {} })
process.on('unhandledRejection', e => { try { console.log('[anti-kill] unhandledRejection 已兜底:', e && e.message || e) } catch {} })
bot.on('end', reason => { console.log('[bot] disconnected:', reason); process.exit(0) })
bot.on('death', () => { spawnedAlive = false
 if(!memory.homeConfirmed){homePos=null;houseOrigin=null} console.log('[bot] died, waiting for respawn'); memory.stats.deaths++; try { memory.lastDeath = { x: Math.round(bot.entity.position.x), y: Math.round(bot.entity.position.y), z: Math.round(bot.entity.position.z), at: new Date().toISOString(), inventory: invSummary() }; slog('[死亡掉落] 记下位置供捡回', JSON.stringify(memory.lastDeath)) } catch {} saveMemory(); learnLesson(`在 ${bot.entity ? posStr(bot.entity.position) : '?'} 死了，重生后继续，血低要躲`); slog('我死了，重生后继续当前任务') })
bot.on('spawn', () => {
  if (travelOn) slog('重生/进服，继续赶路去', travelTarget)
  if (survivalOn) slog('重生/进服，继续生存')
})

// Optional log file: mirror console output so the supervising agent can
// read status/chat after the fact (MC_LOG_FILE).
const fs = require('fs')
if (process.env.MC_LOG_FILE) {
  const logStream = { write: () => {} } // panel captures stdout, single writer
  const origLog = console.log.bind(console)
  console.log = (...args) => {
    const line = `[${new Date().toISOString()}] ${args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')}`
    origLog(line)
    logStream.write(line + '\n')
  }
}

// stdin + command-file control channels for the supervising agent.
let skills = null
try { skills = require('./skills').attach(bot, { getMemory: () => memory, saveMemory }); console.log('[bot] skills attached') } catch (e) { console.log('[bot] skills attach failed', e.message) }
setInterval(() => { try { if (skills && bot.entity) console.log('[state] ' + JSON.stringify(skills.state())) } catch {} }, 30000)
// MC_CMD_FILE: append one command per line; the bot polls and executes
// new lines (same commands as stdin). This lets the agent control the
// bot over SSH without keeping stdin attached.
async function handleCommand (line) {
  const [cmd, ...rest] = line.trim().split(/\s+/)
  try {
    if (cmd === 'say') { const c = cleanChatText(rest.join(' ')); if (c) bot.chat(c) }
    else if (cmd === 'follow') followPlayer(rest[0])
    else if (cmd === 'come') comeToPlayer(rest[0])
    else if (cmd === 'goto') gotoXYZ(Number(rest[0]), Number(rest[1]), Number(rest[2]))
    else if (cmd === 'stop') stopAll()
    else if (cmd === 'mode' && rest[0] === 'command') { commandMode = true; survivalOn = false; travelOn = false; following = null; stopMoving(); if (skills) skills.stop(); slog('[模式] 玩家指令模式: 只听玩家指令不自主乱跑, 保命反射照常') }
    else if (cmd === 'mode' && rest[0] === 'free') { commandMode = false; stoppedByUser = false; slog('[模式] 自由生存模式: 自主发育'); startSurvival() }
    else if (cmd === 'auto' || cmd === 'survival') startSurvival()
    else if (cmd === 'travel') startTravel(Number(rest[0]), Number(rest[1]))
    else if (cmd === 'jump') jump()
    else if (cmd === 'dig') console.log('[bot] dig:', await digLookingBlock())
    else if (cmd === 'place') console.log('[bot] place:', await placeLookingBlock())
    else if (cmd === 'status') console.log('[bot]', statusText())
    else if (cmd === 'diag') console.log('[bot] diag', diagText())
    else if (cmd === 'needs') expressNeeds(true)
    else if (cmd === 'skill' && skills) { const wasSurvival = survivalOn; survivalOn = false; skillRunning = true; stopMoving(); await sleep(1200); try { const r = await skills.run(rest[0], JSON.parse(rest.slice(1).join(' ') || '{}')); console.log('[bot] skill done', JSON.stringify(r)) } finally { skillRunning = false } if (wasSurvival && !commandMode && !stoppedByUser && bot.entity) startSurvival() }
    else if (cmd === 'quit') { bot.quit('bye'); setTimeout(() => process.exit(0), 500) }
    else if (cmd) console.log('[bot] unknown command:', cmd)
  } catch (e) {
    console.log('[bot] command failed:', e.message)
  }
}

const readline = require('readline')
readline.createInterface({ input: process.stdin }).on('line', handleCommand)

if (process.env.MC_CMD_FILE) {
  const cmdFile = process.env.MC_CMD_FILE
  try { if (!fs.existsSync(cmdFile)) fs.writeFileSync(cmdFile, '') } catch {}
  let offset = 0
  try { offset = fs.statSync(cmdFile).size } catch {}
  setInterval(() => {
    try {
      const size = fs.statSync(cmdFile).size
      if (size < offset) offset = 0 // file truncated/rotated
      if (size === offset) return
      const fd = fs.openSync(cmdFile, 'r')
      const buf = Buffer.alloc(size - offset)
      fs.readSync(fd, buf, 0, buf.length, offset)
      fs.closeSync(fd)
      offset = size
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) handleCommand(line)
      }
    } catch (e) {
      console.log('[bot] cmd file poll failed:', e.message)
    }
  }, 1000)
  console.log('[bot] command file polling:', cmdFile)
}




// ---- 床/睡觉/重生点 ----
let bedPos = null
function woolItem () { return bot.inventory.items().find(i => /_wool$/.test(i.name) && i.count >= 3) }
function findBedBlock () {
  const ids = Object.values(bot.registry.blocksByName).filter(b => /_bed$/.test(b.name)).map(b => b.id)
  return bot.findBlock({ matching: ids, maxDistance: 32 })
}
async function ensureBed () {
  let bed = findBedBlock()
  if (bed) { bedPos = bed.position.clone(); return bed }
  if (invItem(/_bed$/)) {
    const campPlace = (memory.places || []).find(p => p && p.category === 'survival_base') // [camp-bed-gate]
    if (campPlace && Math.hypot(campPlace.x - bot.entity.position.x, campPlace.z - bot.entity.position.z) > 32) {
      if (!globalThis.__bbCampBedLogAt || Date.now() - globalThis.__bbCampBedLogAt > 300000) {
        globalThis.__bbCampBedLogAt = Date.now()
        slog('[床] 背包有床但离营地' + Math.round(Math.hypot(campPlace.x - bot.entity.position.x, campPlace.z - bot.entity.position.z)) + '格, 带回营地再放, 不随地放床')
      }
      return null
    }
    const base = campPlace ? { x: campPlace.x, y: campPlace.y || bot.entity.position.y, z: campPlace.z } : (houseOrigin || homePos || bot.entity.position)
    const bx = Math.round(base.x) + 1; const bz = Math.round(base.z) + 1
    const gy = groundYAt(bx, bz, Math.round(base.y))
    if (gy !== null && isAirBlock(bot.blockAt(new Vec3(bx, gy + 1, bz)))) {
      await gotoNear(bx, gy + 1, bz, 2)
      try {
        await bot.equip(invItem(/_bed$/), 'hand')
        await bot.placeBlock(bot.blockAt(new Vec3(bx, gy, bz)), new Vec3(0, 1, 0))
        slog('[床] 床临时放在 ' + bx + ',' + (gy + 1) + ',' + bz + (memory.homeConfirmed ? '' : '（没定家地点，临时睡觉用）'))
        sayGame('我把床放好啦，晚上睡觉保存重生点')
      } catch (e) { slog('[床] 放床失败:', e.message) }
    }
    bed = findBedBlock(); if (bed) bedPos = bed.position.clone()
    return bed
  }
  const wool = woolItem()
  if (wool && plankCount() >= 3) {
    const table = findTableBlock()
    const bedName = wool.name.replace(/_wool$/, '_bed')
    if (table && await craftByName(bedName, 1, table)) { slog('[床] 合成床成功 ' + bedName); return ensureBed() }
  }
  return null
}
async function sleepInBed () {
  const bed = await ensureBed()
  if (!bed) { if (!globalThis.__bbNoBedLogAt || Date.now() - globalThis.__bbNoBedLogAt > 300000) { globalThis.__bbNoBedLogAt = Date.now(); slog('[床] 还没实床, 夜里先躲藏天亮凑羊毛做床放营地') } return false } // [night-hunt-gate]
  if (nearestHostile(10)) { slog('[床] 附近有怪物，睡不着，先清怪'); return false }
  try {
    await gotoNear(bed.position.x, bed.position.y, bed.position.z, 2)
    sayGame('天黑啦，我睡觉保存重生点')
    if (bot.isSleeping) { try { await bot.wake() } catch {} await sleep(500) }
    await bot.sleep(bed)
    slog('[床] 睡着了，重生点已保存')
    const others = Object.keys(bot.players || {}).filter(n => n !== bot.username).length > 0
    const t0 = Date.now(); const timeoutMs = others ? 60000 : 180000
    while (bot.isSleeping && Date.now() - t0 < timeoutMs) {
      await sleep(2000)
      const tod = bot.time ? bot.time.timeOfDay : null
      if (tod != null && (tod < 12500 || tod >= 23500)) break
    }
    for (let i = 0; i < 3 && bot.isSleeping; i++) {
      try { await Promise.race([bot.wake(), sleep(3000)]) } catch {}
      await sleep(400)
      if (bot.isSleeping) { bot.setControlState('sneak', true); await sleep(250); bot.setControlState('sneak', false); bot.setControlState('jump', true); bot.setControlState('forward', true); await sleep(450); bot.clearControlStates() }
    }
    slog('[床] 起床实查 isSleeping=' + !!bot.isSleeping)
    return !bot.isSleeping
  } catch (e) { try { if (bot.isSleeping) await bot.wake() } catch {}; slog('[床] 睡觉失败:', e.message); return false }
}
bot.on('wake', () => slog('[床] 醒了，重生点在床边'))
let bedBusy = false
setInterval(async () => {
  if (!bot.entity || !survivalOn || bedBusy || stoppedByUser) return
  bedBusy = true
  try {
    if (bot.isSleeping && !isNight()) { try { await bot.wake() } catch {}; slog('[床] 天亮强制起床 isSleeping=' + !!bot.isSleeping) }
    else if (isNight() && !bot.isSleeping) await sleepInBed()
    else if (!isNight()) await ensureBed()
  } catch (e) { slog('[床] 出错:', e.message) }
  bedBusy = false
}, 25000)









