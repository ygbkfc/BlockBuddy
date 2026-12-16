'use strict'
/* BlockBuddy 技能库 —— 学豆包直播/Mindcraft/Voyager 的分层做法:
 * 云端大模型只做高层决策(几秒一次, 输出技能调用+聊天),
 * 本地技能连续执行动作原语(寻路/收集/合成/战斗...), 身体不等 AI。
 * 每个技能自带超时、卡住脱困、结构化失败反馈 [skill-result] {...},
 * 状态用结构化数据 [state] {...} 喂 AI, 不看像素。
 *
 * 接入机器人核心(bot.js)只需三行:
 *   const skills = require('./skills').attach(bot)
 *   // 命令通道收到 "skill <名字> <JSON参数>" 时:
 *   skills.run(name, args)
 *   // 每 5 秒: console.log('[state] ' + JSON.stringify(skills.state()))
 */
const { Vec3 } = require('vec3')

const HOSTILES = new Set(['zombie', 'skeleton', 'creeper', 'spider', 'cave_spider', 'enderman',
  'witch', 'slime', 'drowned', 'husk', 'stray', 'pillager', 'vindicator', 'phantom', 'warden',
  'blaze', 'ghast', 'magma_cube', 'zombified_piglin', 'piglin_brute', 'ravager', 'evoker'])
const FOODS = ['cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton', 'cooked_cod',
  'cooked_salmon', 'bread', 'baked_potato', 'carrot', 'apple', 'melon_slice', 'sweet_berries',
  'beef', 'porkchop', 'chicken', 'mutton', 'cod', 'salmon', 'potato', 'cookie', 'pumpkin_pie']
const sleep = ms => new Promise(r => { const t = setTimeout(r, ms); if (t.unref) t.unref() })

const CATALOG = [
  { name: 'follow', args: '{player}', desc: '持续跟随玩家(直到新技能/停下)' },
  { name: 'come', args: '{player}', desc: '走到玩家身边' },
  { name: 'goto', args: '{x,y,z}', desc: '寻路到坐标' },
  { name: 'collect', args: '{block,count}', desc: '收集方块如 oak_log/stone/dirt, 自动找最近的挖' },
  { name: 'mine', args: '{ore,count}', desc: '挖矿如 coal_ore/iron_ore, 找不到会下探找' },
  { name: 'craft', args: '{item,count}', desc: '合成物品如 oak_planks/stick/crafting_table' },
  { name: 'fight', args: '{}', desc: '打最近的敌对怪, 血低自动逃' },
  { name: 'flee', args: '{}', desc: '逃离最近的威胁' },
  { name: 'eat', args: '{}', desc: '吃背包里的食物' },
  { name: 'sleep', args: '{}', desc: '找附近的床睡觉(夜晚)' },
  { name: 'build', args: '{blueprint:"shelter|house",confirmedByUser}', desc: 'shelter=临时遮挡不算家; house=固定家, 已有家标记绝不建第二个, 没家先聊天确认选址' },
  { name: 'organize', args: '{}', desc: '整理背包: 同类合并, 工具/食物/材料分区排序, 背包满自动存材料进箱子' },
  { name: 'store', args: '{item,count}或{allMaterials:true}', desc: '分类存箱子: 食物/矿石材料/工具装备/木材建筑/杂物各进各箱, 没有新建并记category+坐标+清单; 身上熟食常备16多余才存' },
  { name: 'retrieve', args: '{item,count}', desc: '按记忆找到存了该物品的箱子, 过去取出并更新记忆' },
  { name: 'hunt', args: '{count}', desc: '采食补储备: 打猎/浆果/苹果/作物/钓鱼/农场, 烤熟到身上熟食>=16才停; 血低/附近有怪先保命' },
  { name: 'smelt', args: '{item,count}', desc: '熔炉冶炼如 raw_iron->iron_ingot, 没熔炉用8圆石合成放旁边, 自动加燃料等出炉' },
  { name: 'develop', args: '{target:"stone|iron|diamond",minutes}', desc: '阶段发育: 保命+稳定食物第一, 再砍树->石工具->挖煤铁->熔炉->铁套->下探钻石; 夜里躲, 血低饿先吃/打猎, 不去标记地点建房' },
  { name: 'farm', args: '{}', desc: '农场长期食物: 收成熟作物补种, 种种子/胡萝卜/土豆, 给动物喂食繁殖' },
  { name: 'travel', args: '{x,z,minutes}', desc: '边发育边赶路到指定地点: 身上熟食<16硬拦截不远行先采食储备, 分段路标100-200格, 遇大片水域做船坐船, 夜躲保命, 到附近停下汇报不建房' },
  { name: 'sneak', args: '{seconds,forward}', desc: '潜行身法: 按住潜行防边缘掉落, 可缓慢前移' },
  { name: 'bridge', args: '{distance,dx,dz}', desc: '搭路垫脚: 潜行在边缘向指定方向逐格放方块过沟' },
  { name: 'pillar', args: '{height}', desc: '垫脚上高: 跳起在脚下放方块逐格升高' },
  { name: 'mark', args: '{name,category,note}', desc: '标记多基地地点: 家/生存基地/生电基地/农场/刷怪塔/矿洞/村庄/传送门, 记名称坐标类别备注' },
  { name: 'places', args: '{query}', desc: '查记住的地点/基地, 问路时报名称类别坐标' },
  { name: 'route_record', args: '{name,action:"start|point|stop"}', desc: '记录路线: 跟随玩家时记路径点/传送门/维度切换, 存 routes 记忆' },
  { name: 'route', args: '{name}', desc: '按记住的路线复走(含地狱交通), 装备/储备不够不单独走地狱' },
  { name: 'wander', args: '{}', desc: '附近随便逛逛探索' },
  { name: 'idle', args: '{}', desc: '原地待机' },
  { name: 'stop', args: '{}', desc: '停下当前技能' }
]

// 方块挖掉后掉落物名字(矿石/石头与方块同名不同物, 按掉落物计数才准)
const DROP_OF = { coal_ore: 'coal', deepslate_coal_ore: 'coal', iron_ore: 'raw_iron',
  deepslate_iron_ore: 'raw_iron', gold_ore: 'raw_gold', deepslate_gold_ore: 'raw_gold',
  copper_ore: 'raw_copper', deepslate_copper_ore: 'raw_copper', diamond_ore: 'diamond',
  deepslate_diamond_ore: 'diamond', emerald_ore: 'emerald', deepslate_emerald_ore: 'emerald',
  lapis_ore: 'lapis_lazuli', deepslate_lapis_ore: 'lapis_lazuli', redstone_ore: 'redstone',
  deepslate_redstone_ore: 'redstone', nether_quartz_ore: 'quartz', stone: 'cobblestone',
  grass_block: 'dirt', glowstone: 'glowstone_dust', sweet_berry_bush: 'sweet_berries' }

// ---------- 背包整理/箱子记忆的纯逻辑(可单测, 不碰机器人) ----------
const TOOL_RE = /(pickaxe|_axe|shovel|_hoe|sword|_bow|crossbow|trident|shield|fishing_rod|shears|flint_and_steel|compass|_helmet|_chestplate|_leggings|_boots|elytra)/
const FOOD_RE = /(cooked_|golden_apple|enchanted_golden_apple|golden_carrot|dried_kelp|_stew|_soup|honey_bottle|chorus_fruit|glow_berries)/
const KEEP_COUNTS = { torch: 16, cooked_beef: 16, cooked_porkchop: 16, cooked_chicken: 16, cooked_mutton: 16, cooked_rabbit: 16, cooked_cod: 16, cooked_salmon: 16, bread: 16, baked_potato: 16, soul_torch: 16, lantern: 4, soul_lantern: 4, stick: 8,
  crafting_table: 1, furnace: 1, chest: 1, bucket: 1, water_bucket: 1, lava_bucket: 1,
  coal: 8, charcoal: 8, cobblestone: 16, dirt: 16 }
const ESSENTIAL = new Set(['torch', 'soul_torch', 'lantern', 'soul_lantern', 'stick',
  'crafting_table', 'furnace', 'chest', 'bucket', 'water_bucket', 'lava_bucket'])
function classifyItem (name) {
  if (TOOL_RE.test(name)) return 'tool'
  if (FOODS.includes(name) || FOOD_RE.test(name)) return 'food'
  if (ESSENTIAL.has(name) || /_bed$/.test(name)) return 'essential'
  return 'material' // 圆石/泥土/煤等虽留一点随身, 分区仍算材料
}
function keepCount (name) {
  if (KEEP_COUNTS[name] != null) return KEEP_COUNTS[name]
  if (name.endsWith('_planks')) return 8 // 留一点木板应急合成, 多的存箱子
  if (/(_log|_wood|_stem|_hyphae)$/.test(name)) return 4
  return 0
}
function aggregateItems (items) {
  const map = new Map()
  for (const i of items || []) {
    if (!i || !i.name) continue
    const cur = map.get(i.name) || { name: i.name, count: 0, type: i.type }
    cur.count += i.count || 0
    if (cur.type == null) cur.type = i.type
    map.set(i.name, cur)
  }
  return [...map.values()]
}
// 存什么: 指定 item 就存它; 否则存材料类(工具/食物全留, 火把/木板/圆石等只存超出随身保留量的部分)
function depositPlan (items, args = {}) {
  const agg = aggregateItems(items)
  if (args.item) {
    const have = agg.find(i => i.name === args.item)
    if (!have || have.count <= 0) return []
    const want = args.count ? Math.min(+args.count, have.count) : have.count
    return want > 0 ? [{ name: have.name, type: have.type, count: want }] : []
  }
  return agg
    .filter(i => !args.category || chestCategory(i.name) === args.category)
    .filter(i => classifyItem(i.name) === 'material' || keepCount(i.name) > 0 || chestCategory(i.name) === 'food')
    .map(i => ({ name: i.name, type: i.type, count: i.count - keepCount(i.name) }))
    .filter(i => i.count > 0)
    .sort((x, y) => y.count - x.count)
}
function itemsText (map, limit = 10) {
  const entries = Object.entries(map || {}).filter(([, c]) => c > 0).sort((x, y) => y[1] - x[1])
  if (!entries.length) return '空'
  const head = entries.slice(0, limit).map(([n, c]) => `${n}x${c}`).join(', ')
  return entries.length > limit ? head + ` 等${entries.length}种` : head
}
function inventorySummary (items, freeSlots) {
  const counts = {}
  const zones = { tool: 0, food: 0, essential: 0, material: 0 }
  for (const i of items || []) { counts[i.name] = (counts[i.name] || 0) + i.count; zones[classifyItem(i.name)] += i.count }
  return { counts, zones, stacks: (items || []).length, freeSlots,
    text: `工具${zones.tool}/食物${zones.food}/随身${zones.essential}/材料${zones.material}, 空位${freeSlots}格: ${itemsText(counts, 12)}` }
}
// 把箱子写进记忆对象: chests 数组 + places 一条「临时储物箱」供记忆板块显示; 其他字段不动
function recordChestInMemory (mem, chestPos, itemsMap, note, category) {
  if (!mem || typeof mem !== 'object') mem = {}
  if (!Array.isArray(mem.chests)) mem.chests = []
  if (!Array.isArray(mem.places)) mem.places = []
  const x = Math.round(chestPos.x), y = Math.round(chestPos.y), z = Math.round(chestPos.z)
  const items = {}
  for (const [n, c] of Object.entries(itemsMap || {})) if (c > 0) items[n] = c
  const updatedAt = new Date().toISOString()
  let entry = mem.chests.find(c => c.x === x && c.y === y && c.z === z)
  if (!entry) { entry = { x, y, z }; mem.chests.push(entry) }
  entry.items = items; entry.updatedAt = updatedAt
  if (category && CHEST_CATEGORIES[category]) entry.category = category
  if (!entry.category) {
    const first = Object.keys(items)[0]
    entry.category = first ? chestCategory(first) : 'misc'
  }
  entry.note = note || `${CHEST_CATEGORIES[entry.category]}(自己放的, 不是建房)`
  const placeNote = `y=${y}; 分类=${CHEST_CATEGORIES[entry.category]}; 物品: ${itemsText(items)}`
  const placeName = CHEST_CATEGORIES[entry.category]
  let place = mem.places.find(p => p.name === placeName && p.x === x && p.z === z)
  if (!place) { place = { name: placeName, x, z }; mem.places.push(place) }
  place.note = placeNote; place.at = updatedAt
  return entry
}
const CHEST_CATEGORIES = { food: '食物箱', ore: '矿石材料箱', tool: '工具装备箱', wood: '木材建筑箱', misc: '杂物箱' }
function chestCategory (name) {
  if (FOODS.includes(name) || FOOD_RE.test(name) || /^(wheat|carrot|potato|beetroot|sweet_berries|apple|melon|pumpkin|kelp|dried_kelp|honey_bottle|egg|milk_bucket|cocoa_beans|sugar)$/.test(name)) return 'food'
  if (TOOL_RE.test(name) || /_(helmet|chestplate|leggings|boots)$/.test(name)) return 'tool'
  if (/(_log|_wood|_planks|_stairs|_slab|_fence|_door|_trapdoor|_sign|stick|dirt|cobblestone|stone|granite|diorite|andesite|deepslate|sand|gravel|glass|_brick|terracotta|concrete|wool)$/.test(name) ||
      /^(dirt|cobblestone|stone|sand|gravel|glass|stick)$/.test(name)) return 'wood'
  if (/(_ore|raw_|_ingot|_nugget|diamond|emerald|coal|charcoal|redstone|lapis|quartz|amethyst|flint|obsidian|netherite)/.test(name)) return 'ore'
  return 'misc'
}
function findChestsForItem (mem, item, fromPos) {
  const chests = (mem && Array.isArray(mem.chests)) ? mem.chests : []
  const cat = chestCategory(item)
  return chests.filter(c => c.items && c.items[item] > 0)
    .sort((a, b) => ((b.category === cat) - (a.category === cat)) || (() => {
      if (!fromPos) return 0
      const da = (a.x - fromPos.x) ** 2 + (a.y - fromPos.y) ** 2 + (a.z - fromPos.z) ** 2
      const db = (b.x - fromPos.x) ** 2 + (b.y - fromPos.y) ** 2 + (b.z - fromPos.z) ** 2
      return da - db
    })())
}

// ---------- 阶段发育纯逻辑(可单测): 保命+稳定食物第一, 再谈装备 ----------
// 输入结构化状态, 输出下一步动作; develop 技能照此循环, AI/生存循环也可复用
function countOf (inv, re) {
  return Object.entries(inv || {}).filter(([n]) => re.test(n)).reduce((a, [, c]) => a + c, 0)
}
const COOKED_RE = /^(cooked_|bread|baked_potato)/
function cookedFoodCount (inv) { return countOf(inv || {}, COOKED_RE) }
function foodReserveStatus (inv, chestFood = 0) {
  const cooked = cookedFoodCount(inv)
  return { cooked, chestFood, carryOk: cooked >= 16, chestOk: chestFood >= 32,
    ok: cooked >= 16 && chestFood >= 32 }
}
// 硬规则: 食物储备没补起来(身上熟食>=16)不许赶路远行
function travelGate (inv) {
  const cooked = cookedFoodCount(inv)
  return cooked >= 16
    ? { ok: true, cooked, reason: `身上熟食${cooked}>=16, 可以赶路` }
    : { ok: false, cooked, reason: `身上熟食${cooked}/16储备不足, 禁止赶路远行, 先在附近采食烤熟储备` }
}
function developPlan (st = {}) {
  const inv = st.inventory || {}
  const hp = st.hp == null ? 20 : st.hp
  const food = st.food == null ? 20 : st.food
  const target = st.target || 'diamond'
  const foodItems = countOf(inv, /^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|cookie|pumpkin_pie)/)
  const has = n => (inv[n] || 0) > 0
  const tier = n => has('diamond_' + n) ? 4 : has('iron_' + n) ? 3 : has('stone_' + n) ? 2 : has('wooden_' + n) ? 1 : 0
  const logs = countOf(inv, /(_log|_wood|_stem|_hyphae)$/)
  const planks = countOf(inv, /_planks$/)
  const cobble = inv.cobblestone || 0
  const stage = tier('pickaxe') >= 3 ? 'iron' : tier('pickaxe') >= 2 ? 'stone' : 'wood'
  // 1 保命: 血低先吃/躲, 饿了先找吃的, 夜里没装备躲着不送
  if (hp <= 8) return { action: foodItems ? 'eat' : 'hide', stage, reason: `血量${Math.round(hp)}低, 先${foodItems ? '吃东西回血' : '躲起来'}, 不打怪不下探` }
  if (food <= 10 && foodItems) return { action: 'eat', stage, reason: `饥饿${food}, 先吃东西` }
  if (food <= 12 && !foodItems) return { action: 'hunt', stage, reason: `饥饿${food}<=12且没食物, 立刻找吃的(浆果/作物/打猎/钓鱼)` }
  // 床优先: 夜里有床就睡觉跳夜+设重生点; 没床才躲夜。白天优先集羊毛做床
  const woolName = Object.keys(inv).find(n => /_wool$/.test(n) && inv[n] >= 3)
  const bedItem = Object.keys(inv).find(n => /_bed$/.test(n) && inv[n] > 0)
  if (st.isNight && (bedItem || st.bedNear)) return { action: 'sleep', stage, reason: '夜里有床, 放床睡觉跳夜并设重生点(有玩家先聊天确认)' }
  if (st.isNight && woolName && planks >= 3 && !st.hostileNear) {
    return { action: 'craft', item: woolName.replace(/_wool$/, '_bed'), stage, reason: '羊毛木板够, 先做床睡觉跳夜' }
  }
  if (st.isNight) return { action: 'hide', stage, reason: '夜里没床, 躲到天亮不送; 天亮优先集羊毛做床' }
  if (!bedItem && !st.bedNear && woolName && planks >= 3) {
    return { action: 'craft', item: woolName.replace(/_wool$/, '_bed'), stage, reason: '羊毛够了优先做床, 夜里睡觉跳夜设重生点' }
  }
  if (!bedItem && !st.bedNear && !woolName && st.sheepNear && tier('pickaxe') >= 1) {
    return { action: 'hunt', stage, reason: '附近有羊, 优先收集羊毛做床(同时得羊肉)' }
  }
  if (st.hostileNear && hp < 14) return { action: 'flee', stage, reason: '附近有怪且血不满, 先避开' }
  // 2 食物储备规则: 身上常备>=16熟食/面包, 箱子储备>=32, 低于就补; 多余生肉烤熟存食物箱
  const cooked = cookedFoodCount(inv)
  const rawMeat = countOf(inv, /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/)
  const chestFood = st.chestFood || 0
  if (rawMeat > 0 && (cooked < 16 || chestFood < 32)) {
    const rawName = Object.keys(inv).find(n => /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/.test(n))
    return { action: 'smelt', item: rawName, stage, reason: `生肉${rawName}烤熟补储备(身上熟食${cooked}/16 箱子${chestFood}/32)` }
  }
  if (cooked > 16 && chestFood < 32) return { action: 'store_food', stage, reason: `身上熟食${cooked}多余, 存食物箱补储备(${chestFood}/32)` }
  if (cooked < 16 && (tier('sword') >= 2 || food <= 16)) {
    // 快速发育: 没石剑且不饿时先走木镐->石套件, 不做木剑浪费木头; 饿了先采食
    return { action: 'hunt', stage, reason: `食物储备不足(身上熟食${cooked}/16 箱子${chestFood}/32), 附近采食/打猎/钓鱼/种地烤熟储备, 不远行` }
  }
  if (cooked >= 16 && chestFood < 32 && food >= 14) {
    return { action: 'hunt', stage, reason: `食物箱储备不足(${chestFood}/32), 继续采食烤熟存食物箱` }
  }
  if (!foodItems && food < 18) return { action: 'hunt', stage, reason: '没有食物储备, 先采食' }
  // 3 快速发育木阶段: 默认只做木镐直奔石套件; 木剑/木斧非必要不做, 有必要(防身/砍树效率)可以做
  if (tier('pickaxe') < 1) {
    if (logs + planks < 8) return { action: 'collect_log', stage, reason: '砍少量原木先做木镐' }
    if (planks < 11 && logs > 0) {
      const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n)) || 'oak_log'
      return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 16, stage, reason: '先把原木合成木板再做工作台/木棍/木镐' }
    }
    if (!has('crafting_table') && !st.tableNear) return { action: 'craft', item: 'crafting_table', stage, reason: '做工作台做木镐' }
    if ((inv.stick || 0) < 2) return { action: 'craft', item: 'stick', count: 4, stage, reason: '补木棍做木镐' }
    return { action: 'craft', item: 'wooden_pickaxe', stage, reason: '先做木镐挖石头, 其他木工具非必要不做' }
  }
  // 必要时可以做木工具: 没石材前有怪防身做木剑, 大量砍树效率需要做木斧; 默认跳过省木头
  if (tier('sword') < 1 && st.hostileNear && planks >= 2 && (inv.stick || 0) >= 1) {
    return { action: 'craft', item: 'wooden_sword', stage, reason: '附近有怪且还没石剑, 有必要做木剑防身' }
  }
  if (tier('axe') < 1 && st.needWoodAxe && planks >= 3 && (inv.stick || 0) >= 2) {
    return { action: 'craft', item: 'wooden_axe', stage, reason: '大量砍树效率需要, 有必要做木斧' }
  }
  // 4 石阶段完整套件: 石镐/石斧/石剑/石锹 + 熔炉, 煤->火把
  const stoneKit = tier('pickaxe') >= 2 && tier('axe') >= 2 && tier('sword') >= 2 && tier('shovel') >= 2
  if (!stoneKit || !has('furnace')) {
    if (cobble < 20) return { action: 'collect_stone', count: 24, stage, reason: '挖石头做完整石套件和熔炉' }
    if ((inv.stick || 0) < 6 && planks < 4 && logs > 0) {
      const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n)) || 'oak_log'
      return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 16, stage, reason: '先合木板补木棍做石套件' }
    }
    if ((inv.stick || 0) < 6 && planks < 4) return { action: 'collect_log', stage, reason: '砍原木补木棍做石套件' }
    if ((inv.stick || 0) < 6) return { action: 'craft', item: 'stick', count: 8, stage, reason: '补木棍做石套件' }
    if (tier('pickaxe') < 2) return { action: 'craft', item: 'stone_pickaxe', stage, reason: '做石镐挖铁' }
    if (tier('axe') < 2) return { action: 'craft', item: 'stone_axe', stage, reason: '做石斧砍树打猎' }
    if (tier('sword') < 2) return { action: 'craft', item: 'stone_sword', stage, reason: '做石剑自保打猎' }
    if (tier('shovel') < 2) return { action: 'craft', item: 'stone_shovel', stage, reason: '做石锹挖土沙砾' }
    return { action: 'craft', item: 'furnace', stage, reason: '做熔炉冶炼烤肉' }
  }
  if (cooked < 16) return { action: 'hunt', stage, reason: `石套件完成, 采食补储备(身上熟食${cooked}/16)` }
  if (target === 'stone') return { action: 'collect_log', stage, reason: '石阶段完成, 继续收集原木材料' }
  if ((inv.torch || 0) < 16) {
    if ((inv.coal || 0) + (inv.charcoal || 0) < 4) return { action: 'mine', ore: 'coal_ore', count: 12, stage, reason: '挖煤做火把/燃料' }
    return { action: 'craft', item: 'torch', count: 16, stage, reason: '做火把下矿照明' }
  }
  // 5 铁阶段: 粗铁->冶炼->铁镐/铁剑/铁甲
  const ironNeed = 3 + 2 + 5 + 8 + 7 + 4 // 镐剑+全套甲
  const ironHave = (inv.iron_ingot || 0) + (inv.raw_iron || 0)
  const armorDone = has('iron_helmet') && has('iron_chestplate') && has('iron_leggings') && has('iron_boots')
  if (tier('pickaxe') < 3 || tier('sword') < 3 || !armorDone) {
    if ((inv.raw_iron || 0) > 0 && (inv.iron_ingot || 0) < ironNeed) {
      return { action: 'smelt', item: 'raw_iron', stage, reason: '冶炼粗铁成铁锭' }
    }
    if (ironHave < ironNeed) return { action: 'mine', ore: 'iron_ore', count: Math.min(24, ironNeed - ironHave + 4), stage, reason: '挖铁矿做铁套' }
    if (tier('pickaxe') < 3) return { action: 'craft', item: 'iron_pickaxe', stage, reason: '做铁镐挖钻石' }
    if (tier('sword') < 3) return { action: 'craft', item: 'iron_sword', stage, reason: '做铁剑' }
    for (const piece of ['iron_chestplate', 'iron_leggings', 'iron_helmet', 'iron_boots']) {
      if (!has(piece)) return { action: 'craft', item: piece, stage, reason: '做铁甲 ' + piece }
    }
  }
  if (target === 'iron') return { action: 'hunt', stage, reason: '铁套完成, 补食物储备' }
  // 6 钻石: 铁镐+铁甲+食物血量都够才下探, 否则先补给
  if (hp < 16 || food < 14 || !foodItems) return { action: 'hunt', stage, reason: '下探钻石前先吃饱回血补食物' }
  if ((inv.diamond || 0) >= 3 && tier('pickaxe') < 4) return { action: 'craft', item: 'diamond_pickaxe', stage, reason: '钻石够了做钻石镐' }
  return { action: 'mine_diamond', stage, reason: '下探挖钻石(保命: 岩浆/怪/血低立刻撤)' }
}

function homeStatus (mem = {}) {
  const places = Array.isArray(mem.places) ? mem.places : []
  const place = places.find(x => x && /^(家|固定家|home)$/i.test(String(x.name || '')))
  const home = mem.home && typeof mem.home === 'object' ? mem.home : null
  const confirmed = !!(mem.homeConfirmed || home || place)
  const x = home && home.x != null ? home.x : place ? place.x : mem.homeX
  const z = home && home.z != null ? home.z : place ? place.z : mem.homeZ
  return { hasHome: confirmed && x != null && z != null, confirmed, x, z,
    y: home && home.y != null ? home.y : place ? place.y : mem.homeY }
}
function buildGate (mem, args = {}) {
  const blueprint = String(args.blueprint || 'shelter')
  const home = homeStatus(mem)
  if (blueprint === 'shelter' || blueprint === 'temporary') {
    return { ok: true, temporary: true, home, reason: '临时遮挡不算家, 不写 home 标记' }
  }
  if (home.hasHome) {
    return { ok: false, home, reason: `已有家标记在 ${home.x},${home.z}, 不再建第二个家; 回现有家, 维护/扩建需用户同意` }
  }
  if (!args.confirmedByUser) {
    return { ok: false, home, reason: '还没有家: 先选址并聊天确认, 用户同意后 confirmedByUser=true 才能建固定家' }
  }
  return { ok: true, temporary: false, home, reason: '无家且用户已确认选址, 可以建固定家并标记 home' }
}

const PLACE_CATEGORIES = { home: '家', survival_base: '生存基地', tech_base: '生电基地', farm: '农场',
  mob_farm: '刷怪塔', mine: '矿洞', village: '村庄', portal: '传送门', marked: '标记地点', base: '基地', other: '地点' }
function placeCategoryOf (name, category) {
  if (category && PLACE_CATEGORIES[category]) return category
  const t = String(name || '') + ' ' + String(category || '')
  if (/生电|红石|机器/.test(t)) return 'tech_base'
  if (/生存基地/.test(t)) return 'survival_base'
  if (/刷怪塔|刷怪/.test(t)) return 'mob_farm'
  if (/农场|种植/.test(t)) return 'farm'
  if (/矿洞|矿道|挖矿/.test(t)) return 'mine'
  if (/村庄/.test(t)) return 'village'
  if (/传送门|地狱门/.test(t)) return 'portal'
  if (/^(家|固定家|home)$/i.test(String(name || '').trim())) return 'home'
  if (/基地/.test(t)) return 'base'
  if (/标记/.test(t)) return 'marked'
  return 'other'
}
function recordPlace (mem, place) {
  if (!mem || typeof mem !== 'object') mem = {}
  if (!Array.isArray(mem.places)) mem.places = []
  const name = String(place.name || PLACE_CATEGORIES[placeCategoryOf(place.name, place.category)] || '地点')
  const category = placeCategoryOf(name, place.category)
  const entry = { name, category, x: Math.round(place.x), z: Math.round(place.z),
    note: place.note || '', at: new Date().toISOString() }
  if (place.y != null) entry.y = Math.round(place.y)
  if (place.dimension) entry.dimension = place.dimension
  const old = mem.places.find(x => x && x.name === name && x.category === category)
  if (old) Object.assign(old, entry)
  else mem.places.push(entry)
  if (category === 'home') { mem.home = { x: entry.x, y: entry.y, z: entry.z }; mem.homeConfirmed = true }
  return old || entry
}
function findPlaces (mem, query) {
  const places = (mem && Array.isArray(mem.places)) ? mem.places : []
  const q = String(query || '').trim()
  const all = places.map(x => ({ ...x, category: x.category || placeCategoryOf(x.name) }))
  if (!q) return all
  const cat = placeCategoryOf(q)
  return all.filter(x => x.name.includes(q) || x.category === cat ||
    PLACE_CATEGORIES[x.category].includes(q) || String(x.note || '').includes(q))
}
function recordRoute (mem, route) {
  if (!mem || typeof mem !== 'object') mem = {}
  if (!Array.isArray(mem.routes)) mem.routes = []
  const entry = { name: String(route.name || '路线'), waypoints: route.waypoints || [],
    note: route.note || '', at: new Date().toISOString() }
  const old = mem.routes.find(x => x && x.name === entry.name)
  if (old) Object.assign(old, entry)
  else mem.routes.push(entry)
  return old || entry
}
function findRoute (mem, name) {
  const routes = (mem && Array.isArray(mem.routes)) ? mem.routes : []
  if (!name) return routes[routes.length - 1] || null
  return routes.find(x => x && x.name === name) ||
    routes.find(x => x && String(x.name).includes(name)) || null
}
function routeGate (route, inv, hp, food) {
  const wps = (route && route.waypoints) || []
  const hasNether = wps.some(w => w.dimension === 'the_nether' || w.type === 'portal')
  if (!hasNether) return { ok: true, reason: '主世界路线' }
  const cooked = cookedFoodCount(inv || {})
  const armor = ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots']
    .filter(n => (inv || {})[n] > 0).length
  const diamondArmor = ['diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'diamond_boots']
    .filter(n => (inv || {})[n] > 0).length
  if (cooked < 16) return { ok: false, reason: `地狱路线储备不足: 身上熟食${cooked}/16, 不单独走地狱` }
  if (armor + diamondArmor < 3) return { ok: false, reason: '地狱路线装备不够: 至少3件铁甲/钻石甲, 不单独走地狱' }
  if ((hp == null ? 20 : hp) < 14 || (food == null ? 20 : food) < 14) {
    return { ok: false, reason: '血量/饥饿不满, 先吃饱回血再走地狱' }
  }
  return { ok: true, reason: '地狱路线装备储备达标, 防火/不惹猪灵/避岩浆' }
}
function attach (bot, opts = {}) {
  const log = opts.log || console.log
  // 流畅度关键: 疾跑+跑酷跳跃的寻路参数, 不设默认走路慢吞吞还容易卡
  function applyMovements (digCost = 10) {
    try {
      const { Movements } = require('mineflayer-pathfinder')
      const mv = new Movements(bot)
      mv.allowSprinting = true
      mv.allowParkour = true
      mv.canDig = true
      mv.digCost = digCost // 默认优先绕路不挖穿墙; 脱困第3级临时降到1允许挖穿
      mv.placeCost = digCost
      mv.maxDropDown = 3 // 下山走台阶不跳崖, 崖边反复试探是下山卡住根源
      bot.pathfinder.setMovements(mv)
    } catch {}
  }
  applyMovements()
  // 寻路器算不出路会发 path_update status=noPath, 收到立刻重规划, 不等卡住超时
  let lastPath = { status: null, at: 0 }
  try { bot.on('path_update', r => { lastPath = { status: r.status, at: Date.now() } }) } catch {}
  let current = null // {name, args, startedAt, aborted}
  let recordingRoute = null // {name, waypoints:[], lastAt, lastPos, lastDimension}
  let generation = 0 // 新技能顶掉旧技能, 旧的自动退出

  const pos = () => bot.entity ? bot.entity.position : new Vec3(0, 0, 0)
  const goals = () => require('mineflayer-pathfinder').goals

  function result (name, ok, detail) {
    const r = { skill: name, ok, detail: String(detail || ''), at: Date.now() }
    log('[skill-result] ' + JSON.stringify(r))
    return r
  }

  // ---------- 箱子记忆: 优先核心 bot.js 的 getMemory/saveMemory 回调(它持有 memory 对象, 防互相覆盖);
  // 无回调时读写 process.cwd()/memory.json, 保留其他字段 ----------
  function memoryFile () {
    const path = require('path')
    return opts.memoryPath || opts.memoryFile || path.join(process.cwd(), 'memory.json')
  }
  function loadMemory () {
    if (typeof opts.getMemory === 'function') {
      const m = opts.getMemory()
      return (m && typeof m === 'object') ? m : {}
    }
    try {
      const fs = require('fs')
      const file = memoryFile()
      if (fs.existsSync(file)) {
        const m = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (m && typeof m === 'object') return m
      }
    } catch {}
    return {}
  }
  function saveMemory (mem) {
    if (typeof opts.saveMemory === 'function') return opts.saveMemory(mem)
    const fs = require('fs'); const path = require('path')
    const file = memoryFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(mem, null, 2))
  }
  function updateChestMemory (chestPos, itemsMap, note, category) {
    const mem = loadMemory()
    const entry = recordChestInMemory(mem, chestPos, itemsMap, note, category)
    saveMemory(mem)
    return entry
  }
  function removeChestMemory (chestPos) {
    const mem = loadMemory()
    const x = Math.round(chestPos.x), y = Math.round(chestPos.y), z = Math.round(chestPos.z)
    if (Array.isArray(mem.chests)) mem.chests = mem.chests.filter(c => !(c.x === x && c.y === y && c.z === z))
    if (Array.isArray(mem.places)) mem.places = mem.places.filter(p => !(Object.values(CHEST_CATEGORIES).includes(p.name) && p.x === x && p.z === z))
    saveMemory(mem)
  }
  function chestSummary () {
    try {
      const mem = loadMemory()
      return (Array.isArray(mem.chests) ? mem.chests : []).slice(0, 10)
        .map(c => ({ x: c.x, y: c.y, z: c.z, category: c.category || 'misc', items: c.items || {}, updatedAt: c.updatedAt || null }))
    } catch { return [] }
  }

  // ---------- 结构化状态: 喂云端 AI 的全部信息, 不看画面 ----------
  function state () {
    const p = pos()
    const inv = {}
    for (const i of bot.inventory.items()) inv[i.name] = (inv[i.name] || 0) + i.count
    const players = [], hostiles = [], animals = []
    for (const e of Object.values(bot.entities || {})) {
      if (!e || e === bot.entity || !e.position) continue
      const d = Math.round(e.position.distanceTo(p))
      if (d > 32) continue
      if (e.type === 'player') players.push({ name: e.username, dist: d, pos: xyz(e.position) })
      else if (HOSTILES.has(e.name)) hostiles.push({ name: e.name, dist: d })
      else if (e.type === 'mob' || e.type === 'animal') animals.push({ name: e.name, dist: d })
    }
    const nearbyBlocks = {}
    try {
      for (const b of bot.findBlocks({ matching: b2 => b2 && b2.name !== 'air', maxDistance: 8, count: 200 })) {
        const blk = bot.blockAt(b); if (blk) nearbyBlocks[blk.name] = (nearbyBlocks[blk.name] || 0) + 1
      }
    } catch {}
    const topBlocks = Object.entries(nearbyBlocks).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([name, count]) => ({ name, count }))
    return {
      pos: xyz(p), hp: bot.health, food: bot.food,
      timeOfDay: bot.time ? bot.time.timeOfDay : null,
      isNight: bot.time ? (bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) : null,
      dimension: bot.game ? bot.game.dimension : null,
      inventory: inv, places: findPlaces(loadMemory()).slice(0, 20), routes: (loadMemory().routes || []).map(r => ({ name: r.name, waypoints: (r.waypoints || []).length })), foodReserve: foodReserveStatus(inv, chestSummary().filter(c => c.category === 'food').reduce((sum, c) => sum + Object.entries(c.items || {}).filter(([n]) => COOKED_RE.test(n)).reduce((x, [, v]) => x + v, 0), 0)), chests: chestSummary(), players, hostiles, animals: animals.slice(0, 6),
      nearbyBlocks: topBlocks,
      currentSkill: current ? { name: current.name, args: current.args, seconds: Math.round((Date.now() - current.startedAt) / 1000) } : null
    }
  }
  const xyz = v => ({ x: Math.round(v.x), y: Math.round(v.y), z: Math.round(v.z) })

  // ---------- 卡住检测与脱困: 3秒没移动/算不出路立刻分级脱困, 不罚站 ----------
  // 第1级跳+侧移换位置重规划; 第2级挖开面前挡路方块; 第3级临时允许挖穿(digCost=1)
  async function gotoNear (x, y, z, range, gen, timeoutMs = 120000) {
    const { GoalNear } = goals()
    const target = new Vec3(x, y, z)
    let escapes = 0
    try {
      bot.pathfinder.setGoal(new GoalNear(x, y, z, range))
      const t0 = Date.now(); let goalAt = Date.now()
      let lastPos = pos().clone(); let lastMoveAt = Date.now()
      let bestDist = pos().distanceTo(target); let lastProgressAt = Date.now()
      while (gen === generation) {
        const d = pos().distanceTo(target)
        if (d <= range + 1) return { ok: true } // 到达容差放宽, 防贴目标1格多罚站脱困
        if (Date.now() - t0 > timeoutMs) { bot.pathfinder.setGoal(null); return { ok: false, detail: '寻路超时' } }
        if (pos().distanceTo(lastPos) > 0.4) { lastPos = pos().clone(); lastMoveAt = Date.now() }
        if (d < bestDist - 1) { bestDist = d; lastProgressAt = Date.now() }
        // 寻路器正在挖/搭方块开路是正常推进, 不算卡住
        const working = bot.pathfinder.isMining && (bot.pathfinder.isMining() || bot.pathfinder.isBuilding())
        if (working) lastMoveAt = Date.now()
        const noPath = lastPath.status === 'noPath' && lastPath.at >= goalAt &&
          !(bot.pathfinder.isMoving && bot.pathfinder.isMoving())
        const stuckMs = Date.now() - lastMoveAt
        const circling = Date.now() - lastProgressAt > 15000 && stuckMs > 1000
        if ((noPath && Date.now() - goalAt > 800) || stuckMs > 3000 || circling) {
          escapes++
          log(`[stuck] ${noPath ? '算不出路' : circling ? '绕圈没进展' : '3秒没移动'}, 第${escapes}级脱困 pos=${pos().floored()} target=${target}`)
          if (escapes > 3) { bot.pathfinder.setGoal(null); return { ok: false, detail: '卡住了, 脱困3次失败' } }
          if (escapes === 1) await hopAside()
          else if (escapes === 2) await escapeOnce()
          else applyMovements(1) // 第3级: 允许挖穿/垫方块硬开路
          if (gen !== generation) break
          bot.pathfinder.setGoal(new GoalNear(x, y, z, range)) // 换路重算
          goalAt = Date.now(); lastPos = pos().clone(); lastMoveAt = Date.now(); lastProgressAt = Date.now()
          bestDist = pos().distanceTo(target)
        }
        await sleep(200)
      }
      return { ok: false, detail: '被新技能打断' }
    } finally {
      if (escapes >= 3) applyMovements() // 恢复默认优先绕路
    }
  }
  async function hopAside () {
    const dir = ['left', 'right', 'back'][Math.floor(Math.random() * 3)]
    bot.setControlState('jump', true); bot.setControlState(dir, true); bot.setControlState('sprint', true)
    await sleep(500)
    bot.clearControlStates()
  }
  async function escapeOnce () {
    // 挖开面前上下两格挡路方块(不挖基岩/黑曜石/箱子等), 再跳+侧移换位置
    try {
      const yaw = bot.entity.yaw
      const front = pos().offset(-Math.sin(yaw), 0, -Math.cos(yaw)).floored()
      for (const dy of [0, 1]) {
        const blk = bot.blockAt(front.offset(0, dy, 0))
        const noDig = ['bedrock', 'obsidian', 'chest', 'ender_chest', 'barrel', 'shulker']
        if (blk && blk.name !== 'air' && !noDig.some(s => blk.name.includes(s)) && bot.canDigBlock(blk)) {
          await equipBestTool(blk)
          await digTimeout(blk)
        }
      }
    } catch {}
    await hopAside()
  }

  function dimensionNow () { return bot.game ? bot.game.dimension : null }
  function recordWaypoint (forceType) {
    if (!recordingRoute || !bot.entity) return null
    const p = pos()
    const dim = dimensionNow()
    const portalId = bot.registry.blocksByName.nether_portal && bot.registry.blocksByName.nether_portal.id
    const nearPortal = portalId != null &&
      bot.findBlocks({ matching: portalId, maxDistance: 6, count: 1 }).length > 0
    const last = recordingRoute.waypoints[recordingRoute.waypoints.length - 1]
    const moved = !last || Math.hypot(p.x - last.x, p.z - last.z) >= 8
    const dimChanged = last && last.dimension !== dim
    if (!forceType && !moved && !dimChanged && !nearPortal) return null
    if (!forceType && nearPortal && last && last.type === 'portal' && last.dimension === dim &&
        Math.hypot(p.x - last.x, p.z - last.z) < 4) return null
    const wp = { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z), dimension: dim,
      type: forceType || (nearPortal || dimChanged ? 'portal' : 'path'), at: new Date().toISOString() }
    recordingRoute.waypoints.push(wp)
    log(`[route] 记录路径点 ${recordingRoute.name} #${recordingRoute.waypoints.length} ${wp.x},${wp.y},${wp.z} ${wp.dimension} ${wp.type}`)
    return wp
  }
  // ---------- 技能实现: 每个都返回 {ok, detail}, 绝不抛到外面 ----------
  const impl = {
    async follow (a, gen) {
      const e = bot.players[a.player] && bot.players[a.player].entity
      if (!e) return { ok: false, detail: `看不到玩家 ${a.player}, 太远了` }
      bot.pathfinder.setGoal(new (goals().GoalFollow)(e, a.distance || 2), true)
      while (gen === generation) {
        await sleep(1000) // 持续跟随直到新技能
        if (recordingRoute) recordWaypoint()
      }
      return { ok: true, detail: '跟随结束' }
    },
    async come (a, gen) {
      const e = bot.players[a.player] && bot.players[a.player].entity
      if (!e) return { ok: false, detail: `看不到玩家 ${a.player}, 请他发坐标` }
      const p = e.position
      return gotoNear(p.x, p.y, p.z, 1, gen)
    },
    async goto (a, gen) { return gotoNear(+a.x, +a.y, +a.z, 1, gen, 300000) },
    async collect (a, gen) {
      const want = Math.min(a.count || 8, 64)
      const dropName = DROP_OF[a.block] || a.block
      const invCount = () => bot.inventory.items().filter(i => i.name === dropName).reduce((s, i) => s + i.count, 0)
      const startCount = invCount()
      let digs = 0
      const id = bot.registry.blocksByName[a.block] && bot.registry.blocksByName[a.block].id
      if (id == null) return { ok: false, detail: `不认识方块 ${a.block}` }
      const blacklist = new Set()
      let searchStep = 0; let rounds = 0
      const searchDirs = [[-Math.sin(bot.entity.yaw), -Math.cos(bot.entity.yaw)],
        [-Math.cos(bot.entity.yaw), Math.sin(bot.entity.yaw)],
        [Math.sin(bot.entity.yaw), Math.cos(bot.entity.yaw)],
        [Math.cos(bot.entity.yaw), -Math.sin(bot.entity.yaw)]]
      // 连挖一批再统一捡: 逐块走过去捡掉落是挖矿停滞大头, 掉落物在脚边会自动吸
      while (digs < want && gen === generation && ++rounds < 300) { await sleep(30) // 防无进展空转
        const found = bot.findBlocks({ matching: id, maxDistance: 48, count: 32 })
          .filter(p => !blacklist.has(p.toString()))
        if (!found.length) {
          // 附近没有就移动搜索(区块没加载/目标稀疏), 不原地报错罚站; 最多扫2个方向
          if (searchStep >= 2 || digs > 0) break
          const [dx, dz] = searchDirs[searchStep++]
          const p = pos()
          log(`[skill] 附近没 ${a.block}, 移动搜索第${searchStep}个方向`)
          await gotoNear(p.x + dx * 16, p.y, p.z + dz * 16, 2, gen, 30000)
          continue
        }
        found.sort((p1, p2) => p1.distanceTo(pos()) - p2.distanceTo(pos()))
        let dugThisRound = false
        for (const target of found) {
          if (digs >= want || gen !== generation) break
          if (target.distanceTo(pos()) > 4.5) continue // 先挖够得着的, 不逐块寻路
          const blk = bot.blockAt(target)
          if (!blk || blk.type !== id || !bot.canDigBlock(blk)) { blacklist.add(target.toString()); continue }
          // 不用 canSeeBlock: 对实心方块中心射线永远自遮挡, 会误判够不着
          try {
            await equipBestTool(blk)
            await digTimeout(blk) // dig 自带看向; 超时停挖防 promise 挂死整技能
            digs++; dugThisRound = true
          } catch { blacklist.add(target.toString()) }
        }
        if (dugThisRound) continue
        // 够得着的挖完了, 走到最近一簇边上继续连挖
        const target = found.find(p => !blacklist.has(p.toString()))
        if (!target) break
        const go = await gotoNear(target.x, target.y, target.z, 1, gen, 60000) // 走近到1格, 防够不着又判定已到达的死循环
        if (!go.ok) blacklist.add(target.toString())
      }
      // 统一捡掉落: 先等脚边自动吸, 还差的才走过去捡掉落物实体
      await sleep(800)
      for (let tries = 0; tries < 8 && gen === generation && invCount() - startCount < digs; tries++) {
        const drops = Object.values(bot.entities || {})
          .filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(pos()) < 16)
          .sort((e1, e2) => e1.position.distanceTo(pos()) - e2.position.distanceTo(pos()))
        if (!drops.length) break
        const dp = drops[0].position
        if (dp.distanceTo(pos()) > 3) {
          await gotoNear(dp.x, dp.y, dp.z, 2, gen, 5000)
        } else {
          // 近距离直接走过去吸掉落(寻路到贴墙掉落会卡墙/判定已到达)
          try { await bot.lookAt(dp.offset(0, 0.3, 0), true) } catch {}
          bot.setControlState('forward', true); bot.setControlState('sprint', true)
          await sleep(600); bot.clearControlStates()
        }
        await sleep(250)
      }
      const got = invCount() - startCount
      if (!digs) return { ok: false, detail: `附近找不到 ${a.block}` }
      return { ok: got >= want || digs >= want, detail: `收集 ${a.block} x${Math.max(got, digs)} (到账${got})` }
    },
    async mine (a, gen) {
      const r = await impl.collect({ block: a.ore, count: a.count || 4 }, gen)
      if (r.ok || gen !== generation) return r
      // 地表找不到: 向下挖台阶探矿(斜向下探, 不直挖脚下; 接近基岩就不探)
      const p = pos().floored()
      if (p.y < -40) return { ok: false, detail: '附近没矿, 已接近基岩不下探' }
      log('[skill] 地表没矿, 下探寻找 ' + a.ore)
      const go = await gotoNear(p.x + 8, Math.max(p.y - 8, -56), p.z, 1, gen, 90000)
      if (!go.ok) return { ok: false, detail: '下探失败: ' + go.detail }
      return impl.collect({ block: a.ore, count: a.count || 4 }, gen)
    },
    async craft (a, gen) {
      const item = bot.registry.itemsByName[a.item]
      if (!item) return { ok: false, detail: `不认识物品 ${a.item}` }
      const count = Math.min(a.count || 1, 64)
      let recipes = bot.recipesFor(item.id, null, 1, null)
      let table = null
      if (!recipes.length) { // 需要工作台
        const tableId = bot.registry.blocksByName.crafting_table.id
        const found = bot.findBlock({ matching: tableId, maxDistance: 16 })
        if (found) { table = found; await gotoNear(found.position.x, found.position.y, found.position.z, 2, gen, 30000) }
        recipes = bot.recipesFor(item.id, null, 1, table)
      }
      if (!recipes.length) return { ok: false, detail: `材料不够或没工作台, 合成不了 ${a.item}` }
      // count 是想要的成品总数, 换算成合成次数(木板一次出4)
      const perCraft = (recipes[0].result && recipes[0].result.count) || 1
      let times = Math.ceil(count / perCraft)
      // 材料只够做一部分就做一部分, 不整批报错
      while (times > 1 && !bot.recipesFor(item.id, null, times, table).length) times--
      try { await bot.craft(recipes[0], times, table); return { ok: true, detail: `合成 ${a.item} x${times * perCraft}` } }
      catch (e) { return { ok: false, detail: '合成失败: ' + e.message } }
    },
    async fight (a, gen) {
      const t0 = Date.now(); let following = null
      await equipWeapon()
      while (gen === generation && Date.now() - t0 < 60000) {
        if (bot.health <= 6) return impl.flee(a, gen) // 保命第一
        const target = nearestHostile(16)
        if (!target) return { ok: true, detail: '附近没怪了' }
        try { await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true) } catch {}
        if (target.position.distanceTo(pos()) > 3) {
          if (following !== target) { // 只在换目标时重设寻路, 每轮重设会原地抽搐
            bot.pathfinder.setGoal(new (goals().GoalFollow)(target, 2), true)
            following = target
          }
        } else { bot.pathfinder.setGoal(null); following = null; bot.attack(target) }
        await sleep(500)
      }
      return { ok: true, detail: '战斗结束' }
    },
    async flee (a, gen) {
      const threat = nearestHostile(24)
      const p = pos()
      const away = threat
        ? p.plus(p.minus(threat.position).normalize().scaled(24))
        : p.offset(16, 0, 16)
      bot.setControlState('sprint', true)
      const r = await gotoNear(away.x, away.y, away.z, 2, gen, 45000)
      bot.setControlState('sprint', false)
      return { ok: r.ok, detail: r.ok ? '已逃到安全距离' : '逃跑受阻: ' + r.detail }
    },
    async eat () {
      const items = bot.inventory.items().filter(i => FOODS.includes(i.name))
      // 储备优先: 先吃浆果/苹果/胡萝卜/生食等非熟食储备, 熟食留作远行储备; 紧急才吃熟食
      const food = items.find(i => !COOKED_RE.test(i.name)) || items[0]
      if (!food) return { ok: false, detail: '背包里没吃的' }
      try { await bot.equip(food, 'hand'); await bot.consume(); return { ok: true, detail: `吃了 ${food.name}, 饥饿 ${bot.food}` } }
      catch (e) { return { ok: false, detail: '吃东西失败: ' + e.message } }
    },
    async sleep (a, gen) {
      // 夜里放床睡觉跳夜+设重生点; 全员睡觉才跳夜, 有玩家在线先聊天确认
      const night = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
      if (!night) return { ok: false, detail: '还没到夜晚, 白天睡不了' }
      const others = Object.keys(bot.players || {}).filter(n => n !== bot.username)
      if (others.length && !a.confirmed) {
        if (Date.now() - (impl._lastSleepAsk || 0) < 90000) return { ok: false, detail: '已问过玩家是否睡觉, 等确认中先躲着' }
        impl._lastSleepAsk = Date.now()
        try { bot.chat('大家都睡觉跳过夜晚吗？我放床睡觉了，你们也睡一下') } catch {}
        const confirmed = await new Promise(resolve => {
          const timer = setTimeout(() => { bot.removeListener('chat', onChat); resolve(false) }, 20000)
          function onChat (user, msg) {
            if (user === bot.username) return
            if (/(睡|好|可以|ok|yes|跳夜)/i.test(String(msg))) { clearTimeout(timer); bot.removeListener('chat', onChat); resolve(true) }
          }
          bot.on('chat', onChat)
        })
        if (!confirmed) return { ok: false, detail: `有玩家在线(${others.join(',')})未确认睡觉, 先躲夜不擅自睡` }
      }
      let bed = bot.findBlock({ matching: b => b && b.name.endsWith('_bed'), maxDistance: 32 })
      if (!bed) {
        const bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
        if (!bedItem) return { ok: false, detail: '背包没床附近也没床, 先收集3羊毛+3木板做床' }
        let placed = false
        for (let i = 0; i < 6 && !placed && gen === generation; i++) {
          const spot = await findSafePlaceSpot(gen)
          if (!spot) break
          placed = await placeBlockAt(spot, bedItem.name)
          if (!placed) await sleep(500)
        }
        bed = bot.findBlock({ matching: b => b && b.name.endsWith('_bed'), maxDistance: 8 })
        if (!bed) return { ok: false, detail: '床放不下, 换平坦安全处再试' }
      }
      const go = await gotoNear(bed.position.x, bed.position.y, bed.position.z, 2, gen, 60000)
      if (!go.ok) return { ok: false, detail: '走不到床边: ' + go.detail }
      try {
        const before = bot.time.timeOfDay
        await bot.sleep(bed)
        const mem = loadMemory()
        if (!Array.isArray(mem.places)) mem.places = []
        const note = `y=${bed.position.y}; 床/重生点, 睡觉跳夜`
        const old = mem.places.find(x => x && x.name === '床/重生点')
        if (old) Object.assign(old, { x: bed.position.x, z: bed.position.z, note, category: 'base', at: new Date().toISOString() })
        else mem.places.push({ name: '床/重生点', x: bed.position.x, z: bed.position.z, note, category: 'base', at: new Date().toISOString() })
        saveMemory(mem)
        // 等天亮/跳夜完成, 最多等5分钟; 没跳夜就起床躲着不躺着送
        const t0 = Date.now()
        while (gen === generation && Date.now() - t0 < 300000) {
          const tod = bot.time ? bot.time.timeOfDay : 0
          if (tod < 12500 || tod >= 23500) break
          await sleep(2000)
        }
        const tod = bot.time ? bot.time.timeOfDay : 0
        const skipped = tod < 12500 || tod >= 23500
        if (!skipped) try { await bot.wake() } catch {}
        return { ok: true, detail: skipped
          ? `睡觉跳过夜晚成功(时间${before}->${tod}), 重生点设在床 ${bed.position.x},${bed.position.y},${bed.position.z}`
          : `已睡下设重生点 ${bed.position.x},${bed.position.y},${bed.position.z}, 但没全员睡觉未跳夜, 起床躲着` }
      } catch (e) { return { ok: false, detail: '睡不了: ' + e.message + '(附近有怪/床被挡)' } }
    },
    async build (a, gen) {
      // 家规则写死: 已有家标记不再建第二个; 没家先聊天确认; 临时遮挡不算家
      const gate = buildGate(loadMemory(), a || {})
      if (!gate.ok) return { ok: false, detail: gate.reason }
      // 临时小屋/固定家基础蓝图: 5x3x5 空心盒+屋顶, 用背包里最多的方块
      const blocks = bot.inventory.items().filter(i => bot.registry.blocksByName[i.name] && !i.name.includes('bed'))
      if (!blocks.length) return { ok: false, detail: '背包里没方块, 先 collect 收集' }
      blocks.sort((x, y) => y.count - x.count)
      const material = blocks[0]
      const base = pos().floored()
      let placed = 0
      for (let dy = 0; dy <= 3 && gen === generation; dy++) {
        for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
          const wall = Math.abs(dx) === 2 || Math.abs(dz) === 2 || dy === 3
          const door = dy < 2 && dx === 0 && dz === 2
          if (!wall || door) continue
          const target = base.offset(dx, dy, dz)
          const existing = bot.blockAt(target)
          if (existing && existing.name !== 'air') continue
          const ref = bot.blockAt(target.offset(0, -1, 0))
          if (!ref || ref.name === 'air') continue
          try {
            await bot.equip(material, 'hand')
            await bot.placeBlock(ref, new Vec3(0, 1, 0)); placed++
          } catch { /* 放不上跳过这一格 */ }
        }
      }
      if (!gate.temporary && placed > 10) {
        const mem = loadMemory()
        mem.home = { x: base.x, y: base.y, z: base.z, note: '用户确认选址的固定家' }
        mem.homeConfirmed = true
        if (!Array.isArray(mem.places)) mem.places = []
        if (!mem.places.some(x => x && x.name === '家')) {
          mem.places.push({ name: '家', x: base.x, z: base.z, note: `y=${base.y}; 固定家, 不再建第二个`, at: new Date().toISOString() })
        }
        saveMemory(mem)
        return { ok: true, detail: `固定家建在 ${base.x},${base.y},${base.z} 放了 ${placed} 块 ${material.name}, 已标记 home` }
      }
      return { ok: placed > 10, detail: `临时遮挡放了 ${placed} 块 ${material.name} (不算家, 未标记 home)` }
    },

    async hunt (a, gen) {
      // 采食补储备: 打猎/浆果/苹果/作物/钓鱼/农场, 烤熟到身上熟食>=16才算达标。
      // 只在锚点附近系统搜索, 不为找吃的远行耗死; 血低/附近有怪先保命。
      const targetCooked = Math.min(Math.max(a.targetCooked || 16, 1), 64)
      const anchor = pos().clone()
      const invMap = () => Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
      const cookedNow = () => cookedFoodCount(invMap())
      const rawNames = ['beef', 'porkchop', 'chicken', 'mutton', 'rabbit', 'cod', 'salmon', 'potato']
      let killed = 0; let foraged = 0; const notes = []
      const deadline = Date.now() + Math.min(a.minutes || 4, 5.5) * 60000
      async function cookRaw () {
        for (const raw of rawNames) {
          if (cookedNow() >= targetCooked || gen !== generation) break
          if (!invCount(raw)) continue
          // 没熔炉且没圆石时先挖8圆石; 没燃料时 smelt 会明确报错, 不死磕
          if (!invCount('furnace') && invCount('cobblestone') < 8) {
            const stoneId = bot.registry.blocksByName.stone && bot.registry.blocksByName.stone.id
            if (stoneId != null && bot.findBlocks({ matching: stoneId, maxDistance: 32, count: 1 }).length) {
              await impl.collect({ block: 'stone', count: 12 }, gen)
            }
          }
          const r = await impl.smelt({ item: raw }, gen)
          notes.push(`烤${raw}:${r.ok ? 'ok' : r.detail}`)
          if (!r.ok) break
        }
      }
      async function foragePlants () {
        // 浆果/作物/苹果: 采到先充饥或做面包/烤土豆, 不采一口就收工
        let gained = false
        for (const crop of ['sweet_berry_bush', 'carrots', 'potatoes', 'wheat', 'beetroots', 'oak_leaves', 'kelp']) {
          if (gen !== generation || cookedNow() >= targetCooked) break
          const cid = bot.registry.blocksByName[crop] && bot.registry.blocksByName[crop].id
          if (cid == null) continue
          if (!bot.findBlocks({ matching: cid, maxDistance: 48, count: 1 }).length) continue
          const before = invMap()
          const r = await impl.collect({ block: crop, count: crop === 'oak_leaves' ? 32 : 16 }, gen)
          const after = invMap()
          const gainedFood = FOODS.some(n => (after[n] || 0) > (before[n] || 0)) ||
            (after.wheat || 0) > (before.wheat || 0)
          if (gainedFood) { gained = true; foraged++; notes.push(`采${crop}:${r.detail}`) }
          if (invCount('wheat') >= 3) {
            const breads = Math.floor(invCount('wheat') / 3)
            const r2 = await impl.craft({ item: 'bread', count: breads }, gen)
            if (r2.ok) notes.push('小麦做面包:' + r2.detail)
          }
          if (invCount('potato')) await cookRaw()
          if (bot.food <= 12 && bot.inventory.items().some(i => FOODS.includes(i.name))) await impl.eat({}, gen)
        }
        return gained
      }
      async function fishOnce () {
        const rod = bot.inventory.items().find(i => i.name === 'fishing_rod')
        if (!rod || typeof bot.fish !== 'function') return false
        const waterId = bot.registry.blocksByName.water && bot.registry.blocksByName.water.id
        const waters = waterId != null ? bot.findBlocks({ matching: waterId, maxDistance: 24, count: 8 }) : []
        if (!waters.length) return false
        try {
          await gotoNear(waters[0].x, waters[0].y + 1, waters[0].z, 2, gen, 30000)
          await bot.equip(rod, 'hand')
          await bot.lookAt(waters[0].offset(0.5, 0.5, 0.5), true)
          await Promise.race([bot.fish(), sleep(45000).then(() => { throw new Error('钓鱼超时') })])
          notes.push('钓鱼有收获'); await cookRaw(); return true
        } catch (e) { notes.push('钓鱼失败:' + e.message); return false }
      }
      // 系统搜索圈: 锚点周围 24/48/72 格八方向, 白天慢走省饥饿, 夜里不探索
      const searchOffsets = []
      for (const r of [24, 48, 72]) {
        for (let i = 0; i < 8; i++) {
          const ang = i * Math.PI / 4 + r / 100
          searchOffsets.push([Math.cos(ang) * r, Math.sin(ang) * r])
        }
      }
      let searchIdx = 0
      while (gen === generation && Date.now() < deadline && cookedNow() < targetCooked) {
        const night = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
        if (night) { notes.push('夜里停采食躲着'); break }
        if (bot.health <= 8 && nearestHostile(16)) return { ok: false, detail: `血量低且有怪停采食保命, 熟食${cookedNow()}/${targetCooked}` }
        const hostile = nearestHostile(14)
        if (hostile && bot.health < 16) { await impl.flee({}, gen); continue }
        if (bot.food <= 12 && bot.inventory.items().some(i => FOODS.includes(i.name))) await impl.eat({}, gen)
        await cookRaw()
        if (cookedNow() >= targetCooked) break
        const wool = aggregateItems(bot.inventory.items()).filter(i => /_wool$/.test(i.name))
          .reduce((x, i) => x + i.count, 0)
        const prey = Object.values(bot.entities || {})
          .filter(e => e && e.position && ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name) &&
            e.position.distanceTo(pos()) < 56)
          .sort((x, y) => ((wool < 3 && y.name === 'sheep') - (wool < 3 && x.name === 'sheep')) ||
            x.position.distanceTo(pos()) - y.position.distanceTo(pos()))[0]
        if (prey) {
          await equipWeapon()
          const t0 = Date.now()
          while (gen === generation && Date.now() - t0 < 45000 && bot.entities[prey.id]) {
            if (bot.health <= 8) break
            const cur = bot.entities[prey.id]
            if (!cur || !cur.position) break
            const d = cur.position.distanceTo(pos())
            try { await bot.lookAt(cur.position.offset(0, 0.5, 0), true) } catch {}
            if (d > 2.8) {
              const go = await gotoNear(cur.position.x, cur.position.y, cur.position.z, 1, gen, 10000)
              if (!go.ok && cur.position.distanceTo(pos()) > 7) break
            } else {
              bot.setControlState('jump', true); await sleep(240); bot.setControlState('jump', false)
              try { bot.attack(cur) } catch {}
              await sleep(600)
            }
          }
          bot.clearControlStates()
          if (!bot.entities[prey.id]) killed++
          await sleep(700)
          const drops = Object.values(bot.entities || {})
            .filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(pos()) < 12)
          for (const dr of drops.slice(0, 4)) {
            if (dr.position.distanceTo(pos()) > 2) await gotoNear(dr.position.x, dr.position.y, dr.position.z, 1, gen, 6000)
            await sleep(250)
          }
          await cookRaw()
          continue
        }
        if (await foragePlants()) continue
        // 农场: 收成熟作物补种+繁殖, 有收获就继续
        const farmR = await impl.farm({}, gen).catch(e => ({ ok: false, detail: e.message }))
        if (farmR.ok) { notes.push('农场:' + farmR.detail); await cookRaw(); continue }
        if (await fishOnce()) continue
        if (bot.food <= 6) {
          // 饿到紧急没吃的: 停下节能, 不乱跑加速饿死
          notes.push('饥饿紧急且附近无食物, 停下节能等待/换区域需人工确认')
          break
        }
        if (searchIdx >= searchOffsets.length) break
        const [ox, oz] = searchOffsets[searchIdx++]
        log(`[hunt] 锚点附近系统搜索第${searchIdx}点 熟食${cookedNow()}/${targetCooked}`)
        await gotoNear(anchor.x + ox, anchor.y, anchor.z + oz, 2, gen, 60000)
      }
      await cookRaw()
      if ((bot.food < 14 || bot.health < 16) && bot.inventory.items().some(i => FOODS.includes(i.name))) {
        await impl.eat({}, gen)
      }
      const cooked = cookedNow()
      return { ok: cooked >= targetCooked,
        detail: `采食储备 熟食${cooked}/${targetCooked} 打猎${killed}只 采植物${foraged}次 饥饿${bot.food} 血量${Math.round(bot.health)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}${notes.length ? '; ' + notes.slice(-5).join('; ') : ''}` }
    },
    async smelt (a, gen) {
      const inputName = a.item || 'raw_iron'
      const have = invCount(inputName)
      if (!have) return { ok: false, detail: `背包里没有 ${inputName} 可冶炼` }
      const count = Math.min(a.count || have, have, 64)
      // 没熔炉: 8圆石+工作台合成一个放旁边(临时冶炼点, 不是建房)
      let furnaceBlock = null
      const fId = bot.registry.blocksByName.furnace && bot.registry.blocksByName.furnace.id
      try { furnaceBlock = fId != null ? bot.findBlock({ matching: fId, maxDistance: 16 }) : null } catch {}
      if (!furnaceBlock) {
        if (!invCount('furnace')) {
          if (invCount('cobblestone') < 8) return { ok: false, detail: '没熔炉且圆石不够8个, 先 collect stone' }
          const made = await impl.craft({ item: 'furnace', count: 1 }, gen)
          if (!made.ok) return { ok: false, detail: '合成熔炉失败: ' + made.detail }
        }
        const spot = await findSafePlaceSpot(gen)
        if (!spot) return { ok: false, detail: '找不到安全地点放熔炉' }
        const placed = await placeBlockAt(spot, 'furnace')
        if (!placed.ok) return { ok: false, detail: '熔炉放不下: ' + placed.detail }
        furnaceBlock = bot.blockAt(spot)
        log(`[smelt] 熔炉放在 ${spot.x},${spot.y},${spot.z}`)
      }
      await gotoNear(furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 2, gen, 30000)
      const fuelItem = bot.inventory.items().find(i => ['coal', 'charcoal'].includes(i.name)) ||
        bot.inventory.items().find(i => /_planks$/.test(i.name) || /(_log|_wood)$/.test(i.name))
      if (!fuelItem) return { ok: false, detail: '没燃料(煤/木炭/木板/原木), 先挖煤或砍树' }
      let win = null
      try {
        win = await bot.openFurnace(furnaceBlock)
        const inputType = bot.registry.itemsByName[inputName].id
        await win.putInput(inputType, null, count)
        const fuelCount = Math.min(fuelItem.count, Math.max(1, Math.ceil(count / 8)) + 1)
        await win.putFuel(fuelItem.type, null, fuelCount)
        log(`[smelt] 冶炼 ${inputName}x${count}, 燃料 ${fuelItem.name}x${fuelCount}, 等出炉`)
        const t0 = Date.now()
        while (gen === generation && Date.now() - t0 < count * 11000 + 20000) {
          await sleep(3000)
          const out = win.outputItem && win.outputItem()
          if (out && out.count >= count) break
          if (bot.health <= 8) break // 保命先撤, 熔炉里的东西之后回来取
        }
        let got = 0
        try { const taken = await win.takeOutput(); got = taken ? taken.count : 0 } catch {}
        return { ok: got > 0, detail: `冶炼 ${inputName}x${count} 出炉${got}个, 饥饿${bot.food} 血量${Math.round(bot.health)}` }
      } catch (e) {
        return { ok: false, detail: '冶炼失败: ' + e.message }
      } finally { await closeChestWindow(win) }
    },
    async develop (a, gen) {
      // 阶段发育循环: 每轮按 developPlan 决策一步, 保命+食物永远排在装备前面
      const target = a.target || 'diamond'
      const minutes = Math.min(a.minutes || 5, 5.5)
      const t0 = Date.now(); const steps = []
      const invMap = () => Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
      while (gen === generation && Date.now() - t0 < minutes * 60000) {
        const plan = developPlan({
          inventory: invMap(), hp: bot.health, food: bot.food, target,
          isNight: bot.time ? (bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) : false,
          hostileNear: !!nearestHostile(14),
          sheepNear: Object.values(bot.entities || {}).some(e => e && e.name === 'sheep' && e.position && e.position.distanceTo(pos()) < 56),
          bedNear: !!bot.findBlock({ matching: b => b && b.name.endsWith('_bed'), maxDistance: 32 }),
          tableNear: !!bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 16 }),
          chestFood: chestSummary().filter(c => c.category === 'food')
            .reduce((sum, c) => sum + Object.entries(c.items || {})
              .filter(([n]) => /^(cooked_|bread|baked_potato)/.test(n)).reduce((x, [, v]) => x + v, 0), 0)
        })
        log(`[develop] 阶段${plan.stage} 下一步 ${plan.action}${plan.item ? ' ' + plan.item : ''}: ${plan.reason}`)
        steps.push(plan.action)
        let r = { ok: true, detail: '' }
        try {
          if (plan.action === 'eat') r = await impl.eat({}, gen)
          else if (plan.action === 'sleep') r = await impl.sleep({}, gen)
          else if (plan.action === 'hide') { await sleep(15000); r = { ok: true, detail: '没床躲着等天亮, 天亮优先集羊毛做床' } }
          else if (plan.action === 'flee') r = await impl.flee({}, gen)
          else if (plan.action === 'hunt') r = await impl.hunt({ count: 3 }, gen)
          else if (plan.action === 'collect_log') {
            const logTypes = ['birch_log', 'oak_log', 'dark_oak_log', 'spruce_log', 'jungle_log', 'acacia_log', 'cherry_log', 'mangrove_log']
            r = { ok: false, detail: '附近没树' }
            for (const lt of logTypes) {
              const id = bot.registry.blocksByName[lt] && bot.registry.blocksByName[lt].id
              if (id == null) continue
              if (bot.findBlocks({ matching: id, maxDistance: 48, count: 1 }).length) {
                r = await impl.collect({ block: lt, count: 8 }, gen); break
              }
            }
            if (!r.ok) r = await impl.wander({}, gen)
          } else if (plan.action === 'collect_stone') r = await impl.collect({ block: 'stone', count: plan.count || 24 }, gen)
          else if (plan.action === 'craft') {
            r = await impl.craft({ item: plan.item, count: plan.count || 1 }, gen)
            if (!r.ok && /工作台|材料不够/.test(r.detail)) {
              // 缺工作台就先做一个放旁边再重试, 不卡死
              if (!invCount('crafting_table')) {
                const mk = await impl.craft({ item: 'crafting_table', count: 1 }, gen)
                if (mk.ok) {
                  const spot = await findSafePlaceSpot(gen)
                  if (spot) await placeBlockAt(spot, 'crafting_table')
                }
              } else {
                const spot = await findSafePlaceSpot(gen)
                if (spot) await placeBlockAt(spot, 'crafting_table')
              }
              r = await impl.craft({ item: plan.item, count: plan.count || 1 }, gen)
            }
            if (r.ok && /_(helmet|chestplate|leggings|boots)$/.test(plan.item)) {
              const piece = bot.inventory.items().find(i => i.name === plan.item)
              const dest = plan.item.endsWith('_helmet') ? 'head' : plan.item.endsWith('_chestplate') ? 'torso'
                : plan.item.endsWith('_leggings') ? 'legs' : 'feet'
              if (piece) try { await bot.equip(piece, dest) } catch {}
            }
          } else if (plan.action === 'mine') r = await impl.mine({ ore: plan.ore, count: plan.count || 12 }, gen)
          else if (plan.action === 'smelt') r = await impl.smelt({ item: plan.item }, gen)
          else if (plan.action === 'store_food') {
            const cookedItems = aggregateItems(bot.inventory.items()).filter(i => COOKED_RE.test(i.name))
              .sort((x, y) => y.count - x.count)
            const excess = cookedItems.reduce((sum, i) => sum + i.count, 0) - 16
            r = cookedItems.length && excess > 0
              ? await impl.store({ item: cookedItems[0].name, count: Math.min(excess, cookedItems[0].count) }, gen)
              : { ok: false, detail: '熟食没有超出随身16的余量可存' }
          }
          else if (plan.action === 'mine_diamond') {
            // 下探: 阶梯向下到深层再找钻石矿, 岩浆/怪/血低立刻停
            const p = pos().floored()
            if (p.y > -45) {
              const go = await gotoNear(p.x + 8, Math.max(p.y - 10, -53), p.z, 1, gen, 90000)
              r = go.ok ? { ok: true, detail: `下探到 y=${Math.round(pos().y)}` } : { ok: false, detail: '下探受阻: ' + go.detail }
            } else {
              r = await impl.mine({ ore: 'deepslate_diamond_ore', count: 4 }, gen)
              if (!r.ok) r = await impl.mine({ ore: 'diamond_ore', count: 4 }, gen)
            }
          }
        } catch (e) { r = { ok: false, detail: e.message } }
        log(`[develop] ${plan.action} 结果 ok=${r.ok} ${r.detail}`)
        if (!r.ok) await sleep(3000) // 失败换下一步决策, 不原地死磕
        if (bot.health <= 6) { await impl.flee({}, gen); break }
      }
      const inv = invMap()
      return { ok: steps.length > 0,
        detail: `发育${Math.round((Date.now() - t0) / 1000)}秒 步骤[${steps.join('>')}] 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 血量${Math.round(bot.health)} 饥饿${bot.food} 钻石${inv.diamond || 0} 铁锭${inv.iron_ingot || 0} 背包:${itemsText(inv, 12)}` }
    },

    async farm (a, gen) {
      // 长期食物来源: 收成熟作物并补种 + 动物繁殖; 村庄农田只收成熟的并补种, 不拿玩家东西
      let harvested = 0; let planted = 0; let bred = 0
      for (const crop of ['wheat', 'carrots', 'potatoes', 'beetroots']) {
        const id = bot.registry.blocksByName[crop] && bot.registry.blocksByName[crop].id
        if (id == null) continue
        const spots = bot.findBlocks({ matching: id, maxDistance: 32, count: 16 })
        for (const spot of spots) {
          if (gen !== generation) break
          const blk = bot.blockAt(spot)
          const age = blk && blk.getProperties ? blk.getProperties().age : null
          if (age != null && age < 7) continue // 没熟不收
          const go = await gotoNear(spot.x, spot.y, spot.z, 1, gen, 20000)
          if (!go.ok) continue
          try { await digTimeout(bot.blockAt(spot)); harvested++ } catch { continue }
          await sleep(400)
          const seedName = { wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds' }[crop]
          const seed = bot.inventory.items().find(i => i.name === seedName)
          const soil = bot.blockAt(spot.offset(0, -1, 0))
          if (seed && soil && soil.name === 'farmland') {
            try { await bot.equip(seed, 'hand'); await bot.placeBlock(soil, new Vec3(0, 1, 0)); planted++ } catch {}
          }
        }
      }
      // 繁殖: 牛羊喂小麦, 猪喂胡萝卜, 鸡喂种子(各喂两只)
      const feedFor = { cow: 'wheat', sheep: 'wheat', pig: 'carrot', chicken: 'wheat_seeds' }
      for (const [animal, feed] of Object.entries(feedFor)) {
        const group = Object.values(bot.entities || {})
          .filter(e => e && e.name === animal && e.position && e.position.distanceTo(pos()) < 24)
        if (group.length < 2 || invCount(feed) < 2) continue
        for (const e of group.slice(0, 2)) {
          const item = bot.inventory.items().find(i => i.name === feed)
          if (!item) break
          await gotoNear(e.position.x, e.position.y, e.position.z, 2, gen, 20000)
          try { await bot.equip(item, 'hand'); await bot.useOn(e); bred++ } catch {}
          await sleep(400)
        }
      }
      return { ok: harvested + planted + bred > 0,
        detail: `农场: 收获${harvested} 补种${planted} 喂食繁殖${bred} 背包食物:${itemsText(Object.fromEntries(aggregateItems(bot.inventory.items()).filter(i => FOODS.includes(i.name)).map(i => [i.name, i.count])))}` }
    },

    async travel (a, gen) {
      // 边发育边赶路: 分段路标, 每段前查保命/食物, 遇水坐船, 夜躲
      const tx = +a.x, tz = +a.z
      const minutes = Math.min(a.minutes || 5.5, 5.5)
      const t0 = Date.now(); const notes = []
      const distTo = () => Math.hypot(tx - pos().x, tz - pos().z)
      while (gen === generation && Date.now() - t0 < minutes * 60000) {
        const d = distTo()
        log(`[travel] 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 距目标${Math.round(d)}格 血${Math.round(bot.health)} 饿${bot.food}`)
        // 硬规则: 身上熟食<16 不许赶路远行, 先在附近采食储备; 储备达标才走路标
        const gateInv = Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
        const gate = travelGate(gateInv)
        if (!gate.ok && d >= 24) {
          notes.push('储备门槛拦截:' + gate.reason)
          const r = await impl.develop({ target: 'stone', minutes: 3 }, gen)
          notes.push('先储备:' + r.detail)
          const gate2 = travelGate(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])))
          if (!gate2.ok) {
            return { ok: false, detail: `储备不足禁止远行: ${gate2.reason}; 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 距目标${Math.round(d)}格; ${notes.slice(-4).join('; ')}` }
          }
          continue
        }
        if (d < 24) return { ok: true, detail: `已到目标附近(${Math.round(pos().x)},${Math.round(pos().z)}距${Math.round(d)}格), 停下等确认家地点不建房; ${notes.join('; ')}` }
        const night = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
        if (night) { notes.push('夜躲'); await sleep(20000); continue }
        if (bot.health <= 10 || bot.food <= 12) {
          const r = await impl.hunt({ count: 3 }, gen); notes.push('补给:' + r.detail)
          if (bot.food <= 6) { const r2 = await impl.develop({ target: 'stone', minutes: 2 }, gen); notes.push(r2.detail) }
          continue
        }
        // 路标: 朝目标走最多160格
        const step = Math.min(160, d)
        const wx = pos().x + (tx - pos().x) / d * step
        const wz = pos().z + (tz - pos().z) / d * step
        // 遇水判定: 前方16格内水方块多 -> 做船坐船
        const waterId = bot.registry.blocksByName.water && bot.registry.blocksByName.water.id
        const waters = waterId != null ? bot.findBlocks({ matching: waterId, maxDistance: 20, count: 24 }) : []
        const inWater = bot.blockAt(pos().floored()) && bot.blockAt(pos().floored()).name === 'water'
        if (waters.length >= 12 || inWater) {
          const boat = bot.inventory.items().find(i => /_boat$|_raft$/.test(i.name))
          if (!boat) {
            // 5木板做船(新版配方), 没木板先砍树合成
            let planks = bot.inventory.items().find(i => /_planks$/.test(i.name) && i.count >= 5)
            if (!planks) {
              const logItem = bot.inventory.items().find(i => /_log$/.test(i.name))
              if (logItem) await impl.craft({ item: logItem.name.replace('_log', '_planks'), count: 8 }, gen)
              planks = bot.inventory.items().find(i => /_planks$/.test(i.name) && i.count >= 5)
            }
            if (planks) {
              const r = await impl.craft({ item: planks.name.replace('_planks', '_boat'), count: 1 }, gen)
              notes.push('做船:' + r.detail)
            }
          }
          const boat2 = bot.inventory.items().find(i => /_boat$|_raft$/.test(i.name))
          if (boat2 && waters.length) {
            try {
              await bot.equip(boat2, 'hand')
              const wb = bot.blockAt(waters[0])
              await bot.lookAt(wb.position.offset(0.5, 0.5, 0.5), true)
              // 船是右键水面放实体, 不是普通方块放置; activateBlock 失败再退回 placeBlock
              try { await bot.activateBlock(wb) } catch { await bot.placeBlock(wb, new Vec3(0, 1, 0)) }
              await sleep(600)
              const boatEnt = Object.values(bot.entities).find(e => e && /boat|raft/.test(e.name || '') && e.position.distanceTo(pos()) < 6)
              if (boatEnt) {
                await bot.mount(boatEnt); await sleep(500)
                notes.push('上船走水路')
                const sailT0 = Date.now()
                while (gen === generation && Date.now() - sailT0 < 90000 && distTo() > 24) {
                  await bot.lookAt(new Vec3(wx, pos().y, wz), true)
                  bot.setControlState('forward', true)
                  await sleep(1000)
                  const blk = bot.blockAt(pos().floored().offset(0, -1, 0))
                  if (blk && blk.name !== 'water' && blk.name !== 'air') break // 上岸
                }
                bot.clearControlStates()
                try { await bot.dismount() } catch {}
                await sleep(500)
                // 收船带走: 打掉掉落捡回
                const be = Object.values(bot.entities).find(e => e && /boat|raft/.test(e.name || '') && e.position.distanceTo(pos()) < 5)
                if (be) { try { await equipWeapon(); await bot.lookAt(be.position, true); bot.attack(be); await sleep(800) } catch {} }
                notes.push(`水路后距目标${Math.round(distTo())}格`)
                continue
              }
            } catch (e) { notes.push('坐船失败改陆路:' + e.message) }
          }
        }
        const go = await gotoNear(wx, pos().y, wz, 3, gen, 240000)
        notes.push(go.ok ? `到路标${Math.round(wx)},${Math.round(wz)}` : '路标受阻:' + go.detail)
        if (!go.ok) {
          // 受阻先发育补给再换角度, 不直线送死
          const r = await impl.develop({ target: 'stone', minutes: 2 }, gen); notes.push(r.detail)
        } else if (Math.random() < 0.7) {
          const r = await impl.develop({ target: 'iron', minutes: 2 }, gen); notes.push('沿途发育:' + r.detail)
        }
      }
      return { ok: distTo() < 400, detail: `赶路${Math.round((Date.now() - t0) / 1000)}秒 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 距目标${Math.round(distTo())}格 血${Math.round(bot.health)} 饿${bot.food}; ${notes.slice(-4).join('; ')}` }
    },
    async sneak (a, gen) {
      // 潜行身法: 按住 sneak 防边缘掉落; forward 时缓慢前移, 边缘会被游戏机制挡住不掉
      const seconds = Math.min(Math.max(a.seconds || 3, 0.5), 30)
      const start = pos().clone()
      bot.setControlState('sneak', true)
      if (a.forward) bot.setControlState('forward', true)
      const t0 = Date.now()
      while (gen === generation && Date.now() - t0 < seconds * 1000) await sleep(200)
      bot.clearControlStates()
      return { ok: true, detail: `潜行${seconds}秒${a.forward ? '缓慢前移' : ''} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 移动${pos().distanceTo(start).toFixed(1)}格 血量${Math.round(bot.health)}` }
    },
    async bridge (a, gen) {
      // 搭路垫脚过沟: 潜行到边缘, 朝指定方向逐格在脚下同层放方块, 再潜行走上去
      const distance = Math.min(Math.max(a.distance || 4, 1), 32)
      let dx = Math.sign(+a.dx || 0), dz = Math.sign(+a.dz || 0)
      if (!dx && !dz) {
        // 没给方向就朝当前朝向的最近主方向
        const yaw = bot.entity.yaw
        if (Math.abs(Math.sin(yaw)) > Math.abs(Math.cos(yaw))) dx = -Math.sign(Math.sin(yaw))
        else dz = -Math.sign(Math.cos(yaw))
      }
      if (dx && dz) dz = 0 // 只搭主方向, 斜搭容易掉
      const dir = new Vec3(dx, 0, dz)
      let placed = 0
      for (let step = 0; step < distance && gen === generation; step++) {
        const feet = pos().floored()
        const supportPos = feet.offset(0, -1, 0)
        const targetPos = supportPos.plus(dir)
        const existing = bot.blockAt(targetPos)
        if (!existing || existing.name === 'air' || existing.name === 'water') {
          const blockItem = bot.inventory.items().find(i =>
            /^(dirt|cobblestone|stone|grass_block|netherrack)$/.test(i.name) || /_planks$/.test(i.name))
          if (!blockItem) { bot.clearControlStates(); return { ok: placed > 0, detail: `搭路没方块了, 已搭${placed}格` } }
          const ref = bot.blockAt(supportPos)
          if (!ref || ref.name === 'air') { bot.clearControlStates(); return { ok: false, detail: '脚下没支撑方块, 不能搭路' } }
          bot.setControlState('sneak', true)
          // 潜行挪到边缘: 朝搭路方向慢移, 游戏机制防掉落
          try { await bot.lookAt(targetPos.offset(0.5, 0.5, 0.5), true) } catch {}
          bot.setControlState('forward', true); await sleep(450); bot.setControlState('forward', false)
          try {
            await bot.equip(blockItem, 'hand')
            try { await bot.lookAt(supportPos.offset(0.5 + dx * 0.5, 0.5, 0.5 + dz * 0.5), true) } catch {}
            await bot.placeBlock(ref, dir)
            placed++
          } catch (e) {
            bot.clearControlStates()
            return { ok: placed > 0, detail: `搭路第${step + 1}格失败: ${e.message}, 已搭${placed}格` }
          }
          await sleep(250)
        }
        // 潜行走上新方块
        bot.setControlState('sneak', true)
        const dest = targetPos.offset(0.5, 1, 0.5)
        try { await bot.lookAt(dest.offset(dx, 0, dz), true) } catch {}
        bot.setControlState('forward', true)
        const t0 = Date.now()
        while (gen === generation && Date.now() - t0 < 2500) {
          const p = pos()
          if (Math.floor(p.x) === targetPos.x && Math.floor(p.z) === targetPos.z) break
          await sleep(120)
        }
        bot.setControlState('forward', false)
        await sleep(200)
      }
      bot.clearControlStates()
      return { ok: placed >= Math.min(distance, 1), detail: `搭路${placed}格 方向${dx},${dz} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 血量${Math.round(bot.health)}` }
    },
    async pillar (a, gen) {
      // 垫脚上高: 看脚下, 跳起瞬间在脚下放方块, 逐格升高
      const height = Math.min(Math.max(a.height || 3, 1), 16)
      const startY = Math.floor(pos().y)
      let placed = 0
      for (let i = 0; i < height && gen === generation; i++) {
        const blockItem = bot.inventory.items().find(x =>
          /^(dirt|cobblestone|stone|grass_block|netherrack)$/.test(x.name) || /_planks$/.test(x.name))
        if (!blockItem) return { ok: placed > 0, detail: `垫脚没方块了, 已升${placed}格` }
        const supportPos = pos().floored().offset(0, -1, 0)
        const ref = bot.blockAt(supportPos)
        if (!ref || ref.name === 'air') return { ok: false, detail: '脚下没支撑, 不能垫脚' }
        try {
          await bot.equip(blockItem, 'hand')
          try { await bot.lookAt(supportPos.offset(0.5, 1, 0.5), true) } catch {}
          bot.setControlState('jump', true)
          await sleep(280)
          await bot.placeBlock(ref, new Vec3(0, 1, 0))
          bot.setControlState('jump', false)
          placed++
          await sleep(450)
        } catch (e) {
          bot.clearControlStates()
          return { ok: placed > 0, detail: `垫脚第${i + 1}格失败: ${e.message}, 已升${placed}格` }
        }
      }
      bot.clearControlStates()
      return { ok: Math.floor(pos().y) > startY, detail: `垫脚升${placed}格 y ${startY}->${Math.floor(pos().y)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
    },
    async mark (a, gen) {
      const p = pos()
      const mem = loadMemory()
      const entry = recordPlace(mem, { name: a.name, category: a.category, note: a.note,
        x: a.x != null ? +a.x : p.x, y: a.y != null ? +a.y : p.y, z: a.z != null ? +a.z : p.z,
        dimension: dimensionNow() })
      saveMemory(mem)
      return { ok: true, detail: `已标记${PLACE_CATEGORIES[entry.category]}「${entry.name}」在 ${entry.x},${entry.y},${entry.z}${entry.note ? ' ' + entry.note : ''}` }
    },
    async places (a, gen) {
      const list = findPlaces(loadMemory(), a.query)
      if (!list.length) return { ok: false, detail: a.query ? `记忆里没有「${a.query}」地点` : '还没标记任何地点' }
      return { ok: true, detail: list.map(x =>
        `${PLACE_CATEGORIES[x.category] || x.category}「${x.name}」${x.x},${x.y != null ? x.y + ',' : ''}${x.z}${x.note ? ' ' + x.note : ''}`).join('; ') }
    },
    async route_record (a, gen) {
      const action = a.action || (recordingRoute ? 'stop' : 'start')
      if (action === 'start') {
        recordingRoute = { name: a.name || '路线', waypoints: [] }
        recordWaypoint('start')
        return { ok: true, detail: `开始记录路线「${recordingRoute.name}」, 跟随玩家时自动记路径点/传送门/维度切换` }
      }
      if (!recordingRoute) return { ok: false, detail: '没在记录路线, 先 route_record start' }
      if (action === 'point') {
        const wp = recordWaypoint(a.type || 'path')
        return { ok: !!wp, detail: wp ? `已记路径点 ${wp.x},${wp.y},${wp.z} ${wp.dimension}` : '路径点太近没记' }
      }
      recordWaypoint('end')
      const mem = loadMemory()
      const entry = recordRoute(mem, recordingRoute)
      saveMemory(mem)
      const n = entry.waypoints.length; const name = entry.name
      recordingRoute = null
      return { ok: n >= 2, detail: `路线「${name}」已存记忆, ${n}个路径点(含传送门/维度切换), 下次 route 可复走` }
    },
    async route (a, gen) {
      const mem = loadMemory()
      const entry = findRoute(mem, a.name)
      if (!entry || !(entry.waypoints || []).length) {
        return { ok: false, detail: a.name ? `记忆里没有路线「${a.name}」` : '还没记录任何路线, 先跟随玩家 route_record 记录' }
      }
      const inv = Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
      const gate = routeGate(entry, inv, bot.health, bot.food)
      if (!gate.ok) return { ok: false, detail: gate.reason }
      let done = 0
      for (const wp of entry.waypoints) {
        if (gen !== generation) break
        if (bot.health <= 8 || bot.food <= 6) return { ok: false, detail: `路线「${entry.name}」中途保命停下: 血${Math.round(bot.health)} 饿${bot.food}, 已走${done}/${entry.waypoints.length}点` }
        if (wp.type === 'portal' || wp.dimension !== dimensionNow()) {
          const go = await gotoNear(wp.x, wp.y, wp.z, 1, gen, 120000)
          if (!go.ok) return { ok: false, detail: `路线「${entry.name}」走不到传送门 ${wp.x},${wp.y},${wp.z}: ${go.detail}` }
          const before = dimensionNow(); const t0 = Date.now()
          while (gen === generation && Date.now() - t0 < 20000 && dimensionNow() === before) {
            bot.setControlState('forward', true); await sleep(500)
          }
          bot.clearControlStates()
          if (dimensionNow() === before && wp.dimension !== before) {
            return { ok: false, detail: `路线「${entry.name}」传送门没切维度, 停在 ${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
          }
          done++; continue
        }
        const go = await gotoNear(wp.x, wp.y, wp.z, 2, gen, 180000)
        if (!go.ok) return { ok: false, detail: `路线「${entry.name}」路径点${done + 1}受阻: ${go.detail}` }
        done++
      }
      return { ok: done === entry.waypoints.length,
        detail: `路线「${entry.name}」复走${done}/${entry.waypoints.length}点 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} ${dimensionNow()} 血量${Math.round(bot.health)} 饥饿${bot.food}` }
    },
    async wander (a, gen) {
      const p = pos()
      const x = p.x + (Math.random() * 48 - 24), z = p.z + (Math.random() * 48 - 24)
      return gotoNear(x, p.y, z, 2, gen, 90000)
    },
    async organize (a, gen) {
      const r = await organizeInventory(gen)
      let detail = `背包整理好了(移动${r.moves}次): ${r.summary.text}`
      // 背包满(空位<=1)自动把材料存进箱子腾地方, 工具/食物/火把留随身
      if (r.summary.freeSlots <= 1 && a.autoStore !== false && gen === generation) {
        const plan = depositPlan(bot.inventory.items(), { allMaterials: true })
        if (plan.length) {
          const s = await impl.store({ allMaterials: true }, gen)
          detail += `; 背包满自动存材料: ${s.detail}`
        }
      }
      return { ok: true, detail, summary: r.summary }
    },
    async store (a, gen) {
      // 分类存储: 食物/矿石材料/工具装备/木材建筑/杂物各进各的箱子, 没有就新建并记 category+坐标+清单
      const baseArgs = a.item ? { item: a.item, count: a.count } : { allMaterials: true }
      const plan0 = depositPlan(bot.inventory.items(), baseArgs)
      if (!plan0.length) {
        return { ok: false, detail: a.item
          ? `背包里没有 ${a.item} 或留作随身储备(熟食常备16), 没东西可存`
          : '没有可存的(工具/随身熟食16/火把留随身, 多余的才存分类箱子)' }
      }
      const cats = [...new Set(plan0.map(i => chestCategory(i.name)))]
      const results = []
      for (const cat of cats) {
        if (gen !== generation) break
        const args = { ...baseArgs, category: cat }
        if (!depositPlan(bot.inventory.items(), args).length) continue
        const mem = loadMemory()
        const remembered = (Array.isArray(mem.chests) ? mem.chests : [])
          .filter(c => !c.category || c.category === cat) // 旧箱子没分类: 首次按分类存时收编并写入category
          .map(c => ({ c, d: Math.hypot(c.x - pos().x, c.y - pos().y, c.z - pos().z) }))
          .filter(x => x.d <= 160).sort((x, y) => x.d - y.d)[0]
        let chestPos = null
        if (remembered) {
          chestPos = new Vec3(remembered.c.x, remembered.c.y, remembered.c.z)
          const go = await gotoNear(chestPos.x, chestPos.y, chestPos.z, 2, gen, 120000)
          if (!go.ok) { results.push(`${CHEST_CATEGORIES[cat]}走不到: ${go.detail}`); continue }
          const blk = bot.blockAt(chestPos)
          if (!blk || !/chest|barrel/.test(blk.name)) {
            removeChestMemory(chestPos)
            results.push(`${CHEST_CATEGORIES[cat]}不见了已更新记忆, 再 store 新建`); continue
          }
        } else {
          const made = await ensureChestItem(gen)
          if (!made.ok) { results.push(`${CHEST_CATEGORIES[cat]}: ${made.detail}`); continue }
          if (!depositPlan(bot.inventory.items(), args).length) continue
          const spot = await findSafePlaceSpot(gen)
          if (!spot) { results.push(`${CHEST_CATEGORIES[cat]}找不到安全放箱地点`); continue }
          const placed = await placeBlockAt(spot, 'chest')
          if (!placed.ok) { results.push(`${CHEST_CATEGORIES[cat]}放不下: ${placed.detail}`); continue }
          chestPos = spot
          log(`[skill] ${CHEST_CATEGORIES[cat]}放在 ${chestPos.x},${chestPos.y},${chestPos.z}`)
        }
        const r = await depositIntoChest(chestPos, args, gen, cat)
        results.push(`${CHEST_CATEGORIES[cat]}(${chestPos.x},${chestPos.y},${chestPos.z}): ${r.detail}`)
      }
      const ok = results.some(r => r.includes('存入'))
      return { ok, detail: results.join(' | ') || '没存进去' }
    },
    async retrieve (a, gen) {
      if (!a.item) return { ok: false, detail: 'retrieve 要指定 item, 如 {"item":"oak_log","count":16}' }
      const mem = loadMemory()
      const candidates = findChestsForItem(mem, a.item, pos())
      if (!candidates.length) {
        const known = (Array.isArray(mem.chests) ? mem.chests : [])
          .map(c => `(${c.x},${c.y},${c.z}): ${itemsText(c.items, 6)}`).join('; ')
        return { ok: false, detail: `记忆里没有存 ${a.item} 的箱子` + (known ? `; 记住的箱子: ${known}` : '; 还没存过东西, 先 store') }
      }
      const want = a.count ? Math.max(1, +a.count) : 64
      let lastDetail = ''
      for (const c of candidates) {
        if (gen !== generation) return { ok: false, detail: '被新技能打断' }
        const chestPos = new Vec3(c.x, c.y, c.z)
        const go = await gotoNear(chestPos.x, chestPos.y, chestPos.z, 2, gen, 180000)
        if (!go.ok) { lastDetail = `走不到箱子(${c.x},${c.y},${c.z}): ${go.detail}`; continue }
        const blk = bot.blockAt(chestPos)
        if (!blk || !/chest|barrel/.test(blk.name)) {
          removeChestMemory(chestPos)
          lastDetail = `箱子(${c.x},${c.y},${c.z})不见了, 已更新记忆`
          continue
        }
        // 背包塞不下先整理一次(不再自动存, 防来回折腾)
        if (inventorySpaceFor(a.item) <= 0) await organizeInventory(gen)
        if (inventorySpaceFor(a.item) <= 0) return { ok: false, detail: '背包满了塞不下, 先 store 把材料存进箱子再 retrieve' }
        let win = null
        try {
          win = await openChestWindow(blk)
          const inside = readContainerItems(win)
          const actual = inside.filter(i => i.name === a.item).reduce((s, i) => s + i.count, 0)
          if (!actual) {
            updateChestMemory(chestPos, aggregateToMap(inside))
            lastDetail = `箱子(${c.x},${c.y},${c.z})里实际没有 ${a.item}, 已按实际内容更新记忆`
            continue
          }
          const take = Math.min(want, actual, inventorySpaceFor(a.item))
          const type = (inside.find(i => i.name === a.item) || {}).type ??
            (bot.registry.itemsByName[a.item] && bot.registry.itemsByName[a.item].id)
          await win.withdraw(type, null, take)
          await sleep(200)
          const after = readContainerItems(win)
          updateChestMemory(chestPos, aggregateToMap(after))
          return { ok: true, detail: `从${CHEST_CATEGORIES[c.category || chestCategory(a.item)]}(${c.x},${c.y},${c.z})取出 ${a.item}x${take}; 箱内剩余: ${itemsText(aggregateToMap(after))}` }
        } catch (e) {
          lastDetail = `从箱子(${c.x},${c.y},${c.z})取 ${a.item} 失败: ${e.message}`
        } finally { await closeChestWindow(win) }
      }
      return { ok: false, detail: lastDetail || `没能取出 ${a.item}` }
    },
    async idle (a, gen) { while (gen === generation) await sleep(1000); return { ok: true, detail: '待机结束' } },
    async stop () { return { ok: true, detail: '已停下' } }
  }
  // ---------- organize/store/retrieve 的内部辅助 ----------
  function aggregateToMap (items) {
    const map = {}
    for (const i of items || []) map[i.name] = (map[i.name] || 0) + i.count
    return map
  }
  function invCount (name) {
    return bot.inventory.items().filter(i => i.name === name).reduce((s, i) => s + i.count, 0)
  }
  function moveSlot (from, to) {
    const fn = bot.moveSlotItem || bot.moveSlot // mineflayer 正式名 moveSlotItem
    if (!fn) throw new Error('机器人不支持移动背包格子(moveSlotItem)')
    return fn.call(bot, from, to)
  }
  function inventorySlots () {
    const inv = bot.inventory
    const start = inv.inventoryStart != null ? inv.inventoryStart : 9
    const end = inv.inventoryEnd != null ? inv.inventoryEnd : 45
    const hotbar = inv.hotbarStart != null ? inv.hotbarStart : end - 9
    // 分区顺序: 快捷栏先放工具/食物/随身, 材料填后面和主背包
    const slots = []
    for (let s = hotbar; s < end; s++) slots.push(s)
    for (let s = start; s < hotbar; s++) slots.push(s)
    return slots
  }
  function inventorySpaceFor (name) {
    const items = bot.inventory.items()
    const stackSize = (items.find(i => i.name === name) || {}).stackSize || 64
    const free = inventorySlots().length - items.length
    const partial = items.filter(i => i.name === name && i.count < stackSize)
      .reduce((s, i) => s + (stackSize - i.count), 0)
    return free * stackSize + partial
  }
  async function organizeInventory (gen) {
    let moves = 0
    const slotOf = () => new Map(bot.inventory.items().map(i => [i.slot, i]))
    // 第一步同类合并: 非满堆往一起并, 腾出空位
    for (let guard = 0; guard < 80 && gen === generation; guard++) {
      const byName = new Map()
      for (const i of bot.inventory.items()) {
        const key = i.name + '|' + (i.metadata || 0)
        if (!byName.has(key)) byName.set(key, [])
        byName.get(key).push(i)
      }
      let merged = false
      for (const stacks of byName.values()) {
        // 只剩一个非满堆就是合并完了(其余全满); 再并会和满堆来回倒
        const partial = stacks.filter(s => s.count < (s.stackSize || 64))
          .sort((x, y) => y.count - x.count)
        if (partial.length < 2) continue
        const dest = partial[0]
        const src = partial[partial.length - 1]
        await moveSlot(src.slot, dest.slot); moves++; merged = true; break
      }
      if (!merged) break
    }
    // 第二步分区排序: 工具→食物→随身→材料, 同类按名字/数量
    const rank = { tool: 0, food: 1, essential: 2, material: 3 }
    const desired = [...bot.inventory.items()].sort((x, y) =>
      rank[classifyItem(x.name)] - rank[classifyItem(y.name)] ||
      x.name.localeCompare(y.name) || y.count - x.count)
    const targets = inventorySlots()
    const finalized = new Set()
    for (let idx = 0; idx < desired.length && gen === generation; idx++) {
      const target = targets[idx]
      const want = desired[idx]
      const cur = slotOf().get(target)
      if (cur && cur.name === want.name && cur.count === want.count) { finalized.add(target); continue }
      const cand = bot.inventory.items().find(i => !finalized.has(i.slot) && i.slot !== target &&
        i.name === want.name && i.count === want.count) ||
        bot.inventory.items().find(i => !finalized.has(i.slot) && i.slot !== target && i.name === want.name)
      if (!cand) { finalized.add(target); continue }
      await moveSlot(cand.slot, target); moves++
      finalized.add(target)
    }
    const items = bot.inventory.items()
    return { moves, summary: inventorySummary(items, targets.length - items.length) }
  }
  function blockNameAt (v) {
    try { const b = bot.blockAt(v); return b ? b.name : null } catch { return null }
  }
  const LIQUIDS = new Set(['water', 'lava', 'flowing_water', 'flowing_lava'])
  const MAN_MADE = /(_planks|glass|_door|_bed|furnace|chest|barrel|_brick|wool|lantern|_stairs|_slab|_fence|crafting_table|bookshelf|_concrete|_terracotta)/
  const NATURAL_GROUND = /^(grass_block|dirt|coarse_dirt|podzol|stone|cobblestone|andesite|diorite|granite|deepslate|sand|red_sand|gravel|clay|snow_block|moss_block|tuff|calcite|netherrack|soul_sand|soul_soil|basalt|end_stone)$/
  // 找放箱子/工作台的安全点: 脚边空地、下面是实地、头顶空着(箱盖能开)、不挨液体、不在玩家建筑里
  function safeSpotNear () {
    const feet = pos().floored()
    const candidates = []
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      if (Math.abs(dx) + Math.abs(dz) < 1) continue
      for (const dy of [0, -1, 1]) {
        const target = feet.offset(dx, dy, dz)
        const here = blockNameAt(target)
        if (!['air', 'cave_air', 'short_grass', 'tall_grass', 'fern', 'snow'].includes(here)) continue
        const below = blockNameAt(target.offset(0, -1, 0))
        if (!below || below === 'air' || LIQUIDS.has(below) || /leaves/.test(below)) continue
        const above = blockNameAt(target.offset(0, 1, 0))
        if (above && above !== 'air' && above !== 'cave_air') continue // 箱盖上方不能堵
        let bad = false; let manMade = 0
        for (const [ox, oz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const n = blockNameAt(target.offset(ox, 0, oz))
          if (LIQUIDS.has(n) || /chest|barrel/.test(n || '')) { bad = true; break }
        }
        if (bad) continue
        for (let ox = -2; ox <= 2 && !bad; ox++) for (let oz = -2; oz <= 2; oz++) {
          for (const oy of [-1, 0, 1]) {
            const n = blockNameAt(target.offset(ox, oy, oz))
            if (LIQUIDS.has(n)) { bad = true; break }
            if (n && MAN_MADE.test(n)) manMade++
          }
        }
        if (bad || manMade >= 4) continue // 人造方块密集=玩家建筑, 不往里放
        const score = Math.hypot(dx, dz) + Math.abs(dy) * 2 + manMade * 3 - (NATURAL_GROUND.test(below) ? 2 : 0)
        candidates.push({ target, score })
      }
    }
    candidates.sort((x, y) => x.score - y.score)
    return candidates.length ? candidates[0].target : null
  }
  async function findSafePlaceSpot (gen) {
    let spot = safeSpotNear()
    if (spot) return spot
    // 脚边不合适(在建筑里/水边)就走开一段再找, 临时储物点不算建房
    const p = pos()
    const players = Object.values(bot.entities || {}).filter(e => e && e.type === 'player' && e.position)
    let dx = 12, dz = 0
    if (players.length) {
      const near = players.sort((x, y) => x.position.distanceTo(p) - y.position.distanceTo(p))[0]
      const vx = p.x - near.position.x, vz = p.z - near.position.z
      const len = Math.hypot(vx, vz) || 1
      dx = vx / len * 12; dz = vz / len * 12
    }
    const go = await gotoNear(p.x + dx, p.y, p.z + dz, 2, gen, 60000)
    if (!go.ok) return null
    spot = safeSpotNear()
    return spot
  }
  async function placeBlockAt (target, itemName) {
    const item = bot.inventory.items().find(i => i.name === itemName)
    if (!item) return { ok: false, detail: `背包里没有 ${itemName}` }
    const ref = bot.blockAt(target.offset(0, -1, 0))
    if (!ref || ref.name === 'air') return { ok: false, detail: '下面没有实地垫着' }
    try {
      await bot.equip(item, 'hand')
      try { await bot.lookAt(target.offset(0.5, 0.5, 0.5), true) } catch {}
      await bot.placeBlock(ref, new Vec3(0, 1, 0))
      await sleep(200)
      const placedName = blockNameAt(target)
      if (placedName !== itemName) return { ok: false, detail: `放完检查是 ${placedName || '未知'}, 不是 ${itemName}` }
      return { ok: true, detail: `已放在 ${target.x},${target.y},${target.z}` }
    } catch (e) { return { ok: false, detail: e.message } }
  }
  // 没箱子时合成: 8 木板(缺木板有原木先锯木板; 没工作台先做一个放旁边), 材料不够明确报错
  async function ensureChestItem (gen) {
    if (invCount('chest') > 0) return { ok: true, detail: '背包里已有箱子' }
    const tableId = bot.registry.blocksByName.crafting_table && bot.registry.blocksByName.crafting_table.id
    let tableBlock = null
    try { tableBlock = tableId != null ? bot.findBlock({ matching: tableId, maxDistance: 16 }) : null } catch {}
    const needTable = !tableBlock && invCount('crafting_table') === 0
    const needPlanks = 8 + (needTable ? 4 : 0)
    const planksHave = () => aggregateItems(bot.inventory.items())
      .filter(i => i.name.endsWith('_planks')).reduce((s, i) => s + i.count, 0)
    if (planksHave() < needPlanks) {
      const logs = aggregateItems(bot.inventory.items())
        .filter(i => /(_log|_wood|_stem|_hyphae)$/.test(i.name) || i.name === 'bamboo_block')
        .sort((x, y) => y.count - x.count)
      const logTotal = logs.reduce((s, i) => s + i.count, 0)
      const logsNeeded = Math.ceil((needPlanks - planksHave()) / 4)
      if (logTotal < logsNeeded) {
        return { ok: false, detail: `合成箱子材料不够: 需要 ${needPlanks} 木板(箱子8${needTable ? '+工作台4' : ''}), 现有木板 ${planksHave()}、原木 ${logTotal}, 还差约 ${logsNeeded - logTotal} 原木, 先 collect oak_log 砍树` }
      }
      const log = logs[0]
      const plankName = log.name === 'bamboo_block' ? 'bamboo_planks'
        : log.name.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks')
      const made = await impl.craft({ item: plankName, count: needPlanks - planksHave() }, gen)
      if (!made.ok) return { ok: false, detail: '锯木板失败: ' + made.detail }
    }
    if (!tableBlock) {
      if (invCount('crafting_table') === 0) {
        const made = await impl.craft({ item: 'crafting_table', count: 1 }, gen)
        if (!made.ok) return { ok: false, detail: '合成工作台失败: ' + made.detail }
      }
      const spot = await findSafePlaceSpot(gen)
      if (!spot) return { ok: false, detail: '找不到安全地点放工作台合成箱子' }
      const placed = await placeBlockAt(spot, 'crafting_table')
      if (!placed.ok) return { ok: false, detail: '工作台放不下: ' + placed.detail }
      tableBlock = bot.blockAt(spot)
    }
    if (tableBlock && tableBlock.position) {
      await gotoNear(tableBlock.position.x, tableBlock.position.y, tableBlock.position.z, 2, gen, 30000)
    }
    const made = await impl.craft({ item: 'chest', count: 1 }, gen)
    if (!made.ok || invCount('chest') === 0) {
      return { ok: false, detail: `合成箱子失败(需8木板+工作台, 现有木板 ${planksHave()}): ${made.detail}` }
    }
    return { ok: true, detail: '已用8木板合成箱子' }
  }
  async function openChestWindow (blk) {
    const open = bot.openContainer || bot.openChest
    if (!open) throw new Error('机器人不支持打开箱子(openContainer)')
    return open.call(bot, blk)
  }
  function readContainerItems (win) {
    if (!win) return []
    if (typeof win.containerItems === 'function') return win.containerItems()
    if (Array.isArray(win.slots)) return win.slots.slice(0, win.inventoryStart != null ? win.inventoryStart : 27).filter(Boolean)
    return []
  }
  async function closeChestWindow (win) {
    if (!win) return
    try { if (typeof win.close === 'function') await win.close(); else if (bot.closeWindow) await bot.closeWindow(win) } catch {}
  }
  async function depositIntoChest (chestPos, args, gen, category) {
    const blk = bot.blockAt(chestPos)
    if (!blk) return { ok: false, detail: `箱子(${chestPos.x},${chestPos.y},${chestPos.z})不见了` }
    let win = null
    try {
      win = await openChestWindow(blk)
      const plan = depositPlan(bot.inventory.items(), args)
      if (!plan.length) return { ok: false, detail: '打开箱子后发现没有可存的材料了' }
      const before = aggregateToMap(bot.inventory.items())
      const errors = []
      for (const p of plan) {
        if (gen !== generation) break
        const type = p.type != null ? p.type
          : (bot.registry.itemsByName[p.name] && bot.registry.itemsByName[p.name].id)
        try { await win.deposit(type, null, p.count); await sleep(150) } catch (e) { errors.push(`${p.name}: ${e.message}`) }
      }
      await sleep(200)
      const after = aggregateToMap(bot.inventory.items())
      const deposited = {}
      for (const p of plan) {
        const n = (before[p.name] || 0) - (after[p.name] || 0)
        if (n > 0) deposited[p.name] = n
      }
      // 打开箱子读实际内容更新记忆, 不靠自己记的账
      const inside = aggregateToMap(readContainerItems(win))
      updateChestMemory(chestPos, inside, null, category)
      const total = Object.values(deposited).reduce((s, c) => s + c, 0)
      if (!total) return { ok: false, detail: `没存进去(箱子可能满了)${errors.length ? ': ' + errors.join('; ') : ''}; 箱内: ${itemsText(inside)}` }
      return { ok: true, detail: `存入 ${itemsText(deposited)} 到临时储物箱(${chestPos.x},${chestPos.y},${chestPos.z}); 箱内现有: ${itemsText(inside)}; 工具/食物/火把留随身${errors.length ? '; 部分失败: ' + errors.join('; ') : ''}` }
    } catch (e) {
      return { ok: false, detail: `打开/存入箱子(${chestPos.x},${chestPos.y},${chestPos.z})失败: ${e.message}` }
    } finally { await closeChestWindow(win) }
  }
  async function digTimeout (blk, ms = 12000) {
    let timer
    try {
      await Promise.race([bot.dig(blk), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('挖方块超时')), ms) })])
    } catch (e) { try { bot.stopDigging() } catch {}; throw e } finally { clearTimeout(timer) }
  }
  function nearestHostile (maxDist) {
    let best = null, bd = maxDist
    for (const e of Object.values(bot.entities || {})) {
      if (!e || !HOSTILES.has(e.name) || !e.position) continue
      const d = e.position.distanceTo(pos())
      if (d < bd) { bd = d; best = e }
    }
    return best
  }
  async function equipWeapon () {
    const w = bot.inventory.items().find(i => /sword|axe/.test(i.name))
    if (w) try { await bot.equip(w, 'hand') } catch {}
  }
  async function equipBestTool (blk) {
    // 挖矿/砍树先换对工具, 空手挖煤慢 5 倍
    try {
      const tools = bot.inventory.items().filter(i => /pickaxe|axe|shovel/.test(i.name))
      if (!tools.length) return
      let best = null, bestTime = Infinity
      for (const t of tools) {
        const time = blk.digTime(t.type, false, false, false, [], bot.entity.effects)
        if (time < bestTime) { bestTime = time; best = t }
      }
      if (best && (!bot.heldItem || bot.heldItem.type !== best.type)) await bot.equip(best, 'hand')
    } catch {}
  }

  // ---------- 运行器: 新技能顶掉旧技能, 超时兜底, 结果结构化反馈 ----------
  async function run (name, args = {}) {
    if (!impl[name]) return result(name, false, '未知技能, 可用: ' + CATALOG.map(c => c.name).join(','))
    const gen = ++generation
    try { bot.pathfinder.setGoal(null); bot.clearControlStates() } catch {}
    current = { name, args, startedAt: Date.now() }
    log(`[skill] 开始 ${name} ${JSON.stringify(args)}`)
    const timeoutMs = name === 'follow' || name === 'idle' ? 0 : 360000
    try {
      const r = timeoutMs
        ? await Promise.race([impl[name](args, gen),
            sleep(timeoutMs).then(() => ({ ok: false, detail: '技能超时6分钟' }))])
        : await impl[name](args, gen)
      if (gen === generation) current = null
      return result(name, r.ok, r.detail)
    } catch (e) {
      if (gen === generation) current = null
      return result(name, false, '出错: ' + e.message)
    }
  }
  function stop () { generation++; current = null; try { bot.pathfinder.setGoal(null); bot.clearControlStates() } catch {} }

  return { run, stop, state, catalog: CATALOG, current: () => current }
}

module.exports = { attach, CATALOG,
  _test: { classifyItem, keepCount, depositPlan, inventorySummary, itemsText,
    recordChestInMemory, findChestsForItem, developPlan, chestCategory, CHEST_CATEGORIES, cookedFoodCount, foodReserveStatus, travelGate, homeStatus, buildGate, PLACE_CATEGORIES, placeCategoryOf, recordPlace, findPlaces, recordRoute, findRoute, routeGate } }
