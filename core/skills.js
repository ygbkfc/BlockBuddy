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
  { name: 'mine', args: '{ore,count}', desc: '挖矿如 coal_ore/iron_ore, 只挖暴露面, 下探走固定矿井' },
  { name: 'mine_system', args: '{ore,count}', desc: '真人矿井: 固定入口阶梯主巷分支火把, 补给门槛, 只挖暴露面, 收工回家存仓' },
  { name: 'craft', args: '{item,count}', desc: '合成物品如 oak_planks/stick/crafting_table' },
  { name: 'fight', args: '{}', desc: '打最近的敌对怪, 血低自动逃' },
  { name: 'flee', args: '{}', desc: '逃离最近的威胁' },
  { name: 'eat', args: '{}', desc: '吃背包里的食物' },
  { name: 'equip', args: '{}', desc: '自动穿最好盔甲: 头盔胸甲护腿靴子+盾进副手, 捡到/玩家给装备立刻穿不躺背包' },
  { name: 'sleep', args: '{}', desc: '找附近的床睡觉(夜晚)' },
  { name: 'build', args: '{blueprint:"shelter|house",confirmedByUser}', desc: 'shelter=临时遮挡不算家; house=固定家, 已有家标记绝不建第二个, 没家先聊天确认选址' },
  { name: 'organize', args: '{}', desc: '整理背包: 同类合并, 工具/食物/材料分区排序, 背包满自动存材料进箱子' },
  { name: 'store', args: '{item,count}或{allMaterials:true}', desc: '分类存箱子: 食物/矿石材料/工具装备/木材建筑/杂物各进各箱, 没有新建并记category+坐标+清单; 身上熟食常备16多余才存' },
  { name: 'inspect_chest', args: '{}', desc: '没标记箱子打开看里面有什么, 有用基础物拿走并标记记录清单, 贵重物品和别人贵重物不拿' },
  { name: 'retrieve', args: '{item,count}', desc: '按记忆找到存了该物品的箱子, 过去取出并更新记忆' },
  { name: 'pack', args: '{}', desc: '收拾营地全部家当: 营地分类箱装备食物铁锭羊毛全取回背包, 穿最好盔甲带盾, 整理后出发赶路' },
  { name: 'hunt', args: '{count}', desc: '采食补储备: 打猎/浆果/苹果/作物/钓鱼/农场, 烤熟到身上熟食>=16才停; 血低/附近有怪先保命' },
  { name: 'smelt', args: '{item,count}', desc: '熔炉冶炼如 raw_iron->iron_ingot, 没熔炉用8圆石合成放旁边, 自动加燃料等出炉' },
  { name: 'camp', args: '{}', desc: '安全营地优先: 床设重生点+分类箱存装备食物+火把照明+临时围墙+标记生存基地, 夜里回营地, 死亡不全丢' },
  { name: 'go_home', args: '{reason,store,sleep}', desc: '回家闭环: 回门外开门进屋到床/箱子区, 默认存仓, 夜里睡家里的床; 回不去报告原因就地临时遮挡' },
  { name: 'develop', args: '{target:"stone|iron|diamond",minutes}', desc: '阶段发育: 保命+稳定食物第一, 再砍树->石工具->挖煤铁->熔炉->铁套->下探钻石; 夜里带火把继续发育, 怪靠近战斗/撤退, 血低才躲, 不去标记地点建房' },
  { name: 'farm', args: '{}', desc: '农场长期食物: 收成熟作物补种, 种种子/胡萝卜/土豆, 给动物喂食繁殖' },
  { name: 'travel', args: '{x,z,minutes}', desc: '边发育边赶路到指定地点: 身上熟食<16硬拦截不远行先采食储备, 分段路标100-200格, 遇大片水域做船坐船, 夜躲保命, 到附近停下汇报不建房' },
  { name: 'sneak', args: '{seconds,forward}', desc: '潜行身法: 按住潜行防边缘掉落, 可缓慢前移' },
  { name: 'bridge', args: '{distance,dx,dz}', desc: '搭路垫脚: 潜行在边缘向指定方向逐格放方块过沟' },
  { name: 'pillar', args: '{height}', desc: '垫脚上高: 跳起在脚下放方块逐格升高' },
  { name: 'mark', args: '{name,category,note}', desc: '标记多基地地点: 家/生存基地/生电基地/农场/刷怪塔/矿洞/村庄/传送门, 记名称坐标类别备注' },
  { name: 'places', args: '{query}', desc: '查记住的地点/基地, 问路时报名称类别坐标' },
  { name: 'route_record', args: '{name,action:"start|point|stop"}', desc: '记录路线: 跟随玩家时记路径点/传送门/维度切换, 存 routes 记忆' },
  { name: 'route', args: '{name}', desc: '按记住的路线复走(含地狱交通), 装备/储备不够不单独走地狱' },
  { name: 'wander', args: '{}', desc: '明确探索才用(带purpose), 无目的转develop按计划' },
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

// ---------- 自动穿甲纯逻辑: 玩家给/捡到/合成盔甲立刻穿最好的一件, 不躺背包 ----------
// 情境选甲(2026-12-17 用户要求): mineflayer-armor-manager 2.0.1 源码只有材质排名,
// 不认附魔/情境, 且 26.4+ViaProxy 未验, 故不引入该依赖, 在自研层加情境评分:
// 烈焰人/岩浆->火焰保护, 细雪->皮革靴(唯一能站细雪上), 水下->水下呼吸/深海探索者,
// 摔落->摔落保护靴, 战斗->保护/荆棘。没有对应装备就穿最高防御, 不为情境裸奔;
// 情境消失后经滞后保持(holdArmorContext)再换回最优甲, 防边界抖动反复换甲。
const ARMOR_DEST = { helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' }
// 附魔读取归一化: 兼容 prismarine-item 各版本形状——旧 NBT enchants=[{name,lvl}],
// 1.20.5+ 组件 componentMap 'enchantments'.data(经 item.enchants 返回, 可能是
// {levels:{fire_protection:4}} / {levels:[{id,lvl}]} / {fire_protection:4} / 数组),
// 以及测试用 plain {enchantments:{...}}。getter 在未知版本会抛错, 必须 try/catch 兜底。
function enchantLevels (item) {
  const out = {}
  if (!item) return out
  const add = (name, lvl) => {
    if (typeof name !== 'string') return
    const key = name.replace(/^minecraft:/, '')
    const v = Number(lvl)
    if (key && Number.isFinite(v) && v > 0) out[key] = Math.max(out[key] || 0, v)
  }
  const eat = raw => {
    if (!raw) return
    if (Array.isArray(raw)) { for (const e of raw) { if (e) add(e.name || e.id, e.lvl != null ? e.lvl : e.level) } return }
    if (typeof raw === 'object') {
      if (raw.levels != null) { eat(raw.levels); return }
      for (const [k, v] of Object.entries(raw)) add(k, (v && typeof v === 'object') ? (v.lvl != null ? v.lvl : v.level) : v)
    }
  }
  try { eat(item.enchants) } catch {}
  if (!Object.keys(out).length) {
    try { const c = item.componentMap && item.componentMap.get && item.componentMap.get('enchantments'); if (c) eat(c.data) } catch {}
  }
  if (!Object.keys(out).length) eat(item.enchantments)
  return out
}
// 情境判定纯函数: env 由 equipBestArmor 从 bot 采集(实体/方块/维度/生物群系/速度)
function armorContextFrom (env = {}) {
  const ctx = { fire: false, fireMild: false, powderSnow: false, snowy: false, water: false, fallRisk: false, combat: false, reasons: [] }
  const ents = env.entities || []
  const near = (names, dist) => ents.some(e => e && names.includes(e.name) && (e.distance == null || e.distance <= dist))
  if (env.inLava || env.onFire) { ctx.fire = true; ctx.reasons.push(env.inLava ? '在岩浆里' : '着火') }
  if (near(['blaze'], 24)) { ctx.fire = true; ctx.reasons.push('附近有烈焰人') }
  if (near(['magma_cube'], 16) || near(['ghast'], 32)) { ctx.fire = true; ctx.reasons.push('附近有岩浆怪/恶魂') }
  if (!ctx.fire && (env.dimension === 'the_nether' || env.dimension === 'minecraft:the_nether' || env.lavaNear || env.fireNear)) {
    ctx.fireMild = true; ctx.reasons.push(env.lavaNear || env.fireNear ? '附近有岩浆/火' : '在地狱')
  }
  if (env.powderSnowNear || env.feetBlock === 'powder_snow' || env.belowBlock === 'powder_snow') { ctx.powderSnow = true; ctx.reasons.push('脚下/附近有细雪') }
  if (!ctx.powderSnow && env.biome && /snowy|frozen|grove|ice_spikes|jagged_peaks/.test(env.biome)) { ctx.snowy = true; ctx.reasons.push('雪地生物群系:' + env.biome) }
  if (env.headInWater || env.inWater) { ctx.water = true; ctx.reasons.push('在水里') }
  if (env.fallRisk || (env.onGround === false && env.vy != null && env.vy < -0.35)) { ctx.fallRisk = true; ctx.reasons.push('正在坠落') }
  if (env.combat || ents.some(e => e && HOSTILES.has(e.name) && (e.distance == null || e.distance <= 16))) { ctx.combat = true; ctx.reasons.push('附近有敌对怪') }
  return ctx
}
const ARMOR_CTX_KEYS = ['fire', 'fireMild', 'powderSnow', 'snowy', 'water', 'fallRisk', 'combat']
// 滞后保持: 情境出现立刻生效, 消失后保持 holdMs 才放行换回, 防在边界反复换甲抖动
function holdArmorContext (state, ctx, now, holdMs = 8000) {
  const until = { ...((state && state.until) || {}) }
  const eff = { reasons: [...(ctx.reasons || [])] }
  for (const k of ARMOR_CTX_KEYS) {
    if (ctx[k]) until[k] = now + holdMs
    eff[k] = !!(ctx[k] || (until[k] && until[k] > now))
  }
  return { ctx: eff, state: { until } }
}
// 情境加分(与基础分同量纲: 相邻材质档差10)。取舍阈值刻意定为:
// 火焰保护IV可让铁甲压过钻石/下界合金裸甲, 但皮甲火保IV压不过铁裸甲(防御差太大不裸奔式换);
// 细雪皮革靴无条件优先(只有它能站细雪上), 雪地预穿只压过铁靴不压钻石靴。
const enchBonus = (table, lvl) => table[Math.min(Math.max(Math.round(lvl || 0), 0), table.length - 1)] || 0
function armorContextBonus (item, ctx) {
  if (!item || !item.name || !ctx) return 0
  const lv = enchantLevels(item)
  let bonus = 0
  if (ctx.fire) bonus += enchBonus([0, 3, 8, 15, 24], lv.fire_protection)
  else if (ctx.fireMild) bonus += enchBonus([0, 2, 4, 7, 11], lv.fire_protection)
  if (ctx.combat) bonus += enchBonus([0, 2, 5, 9, 14], lv.protection) + Math.min(lv.thorns || 0, 3) * 2
  if (ctx.water) {
    bonus += enchBonus([0, 6, 13, 21], lv.respiration) + enchBonus([0, 5, 11, 18], lv.depth_strider)
    if (lv.aqua_affinity) bonus += 8
    if (item.name === 'turtle_helmet') bonus += 25 // 海龟壳自带水下呼吸
  }
  if (ctx.fallRisk) bonus += enchBonus([0, 4, 9, 15, 22], lv.feather_falling)
  if (item.name === 'leather_boots') {
    if (ctx.powderSnow) bonus += 100
    else if (ctx.snowy) bonus += 35
  }
  return bonus
}
function armorScore (item, ctx = null) {
  if (!item || !item.name) return -1
  const n = item.name
  if (n === 'elytra') return 15 // 没胸甲才穿鞘翅, 有甲优先防御
  const lv = enchantLevels(item)
  const ench = Object.keys(lv).length
  const dur = item.maxDurability ? Math.max(0, (item.maxDurability - (item.durabilityUsed || 0)) / item.maxDurability) : 1
  if (n === 'turtle_helmet') return 22 + ench * 3 + dur + armorContextBonus(item, ctx)
  const m = n.match(/^(leather|golden|copper|chainmail|iron|diamond|netherite)_(helmet|chestplate|leggings|boots)$/)
  if (!m) return -1
  const tier = { leather: 10, golden: 20, copper: 25, chainmail: 30, iron: 40, diamond: 50, netherite: 60 }[m[1]]
  const piece = { helmet: 2, chestplate: 5, leggings: 4, boots: 1 }[m[2]]
  return tier + piece + ench * 3 + dur + armorContextBonus(item, ctx) // 同档选耐久高/附魔多的, 情境附魔按权重加分
}
function armorPlan (items, equipped = {}, ctx = null) {
  const plan = []
  for (const [kind, dest] of Object.entries(ARMOR_DEST)) {
    const cands = (items || []).filter(i => i && (i.name.endsWith('_' + kind) || (kind === 'chestplate' && i.name === 'elytra')))
      .sort((a, b) => armorScore(b, ctx) - armorScore(a, ctx))
    if (!cands.length) continue
    const cur = equipped[dest]
    if (!cur || armorScore(cands[0], ctx) > armorScore(cur, ctx) + 0.01) plan.push({ item: cands[0], dest, replace: cur ? cur.name : null })
  }
  const shield = (items || []).find(i => i && i.name === 'shield')
  if (shield && (!equipped['off-hand'] || equipped['off-hand'].name !== 'shield')) {
    plan.push({ item: shield, dest: 'off-hand', replace: equipped['off-hand'] ? equipped['off-hand'].name : null })
  }
  return plan
}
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

// 没标记箱子: 打开看, 只拿有用基础物(食物/火把/基础材料/普通工具), 贵重不拿
const VALUABLE_RE = /(diamond|netherite|emerald|enchanted_golden_apple|totem|elytra|beacon|nether_star|dragon|shulker|golden_apple|heart_of_the_sea|conduit|trident|mace|heavy_core)/
const USEFUL_CHEST_RE = /^(cooked_|bread|baked_potato|carrot|apple|torch|coal|charcoal|iron_ingot|raw_iron|cobblestone|oak_log|birch_log|spruce_log|dark_oak_log|stick|wheat|potato|beetroot|sweet_berries|bucket|shield|bow|arrow|stone_pickaxe|stone_axe|stone_sword|iron_pickaxe|iron_axe|iron_sword|white_wool|_wool$|_planks$)/
function chestLootPlan (items = [], opts = {}) {
  const take = [], leave = []
  for (const i of items || []) {
    if (!i || !i.name || !i.count) continue
    if (VALUABLE_RE.test(i.name)) { leave.push({ name: i.name, count: i.count, reason: '贵重物品不拿' }); continue }
    if (opts.othersHome) { leave.push({ name: i.name, count: i.count, reason: '别人家里的不拿只记录' }); continue }
    if (USEFUL_CHEST_RE.test(i.name) || /_wool$|_planks$/.test(i.name)) {
      const cap = /^(cooked_|bread)/.test(i.name) ? 32 : 64
      take.push({ name: i.name, count: Math.min(i.count, cap), type: i.type })
      if (i.count > cap) leave.push({ name: i.name, count: i.count - cap, reason: '拿够用留余量' })
    } else leave.push({ name: i.name, count: i.count, reason: '用不上留着记录' })
  }
  return { take, leave }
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





// 附近矿石优先: 煤铜铁金钻石青金石红石, 工具等级够才挖
const ORE_PRIORITY = ['diamond_ore','deepslate_diamond_ore','iron_ore','deepslate_iron_ore','gold_ore','deepslate_gold_ore','coal_ore','deepslate_coal_ore','copper_ore','deepslate_copper_ore','lapis_ore','deepslate_lapis_ore','redstone_ore','deepslate_redstone_ore']
const ORE_PICK_TIER = { coal:1, copper:2, iron:2, lapis:2, gold:3, diamond:3, redstone:3 }
function orePickable (oreName, pickTier) {
  const base = String(oreName).replace('deepslate_','').replace('_ore','')
  return pickTier >= (ORE_PICK_TIER[base] || 2)
}
// 挖矿方法选择: 按目标层/装备/环境选楼梯/安全垂直/鱼骨/洞穴/条形
function mineMethod (st = {}) {
  const y = st.y == null ? 64 : st.y; const targetY = st.targetY == null ? 16 : st.targetY
  if (st.caveNear && st.hasTorch && st.hp >= 16) return { method: 'cave', reason: '附近有洞穴且带火把血够, 洞穴探索找矿(避岩浆/怪)' }
  if (y > targetY + 4) return { method: 'staircase', reason: `在y=${Math.round(y)}目标层${targetY}, 楼梯式下探(禁垂直下挖, 留回程)` }
  if (st.ore === 'diamond_ore' || targetY <= 16) return { method: 'branch', reason: '已到目标层, 鱼骨矿道找钻石/深层矿, 带火把' }
  if (st.strip) return { method: 'strip', reason: '条形挖矿横向推进找矿脉' }
  return { method: 'branch', reason: '目标层鱼骨矿道' }
}
// 家园意识: 家/营地/基地/农场/刷怪塔周边32格保护区, 不乱挖不破坏家园(修缮自己放错的除外)
const HOME_PROTECTED_CATEGORIES = ['home','survival_base','base','survival','tech_base','redstone','farm','mob_farm','mobfarm']
function protectedSpots (mem = {}) {
  const spots = []
  if (mem.home && mem.home.x != null) spots.push({ name: '家', x: mem.home.x, y: mem.home.y, z: mem.home.z, category: 'home' })
  for (const pl of (mem.places || [])) {
    if (pl && pl.x != null && HOME_PROTECTED_CATEGORIES.includes(pl.category)) spots.push({ name: pl.name || pl.category, x: pl.x, y: pl.y, z: pl.z, category: pl.category })
  }
  return spots
}
function nearHome (mem = {}, p = {}, radius = 32) {
  if (p.x == null) return null
  return protectedSpots(mem).find(s2 => Math.hypot(p.x - s2.x, p.z - s2.z) < radius) || null
}
// 固定矿点: 优先已标记人工矿井, 其次矿洞; 没有就离家>=48格新开人工矿井, 不随便找地方乱挖
function mineSitePlan (mem = {}) {
  const places = (mem.places || []).filter(pl => pl && pl.category === 'mine' && pl.x != null)
  const shaft = places.find(pl => /人工矿井|矿井/.test(pl.name || ''))
  if (shaft) return { action: 'goto_shaft', place: shaft, reason: `去固定人工矿井 ${shaft.x},${shaft.z} 鱼骨挖, 家附近不乱挖` }
  if (places.length) return { action: 'goto_cave', place: places[0], reason: `去标记矿洞 ${places[0].x},${places[0].z} 挖, 家附近不乱挖` }
  return { action: 'establish_shaft', place: null, reason: '还没固定矿点: 离家48格外开人工矿井楼梯下探+鱼骨, 不随便找地方乱挖' }
}
// P0-2 保护区硬规则: 家/标记地点半径12 + 人造方块本身/密集区, 本地代码拦截不靠提示词
const MAN_MADE_BLOCK_RE = /(_planks$|stripped_.*_log$|glass|_door$|_trapdoor$|_bed$|furnace|chest|barrel|_bricks?$|_wool$|lantern|_stairs$|_slab$|_fence|crafting_table|bookshelf|_concrete|_terracotta|anvil|enchanting_table|brewing_stand|beacon|hopper|dispenser|dropper|piston|observer|_carpet$|_sign$|torch$|rail$|farmland|_crop|wheat|carrots|potatoes|beetroots|melon_stem|pumpkin_stem)/
const NATURAL_DIG_RE = /^(dirt|grass_block|coarse_dirt|podzol|mycelium|stone|cobblestone|deepslate|cobbled_deepslate|granite|diorite|andesite|tuff|calcite|gravel|sand|red_sand|sandstone|netherrack|basalt|blackstone|end_stone|clay|mud|snow|snow_block|ice|packed_ice|.*_ore|.*_leaves|vine|moss_block|dripstone_block|pointed_dripstone)$/
function isManMadeBlock (name) { return MAN_MADE_BLOCK_RE.test(String(name || '')) }
function isNaturalDigBlock (name) { return NATURAL_DIG_RE.test(String(name || '')) && !isManMadeBlock(name) }
const PROTECTED_PLACE_CATEGORIES = ['home','survival_base','base','survival','tech_base','redstone','farm','mob_farm','mobfarm','village','marked']
function isProtectedPos (mem = {}, pos2 = {}, opts = {}) {
  if (pos2.x == null) return { protected: false, reason: '' }
  if (opts.blockName && isManMadeBlock(opts.blockName)) return { protected: true, reason: `人造方块 ${opts.blockName} 不挖` }
  if ((opts.manMadeCount || 0) >= 4) return { protected: true, reason: '人造方块密集区(玩家建筑)不挖' }
  const radius = opts.radius || 12
  const spots = []
  if (mem.home && mem.home.x != null) spots.push({ name: '家', x: mem.home.x, z: mem.home.z })
  for (const pl of (mem.places || [])) if (pl && pl.x != null && PROTECTED_PLACE_CATEGORIES.includes(pl.category)) spots.push({ name: pl.name || pl.category, x: pl.x, z: pl.z })
  const hit = spots.find(sp => Math.hypot(pos2.x - sp.x, pos2.z - sp.z) <= radius)
  return hit ? { protected: true, reason: `${hit.name}保护区半径${radius}格内不挖` } : { protected: false, reason: '' }
}
// P0-1 矿井登记与补给门槛(纯逻辑可单测)
function mineSupplyGate (inv = {}, opts = {}) {
  const cooked = cookedFoodCount(inv); const torch = inv.torch || 0
  const freeSlots = opts.freeSlots == null ? 36 : opts.freeSlots
  const pickPct = opts.pickDurabilityPct == null ? 100 : opts.pickDurabilityPct
  const missing = []
  if (cooked < 8) missing.push(`熟食${cooked}/8`)
  if (torch < 16) missing.push(`火把${torch}/16`)
  if (pickPct <= 30) missing.push(`镐耐久${Math.round(pickPct)}%<=30%`)
  if (freeSlots < 8) missing.push(`背包空位${freeSlots}/8`)
  return { ok: !missing.length, cooked, torch, freeSlots, pickDurabilityPct: pickPct, missing,
    reason: missing.length ? `下井补给不够(${missing.join(',')}), 先回家补给再来` : '补给达标下井' }
}
function mineEntrancePlan (mem = {}, cur = {}) {
  if (mem.mine && mem.mine.entrance && mem.mine.entrance.x != null)
    return { action: 'goto_entrance', entrance: mem.mine.entrance, reason: '去固定矿井入口' }
  const shaft = (mem.places || []).find(pl => pl && pl.category === 'mine' && /人工矿井|矿井/.test(pl.name || '') && pl.x != null)
  if (shaft) return { action: 'goto_entrance', entrance: { x: shaft.x, y: shaft.y, z: shaft.z, dimension: shaft.dimension || 'overworld' }, reason: '去已标记人工矿井入口' }
  const home = (mem.home && mem.home.x != null) ? mem.home : (mem.places || []).find(pl => pl && PROTECTED_PLACE_CATEGORIES.includes(pl.category) && pl.x != null)
  if (home) return { action: 'establish', entrance: { x: Math.round(home.x) + 20, y: home.y, z: Math.round(home.z), dimension: 'overworld' },
    reason: '在家20格外(避开家门口16格)新开固定矿井入口, 先聊天告知玩家' }
  return { action: 'establish', entrance: { x: Math.round(cur.x || 0), y: cur.y, z: Math.round(cur.z || 0), dimension: 'overworld' }, reason: '没家标记, 当前位置登记矿井入口并聊天告知' }
}
function ensureMineRegistry (mem, entrance, targetY) {
  if (!mem.mine || !mem.mine.entrance) mem.mine = { entrance, targetY, mainTunnel: { dir: { x: 1, z: 0 }, length: 0 }, branches: [], hazards: [] }
  if (targetY != null) mem.mine.targetY = targetY
  if (!Array.isArray(mem.mine.branches)) mem.mine.branches = []
  if (!mem.mine.mainTunnel) mem.mine.mainTunnel = { dir: { x: 1, z: 0 }, length: 0 }
  return mem.mine
}
function mineFinishReason (st = {}) {
  if (st.valuable) return '贵重矿到手, 优先回家入库'
  if (st.hp != null && st.hp <= 8) return '血低收工回家'
  if (st.freeSlots != null && st.freeSlots < 2) return '背包满收工回家存仓'
  if (st.cooked != null && st.cooked < 2) return '熟食耗尽收工回家补给'
  if (st.torch != null && st.torch < 2) return '火把耗尽收工回家补给'
  if (st.isNight && st.onSurface) return '夜晚临近且在地表, 收工回家'
  return null
}
// 熔炉记忆: 记位置+物品+数量+开始/预计完成时间, 到时回来取, 不守但不忘(每件约10秒)
function furnaceRecord (pos2, item, count, now = Date.now(), placed = false) {
  return { x: Math.round(pos2.x), y: Math.round(pos2.y), z: Math.round(pos2.z), item, count,
    startedAt: now, readyAt: now + count * 10000 + 3000, placed: !!placed }
}
// 取炉距离按价值: 1件只顺路24格内取, 批量才值得跑远; 多台旧炉选最近的, 不被第一台陈年1块肉拖83格(监测教训)
function furnaceMaxDist (count) { return count >= 8 ? 96 : count >= 4 ? 64 : count >= 2 ? 48 : 24 }
function furnaceDue (mem = {}, now = Date.now(), pos = null) {
  const due = (mem.furnaces || []).filter(f => f && f.readyAt != null && now >= f.readyAt && (f.fails || 0) < 3)
  if (!due.length) return null
  if (!pos || pos.x == null) return due[0]
  const ranked = due.map(f => ({ f, dist: Math.hypot(f.x - pos.x, f.z - pos.z) }))
    .filter(x => x.dist <= furnaceMaxDist(x.f.count || 1))
    .sort((a, b) => a.dist - b.dist)
  return ranked.length ? ranked[0].f : null
}
// 燃料按真实燃烧件数算: 煤/木炭8件, 木板/原木1.5件, 木棍0.5件; 按煤算木板会烧一半熄火忘取
function fuelCountFor (fuelName, count) {
  const per = /^(coal|charcoal)$/.test(fuelName) ? 8 : fuelName === 'stick' ? 0.5 : 1.5
  return Math.max(1, Math.ceil(count / per))
}
// hunt长循环中断取炉: 到期且<=96格且血>8就中断当前采食回来取, 不等develop
function furnaceInterruptDecision (mem = {}, now = Date.now(), pos = {}, hp = 20) {
  const rec = furnaceDue(mem, now, pos); if (!rec) return null
  const dist = pos.x == null ? null : Math.hypot(rec.x - pos.x, rec.z - pos.z)
  if (dist != null && dist > furnaceMaxDist(rec.count || 1)) return null
  if (hp <= 8) return null
  return { action: 'collect_furnace', rec, dist, reason: `熔炉${rec.item}x${rec.count}已到时, hunt中断回来取不忘` }
}
// 批量烤肉: 生肉攒够8或烤完能达标或快到时限才开炉, 不打一只烤一只
function cookBatchDecision (st = {}) {
  const raw = st.raw || 0, cooked = st.cooked || 0, target = st.target || 18
  if (!raw) return { cook: false, reason: '无生肉' }
  if (st.force || raw >= 8 || cooked + raw >= target || (st.msLeft != null && st.msLeft < 90000) || st.hungry)
    return { cook: true, reason: `批量烤肉生肉${raw}熟食${cooked}/${target}` }
  return { cook: false, reason: `生肉${raw}<8先继续打猎攒批量, 不打一只烤一只` }
}
// hunt搜索: 候选点绕当前位置生成, 已搜区域(20分钟内)排除, 选离当前位置最近的未搜点,
// 不按固定圈顺序在锚点两侧来回跳(2026-12-17实证: 饥饿5->2走遍搜索圈0猎物饿死被怪打死)
function huntSearchCandidates (center = {}) {
  const out = []
  for (const r of [24, 48, 72, 96]) {
    for (let i = 0; i < 8; i++) {
      const ang = i * Math.PI / 4 + r / 100
      out.push({ x: center.x + Math.cos(ang) * r, z: center.z + Math.sin(ang) * r })
    }
  }
  return out
}
function huntSearchPick (candidates = [], pos = {}, visited = [], now = Date.now()) {
  const fresh = (visited || []).filter(v => v && now - (v.at || 0) < 1200000)
  const open = candidates.filter(c => !fresh.some(v => Math.hypot(c.x - v.x, c.z - v.z) < 24))
  if (!open.length) return null
  return open.sort((a, b) => Math.hypot(a.x - pos.x, a.z - pos.z) - Math.hypot(b.x - pos.x, b.z - pos.z))[0]
}
// 搜索步行分段: 单段最多32格就停下重扫猎物, 不一口气走90格把饥饿耗光还错过途中动物
function huntStepTarget (pos = {}, target = {}, maxStep = 32) {
  const dx = target.x - pos.x; const dz = target.z - pos.z
  const d = Math.hypot(dx, dz)
  if (!d || d <= maxStep) return { x: target.x, z: target.z, dist: d }
  return { x: pos.x + dx / d * maxStep, z: pos.z + dz / d * maxStep, dist: d }
}
// hunt营地拴绳: 离营地>128格只打朝营地方向的猎物, 不连环追动物越跑越远
// (2026-12-17实证: 追牛到离营地203格, 夜里被僵尸打死, 熟食13储备全掉)
function huntPreyAllowed (pos = {}, prey = {}, camp = null, maxDist = 128) {
  if (!camp || camp.x == null) return true
  const d = Math.hypot(pos.x - camp.x, pos.z - camp.z)
  if (d <= maxDist) return true
  return Math.hypot(prey.x - camp.x, prey.z - camp.z) < d
}
function upsertFurnace (mem, rec) {
  if (!Array.isArray(mem.furnaces)) mem.furnaces = []
  mem.furnaces = mem.furnaces.filter(f => !(f.x === rec.x && f.y === rec.y && f.z === rec.z))
  mem.furnaces.push(rec); return mem
}
// 战斗判断: 先数数量种类; 苦力怕不贴身(弓箭/拉开), 多怪撤退, 单怪血够有剑才打
function combatDecision (st = {}) {
  const hs = (st.hostiles || []).filter(h => h && (h.dist == null || h.dist <= 16))
  const kinds = [...new Set(hs.map(h => h.name))]
  const hp = st.hp == null ? 20 : st.hp
  if (!hs.length) return { act: 'none', count: 0, kinds, reason: '附近没怪' }
  const creeper = hs.find(h => h.name === 'creeper')
  if (creeper) return st.hasBow
    ? { act: 'bow', count: hs.length, kinds, reason: `有苦力怕(${hs.length}只怪), 不贴身打, 拉开距离弓箭射` }
    : { act: 'flee', count: hs.length, kinds, reason: `有苦力怕(${hs.length}只怪)没弓, 不贴身打, 拉开引爆距离撤退` }
  if (hs.length >= 2) return { act: 'flee', count: hs.length, kinds, reason: `${hs.length}只怪(${kinds.join('/')})围攻, 撤退不硬打` }
  const only = hs[0]
  if (/skeleton|stray/.test(only.name) && !st.hasShield && hp < 16)
    return { act: 'flee', count: 1, kinds, reason: '单个骷髅没盾血不够, 撤退找掩体' }
  if (hp >= 16 && st.hasSword) return { act: 'fight', count: 1, kinds, reason: `单个${only.name}血${Math.round(hp)}够有剑, 跳劈绕圈打` }
  return { act: 'flee', count: 1, kinds, reason: `单个${only.name}但血${Math.round(hp)}${st.hasSword ? '' : '没剑'}不够, 先撤退回血` }
}

// 受伤记攻击者 source: entityHurt 本身不带攻击者, 靠挥手(entitySwingArm)时机+距离+击退方向+
// 伤害量与手持物是否对得上+环境状态(岩浆/溺水/摔落/饥饿/窒息)打分推断; 证据不够标 unknown 不瞎猜冤枉玩家
function heldKindOf (name) {
  if (!name) return 'hand'
  if (/(_sword|trident|mace)$/.test(name)) return 'weapon'
  if (/(bow|crossbow)$/.test(name)) return 'ranged'
  if (/(_axe|_pickaxe|_shovel|_hoe)$/.test(name)) return 'tool'
  return 'item' // 拿方块/食物拍人伤害=空手
}
function envHitKind (env = {}, damage) {
  if (env.inLava) return { kind: 'lava', score: 62, label: '岩浆' }
  if (env.headSolid) return { kind: 'suffocation', score: 58, label: '窒息' }
  if (env.headInWater && env.oxygen != null && env.oxygen <= 0) return { kind: 'drown', score: 58, label: '溺水' }
  if (env.onGround && env.minVy != null && env.minVy < -0.75) return { kind: 'fall', score: 58, label: '摔落' }
  if (env.onFire) return { kind: 'fire', score: 48, label: '着火' }
  if (env.food != null && env.food <= 0 && (damage == null || damage <= 1)) return { kind: 'starve', score: 52, label: '饥饿' }
  return null
}
function classifyHitSource (input = {}) {
  const now = input.now == null ? Date.now() : input.now
  const damage = input.damage == null ? null : Math.max(0, input.damage)
  const env = envHitKind(input.env || {}, damage)
  const scored = (input.candidates || []).map(c => {
    let score = 0; const why = []
    const ranged = /skeleton|stray|pillager|blaze|ghast|witch/.test(c.name || '') || heldKindOf(c.heldItem) === 'ranged'
    const reach = ranged ? 32 : (c.name === 'creeper' ? 7 : 4.8)
    if (c.dist == null || c.dist > reach) return { c, score: -999, why: ['够不着'] }
    if (c.swingAgeMs != null && c.swingAgeMs <= 700) { score += 50; why.push('刚挥手') }
    else if (c.swingAgeMs != null && c.swingAgeMs <= 1500) { score += 20; why.push('近期挥手') }
    if (c.dist <= 2) score += 25; else if (c.dist <= 3.5) score += 18; else if (c.dist <= 4.8) score += 10
    if (c.knockAlign != null) {
      if (c.knockAlign > 0.5) { score += 20; why.push('击退方向对') }
      else if (c.knockAlign > 0) score += 8
      else if (c.knockAlign < -0.3) { score -= 30; why.push('击退方向反') }
    }
    // 伤害与手持对不上: 空手/拿杂物最多打1-2, 掉4+不可能是他轻拍; 武器打人才掉大血
    if (c.kind === 'player' && damage != null && damage > 2.5 && ['hand', 'item'].includes(heldKindOf(c.heldItem))) { score -= 75; why.push('空手打不出这伤害') }
    return { c, score, why }
  }).filter(s => s.score > -900).sort((a, b) => b.score - a.score)
  const best = scored[0] || null
  const second = scored[1] || null
  const base = { damage, hpBefore: input.hpBefore == null ? null : input.hpBefore,
    hpAfter: input.hpAfter == null ? null : input.hpAfter, at: now }
  // 环境强证据且没人刚挥手打中: 摔落/岩浆/溺水时旁边站着玩家也不能冤枉他
  const freshSwing = best && best.c.swingAgeMs != null && best.c.swingAgeMs <= 700 && best.score >= 65
  if (env && !freshSwing && (!best || env.score >= best.score)) {
    return { ...base, type: 'environment', envKind: env.kind, name: env.label, username: null,
      heldItem: null, heldKind: null, dist: null, confidence: 'high', severity: null,
      reaction: 'avoid_' + env.kind, reason: `环境伤害:${env.label}` }
  }
  if (best && best.score >= 45 && (!second || best.score - second.score >= 15 || best.score >= 75)) {
    const c = best.c
    const heldKind = heldKindOf(c.heldItem)
    let severity = null; let reaction
    if (c.kind === 'player') {
      const key = c.username || c.name
      const recent = (input.recentHits || []).filter(h => h && h.key === key && now - h.at <= 10000)
      const hits = recent.length + 1
      const windowDamage = recent.reduce((s, h) => s + (h.damage || 0), 0) + (damage || 0)
      const heavy = heldKind === 'weapon' || heldKind === 'ranged' ||
        (heldKind === 'tool' && (damage == null || damage >= 3)) ||
        (damage != null && damage >= 4) || hits >= 3 || windowDamage >= 6
      severity = heavy ? 'heavy' : 'light'
      reaction = heavy ? 'retreat_ask' : 'tease_reply'
      return { ...base, type: 'player', name: c.name || 'player', username: key,
        heldItem: c.heldItem || null, heldKind, dist: c.dist, hits, windowDamage,
        confidence: best.score >= 65 ? 'high' : 'medium', severity, reaction,
        reason: `玩家${key}${heldKind === 'hand' || heldKind === 'item' ? '空手' : '拿' + c.heldItem}${heavy ? '重打' : '轻拍'}(${best.why.join('/') || '距离近'})` }
    }
    return { ...base, type: 'mob', name: c.name, username: null, heldItem: c.heldItem || null,
      heldKind, dist: c.dist, confidence: best.score >= 65 ? 'high' : 'medium', severity: null,
      reaction: 'combat_or_flee', reason: `怪${c.name}打的(${best.why.join('/') || '距离近'})` }
  }
  return { ...base, type: 'unknown', name: null, username: null, heldItem: null, heldKind: null,
    dist: best ? best.c.dist : null, confidence: 'low', severity: null, reaction: 'watch',
    reason: best ? `证据不够(最近${best.c.username || best.c.name}${best.c.dist == null ? '' : Math.round(best.c.dist) + '格'}分${best.score}), 不瞎猜` : '附近没够得着的攻击者, 不瞎猜' }
}
function attackerText (a) {
  if (!a) return '无'
  const who = a.type === 'player' ? `玩家${a.username}${a.severity === 'heavy' ? '重打' : '轻拍'}`
    : a.type === 'mob' ? `怪${a.name}` : a.type === 'environment' ? `环境${a.name}` : '不明'
  return `${who}${a.heldItem ? '/' + a.heldItem : a.type === 'player' ? '/空手' : ''} 伤害${a.damage == null ? '?' : Math.round(a.damage * 10) / 10}${a.dist == null ? '' : ' 距' + Math.round(a.dist * 10) / 10 + '格'}`
}
// 死亡复盘: 按死前快照分类死因, 生成具体教训(不是模板句), 重复合并计数
function classifyDeath (snap = {}) {
  // 先看最近攻击者 source(受伤时记的): 分清怪杀/玩家重打/残血被轻拍/环境, 不拿"附近有怪"冒充死因
  const atk = snap.attacker
  const atkAge = snap.attackerAgeMs != null ? snap.attackerAgeMs
    : (atk && atk.at != null && snap.at != null ? snap.at - atk.at : (atk ? 0 : null))
  if (atk && atkAge != null && atkAge <= 8000) {
    if (atk.type === 'player') {
      const light = atk.severity === 'light' || (atk.severity == null && ['hand', 'item'].includes(atk.heldKind || heldKindOf(atk.heldItem)) && (atk.damage == null || atk.damage <= 2))
      // 轻拍致死=当时残血: 不记成怪杀、不对该玩家记仇, 教训是残血先回血
      if (light) return { cause: 'player_tap_lowhp', label: `残血时被玩家${atk.username || ''}轻拍致死`, noGrudge: true }
      return { cause: 'player', label: `被玩家${atk.username || ''}${atk.heldItem ? '拿' + atk.heldItem : ''}打死` }
    }
    if (atk.type === 'mob') return { cause: 'mob', label: '被' + (atk.name || '怪') + '打死' }
    if (atk.type === 'environment') {
      const m = { lava: ['lava', '岩浆'], fall: ['fall', '摔死'], drown: ['drown', '溺水'],
        suffocation: ['suffocation', '窒息'], starve: ['starve', '饿死'], fire: ['fire', '烧死'] }[atk.envKind]
      if (m) return { cause: m[0], label: m[1] }
    }
  }
  if (snap.headSolid) return { cause: 'suffocation', label: '窒息' }
  if (snap.inLava || snap.lavaNear) return { cause: 'lava', label: '岩浆' }
  if (snap.inWater && snap.oxygen != null && snap.oxygen <= 0) return { cause: 'drown', label: '溺水' }
  if ((snap.vy != null && snap.vy < -0.8) || (snap.minVy != null && snap.minVy < -0.75)) return { cause: 'fall', label: '摔死' }
  if ((snap.food != null && snap.food <= 1) || (snap.food != null && snap.food <= 3 && !snap.hasFood)) return { cause: 'starve', label: '饿死' }
  if (snap.hostile) return { cause: 'mob', label: '被' + snap.hostile + '打死' }
  if (snap.inWater) return { cause: 'drown', label: '溺水' }
  return { cause: 'unknown', label: '死因不明' }
}
function deathLesson (snap = {}) {
  const { cause, label, noGrudge } = classifyDeath(snap)
  const where = snap.pos ? `${Math.round(snap.pos.x)},${Math.round(snap.pos.y)},${Math.round(snap.pos.z)}` : '未知位置'
  const ctx = `血${snap.hp == null ? '?' : Math.round(snap.hp)} 饥饿${snap.food == null ? '?' : snap.food} 装备[${snap.gear || '无'}] 食物${snap.cooked || 0}${snap.attacker ? ' 攻击者[' + attackerText(snap.attacker) + ']' : ''} 在${where}${snap.skill ? ' 当时技能' + snap.skill : ''}`
  const avoid = {
    suffocation: '下次挖方块/垫柱前先看头顶, 头顶有实心方块立刻挖开或侧移, 不把自己埋住',
    lava: '下次见岩浆绕开8格, 挖矿先听岩浆声探路, 带水桶, 不在岩浆边打架赶路',
    starve: '下次饥饿<=12没食物立刻采食打猎中断一切, 身上熟食常备16, 不等饿到走不动',
    fall: '下次跳前先判定落点高度和摔伤, 预计摔伤>=血量-2不跳绕路, 高处潜行, 带水落地',
    mob: `下次见${(snap.attacker && snap.attacker.name) || snap.hostile || '怪'}先判定装备血量: 没石剑或血<16或多怪立刻逃到安全距离吃东西回血, 不硬打`,
    player: '下次玩家拿武器/连续重打立刻撤退拉开距离并聊天问原因, 不主动攻击玩家, 血低先吃东西回血',
    player_tap_lowhp: '下次残血先回血: 血<=6立刻吃熟食顶到18+再干活, 残血时离玩家远一点, 不记仇轻拍的玩家',
    fire: '下次着火立刻找水/原地等火灭先回血, 不带火赶路打架',
    drown: '下次下水先看氧气和上岸点, 血低不下水, 游泳靠岸边',
    unknown: '下次血低先撤安全处吃东西回血, 夜里回营地, 不明危险不硬冲'
  }[cause]
  return { cause, label, noGrudge: !!noGrudge, key: cause === 'player_tap_lowhp' ? cause : cause + ':' + ((snap.attacker && (snap.attacker.username || snap.attacker.name)) || snap.hostile || ''), text: `${label}(${ctx})。${avoid}。`, count: 1, at: new Date().toISOString(), snap }
}
function mergeLesson (lessons, entry) {
  const list = Array.isArray(lessons) ? lessons : []
  const old = list.find(e => e && e.key === entry.key)
  if (old) { old.count = (old.count || 1) + 1; old.at = entry.at; old.text = entry.text; old.snap = entry.snap; return list }
  list.push(entry)
  return list.slice(-30)
}
// 挖掘目标门禁: 必须有明确目标(挖石/挖矿/砍树/脱困/修缮/农场/收集), 无目标禁止乱挖
const DIG_PURPOSES = new Set(['collect_stone','mine','collect_log','collect','escape','repair','farm'])
function digGate (purpose) {
  return DIG_PURPOSES.has(purpose)
    ? { ok: true, purpose }
    : { ok: false, purpose: purpose || '', reason: '无明确挖掘目标禁止挖方块(须挖石/挖矿/砍树/脱困/修缮)' }
}
// 挖掘视线检查: 眼睛到目标任一面中心射线采样, 中间有实心方块=隔墙不挖先绕过去
function digLineClear (eye, target, isSolidAt) {
  const faces = [[0.5,0.5,0],[0.5,0.5,1],[0,0.5,0.5],[1,0.5,0.5],[0.5,0,0.5],[0.5,1,0.5]]
  const eyeVoxel = [Math.floor(eye.x), Math.floor(eye.y), Math.floor(eye.z)].join(',')
  const targetVoxel = [Math.floor(target.x), Math.floor(target.y), Math.floor(target.z)].join(',')
  for (const [fx, fy, fz] of faces) {
    const end = { x: Math.floor(target.x) + fx, y: Math.floor(target.y) + fy, z: Math.floor(target.z) + fz }
    const dist = Math.hypot(end.x-eye.x, end.y-eye.y, end.z-eye.z)
    const steps = Math.max(2, Math.ceil(dist / 0.2))
    let blocked = false
    for (let i = 1; i < steps; i++) {
      const t = i / steps
      const x = eye.x + (end.x-eye.x)*t, y = eye.y + (end.y-eye.y)*t, z = eye.z + (end.z-eye.z)*t
      const voxel = [Math.floor(x), Math.floor(y), Math.floor(z)].join(',')
      if (voxel === eyeVoxel || voxel === targetVoxel) continue
      if (isSolidAt(Math.floor(x), Math.floor(y), Math.floor(z))) { blocked = true; break }
    }
    if (!blocked) return true
  }
  return false
}
// 石套门槛: 先凑够缺件+熔炉就立刻合成, 16圆石储备等石套齐了再补(有26还卡33水边找石教训); 木棍按缺件精确算(镐2斧2剑1锹2)
function stoneKitPlan (inv = {}) {
  const has = n => (inv[n] || 0) > 0
  const tier = n => has('diamond_' + n) ? 4 : has('iron_' + n) ? 3 : has('stone_' + n) ? 2 : has('wooden_' + n) ? 1 : 0
  const pieces = [
    { item: 'stone_pickaxe', kind: 'pickaxe', cobble: 3, sticks: 2 },
    { item: 'stone_axe', kind: 'axe', cobble: 3, sticks: 2 },
    { item: 'stone_sword', kind: 'sword', cobble: 2, sticks: 1 },
    { item: 'stone_shovel', kind: 'shovel', cobble: 1, sticks: 2 }
  ]
  const missing = pieces.filter(p => tier(p.kind) < 2)
  const furnaceMissing = !has('furnace')
  const cobbleNeed = missing.reduce((s, p) => s + p.cobble, 0) + (furnaceMissing ? 8 : 0)
  const stickNeed = missing.reduce((s, p) => s + p.sticks, 0)
  const cobble = inv.cobblestone || 0
  const reserveTarget = 16
  return { missing: missing.map(p => p.item), furnaceMissing, cobbleNeed, stickNeed,
    cobble, reserveTarget, cobbleTarget: cobbleNeed,
    collectCount: Math.max(0, cobbleNeed - cobble),
    reserveCollectCount: Math.max(0, reserveTarget - Math.max(0, cobble - cobbleNeed)),
    kitReady: missing.length === 0, ready: missing.length === 0 && !furnaceMissing }
}
function dryExposedTarget (neighborNames = []) {
  // 水下/贴水石头不挖: 邻格有水=水下或水边隔水, 露头面必须是空气(水也算非方块曾误判露头, 卡水里72秒教训)
  const names = neighborNames.filter(Boolean)
  if (names.some(n => /^(water|flowing_water|lava|flowing_lava)$/.test(n))) return false
  return names.some(n => /^(air|cave_air|void_air)$/.test(n))
}
function craftTablePlan (inv = {}, item = '') {
  // 合成需工作台但附近/背包都没有时: 木板>=4直接做台, 只有原木先合木板, 不报材料不够空转(熔炉教训)
  if (item === 'crafting_table') return { action: 'none' }
  const planks = Object.entries(inv).filter(([n]) => /_planks$/.test(n)).reduce((x, [, c]) => x + c, 0)
  if ((inv.crafting_table || 0) > 0) return { action: 'place_table' }
  if (planks >= 4) return { action: 'craft_table', planks }
  const log = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n) && inv[n] > 0)
  if (log) return { action: 'craft_planks', log, planks }
  return { action: 'collect_log', planks }
}
function woolForBed (inv) {
  // 同色羊毛>=3才做床: 灰2+白1凑不齐, 返回多数色和还差几个, 营地凑床按这个打羊
  const wools = Object.entries(inv || {}).filter(([n, c]) => /_wool$/.test(n) && c > 0)
    .sort((a, b) => b[1] - a[1])
  if (!wools.length) return { name: null, count: 0, need: 3, ok: false }
  const [name, count] = wools[0]
  return { name, count, need: Math.max(0, 3 - count), ok: count >= 3 }
}
function cleanChatText (text) {
  // 聊天绝不漏 json/代码: 模型输出 {"say":"...","skill":...} 只取 say 人话, 截断处带出的 ", "skill 一并砍掉
  let s = String(text || '').replace(/```(?:json)?/gi, '').trim()
  const m = s.match(/"say"\s*:\s*"((?:[^"\\]|\\.)*)"/)
  if (m) { try { s = JSON.parse('"' + m[1] + '"') } catch { s = m[1] } }
  s = s.split(/"\s*,\s*"(?:skill|args|action)"?/)[0]
    .replace(/[{}\[\]`]/g, '').replace(/"?(?:skill|args)"?\s*:.*$/i, '')
    .replace(/^"+|"+$/g, '').replace(/\s+/g, ' ').trim()
  return s.slice(0, 180)
}
// 说话触发源治理: 同类需求10分钟只说一次, 没人时的尝试也记冷却且静默(不刷日志)。
// 玩家提问的回复不走这里, 不会被改哑。
function chatCategory (text) {
  const t = String(text || '')
  if (/被挡住|不能挖|帮我开一下/.test(t)) return 'blocked'
  if (/羊毛/.test(t)) return 'wool'
  if (/饿|找吃|食物|吃的/.test(t)) return 'food'
  if (/天黑|睡觉|睡一觉|跳夜|放床/.test(t)) return 'sleep'
  if (/生存学习|保命第一|自己生存|先发育/.test(t)) return 'survival'
  return 'exact:' + t.replace(/[\s，。！？!?、,.…~～]/g, '')
}
function chatGate (sentAt, text, opts = {}) {
  const now = opts.now != null ? opts.now : Date.now()
  const cooldownMs = opts.cooldownMs != null ? opts.cooldownMs : 600000
  const keys = ['cat:' + chatCategory(text)]
  if (opts.key) keys.push('key:' + opts.key)
  if (keys.some(k => now - (sentAt.get(k) || 0) < cooldownMs)) return false
  keys.forEach(k => sentAt.set(k, now)) // 先记账: 没人/被拦的尝试同样进冷却, 不反复生成
  return !!opts.hasPlayers
}
// 营地闭环: 已有营地不是摆设, 黄昏/夜里在可达范围先回营地存箱睡觉, 不在野外打猎漂移/野床覆盖重生点
function campClosureDecision (st = {}) {
  if (!st.hasCamp || (st.packedForTravel && (st.cooked == null || st.cooked >= 16))) return null // 死亡掉光后packed残留不拦回营地
  const dist = st.campDist == null ? 999 : st.campDist
  if (dist <= 24 || dist > 192) return null
  if (st.y != null && st.y < 55) return null
  if ((st.hp == null ? 20 : st.hp) <= 12 || (st.food == null ? 20 : st.food) <= 10) return null
  const dusk = st.isNight || (st.timeOfDay != null && st.timeOfDay >= 10000 && st.timeOfDay < 23500)
  if (!dusk) return null
  return { action: 'camp', reason: `黄昏/夜里距营地${Math.round(dist)}格, 先回营地存箱睡觉闭环, 不野外打猎漂移送死(监测教训)` }
}
// 死亡回收验到达: goto被反射打断/没走到不许清记录假报已到, 保留到超时并冷却重试
function deathDropClearDecision (st = {}) {
  if (st.dist != null && st.dist <= 4) return { clear: true, reason: '已到死亡点' }
  if (st.gotoOk && st.dist != null && st.dist <= 6) return { clear: true, reason: '寻路到达死亡点附近' }
  return { clear: false, reason: `没到死亡点(距${st.dist == null ? '?' : Math.round(st.dist)}格 goto=${!!st.gotoOk}), 保留记录冷却重试不假报` }
}
// 地下逃生不被反射打断: flee在洞里寻路穿墙必失败, 还重置escape; 血>8让escape继续上挖就是保命
function reflexInterruptDecision (st = {}) {
  if (st.inLava) return { interrupt: true, reason: '岩浆必须反射' }
  if (st.currentName === 'develop' && st.currentPlanAction === 'escape_up' && st.y != null && st.y < 55 && (st.hp == null ? 20 : st.hp) > 8) {
    return { interrupt: false, reason: '地下escape_up进行中, flee穿墙失败只会重置逃生, 继续上挖保命' }
  }
  return { interrupt: true, reason: '正常保命反射' }
}
function developPlan (st = {}) {
  const inv = st.inventory || {}
  const hp = st.hp == null ? 20 : st.hp
  const food = st.food == null ? 20 : st.food
  const target = st.target || 'diamond'
  const foodItems = countOf(inv, /^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|cookie|pumpkin_pie)/)
  // 现在真能吃的: 非生肉食物, 或熟食超出储备16, 或紧急(饥饿<=6/血<=8)可动储备吃生肉
  // 只有1块生牛肉时计划eat会反复失败空转(单人训练实测), 这种情况应打猎/烤肉不是eat
  const edibleNow = countOf(inv, /^(bread|baked_potato|carrot|apple|melon_slice|sweet_berries|potato|cookie|pumpkin_pie)/) +
    (cookedFoodCount(inv) > 16 || food <= 6 || hp <= 8 ? cookedFoodCount(inv) : 0) +
    (food <= 6 ? countOf(inv, /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/) : 0)
  const has = n => (inv[n] || 0) > 0
  const tier = n => has('diamond_' + n) ? 4 : has('iron_' + n) ? 3 : has('stone_' + n) ? 2 : has('wooden_' + n) ? 1 : 0
  const logs = countOf(inv, /(_log|_wood|_stem|_hyphae)$/)
  const planks = countOf(inv, /_planks$/)
  const cobble = inv.cobblestone || 0
  const stage = tier('pickaxe') >= 3 ? 'iron' : tier('pickaxe') >= 2 ? 'stone' : 'wood'
  const stoneKitReady = tier('pickaxe') >= 2 && tier('axe') >= 2 && tier('sword') >= 2 && tier('shovel') >= 2
  const coreKitReady = tier('pickaxe') >= 2 && tier('sword') >= 2 // 石镐+石剑就能安全打猎, 石斧石锹熔炉缺件不挡食物(08:45饥饿11->9卡collect_stone教训)
  // 0 紧急食物最高优先: 饥饿<=6立刻吃任何食物(含生肉应急), 没食物立刻打猎采食, 中断一切其他事
  if (food <= 6 && foodItems) return { action: 'eat', stage, reason: `饥饿${food}紧急, 立刻吃任何食物(含生肉应急)保命` }
  if (food <= 6 && !foodItems) return { action: 'hunt', stage, reason: `饥饿${food}紧急没食物, 立刻打猎采食(附近有羊先打羊), 中断一切` }
  // 熔炉到时回来取: 不守但不忘, 烧好优先取(紧急食物之后)
  if (st.furnaceDue && !st.packedForTravel && (st.furnaceDist == null || st.furnaceDist <= furnaceMaxDist(st.furnaceDue.count || 1)) && hp > 8) return { action: 'collect_furnace', stage, reason: `熔炉在${st.furnaceDue.x},${st.furnaceDue.y},${st.furnaceDue.z}烧${st.furnaceDue.item}x${st.furnaceDue.count}已到时, 回去取不忘(1件只顺路取, 批量才跑远, 溺水教训)` }
  // P1-1 回家闭环触发(紧急食物/熔炉之后): 夜临近/背包满/贵重/补给低回家, 不野外散落箱子床
  const homeLoop = homeLoopDecision({ hasHome: st.hasHome, homeDist: st.homeDist, packedForTravel: st.packedForTravel,
    timeOfDay: st.timeOfDay, isNight: st.isNight, emptySlots: st.emptySlots, valuable: st.valuable,
    cooked: cookedFoodCount(inv), chestFood: st.chestFood, taskDone: st.taskDone,
    goHomeFail: st.goHomeFail, now: st.now })
  if (homeLoop && hp > 8 && food > 6) return { action: 'go_home', stage, reason: homeLoop.reason }
  // 地下储备不够: 回地面优先于残血打猎/hide(洞里没动物, hunt 只会饿死)
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16 && food > 6) {
    return { action: 'escape_up', stage, reason: `地下 y=${Math.round(st.y)} 储备不够, 先回地面再采食回血` }
  }
  // 1 保命回血: 残血先吃熟食把饥饿顶到18+自动回血, 撤安全处等血回16+, 没食物优先采食不打架
  if (hp <= 8 && st.hostileNear) return { action: 'flee', stage, reason: `血量${Math.round(hp)}残血怪在附近, 先撤退到安全距离再吃东西回血, 不站着挨打吃` }
  if (hp < 16 && food < 18 && edibleNow) return { action: 'eat', stage, reason: `血量${Math.round(hp)}残血, 吃熟食把饥饿顶到18+回血(现饥饿${food}), 不打架` }
  if (hp <= 8 && edibleNow && !st.hostileNear) return { action: 'eat', stage, reason: `血量${Math.round(hp)}残血, 安全时抓紧吃东西回血(饱和度顶满), 不干等` }
  if (hp <= 12 && food >= 18 && !st.hostileNear) return { action: 'hide', stage, reason: `血量${Math.round(hp)}残血饥饿${food}能回血, 边干活边回血到16+, 饥饿满不吃不傻站` }
  if (hp <= 8 && !foodItems && (st.isNight || st.hostileNear)) return { action: 'hide', stage, reason: `血量${Math.round(hp)}残血没食物且夜里/怪近, 先躲安全处等天亮/怪散再采食, 不残血打猎送死(监测教训)` }
  if (hp <= 12 && !edibleNow && !st.hostileNear && (coreKitReady || food <= 9)) return { action: 'hunt', stage, reason: `血量${Math.round(hp)}残血没食物, 优先采食打猎补食物回血, 不打怪` } // 没核心件且饥饿>8先做工具, 空手远猎只耗血耗饥饿
  if (hp <= 8 && edibleNow) return { action: 'eat', stage, reason: `血量${Math.round(hp)}低, 先吃东西回血, 不打怪不下探` }
  // 地下低血夜里也不 hide 原地等怪: 先 escape_up 往地面逃, 边挖边拉开距离
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16) {
    return { action: 'escape_up', stage, reason: `血低且在地下 y=${Math.round(st.y)}, 先合成木镐/垫柱回地面, 不在洞里打猎/hide空转` }
  }
  if (hp <= 8 && (st.hostileNear || st.isNight)) return { action: 'hide', stage, reason: `血量${Math.round(hp)}低且附近危险, 先躲起来, 不打怪不下探` }
  if (hp <= 8 && food >= 18) return { action: 'hide', stage, reason: `血量${Math.round(hp)}低但饥饿${food}能自然回血, 边干活边回血不打猎送死, 饥饿满不吃` }
  if (hp <= 8) return { action: 'hunt', stage, reason: `血量${Math.round(hp)}低且饥饿${food}不能回血, 白天安全采摘/打猎补食物, 不原地躲到饿死` }
  if (food <= 10 && edibleNow) return { action: 'eat', stage, reason: `饥饿${food}, 先吃东西` }
  if (food <= 12 && !foodItems && (coreKitReady || food <= 9)) return { action: 'hunt', stage, reason: `饥饿${food}没食物, 核心件齐先采食打猎防饿死(石斧石锹熔炉后补, 饿死教训)` } // 饥饿9-12没核心件先砍树挖石做工具再猎, 不空手跑72格搜索圈
  // 地下储备不够先回地面, 优先级高于打猎/睡觉(洞里打猎只会饿死)
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16) {
    return { action: 'escape_up', stage, reason: `在地下 y=${Math.round(st.y)} 且装备/储备不够, 先楼梯挖回地面找吃的和羊毛, 不在洞里乱挖` }
  }
  if (food <= 6 && !foodItems) return { action: 'hunt', stage, reason: `饥饿${food}<=6紧急, 立刻找吃的(浆果/作物/打猎/钓鱼)` } // 7-12先补石套再打猎, 防 hunt<->develop 死循环空转
  const campClosure = campClosureDecision({ hasCamp: st.hasCamp, campDist: st.campDist, packedForTravel: st.packedForTravel,
    y: st.y, hp, food, isNight: st.isNight, timeOfDay: st.timeOfDay, cooked: cookedFoodCount(inv) })
  if (campClosure) return { action: 'camp', stage, reason: campClosure.reason }
  // 床优先: 夜里有床就睡觉跳夜+设重生点; 没床才躲夜。白天优先集羊毛做床
  const woolName = Object.keys(inv).find(n => /_wool$/.test(n) && inv[n] >= 3)
  if (woolName && planks < 3 && logs > 0 && (st.y == null || st.y >= 55)) {
    const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n))
    if (logName) return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 4, stage, reason: '羊毛够但木板不够做床, 先合木板不空转合成床失败' }
  }
  const bedItem = Object.keys(inv).find(n => /_bed$/.test(n) && inv[n] > 0)
  // 地下先回地面, 不在洞里反复放床睡觉失败空转
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16) {
    return { action: 'escape_up', stage, reason: `在地下 y=${Math.round(st.y)} 且装备/储备不够, 先楼梯挖回地面找吃的和羊毛, 不在洞里乱挖` }
  }
  if (st.isNight && (st.y == null || st.y >= 55) && (bedItem || st.bedNear)) return { action: 'sleep', stage, reason: '夜里有床, 放床睡觉跳夜并设重生点(有玩家先聊天确认)' }
  if (st.isNight && (st.y == null || st.y >= 55) && woolName && planks >= 3 && !st.hostileNear) {
    return { action: 'craft', item: woolName.replace(/_wool$/, '_bed'), stage, reason: '羊毛木板够, 先做床睡觉跳夜' }
  }
  // 夜里没床也干活不怂: 继续发育/砍树/挖矿/采食, 带火把照明; 怪靠近战斗或撤退, 血低才躲
  if (st.isNight && st.hostileNear) {
    const many = (st.hostileCount || 1) >= 2
    return tier('sword') >= 2 && hp >= 16 && !many
      ? { action: 'fight', stage, reason: '夜里单个怪靠近, 有石剑血够就战斗自保' }
      : { action: 'flee', stage, reason: `夜里${many ? '多个' : ''}怪靠近且装备/血量不够硬打, 先逃到安全距离再干活` }
  }
  if (st.isNight && !(inv.torch > 0) && ((inv.coal || 0) + (inv.charcoal || 0)) > 0 && (inv.stick || 0) > 0) {
    return { action: 'craft', item: 'torch', count: 8, stage, reason: '夜里干活先做火把照明防刷怪' }
  }
  if ((st.y == null || st.y >= 55) && !bedItem && !st.bedNear && woolName && planks >= 3) {
    return { action: 'craft', item: woolName.replace(/_wool$/, '_bed'), stage, reason: '羊毛够了优先做床, 夜里睡觉跳夜设重生点' }
  }
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16) {
    return { action: 'escape_up', stage, reason: `在地下 y=${Math.round(st.y)} 且装备/储备不够, 先楼梯挖回地面找吃的和羊毛, 不在洞里乱挖` }
  }
  if (!bedItem && !st.bedNear && !woolName && st.sheepNear && stoneKitReady) { // 完整石套后再批量打猎/集羊毛, 缺件先补石套防 hunt 瞬失败空转
    return { action: 'hunt', needWool: true, stage, reason: '附近有羊, 优先收集同色羊毛凑3做床(灰2白1凑不齐就继续打羊)' }
  }
  if (st.hostileNear && hp < 14) return { action: 'flee', stage, reason: '附近有怪且血不满, 先避开' }
  // 2 食物储备规则: 身上常备>=16熟食/面包, 箱子储备>=32, 低于就补; 多余生肉烤熟存食物箱
  const cooked = cookedFoodCount(inv)
  const rawMeat = countOf(inv, /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/)
  const chestFood = st.chestFood || 0
  if (rawMeat > 0 && (cooked < 16 || chestFood < 32) && (has('furnace') || st.furnaceNear || cobble >= 8)) {
    const rawName = Object.keys(inv).find(n => /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/.test(n))
    return { action: 'smelt', item: rawName, stage, reason: `生肉${rawName}烤熟补储备(身上熟食${cooked}/16 箱子${chestFood}/32)` }
  }
  // 没熔炉没圆石时不死磕烤肉: 先走木镐->挖石->熔炉, 再回来烤(防 smelt 空转死循环)
  if (!st.packedForTravel && cooked > 16 && chestFood < 32) return { action: 'store_food', stage, reason: `身上熟食${cooked}多余, 存食物箱补储备(${chestFood}/32)` }
  if (cooked < 16 && chestFood >= 32 && stoneKitReady) return { action: 'retrieve_food', stage, reason: `身上熟食${cooked}/16, 食物箱有${chestFood}先取回来补满再营地/发育, 不远行打猎` }
  if (!st.packedForTravel && stoneKitReady && !st.hasCamp && (st.y == null || st.y >= 55)) {
    return { action: 'camp', stage, reason: '破死亡循环: 石套后先建安全营地(床重生点+分类箱+火把+围墙), 装备食物存箱死亡不全丢, 再打猎储备' }
  }
  if (cooked < 16 && stoneKitReady) {
    return { action: 'hunt', stage, reason: `石套+营地完成, 批量采食补储备(身上熟食${cooked}/16, 箱子${chestFood}/32), 不远行` }
  }
  // 食物箱<32但身上正好16时不死磕hunt(会立刻达标空转): 先发育, 有多余熟食再存箱补32
  if (!st.packedForTravel && cooked >= 32 && chestFood < 32) return { action: 'store_food', stage, reason: `熟食充足, 存食物箱补储备(${chestFood}/32)` }
  if (!foodItems && food <= 10 && stoneKitReady) return { action: 'hunt', stage, reason: '饥饿且石套完成, 采食补储备' } // 没石套先做石套, 紧急饥饿<=6上面已处理
  // 3 快速发育木阶段: 默认只做木镐直奔石套件; 木剑/木斧非必要不做, 有必要(防身/砍树效率)可以做
  if (tier('pickaxe') < 1) {
    const plankNeed = (has('crafting_table') || st.tableNear ? 0 : 4) + ((inv.stick || 0) >= 2 ? 0 : 2) + 3
    if (planks + logs * 4 < plankNeed) return { action: 'collect_log', count: Math.max(1, Math.ceil((plankNeed - planks) / 4)), stage, reason: '砍原木够工作台+木棍+木镐就停, 不多砍夜里耗着掉血' }
    if (planks < plankNeed && logs > 0) {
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
  // 3.5 铁锭捷径: 玩家给/箱里有足够铁锭时直接做铁工具, 不傻挖33圆石做石套(正式服64铁锭还卡collect_stone教训)
  const ironTools = [['pickaxe', 3], ['sword', 2], ['axe', 3], ['shovel', 1]]
  const ironMissing = ironTools.filter(([k]) => tier(k) < 2)
  const ironToolCost = ironMissing.reduce((s, [, c]) => s + c, 0)
  if (ironMissing.length && (inv.iron_ingot || 0) >= ironToolCost) {
    const stickNeedIron = ironMissing.reduce((s, [k]) => s + (k === 'sword' ? 1 : 2), 0)
    if ((inv.stick || 0) < stickNeedIron) {
      if (planks < 2 && logs > 0) {
        const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n)) || 'oak_log'
        return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 16, stage, reason: '铁锭够做铁工具, 先合木板补木棍' }
      }
      if (planks < 2) return { action: 'collect_log', stage, reason: '铁锭够做铁工具, 砍原木补木棍' }
      return { action: 'craft', item: 'stick', count: stickNeedIron - (inv.stick || 0), stage, reason: '补木棍做铁工具' }
    }
    const [kind] = ironMissing[0]
    return { action: 'craft', item: 'iron_' + kind, stage, reason: `铁锭${inv.iron_ingot}够, 直接做铁${kind}跳过石套收集` }
  }
  // 4 石阶段完整套件+储备: 一次挖够缺件+熔炉+16圆石储备, 不挖几块就回工作台来回跑
  const sk = stoneKitPlan(inv)
  if (!sk.ready) {
    // 核心件优先做出来用, 不等全套凑齐: 石镐>石剑>熔炉>石斧>石锹, 圆石够哪件先做哪件
    // 监测教训: 13圆石够石镐+石剑+熔炉, 却因差4个凑全套在没露头石处死循环, 储备一直0
    const coreOrder = [['pickaxe', 'stone_pickaxe', 3, 2], ['sword', 'stone_sword', 2, 1]]
    for (const [kind, item, cost, sticks] of coreOrder) {
      if (tier(kind) < 2 && cobble >= cost && (inv.stick || 0) >= sticks) {
        return { action: 'craft', item, stage, reason: `圆石${cobble}先做${item}核心件用起来, 不等全套凑齐` }
      }
    }
    if (sk.furnaceMissing && tier('pickaxe') >= 2 && tier('sword') >= 2 && cobble >= 8) {
      return { action: 'craft', item: 'furnace', stage, reason: `圆石${cobble}先做熔炉烤肉补储备, 石斧石锹后补` }
    }
    // 核心三件齐(石镐石剑熔炉)先打猎补储备, 石斧石锹不挡食物储备
    if (tier('pickaxe') >= 2 && tier('sword') >= 2 && !sk.furnaceMissing && cooked < 16) {
      return { action: 'hunt', stage, reason: `核心件齐, 先采食补储备(身上熟食${cooked}/16), 石斧石锹后补` }
    }
    if (sk.collectCount > 0) {
      return { action: 'collect_stone', count: sk.collectCount, stage,
        reason: `挖圆石${sk.collectCount}个凑缺件: 缺件[${sk.missing.join(',') || '无'}]${sk.furnaceMissing ? '+熔炉' : ''}需${sk.cobbleNeed}(现有${cobble}/${sk.cobbleTarget}), 够了立刻合成, ${sk.reserveTarget}储备石套齐后再补` }
    }
    const stickShort = sk.stickNeed - (inv.stick || 0)
    if (stickShort > 0) {
      const planksNeed = Math.ceil(stickShort / 4) * 2
      if (planks < planksNeed && logs > 0) {
        const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n)) || 'oak_log'
        return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 16, stage, reason: '先合木板补木棍做石套件' }
      }
      if (planks < planksNeed) return { action: 'collect_log', stage, reason: `砍原木补木棍做石套件(还差${stickShort}根)` }
      return { action: 'craft', item: 'stick', count: stickShort, stage, reason: `补${stickShort}根木棍做完整石套件` }
    }
    if (tier('pickaxe') < 2) return { action: 'craft', item: 'stone_pickaxe', stage, reason: '做石镐挖铁' }
    if (tier('axe') < 2) return { action: 'craft', item: 'stone_axe', stage, reason: '做石斧砍树打猎' }
    if (tier('sword') < 2) return { action: 'craft', item: 'stone_sword', stage, reason: '做石剑自保打猎' }
    if (tier('shovel') < 2) return { action: 'craft', item: 'stone_shovel', stage, reason: '做石锹挖土沙砾' }
    return { action: 'craft', item: 'furnace', stage, reason: '做熔炉冶炼烤肉' }
  }
  if (cooked < 16) return { action: 'hunt', stage, reason: `石套件完成, 采食补储备(身上熟食${cooked}/16)` }
  if (cobble < sk.reserveTarget) {
    return { action: 'collect_stone', count: sk.reserveTarget - cobble, stage,
      reason: `石套完成但圆石储备${cobble}/${sk.reserveTarget}, 补储备再出发` }
  }
  if (target === 'stone') return { action: 'collect_log', stage, reason: '石套+圆石储备完成, 继续收集原木材料' }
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

// P1-3 home结构化: {x,y,z,dimension,door,bed,confirmed}; 旧places/note兼容迁移, 判断用字段不用名字
function migrateHome (mem = {}) {
  const places = Array.isArray(mem.places) ? mem.places : []
  const place = places.find(x => x && (x.category === 'home' || /^(家|固定家|home)$/i.test(String(x.name || ''))))
  const raw = mem.home && typeof mem.home === 'object' ? mem.home : null
  const x = raw && raw.x != null ? raw.x : place ? place.x : mem.homeX
  const z = raw && raw.z != null ? raw.z : place ? place.z : mem.homeZ
  if (x == null || z == null) return null
  let y = raw && raw.y != null ? raw.y : place ? place.y : mem.homeY
  if (y == null && place && place.note) { const m = String(place.note).match(/y\s*=\s*(-?\d+)/); if (m) y = +m[1] }
  const pt = v => v && v.x != null && v.z != null ? { x: Math.round(v.x), y: v.y == null ? (y == null ? null : Math.round(y)) : Math.round(v.y), z: Math.round(v.z) } : null
  return { x: Math.round(x), y: y == null ? null : Math.round(y), z: Math.round(z),
    dimension: (raw && raw.dimension) || (place && place.dimension) || 'overworld',
    door: pt(raw && raw.door), bed: pt(raw && raw.bed),
    confirmed: !!(mem.homeConfirmed || (raw && raw.confirmed) || raw || place) }
}
function homeStatus (mem = {}) {
  const home = migrateHome(mem)
  if (!home) return { hasHome: false, confirmed: false, x: undefined, y: undefined, z: undefined, dimension: null, door: null, bed: null, home: null }
  return { hasHome: home.confirmed, confirmed: home.confirmed, x: home.x, y: home.y, z: home.z,
    dimension: home.dimension, door: home.door, bed: home.bed, home }
}
// go_home失败冷却: 同原因5分钟不重试(防develop/打断收尾反复派回家空转), 失败计数记记忆(mem.goHomeFail), 成功清零
const GO_HOME_COOLDOWN_MS = 300000
const VALUABLE_HOME_MIN = 4 // 贵重>=4件才专程回家; 1~3件只在背包/补给吃紧时顺路入库, 不为1颗钻石来回跑
function goHomeReasonKey (reason) {
  const s = String(reason || '回家')
  if (/贵重/.test(s)) return 'valuable'
  if (/背包/.test(s)) return 'backpack_full'
  if (/补给|食物箱/.test(s)) return 'supply_low'
  if (/夜|睡/.test(s)) return 'night'
  if (/任务完成/.test(s)) return 'task_done'
  if (/存仓/.test(s)) return 'store'
  return s.replace(/\d+/g, '#').trim() || '回家' // 其它原因去数字归一: 空位1/空位2算同原因
}
function goHomeCooldown (state, reason, now = Date.now()) {
  if (!state || state.key !== goHomeReasonKey(reason)) return null
  const remainMs = (state.cooldownUntil || 0) - now
  return remainMs > 0 ? { key: state.key, count: state.count || 1, remainMs, detail: state.detail || '' } : null
}
function recordGoHomeFailure (mem, reason, detail, now = Date.now()) {
  const key = goHomeReasonKey(reason)
  const prev = mem.goHomeFail
  const count = prev && prev.key === key ? (prev.count || 0) + 1 : 1 // 同原因连败累加, 换原因重新计数
  mem.goHomeFail = { key, reason: String(reason || '回家'), count, lastAt: now,
    cooldownUntil: now + GO_HOME_COOLDOWN_MS, detail: String(detail || '') }
  return mem.goHomeFail
}
function clearGoHomeFailure (mem) { if (mem) mem.goHomeFail = null }
// 贵重回家理由: >=4件专程回; 1~3件须背包快满(空位<=2)或补给吃紧(熟食<4)才回, 与homeLoop既有阈值一致
function valuableHomeReason (st = {}) {
  const v = st.valuable || 0
  if (v >= VALUABLE_HOME_MIN) return `携带贵重物品${v}件(>=${VALUABLE_HOME_MIN}), 回家入库防死亡掉落`
  const tight = (st.emptySlots != null && st.emptySlots <= 2) || (st.cooked != null && st.cooked < 4)
  if (v > 0 && tight) return `携带贵重物品${v}件且背包/补给吃紧(空位${st.emptySlots == null ? '?' : st.emptySlots} 熟食${st.cooked == null ? '?' : st.cooked}), 回家入库补给`
  return null
}
// collect搜索半径: 矿石只找近处暴露面16, 非矿石32(原48太远, 为一块木头/石头跑太远)
function collectSearchRadius (block) { return /_ore$/.test(String(block || '')) ? 16 : 32 }
// P1-1 回家触发: 夜晚临近/背包满/带贵重/补给低/任务完成 -> 回家存仓睡觉; 赶路打包状态不回头
function homeLoopDecision (st = {}) {
  if (!st.hasHome || st.packedForTravel) return null
  const dist = st.homeDist == null ? 999 : st.homeDist
  if (dist <= 8) return null // 已在家
  if (dist > 384) return null // 太远不放弃当前任务横穿地图, 等任务段落再回
  const tod = st.timeOfDay
  // 非夜触发只取最高优先一个(任务>贵重>背包>补给): 同一趟回家不许换个理由绕过冷却轮流重试; 夜晚是异原因单独保留
  const vr = valuableHomeReason(st)
  const primary = st.taskDone ? '任务完成, 回家存仓休整'
    : vr ? vr
    : (st.emptySlots != null && st.emptySlots <= 2) ? `背包快满(空位${st.emptySlots}), 回家存仓不沿途乱放箱子`
    : (st.cooked != null && st.cooked < 4) && (st.chestFood || 0) >= 16 ? '身上补给低, 回家食物箱补给' : null
  const candidates = []
  if (primary) candidates.push(primary)
  if (tod != null && tod >= 11500 && tod < 23500) candidates.push('夜晚临近, 回家睡觉不野外放床覆盖重生点')
  if (st.isNight) candidates.push('夜里回家睡觉存仓')
  // 同原因冷却中跳过该触发, 异原因(如贵重失败后入夜)仍可回家; 全在冷却则不派go_home, develop改干别的
  const now = st.now == null ? Date.now() : st.now
  const reason = candidates.find(r => !goHomeCooldown(st.goHomeFail, r, now))
  return reason ? { action: 'go_home', reason } : null
}
// P1-2 建房材料白名单+数量门禁: 泥土/沙子/沙砾不算建材, 材料不够不半成品标记
const HOUSE_NEEDS = { foundation: 35, pillar: 12, wall: 40, glass: 6, roof: 40, door: 1, torch: 6, bed: 1, crafting_table: 1, furnace: 1, chest: 1 }
function houseMaterialGate (inv = {}) {
  const sum = re => Object.entries(inv).filter(([n]) => re.test(n)).reduce((a, [, c]) => a + c, 0)
  const have = {
    foundation: sum(/^(stone_bricks|cobblestone|stone|deepslate_bricks|cobbled_deepslate)$/),
    pillar: sum(/(_log|_wood|_stem|_hyphae)$/),
    wall: sum(/_planks$/),
    glass: sum(/^(glass|glass_pane|.*_stained_glass(_pane)?)$/),
    roof: sum(/(_stairs|_slab|_planks)$/),
    door: sum(/_door$/), torch: inv.torch || 0,
    bed: sum(/_bed$/), crafting_table: inv.crafting_table || 0,
    furnace: inv.furnace || 0, chest: inv.chest || 0
  }
  // 木板墙与屋顶共用木板池: 墙40+屋顶若用木板需另计, 这里保守要求 wall+roof 木板总量够
  const missing = []
  for (const [k, need] of Object.entries(HOUSE_NEEDS)) {
    if (k === 'roof') continue
    if (have[k] < need) missing.push(`${k} ${have[k]}/${need}`)
  }
  if (have.wall + sum(/(_stairs|_slab)$/) < HOUSE_NEEDS.wall + HOUSE_NEEDS.roof && have.roof < HOUSE_NEEDS.roof) {
    missing.push(`roof ${have.roof}/${HOUSE_NEEDS.roof}`)
  }
  return { ok: missing.length === 0, have, needs: { ...HOUSE_NEEDS }, missing }
}
// 选址检查(纯逻辑): samples=[{dy,block}] 地面样本; 落差<=1, 无水/岩浆, 人造密集不建
function houseSiteCheck (samples = []) {
  const list = samples.filter(x => x && x.dy != null)
  if (list.length < 9) return { ok: false, reason: '选址样本太少, 先看清地形再建' }
  const dys = list.map(x => x.dy)
  const range = Math.max(...dys) - Math.min(...dys)
  const water = list.filter(x => /water|lava/.test(x.block || '')).length
  const manMade = list.filter(x => x.manMade).length
  if (water > 0) return { ok: false, reason: `选址有水/岩浆${water}处, 不在水里建房换平地`, range, water, manMade }
  if (range > 1) return { ok: false, reason: `选址落差${range}格>1, 悬崖/坡地不建, 找平地`, range, water, manMade }
  if (manMade >= 4) return { ok: false, reason: `选址人造方块密集${manMade}处, 疑似玩家建筑/道路不重叠建`, range, water, manMade }
  return { ok: true, reason: '选址平地无水避开建筑', range, water, manMade }
}
// 完工验收: 结构完整率>=90% + 功能件齐全才标记home
function houseCompleteness (checks = {}) {
  const planned = checks.planned || 0
  const placed = checks.placed || 0
  const ratio = planned ? placed / planned : 0
  const functional = ['door', 'bed', 'chest', 'furnace', 'crafting_table', 'torch', 'window', 'roof']
  const missingFn = functional.filter(k => !checks[k])
  return { ok: ratio >= 0.9 && missingFn.length === 0, ratio: Math.round(ratio * 100) / 100,
    missing: [...(ratio < 0.9 ? [`结构${placed}/${planned}`] : []), ...missingFn] }
}
// shelter限频登记: 10分钟内同区域不反复随地建, 事后拆除回收
function shelterGate (mem = {}, pos = {}, now = Date.now()) {
  const list = Array.isArray(mem.shelters) ? mem.shelters : []
  const recent = list.filter(sh => sh && !sh.dismantled && now - (sh.atMs || 0) < 600000 &&
    Math.hypot((sh.x || 0) - (pos.x || 0), (sh.z || 0) - (pos.z || 0)) < 32)
  return recent.length
    ? { ok: false, reason: `10分钟内附近已有临时遮挡(${recent[0].x},${recent[0].z}), 不反复随地建, 用现有的或拆除回收` }
    : { ok: true, reason: '可建临时遮挡并登记, 事后拆除回收' }
}
// 技能超时分档: collect/mine卡住不长时间乱挖
function skillTimeoutMs (name) {
  if (name === 'follow' || name === 'idle') return 0
  if (['collect', 'mine', 'mine_system'].includes(name)) return 180000
  if (['travel', 'develop', 'hunt', 'go_home'].includes(name)) return 360000
  if (['build', 'camp', 'smelt', 'craft'].includes(name)) return 300000
  return 180000
}
// 打断收尾: 带贵重(>=4或背包/补给吃紧)/夜晚时新技能顶掉旧技能前先回家存仓(保命技能除外); 同原因冷却中不收尾直接切换
function interruptWrapDecision (st = {}, nextSkill) {
  if (['flee', 'eat', 'stop', 'go_home', 'store', 'sleep'].includes(nextSkill)) return null
  if (!st.hasHome || st.packedForTravel) return null
  if ((st.homeDist == null ? 999 : st.homeDist) <= 8) return null
  const candidates = []
  const vr = valuableHomeReason(st); if (vr) candidates.push('切换技能前先回家入库: ' + vr)
  if (st.isNight) candidates.push('夜里切换技能前先回家存仓睡觉')
  const now = st.now == null ? Date.now() : st.now
  const reason = candidates.find(r => !goHomeCooldown(st.goHomeFail, r, now))
  return reason ? { action: 'go_home', reason } : null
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
  if (category === 'home') { mem.home = { x: entry.x, y: entry.y == null ? null : entry.y, z: entry.z, dimension: entry.dimension || 'overworld', door: place.door || null, bed: place.bed || null, confirmed: true }; mem.homeConfirmed = true }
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
// 技能派发不互相打断: 保命/用户强制可抢占, 待机类可让位, 普通技能排队等当前做完, 重复派发合并
const LOW_PRIORITY_SKILLS = new Set(['idle', 'wander', 'follow'])
const URGENT_SKILLS = new Set(['flee', 'eat', 'stop']) // come/follow/goto 只有玩家指令(force)才抢占, AI 派的排队不打断赶路 // 玩家明确指令抢占, 说过来就真移动
function skillPriority (name, args = {}) {
  if (URGENT_SKILLS.has(name) || args.urgent || args.force) return 3
  if (LOW_PRIORITY_SKILLS.has(name)) return 0
  return 1
}
function dispatchDecision (currentName, name, args = {}) {
  if (!currentName) return 'run'
  if (name === 'stop') return 'preempt'
  if (currentName === name && !args.force) return 'duplicate'
  if (skillPriority(name, args) >= 3) return 'preempt'
  if (LOW_PRIORITY_SKILLS.has(currentName)) return 'preempt'
  return 'queue'
}
// ---------- 拟人化批次A: 反射modes + 拟人运动(纯逻辑可单测) ----------
// 学 Mindcraft modes: 本地300ms tick, 小动作不等AI决策。分三档抢占:
//  hard=保命(已有reflexTimer执行, 可中断一切); micro=微动作(侧移/脱困跳, 不取消当前技能);
//  soft=待机小事(插火把/捡掉落, 只在无技能/idle/wander时做, 新技能一来立刻让位)。
// 关键技能(战斗/逃跑/进食/睡觉/搭路/垫柱/合成/冶炼/建造/存取箱等)不被micro/soft打断。
const CRITICAL_SKILLS = new Set(['flee', 'fight', 'eat', 'sleep', 'hide', 'bridge', 'pillar',
  'sneak', 'craft', 'smelt', 'build', 'store', 'retrieve', 'inspect_chest', 'organize', 'pack',
  'camp', 'mine_system', 'route', 'mark', 'places', 'equip', 'go_home', 'stop'])
const SOFT_MODE_SKILLS = new Set(['idle', 'wander']) // 外加无技能(null)
const ELBOW_SKILLS = new Set(['idle', 'wander', 'follow', 'come', 'goto', 'travel', 'develop',
  'collect', 'mine', 'hunt', 'farm']) // 外加无技能; 移动/待机类才侧移让位
function wrapAngle (a) { while (a > Math.PI) a -= Math.PI * 2; while (a < -Math.PI) a += Math.PI * 2; return a }
// 与 mineflayer lookAt 同公式: yaw=atan2(-dx,-dz), pitch=atan2(dy,水平距), pitch正=抬头
function lookAngles (eye, target) {
  const dx = target.x - eye.x, dy = target.y - eye.y, dz = target.z - eye.z
  return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) }
}
// 平滑转头一步: 限角速度 + 指数缓动(越接近越慢, 像鼠标), 禁止瞬间snap; 不过冲
function smoothLookStep (cur, target, dtMs, opts = {}) {
  const dt = Math.max(1, dtMs || 50) / 1000
  const maxYaw = (opts.maxYawRate || 2.6) * dt // 约149°/s
  const maxPitch = (opts.maxPitchRate || 1.8) * dt // 约103°/s
  const frac = 1 - Math.exp(-dt / ((opts.tauMs || 120) / 1000)) // 缓动系数
  const clampStep = (diff, max) => {
    if (Math.abs(diff) < 0.01) return diff
    const s = diff * frac
    return Math.abs(s) > max ? Math.sign(diff) * max : s
  }
  const yawDiff = wrapAngle(target.yaw - cur.yaw)
  const pitchDiff = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, target.pitch)) - cur.pitch
  const yawStep = clampStep(yawDiff, maxYaw)
  const pitchStep = clampStep(pitchDiff, maxPitch)
  return { yaw: wrapAngle(cur.yaw + yawStep), pitch: cur.pitch + pitchStep,
    yawStep, pitchStep, done: Math.abs(yawDiff - yawStep) < 0.01 && Math.abs(pitchDiff - pitchStep) < 0.01 }
}
// 疾跑拟人化: 起步先走550ms再疾跑(延迟), 快到点(剩<=3.5格)减速走完, 短距离不疾跑;
// 保命(urgent)立刻疾跑不延迟不减速; 饥饿<=6原版不能疾跑
function sprintDecision (st = {}) {
  const dist = st.dist == null ? 999 : st.dist
  if ((st.food == null ? 20 : st.food) <= 6) return { sprint: false, reason: '饥饿<=6不能疾跑' }
  if (st.urgent) return { sprint: true, reason: '保命立刻疾跑' }
  if (dist <= 3.5) return { sprint: false, reason: '到点减速' }
  if ((st.movingMs || 0) < 550) return { sprint: false, reason: '疾跑延迟先走两步' }
  if (dist < 6) return { sprint: false, reason: '短距离走过去' }
  return { sprint: true, reason: '长距离疾跑' }
}
// ---------- 防跳崖纯逻辑: 落点生死判断 + 寻路配置(全技能共用一个工厂, 不许自建宽松 movements) ----------
// 落点危险方块: 岩浆/火致命, 仙人掌/岩浆块/营火/凋零玫瑰持续掉血, 主动跳一律不落
const LANDING_HAZARDS = new Set(['lava', 'fire', 'soul_fire', 'cactus', 'magma_block',
  'campfire', 'soul_campfire', 'wither_rose', 'sweet_berry_bush'])
const FALL_SOFT = new Set(['water', 'cobweb', 'slime_block', 'powder_snow']) // 落上免摔伤
function fallDamageFor (heightDiff, landing) {
  const h = Math.max(0, Number(heightDiff) || 0)
  if (FALL_SOFT.has(landing)) return 0
  if (landing === 'hay_block') return Math.floor(Math.max(0, h - 3) * 0.2) // 干草块减80%摔伤
  return Math.max(0, Math.ceil(h - 3)) // 原版摔伤=(下落高度-3), 保守向上取整
}
// 主动跳跃/下坠前生死判断: heightDiff=脚下到落点顶面的下落格数, landing=落点方块名(null=无落点/虚空/未加载)
// opts.maxHeightDiff 主动下坠硬上限(默认血<12只许3格/正常4格, 超了绕路不跳, 哪怕摔不死也不盲跳悬崖)
// opts.reserve 摔完至少留几血(默认2); 残血(hp<=8)主动掉血一律不跳
function fallVerdict (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const landing = st.landing || null
  const h = st.heightDiff
  if (h == null || !isFinite(h) || !landing) return { ok: false, damage: 99, reason: '无落点/虚空/未加载, 不跳' }
  if (LANDING_HAZARDS.has(landing)) return { ok: false, damage: 99, reason: `落点是${landing}危险方块, 不跳` }
  const waterDepth = st.waterDepth || 0
  if (landing === 'water' && waterDepth < 2 && h > 10)
    return { ok: false, damage: 99, reason: `浅水${waterDepth}格接不住${h}格高坠(落点偏差就摔死), 不跳` }
  const cap = st.maxHeightDiff != null ? st.maxHeightDiff : (hp < 12 ? 3 : 4)
  if (h > cap) return { ok: false, damage: fallDamageFor(h, landing), reason: `下落${h}格超主动上限${cap}格(血${Math.round(hp)}), 绕路不跳崖` }
  const damage = fallDamageFor(h, landing)
  const reserve = st.reserve == null ? 2 : st.reserve
  if (damage > 0 && hp <= 8) return { ok: false, damage, reason: `残血${Math.round(hp)}不主动掉血(预计摔伤${damage}), 绕路` }
  if (damage >= hp - reserve) return { ok: false, damage, reason: `预计摔伤${damage}血${Math.round(hp)}留不够${reserve}血余量, 不跳` }
  return { ok: true, damage, reason: damage ? `下落${h}格预计摔伤${damage}血够` : `下落${h}格无摔伤` }
}
// 寻路 movements 统一配置: infiniteLiquidDropdownDistance=false 是关键(库默认true=为落水无限下坠跳崖)
// maxDropDown 血低(<12)/保命场景(safe)只许掉1格, 正常最多2格(掉2格无摔伤且能下台阶地形, 再多就是盲跳坑)
function movementsConfig (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  return {
    allowSprinting: true,
    allowParkour: false, // 禁跑酷跳崖: 跳跃只走台阶/浅沟落点检查
    allow1by1towers: true,
    canOpenDoors: true,
    canDig: !!st.allowDig, // 默认禁挖, 只有脱困/回地面才开
    digCost: st.digCost == null ? 10 : st.digCost,
    placeCost: st.digCost == null ? 10 : st.digCost,
    maxDropDown: (st.safe || hp < 12) ? 1 : 2,
    infiniteLiquidDropdownDistance: false, // 不许为落水无限下坠
    dontCreateFlow: true,
    liquidCost: 3 // 游泳路径加价: 优先绕岸/搭桥, 不轻易下水(溺水/被冲走)
  }
}
// 扫描某列落点: nameAt(x,y,z)->方块名|null(未加载), solidAt(x,y,z)->是否实心; 从脚层 y 往下找第一个落点
// 返回 {found, heightDiff, landing, waterDepth}; 扫不到/未加载 found=false 按无落点处理
function scanLanding (nameAt, solidAt, x, y, z, maxScan = 24) {
  for (let dy = 1; dy <= maxScan; dy++) {
    const name = nameAt(x, y - dy, z)
    if (name == null) return { found: false, heightDiff: null, landing: null, waterDepth: 0 }
    if (name === 'water') {
      let depth = 1
      while (depth < 8 && nameAt(x, y - dy - depth, z) === 'water') depth++
      return { found: true, heightDiff: dy - 1, landing: 'water', waterDepth: depth }
    }
    if (LANDING_HAZARDS.has(name) || FALL_SOFT.has(name) || solidAt(x, y - dy, z))
      return { found: true, heightDiff: dy - 1, landing: name, waterDepth: 0 }
  }
  return { found: false, heightDiff: null, landing: null, waterDepth: 0 }
}
// 跟随偏移: 每段跟随抽一个站位(距离2.3~3.4格、侧偏角±0.9rad), 不贴脸不站正后方一条线
function followOffset (seed = 0) {
  let s = (Math.floor(Math.abs(seed)) % 2147483647) || 1
  const rnd = () => { s = (s * 48271) % 2147483647; return s / 2147483647 }
  return { range: 2.3 + rnd() * 1.1, angle: (rnd() * 2 - 1) * 0.9 }
}
function followStandPoint (playerPos, playerYaw, off) {
  const fx = -Math.sin(playerYaw || 0), fz = -Math.cos(playerYaw || 0) // 玩家前方
  const rx = Math.cos(playerYaw || 0), rz = -Math.sin(playerYaw || 0) // 玩家右方
  const back = off.range * Math.cos(off.angle), side = off.range * Math.sin(off.angle)
  return { x: playerPos.x - fx * back + rx * side, y: playerPos.y, z: playerPos.z - fz * back + rz * side }
}
// modes决策(优先级): 保命 > 保持距离 > 脱困 > 插火把 > 捡掉落 > idle看人
// st: {currentSkill,hp,food,inLava,hpDrop,hostileDist,playerDist,dropDist,isDark,hasTorch,
//      torchNear,stuckMs,wantsMove,digging,pathWorking,glanceDue}
function modeDecision (st = {}) {
  const cur = st.currentSkill || null
  const hp = st.hp == null ? 20 : st.hp
  if (!(hp > 0)) return { mode: null, preempt: null, reason: '死亡/未出生不触发' }
  const hostileDist = st.hostileDist == null ? 999 : st.hostileDist
  const danger = st.inLava || (hp <= 8 && hostileDist <= 10) || (st.hpDrop || 0) >= 5 ||
    (st.food != null && st.food <= 6)
  if (danger && !['flee', 'fight', 'eat', 'sleep', 'hide'].includes(cur)) {
    return { mode: 'self_preservation', preempt: 'hard', reason: '保命反射接管(已有300ms reflex)' }
  }
  const critical = cur != null && CRITICAL_SKILLS.has(cur)
  const busyHands = st.digging || st.pathWorking // 正在挖/搭方块开路, 手上不能停
  if (!critical && !busyHands && (cur == null || ELBOW_SKILLS.has(cur)) &&
    st.playerDist != null && st.playerDist < 1.1) {
    return { mode: 'elbow_room', preempt: 'micro', reason: `玩家贴脸${st.playerDist.toFixed(1)}格, 侧移保持距离` }
  }
  // 脱困只管GoalFollow类(follow/come没有gotoNear的3秒脱困); gotoNear类技能自带脱困不重复跳
  if (!critical && !busyHands && (cur === 'follow' || cur === 'come') && st.wantsMove &&
    (st.stuckMs || 0) >= 4000) {
    return { mode: 'unstuck', preempt: 'micro', reason: `想移动但${Math.round(st.stuckMs / 1000)}秒没动, 跳侧移脱困` }
  }
  const softOk = !critical && !busyHands && (cur == null || SOFT_MODE_SKILLS.has(cur)) &&
    hostileDist > 10 && hp > 10
  if (softOk && st.isDark && st.hasTorch && !st.torchNear) {
    return { mode: 'torch_placing', preempt: 'soft', reason: '天黑/暗处没火把, 待机时插火把照明' }
  }
  if (softOk && st.dropDist != null && st.dropDist <= 6) {
    return { mode: 'item_collecting', preempt: 'soft', reason: `附近${st.dropDist.toFixed(1)}格有掉落物, 待机时捡回来` }
  }
  if (!critical && !busyHands && (cur == null || cur === 'idle' || cur === 'wander' || cur === 'follow') &&
    st.glanceDue && (st.playerDist == null || st.playerDist <= 16)) {
    return { mode: 'idle_staring', preempt: 'micro',
      reason: st.playerDist != null ? '待机看向附近玩家' : '待机环顾四周' }
  }
  return { mode: null, preempt: null, reason: critical ? `关键技能${cur}执行中, modes不打断` : '无触发' }
}
function attach (bot, opts = {}) {
  const log = opts.log || console.log
  let currentMovements = null // 拟人运动: 直接改allowSprinting字段限疾跑, 不setMovements(会重置路径)
  function setSprintAllowed (v) {
    if (currentMovements && currentMovements.allowSprinting !== !!v) currentMovements.allowSprinting = !!v
  }
  // 平滑转头: 50ms一步限角速度缓动到目标点, 不snap; 新调用顶掉旧的, 挖方块时不抢视角
  let lookToken = 0
  async function lookSmooth (point, opts2 = {}) {
    if (!bot.entity || !point) return false
    if (typeof bot.look !== 'function') { try { await bot.lookAt(point, true) } catch {}; return true }
    const token = ++lookToken
    const gen0 = generation
    const t0 = Date.now()
    let last = Date.now()
    while (token === lookToken && Date.now() - t0 < (opts2.maxMs || 1200)) {
      if (opts2.gen != null && opts2.gen !== generation) return false
      if (gen0 !== generation && opts2.abortOnGenChange) return false
      if (bot.targetDigBlock) return false
      const eye = pos().offset(0, bot.entity.eyeHeight || 1.62, 0)
      const target = lookAngles(eye, point)
      const now = Date.now()
      const step = smoothLookStep(
        { yaw: bot.entity.yaw || 0, pitch: bot.entity.pitch || 0 }, target, now - last, opts2)
      last = now
      try { await bot.look(step.yaw, step.pitch, true) } catch { return false }
      if (step.done) return true
      await sleep(50)
    }
    return token === lookToken
  }
  // 流畅度关键: 疾跑+跑酷跳跃的寻路参数, 不设默认走路慢吞吞还容易卡
  function applyMovements (digCost = 10, safe = false, allowDig = false) {
    try {
      const { Movements } = require('mineflayer-pathfinder')
      const mv = new Movements(bot)
      // 全技能共用 movementsConfig: 禁跑酷、禁落水无限下坠、maxDropDown 血低1/正常2
      Object.assign(mv, movementsConfig({ hp: bot.health, safe, allowDig, digCost }))
      try { mv.scaffoldingBlocks = ['dirt', 'cobblestone', 'stone', 'netherrack', 'gravel', 'sand', 'oak_planks', 'birch_planks', 'spruce_planks', 'dark_oak_planks'].map(n => bot.registry.itemsByName[n] && bot.registry.itemsByName[n].id).filter(Boolean) } catch {}
      try { for (const n of ['chest','ender_chest','barrel','crafting_table','furnace','blast_furnace','smoker','bed','white_bed','oak_door','spruce_door','iron_door','glass','oak_planks','spruce_planks','birch_planks','stone_bricks','bricks','bookshelf','anvil','enchanting_table','brewing_stand','hopper','dispenser','dropper','piston','farmland','oak_fence','oak_stairs','oak_slab','white_wool','lantern','torch']) { const b = bot.registry.blocksByName[n]; if (b && mv.blocksCantBreak) mv.blocksCantBreak.add(b.id) } } catch {}
      if (protectedZone()) mv.canDig = false
      // 硬禁空手挖石: 没镐时寻路禁止挖石类方块, 先合成木镐(背包只有原木寻路挖石教训)
      if (!bot.inventory.items().some(i => /_pickaxe$/.test(i.name)) && mv.blocksCantBreak) {
        for (const n of ['stone','cobblestone','deepslate','granite','diorite','andesite','tuff','calcite','basalt','netherrack','coal_ore','iron_ore','copper_ore','gold_ore','diamond_ore','redstone_ore','lapis_ore','emerald_ore','deepslate_coal_ore','deepslate_iron_ore','deepslate_diamond_ore','obsidian','stone_bricks','bricks']) {
          const b = bot.registry.blocksByName[n]; if (b) mv.blocksCantBreak.add(b.id)
        }
      }
      bot.pathfinder.setMovements(mv)
      currentMovements = mv
      try { bot.pathfinder.thinkTimeout = 10000 } catch {}
    } catch {}
  }
  applyMovements()
  // 血量中途掉到<12立刻收紧下落(直接改字段不重置路径, 同疾跑开关做法); 恢复靠下次 applyMovements
  function tightenMovementsForHealth () {
    if (!currentMovements) return
    if (currentMovements.infiniteLiquidDropdownDistance) currentMovements.infiniteLiquidDropdownDistance = false
    if (currentMovements.allowParkour) currentMovements.allowParkour = false
    if (bot.health < 12 && currentMovements.maxDropDown > 1) {
      currentMovements.maxDropDown = 1
      log(`[防跳崖] 血量${Math.round(bot.health)}<12, 寻路下落收紧到1格`)
    }
  }
  // 某列落点生死判断(主动跳跃/侧移/逃跑方向共用): cell=目标列脚层坐标
  function landingVerdictAt (cell, opts = {}) {
    const nameAt = (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return b ? b.name : null }
    const solidAt = (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return !!(b && b.boundingBox === 'block') }
    const scan = scanLanding(nameAt, solidAt, Math.floor(cell.x), Math.floor(cell.y), Math.floor(cell.z), opts.maxScan || 24)
    return { ...scan, verdict: fallVerdict({ heightDiff: scan.heightDiff, hp: bot.health, landing: scan.landing, waterDepth: scan.waterDepth, maxHeightDiff: opts.maxHeightDiff }) }
  }
  // 寻路器算不出路会发 path_update status=noPath, 收到立刻重规划, 不等卡住超时
  let lastPath = { status: null, at: 0 }
  try { bot.on('path_update', r => { lastPath = { status: r.status, at: Date.now() } }) } catch {}
  let current = null // {name, args, startedAt, promise}
  let queued = null // {name, args, resolve} 普通技能排队, 只留最新一个, 不打断当前
  let currentPlan = null // develop 当前计划, 聊天汇报与实际技能绑定
  let tableSession = null // {spot, timer} 批量合成共用一个工作台, 全部合成完空闲45秒再挖回
  function scheduleTableReclaim (spot) {
    if (tableSession && tableSession.timer) clearTimeout(tableSession.timer)
    tableSession = { spot, timer: setTimeout(async () => {
      try { log('[craft] 批量合成结束, 挖回工作台'); await reclaimBlock(spot, 'crafting_table') } catch {}
      tableSession = null
    }, 45000) }
    if (tableSession.timer.unref) tableSession.timer.unref()
  }

  // 详细行为日志: 每步目的/目标/动作/结果/血饥饿/附近怪/决策原因, 方便监测调教
  function behaviorLog (phase, action, detail) {
    try {
      const hs = Object.values(bot.entities || {}).filter(e => e && HOSTILES.has(e.name) && e.position && e.position.distanceTo(pos()) <= 24)
      const kinds = {}; for (const e of hs) kinds[e.name] = (kinds[e.name] || 0) + 1
      const kindText = Object.entries(kinds).map(([k, v]) => `${k}x${v}`).join(',') || '无'
      const nearest = hs.length ? Math.min(...hs.map(e => e.position.distanceTo(pos()))).toFixed(1) : '-'
      const plan = currentPlan ? ` 计划=${currentPlan.action}${currentPlan.item ? '/' + currentPlan.item : ''} 原因=${currentPlan.reason}` : ''
      log(`[行为] ${phase} 动作=${action} 位置=${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 血=${Math.round(bot.health)} 饥饿=${bot.food} 怪=${hs.length}(${kindText}) 最近怪=${nearest}格 攻击者=${lastAttacker && Date.now() - lastAttacker.at < 60000 ? attackerText(lastAttacker) : '无'}${plan}${detail ? ' 结果=' + detail : ''}`)
    } catch {}
  }
  let recordingRoute = null // {name, waypoints:[], lastAt, lastPos, lastDimension}
  let generation = 0 // 新技能顶掉旧技能, 旧的自动退出
  let lastDeathAt = 0
  let lastSnap = null
  let lastAttacker = null // 最近攻击者 source(受伤时推断记录), 供反射/死亡复盘/状态决策
  try {
    setInterval(() => {
      try {
        if (!bot.entity || !(bot.health > 0)) return
        const p = bot.entity.position
        const head = bot.blockAt(p.floored().offset(0, 1, 0))
        const feetBlk = bot.blockAt(p.floored())
        const hostiles = Object.values(bot.entities || {}).filter(e => e && e.position && e.id !== bot.entity.id && e.position.distanceTo(p) < 12)
        const hostileEnt = hostiles.find(e => /zombie|skeleton|creeper|spider|enderman|witch|pillager|drowned|husk|stray|phantom|blaze|warden|slime|magma|hoglin|piglin|ravager|vindicator|evoker|guardian|shulker/.test(e.name || ''))
        const inv = bot.inventory.items()
        lastSnap = { hp: bot.health, food: bot.food, pos: { x: p.x, y: p.y, z: p.z },
          vy: bot.entity.velocity ? bot.entity.velocity.y : 0,
          headSolid: !!(head && head.boundingBox === 'block' && !['air','cave_air','water','lava'].includes(head.name)),
          inLava: !!(feetBlk && feetBlk.name === 'lava'), inWater: !!(feetBlk && feetBlk.name === 'water'),
          lavaNear: !!bot.findBlock({ matching: b => b && b.name === 'lava', maxDistance: 3 }),
          hostile: hostileEnt ? hostileEnt.name : null,
          hasFood: inv.some(i => /^(cooked_|bread|baked_potato|carrot|apple|sweet_berries|beef|porkchop|chicken|mutton)/.test(i.name)),
          cooked: inv.filter(i => /^(cooked_|bread|baked_potato)/.test(i.name)).reduce((x, i) => x + i.count, 0),
          gear: inv.filter(i => /_(sword|pickaxe|axe|helmet|chestplate|leggings|boots)$/.test(i.name)).map(i => i.name).join(',') || '无',
          invItems: inv.map(i => i.name + 'x' + i.count),
          skill: current ? current.name : (currentPlan ? currentPlan.action : null), at: Date.now() }
      } catch {}
    }, 2000).unref?.()
    bot.on('death', () => {
      // 死亡复盘: 记录死因/血饥饿/装备/位置, 生成具体教训合并计数, 决策注入
      try {
        const entry = deathLesson({ ...(lastSnap || { hp: 0, food: bot.food, pos: bot.entity ? bot.entity.position : null }), attacker: lastAttacker, attackerAgeMs: lastAttacker ? Date.now() - lastAttacker.at : null, at: Date.now() })
        const mem = loadMemory()
        mem.lessons = mergeLesson(mem.lessons, entry)
        mem.lastDeath = entry
        mem.packedForTravel = false // 死亡家当掉光, 打包赶路标记失效, 先回营地发育储备
        const dp = (lastSnap && lastSnap.pos) || (bot.entity && bot.entity.position)
        if (dp) mem.deathDrop = { x: Math.round(dp.x), y: Math.round(dp.y), z: Math.round(dp.z), at: Date.now(),
          items: (lastSnap && lastSnap.invItems) || [] }
        saveMemory(mem)
        if (mem.deathDrop) log(`[death-drop] 掉落物在 ${mem.deathDrop.x},${mem.deathDrop.y},${mem.deathDrop.z} 共${mem.deathDrop.items.length}种, 重生后5分钟内优先回去捡`)
        log(`[death-review] ${entry.text} (同类第${(mem.lessons.find(e => e.key === entry.key) || {}).count || 1}次)`)
      } catch (e) { log('[death-review] 复盘失败: ' + e.message) }
      // 死亡立刻取消当前/排队技能: 防重生后 flee/hunt 拿重生位移报假成功、又冲回死地
      lastDeathAt = Date.now(); generation++
      if (queued) { queued.resolve(result(queued.name, false, '死亡取消排队技能')); queued = null }
      try { bot.pathfinder.setGoal(null); bot.clearControlStates() } catch {}
      log('[death] 已取消当前技能, 重生后重新评估保命/储备')
    })
  } catch {}


  // 捡到/玩家给装备立刻穿 + 每秒情境自查(烈焰人/细雪/水下/战斗出现就换对应甲,
  // 合成/箱子取出/交易也覆盖), 不等AI决策; 坠落不等自查, physicsTick 立刻触发换摔落保护靴
  try {
    let armorTimer = null
    const queueArmor = why => { if (armorTimer) return; armorTimer = setTimeout(() => { armorTimer = null; equipBestArmor(why) }, 600); if (armorTimer.unref) armorTimer.unref() }
    bot.on('playerCollect', (collector, collected) => { if (collector && bot.entity && collector.id === bot.entity.id) queueArmor('捡到装备') })
    if (bot.inventory && bot.inventory.on) bot.inventory.on('updateSlot', () => queueArmor('背包变化'))
    let lastFallArmorAt = 0
    bot.on('physicsTick', () => {
      const e = bot.entity
      if (e && e.onGround === false && e.velocity && e.velocity.y < -0.5 && Date.now() - lastFallArmorAt > 1000) {
        lastFallArmorAt = Date.now(); equipBestArmor('坠落换靴')
      }
    })
    setInterval(() => equipBestArmor('定时自查'), 1000).unref?.()
  } catch {}
  const pos = () => bot.entity ? bot.entity.position : new Vec3(0, 0, 0)
  const goals = () => require('mineflayer-pathfinder').goals

  function result (name, ok, detail) {
    const r = { skill: name, ok, detail: String(detail || ''), at: Date.now() }
    log('[skill-result] ' + JSON.stringify(r))
    return r
  }

  // ---------- 箱子记忆: 优先核心 bot.js 的 getMemory/saveMemory 回调(它持有 memory 对象, 防互相覆盖);
  // 无回调时走 core/memory-store.js 统一写入通道(原子写+.bak+字段合并, 与面板/WPF 同口径),
  // 不再裸 writeFileSync 整文档覆盖(会冲掉面板/WPF 期间写的新字段, 崩溃还可能写坏文件) ----------
  function memoryFile () {
    const path = require('path')
    return opts.memoryPath || opts.memoryFile || path.join(process.cwd(), 'memory.json')
  }
  function sanitizeLessons (m) {
    // 清模板教训防复活: 核心内存里旧模板会写回文件, 加载时过滤无key的模板句
    if (m && Array.isArray(m.lessons)) {
      const before = m.lessons.length
      m.lessons = m.lessons.filter(e => e && (typeof e === 'string' ? !/死了，重生后继续/.test(e) : (e.key && !/死了，重生后继续/.test(e.text || ''))))
      if (m.lessons.length !== before) log(`[memory] 清掉模板教训 ${before - m.lessons.length} 条, 剩具体教训 ${m.lessons.length} 条`)
    }
    return m
  }
  function loadMemory () {
    if (typeof opts.getMemory === 'function') {
      const m = opts.getMemory()
      return sanitizeLessons((m && typeof m === 'object') ? m : {})
    }
    try {
      const m = memFileStore().load() // 损坏自动退 .bak, 加载快照作合并基准
      if (m && typeof m === 'object') return sanitizeLessons(m)
    } catch {}
    return {}
  }
  let _memFileStore = null
  function memFileStore () {
    if (!_memFileStore) {
      _memFileStore = require('./memory-store').createMemoryFileStore(memoryFile(),
        msg => log('[memory] ' + msg))
    }
    return _memFileStore
  }
  function saveMemory (mem) {
    if (typeof opts.saveMemory === 'function') return opts.saveMemory(mem)
    return memFileStore().save(mem) // 字段合并: 只应用相对加载快照改动的字段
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
      currentSkill: current ? { name: current.name, args: current.args, seconds: Math.round((Date.now() - current.startedAt) / 1000) } : null,
      queuedSkill: queued ? { name: queued.name, args: queued.args } : null,
      lastMode: (typeof lastMode !== 'undefined' && lastMode)
        ? { mode: lastMode.mode, preempt: lastMode.preempt, reason: lastMode.reason } : null,
      currentPlan,
      lastAttacker: lastAttacker ? { ...lastAttacker, ageMs: Date.now() - lastAttacker.at } : null
    }
  }
  const xyz = v => ({ x: Math.round(v.x), y: Math.round(v.y), z: Math.round(v.z) })

  // ---------- 卡住检测与脱困: 3秒没移动/算不出路立刻分级脱困, 不罚站 ----------
  // 第1级跳+侧移换位置重规划; 第2级挖开面前挡路方块; 第3级临时允许挖穿(digCost=1)
  async function stepUpIfNeeded (target) {
    // 低头看路: 检查脚前方块高度, 一格台阶跳上去, 两格墙绕/挖台阶, 沟跳过去
    try {
      const p = pos()
      const dx = target.x - p.x, dz = target.z - p.z
      const len = Math.hypot(dx, dz) || 1
      const front = p.offset(dx / len, 0, dz / len).floored()
      await bot.lookAt(front.offset(0.5, 1.2, 0.5), true) // 短暂看障碍, 不一直低头
      const solid = b => b && !['air', 'cave_air', 'water', 'lava'].includes(b.name) && b.boundingBox === 'block'
      const feetBlk = bot.blockAt(front)
      const headBlk = bot.blockAt(front.offset(0, 1, 0))
      const belowBlk = bot.blockAt(front.offset(0, -1, 0))
      if (solid(feetBlk) && !solid(headBlk)) {
        log(`[step] 前方一格台阶 ${feetBlk.name}, 跳上去`)
        bot.setControlState('forward', true); bot.setControlState('jump', true); bot.setControlState('sprint', true)
        await sleep(650); bot.clearControlStates()
        try { await bot.lookAt(pos().offset(dx / len * 8, 1.62, dz / len * 8), false) } catch {} // 回平视前方
        return true
      }
      if (!solid(feetBlk) && !solid(belowBlk)) {
        // 深坑/峡谷绝不盲跳(正式服掉 y36 连死两次根因): 沟底与对岸落点都过生死判断才跳
        const ux = dx / len, uz = dz / len
        const ditch = landingVerdictAt(front, { maxHeightDiff: 2 }) // 沟底: 深>2/岩浆/仙人掌都不跳
        const far = [2, 3].map(d => landingVerdictAt(p.offset(ux * d, 0, uz * d).floored(), { maxHeightDiff: 2 }))
          .find(r => r.verdict.ok && r.heightDiff <= 1) // 对岸落点不低于脚下1格
        if (!ditch.verdict.ok || !far) {
          log(`[step] 前方沟落点不安全(${ditch.verdict.reason}${far ? '' : '/对岸无安全落点'})血${Math.round(bot.health)}, 不盲跳, 退开重规划绕路`)
          try { bot.pathfinder.setGoal(null) } catch {}
          bot.clearControlStates(); bot.setControlState('sneak', true); bot.setControlState('back', true)
          await sleep(600); bot.clearControlStates()
          return false
        }
        log('[step] 前方浅沟有落点, 跳过去')
        bot.setControlState('forward', true); bot.setControlState('jump', true); bot.setControlState('sprint', true)
        await sleep(700); bot.clearControlStates()
        try { await bot.lookAt(pos().offset(dx / len * 8, 1.62, dz / len * 8), false) } catch {}
        return true
      }
      if (solid(feetBlk) && solid(headBlk)) {
        log(`[step] 前方两格墙 ${feetBlk.name}/${headBlk.name}, 侧移绕行`)
        await hopAside()
        return true
      }
    } catch {}
    return false
  }
  async function gotoNear (x, y, z, range, gen, timeoutMs = 120000, opts = {}) {
    const { GoalNear, GoalNearXZ } = goals()
    const xz = !!opts.xz // 只定水平坐标: 搜索点/营地/死亡点地形高差大, 固定Y会算不出路反复脱困(2026-12-17饿死实证)
    const target = new Vec3(x, y, z)
    const distTo = () => xz ? Math.hypot(pos().x - x, pos().z - z) : pos().distanceTo(target)
    const setGoal = () => bot.pathfinder.setGoal(xz ? new GoalNearXZ(x, z, range) : new GoalNear(x, y, z, range))
    let escapes = 0
    try {
      setGoal()
      const t0 = Date.now(); let goalAt = Date.now()
      let lastPos = pos().clone(); let lastMoveAt = Date.now()
      let bestDist = distTo(); let lastProgressAt = Date.now()
      while (gen === generation) {
        if (opts.shouldStop && opts.shouldStop()) { bot.pathfinder.setGoal(null); return { ok: false, interrupted: true, detail: '途中发现目标, 中断寻路' } }
        const d = distTo()
        tightenMovementsForHealth() // 途中掉血立刻收紧下落, 不等下个技能
        // 拟人运动: 疾跑延迟+到点减速(改movements字段不重置路径); flee/fight保命不延迟
        setSprintAllowed(sprintDecision({ dist: d - range, movingMs: Date.now() - goalAt,
          food: bot.food, urgent: !!(current && ['flee', 'fight'].includes(current.name)) }).sprint)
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
        if (stuckMs > 1200 && stuckMs <= 3000) {
          const beforeStep = pos().clone()
          // 跳台阶/跳沟只有真移动了才算脱困, 原地跳不重置卡住计时(夜里 flee 卡沟边假成功根因)
          if (await stepUpIfNeeded(target) && pos().distanceTo(beforeStep) > 0.4) { lastPos = pos().clone(); lastMoveAt = Date.now() }
        }
        const circling = Date.now() - lastProgressAt > 15000 && stuckMs > 1000
        if ((noPath && Date.now() - goalAt > 800) || stuckMs > 3000 || circling) {
          escapes++
          log(`[stuck] ${noPath ? '算不出路' : circling ? '绕圈没进展' : '3秒没移动'}, 第${escapes}级脱困 pos=${pos().floored()} target=${target}`)
          if (escapes > 3) { bot.pathfinder.setGoal(null); return { ok: false, detail: '卡住了, 脱困3次失败' } }
          if (escapes === 1) await hopAside()
          else if (escapes === 2) await escapeOnce()
          else applyMovements(1, false, true) // 第3级脱困: 才允许寻路挖穿开路
          if (gen !== generation) break
          setGoal() // 换路重算
          goalAt = Date.now(); lastPos = pos().clone(); lastMoveAt = Date.now(); lastProgressAt = Date.now()
          bestDist = distTo()
        }
        await sleep(200)
      }
      return { ok: false, detail: '被新技能打断' }
    } finally {
      setSprintAllowed(true) // 减速只管这一段路, 别把疾跑关着留给下一技能
      if (escapes >= 3) applyMovements() // 恢复默认优先绕路
    }
  }
  async function gotoNearXZ (x, z, range, gen, timeoutMs = 60000, opts = {}) {
    return gotoNear(x, pos().y, z, range, gen, timeoutMs, { ...opts, xz: true })
  }
  async function hopAside () {
    // 脱困侧移先查落点: 方向2格内下落>2格是悬崖, 绝不往那边跳
    const yaw = bot.entity.yaw
    const dirs = { left: [Math.cos(yaw), -Math.sin(yaw)], right: [-Math.cos(yaw), Math.sin(yaw)], back: [Math.sin(yaw), Math.cos(yaw)] }
    const safeDirs = Object.entries(dirs).filter(([, [dx, dz]]) => {
      for (const d of [1, 2]) {
        const c = pos().offset(dx * d, 0, dz * d).floored()
        const feet = bot.blockAt(c); const head = bot.blockAt(c.offset(0, 1, 0))
        if (feet && feet.boundingBox === 'block' && head && head.boundingBox === 'block') return false // 两格墙跳不过去
        if (feet && LANDING_HAZARDS.has(feet.name)) return false // 仙人掌/岩浆块不是台阶
        if (feet && feet.boundingBox === 'block') continue // 一格台阶落点在台阶上, 安全
        if (!landingVerdictAt(c, { maxHeightDiff: 2 }).verdict.ok) return false // 悬崖/岩浆/仙人掌/无落点不跳
      }
      return true
    }).map(([n]) => n)
    if (!safeDirs.length) { log('[hopAside] 四周都是悬崖深坑, 不盲跳, 潜行原地重规划'); bot.setControlState('sneak', true); await sleep(500); bot.clearControlStates(); return }
    const dir = safeDirs[Math.floor(Math.random() * safeDirs.length)]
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
        if (!blk || blk.name === 'air') continue
        // P0-2 脱困只挖天然方块; 面前人造/保护区停下聊天求助, 不挖墙出去
        const prot = isProtected(blk.position, blk.name)
        if (prot.protected || !isNaturalDigBlock(blk.name)) {
          log(`[escape] 面前${blk.name}是人造/保护区(${prot.reason || '非天然'}), 不挖墙, 聊天求助玩家`)
          chatIfPlayers('我被挡住了, 面前是建筑我不能挖, 能帮我开一下吗?',
            { key: `blocked:${Math.floor(pos().x / 16)},${Math.floor(pos().z / 16)}` })
          continue
        }
        if (bot.canDigBlock(blk)) { await equipBestTool(blk); await digTimeout(blk, 'escape') }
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
  const chatSentAt = new Map()
  function chatIfPlayers (text, opts = {}) { // 没人不生成不刷日志, 同类10分钟只说一次(含没人尝试记账)
    const others = Object.keys(bot.players || {}).filter(n => n !== bot.username)
    if (!chatGate(chatSentAt, text, { key: opts.key, hasPlayers: others.length > 0 })) return false
    try { bot.chat(text) } catch {}; return true
  }
  function protectedZone (p = pos(), radius = 32) {
    return nearHome(loadMemory(), p, radius)
  }
  function isProtected (p, blockName) {
    let manMadeCount = 0
    try {
      for (let dx = -3; dx <= 3; dx++) for (let dy = -2; dy <= 3; dy++) for (let dz = -3; dz <= 3; dz++) {
        const b = bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz))
        if (b && isManMadeBlock(b.name)) manMadeCount++
      }
    } catch {}
    return isProtectedPos(loadMemory(), p, { blockName, manMadeCount })
  }
  function freeSlots () {
    try { const used = new Set(bot.inventory.items().map(i => i.slot)); let n = 0; for (let i = 9; i < 45; i++) if (!used.has(i)) n++; return n } catch { return 36 }
  }
  function pickDurabilityPct () {
    try {
      const picks = bot.inventory.items().filter(i => /_pickaxe$/.test(i.name))
      if (!picks.length) return 0
      return Math.max(...picks.map(i => {
        const max = i.maxDurability || (bot.registry.itemsByName[i.name] && bot.registry.itemsByName[i.name].maxDurability)
        if (!max) return 100
        const used = i.durabilityUsed != null ? i.durabilityUsed : 0
        return Math.max(0, (1 - used / max) * 100)
      }))
    } catch { return 100 }
  }
  function invMap () { const m = {}; for (const i of bot.inventory.items()) m[i.name] = (m[i.name] || 0) + i.count; return m }
  async function leaveProtectedZone (gen) {
    const zone = protectedZone()
    if (!zone) return { ok: true, detail: '不在保护区' }
    const mem = loadMemory()
    const site = mineSitePlan(mem)
    if (site.place) {
      const go = await gotoNear(site.place.x, site.place.y != null ? site.place.y : pos().y, site.place.z, 2, gen, 180000)
      if (go.ok) return { ok: true, detail: site.reason }
      log('[mine] 去固定矿点失败(' + go.detail + '), 改离家48格外开人工矿井')
    }
    const p = pos()
    const dx = p.x - zone.x, dz = p.z - zone.z
    const len = Math.hypot(dx, dz) || 1
    const tx = zone.x + dx / len * 48, tz = zone.z + dz / len * 48
    const go = await gotoNear(tx, p.y, tz, 2, gen, 90000)
    return { ok: go.ok && !protectedZone(), detail: go.ok ? `离开${zone.name}保护区到 ${Math.round(tx)},${Math.round(tz)} 再挖` : `离不开${zone.name}保护区: ${go.detail}` }
  }
  function fluidNear (center, radius = 2) {
    for (let dx = -radius; dx <= radius; dx++) for (let dy = -2; dy <= 1; dy++) for (let dz = -radius; dz <= radius; dz++) {
      const b = bot.blockAt(center.offset(dx, dy, dz))
      if (b && ['lava', 'water'].includes(b.name)) return b
    }
    return null
  }
  async function placeTorchMine () {
    // 矿井火把: 不看夜晚, 每6-8格一支(调用方控距), 放脚边地面
    try {
      if (!invCount('torch')) return false
      const feet = pos().floored()
      const spot = feet.offset(0, 0, 1)
      const here = bot.blockAt(spot); const below = bot.blockAt(spot.offset(0, -1, 0))
      if (here && ['air','cave_air'].includes(here.name) && below && below.boundingBox === 'block') {
        const r = await placeBlockAt(spot, 'torch'); if (r.ok) log(`[mine] 巷道火把 ${spot.x},${spot.y},${spot.z}`); return r.ok
      }
    } catch {}
    return false
  }
  async function returnFromMine (gen, reason) {
    const mem = loadMemory(); const ent = mem.mine && mem.mine.entrance
    log(`[mine] 收工: ${reason}, 沿巷道阶梯原路返回入口再回家存仓`)
    if (ent) await gotoNear(ent.x, ent.y != null ? ent.y : pos().y, ent.z, 2, gen, 240000)
    const home = (mem.home && mem.home.x != null) ? mem.home : (mem.places || []).find(pl => pl && PROTECTED_PLACE_CATEGORIES.includes(pl.category) && pl.x != null)
    if (home && gen === generation) {
      const go = await gotoNear(home.x, home.y != null ? home.y : pos().y, home.z, 2, gen, 240000)
      if (go.ok) { try { await impl.store({ allMaterials: true }, gen) } catch {} return { ok: true, detail: `${reason}, 已回矿井入口并回家存仓` } }
      return { ok: false, detail: `${reason}, 已回入口但回家失败: ${go.detail}` }
    }
    return { ok: true, detail: `${reason}, 已回矿井入口(没家标记不存仓)` }
  }
  async function digStaircase (targetY, gen) {
    // 楼梯式下探: 每步向前1格向下1格, 禁止垂直下挖; 查岩浆/水, 插火把, 记回程路标
    const start = pos().floored()
    const mem = loadMemory()
    if (!Array.isArray(mem.places)) mem.places = []
    if (!mem.places.some(pl => pl && pl.category === 'mine' && /人工矿井/.test(pl.name || ''))) {
      mem.places.push({ name: '人工矿井入口', x: start.x, y: start.y, z: start.z, note: `y=${start.y}; 固定人工矿井楼梯下探+鱼骨, 回程路标, 家附近不乱挖`, category: 'mine', at: new Date().toISOString() })
      saveMemory(mem); log(`[mine] 固定人工矿井入口标记 ${start.x},${start.y},${start.z}`)
    }
    let steps = 0
    while (gen === generation && Math.floor(pos().y) > targetY && steps < 140) {
      if (bot.health <= 8) return { ok: false, detail: '血低停下探保命' }
      const feet = pos().floored()
      const aheadFeet = feet.offset(1, 0, 0)
      const aheadHead = feet.offset(1, 1, 0)
      const stepDown = feet.offset(1, -1, 0)
      const fluid = fluidNear(stepDown, 2) || fluidNear(aheadFeet, 2)
      if (fluid) {
        // 遇岩浆/水停下封堵并记录危害, 不硬挖穿
        try { const filler = invCount('cobblestone') ? 'cobblestone' : invCount('dirt') ? 'dirt' : null
          if (filler) await placeBlockAt(fluid.position, filler) } catch {}
        const m2 = loadMemory(); ensureMineRegistry(m2, m2.mine && m2.mine.entrance, targetY)
        m2.mine.hazards = (m2.mine.hazards || []).concat([{ type: fluid.name, x: fluid.position.x, y: fluid.position.y, z: fluid.position.z }]); saveMemory(m2)
        return { ok: false, detail: `前方有${fluid.name === 'lava' ? '岩浆' : '水'}停下封堵记录, 已下${steps}级到y=${Math.floor(pos().y)}` }
      }
      // 遇洞穴(前方脚下深空)停下记录, 不掉进洞
      const dropBlk = bot.blockAt(stepDown.offset(0, -2, 0))
      if (bot.blockAt(stepDown) && ['air','cave_air'].includes(bot.blockAt(stepDown).name) && dropBlk && ['air','cave_air'].includes(dropBlk.name)) {
        const m2 = loadMemory(); if (m2.mine) { m2.mine.hazards = (m2.mine.hazards || []).concat([{ type: 'cave', x: stepDown.x, y: stepDown.y, z: stepDown.z }]); saveMemory(m2) }
        return { ok: false, detail: `前方洞穴深空停下记录, 已下${steps}级到y=${Math.floor(pos().y)}` }
      }
      for (const target of [aheadHead, aheadFeet, stepDown]) {
        const blk = bot.blockAt(target)
        if (blk && !['air', 'cave_air', 'water', 'lava'].includes(blk.name)) {
          if (protectedZone(target)) return { ok: false, detail: '进入家/基地保护区停挖' }
          await equipBestTool(blk)
          try { await digTimeout(blk, 'mine') } catch (e) { return { ok: false, detail: '楼梯下探挖不动: ' + e.message } }
        }
      }
      const go = await gotoNear(aheadFeet.x, aheadFeet.y - 1, aheadFeet.z, 0, gen, 15000)
      if (!go.ok) return { ok: false, detail: '楼梯下探走不下去: ' + go.detail }
      steps++
      if (steps % 7 === 0) await placeTorchMine()
      if (steps % 16 === 0) log(`[mine] 楼梯下探 ${steps}级 y=${Math.floor(pos().y)} 回程朝矿洞入口 ${start.x},${start.z}`)
    }
    return { ok: Math.floor(pos().y) <= targetY + 2, detail: `楼梯下探${steps}级到y=${Math.floor(pos().y)}, 矿洞入口路标${start.x},${start.z}` }
  }
  async function digTunnelStep (dx, dz, gen) {
    const feet = pos().floored()
    if (fluidNear(feet.offset(dx, 0, dz), 2)) return false
    for (const target of [feet.offset(dx, 1, dz), feet.offset(dx, 0, dz)]) {
      const pr = isProtected(target, (bot.blockAt(target) || {}).name)
      if (pr.protected) { log('[mine] 巷道遇保护区停挖: ' + pr.reason); return false }
      const blk = bot.blockAt(target)
      if (blk && !['air', 'cave_air'].includes(blk.name)) { await equipBestTool(blk); try { await digTimeout(blk, 'mine') } catch { return false } }
    }
    const go = await gotoNear(feet.x + dx, feet.y, feet.z + dz, 0, gen, 10000)
    return go.ok
  }
  async function fishboneTunnel (ore, count, gen) {
    // 目标层主巷道2高1宽向前, 每3格开分支巷道(左右交替6格), 火把每7格, 岔口登记+火把标记
    let dug = 0
    const mem0 = loadMemory(); const mainStart = pos().floored()
    for (let i = 0; i < 24 && gen === generation; i++) {
      const finish = mineFinishReason({ hp: bot.health, freeSlots: freeSlots(), cooked: cookedFoodCount(invMap()), torch: invCount('torch') })
      if (finish) return returnFromMine(gen, finish)
      if (!await digTunnelStep(1, 0, gen)) break
      dug++
      const m2 = loadMemory(); if (m2.mine) { m2.mine.mainTunnel.length = (m2.mine.mainTunnel.length || 0) + 1; saveMemory(m2) }
      if (i % 7 === 0) await placeTorchMine()
      // 只挖巷道暴露面矿石
      const r = await impl.collect({ block: ore, count }, gen)
      if (r.ok) {
        if (/diamond|emerald|gold/.test(ore)) { const back = await returnFromMine(gen, '贵重矿到手'); return { ok: true, detail: r.detail + '; ' + back.detail } }
        return r
      }
      if (i % 3 === 2) {
        const side = (Math.floor(i / 3) % 2 === 0) ? 1 : -1
        const junction = pos().floored()
        await placeTorchMine() // 岔路口标记
        const m3 = loadMemory(); if (m3.mine) { m3.mine.branches.push({ x: junction.x, y: junction.y, z: junction.z, dir: { x: 0, z: side }, length: 6 }); saveMemory(m3) }
        log(`[mine] 岔路口 ${junction.x},${junction.y},${junction.z} 开分支巷道向${side > 0 ? '+z' : '-z'} 6格`)
        for (let b = 0; b < 6 && gen === generation; b++) {
          if (!await digTunnelStep(0, side, gen)) break
          const rb = await impl.collect({ block: ore, count }, gen)
          if (rb.ok) return rb
        }
        await gotoNear(junction.x, junction.y, junction.z, 0, gen, 30000) // 回主巷道继续
      }
    }
    return { ok: false, detail: `主巷道+分支挖${dug}格还没找到 ${ore}(只挖暴露面, 主巷起点${mainStart.x},${mainStart.z})` }
  }
  // ---------- 技能实现: 每个都返回 {ok, detail}, 绝不抛到外面 ----------
  const impl = {
    async follow (a, gen) {
      const e0 = bot.players[a.player] && bot.players[a.player].entity
      if (!e0) return { ok: false, detail: `看不到玩家 ${a.player}, 太远了` }
      // 拟人跟随: 站位带随机偏移(距离/侧偏, 约30秒换一个), 疾跑延迟+贴近减速;
      // 玩家站定4秒后走到侧后方站位点, 不站正后方一条线; 玩家一动立刻恢复动态跟随
      let seed = Date.now() % 100000
      let off = a.distance ? { range: a.distance, angle: 0 } : followOffset(seed)
      off.at = Date.now()
      let goalKey = ''
      let movingSince = null
      let playerAnchor = null; let playerStillSince = Date.now(); let standKey = ''
      try {
        while (gen === generation) {
          const e = bot.players[a.player] && bot.players[a.player].entity
          if (!e) { await sleep(500); continue } // 玩家暂时看不见先等, 不报假失败
          const d = e.position.distanceTo(pos())
          if (!a.distance && Date.now() - (off.at || 0) > 30000) {
            off = followOffset(++seed); off.at = Date.now()
          }
          if (!playerAnchor || e.position.distanceTo(playerAnchor) > 1.5) {
            playerAnchor = e.position.clone(); playerStillSince = Date.now(); standKey = ''
          }
          const playerStill = Date.now() - playerStillSince > 4000
          let key
          if (playerStill && d < 6) {
            const sp = followStandPoint(e.position, e.yaw, off)
            key = `stand:${Math.round(sp.x)},${Math.round(sp.z)}`
            if (key !== standKey) {
              standKey = key
              bot.pathfinder.setGoal(new (goals().GoalNear)(sp.x, sp.y, sp.z, 1))
            }
          } else {
            key = `follow:${e.id}:${off.range.toFixed(2)}`
            if (key !== goalKey) bot.pathfinder.setGoal(new (goals().GoalFollow)(e, off.range), true)
          }
          goalKey = key
          if (d > off.range + 0.5) { if (!movingSince) movingSince = Date.now() } else movingSince = null
          setSprintAllowed(sprintDecision({ dist: d - off.range,
            movingMs: movingSince ? Date.now() - movingSince : 0, food: bot.food }).sprint)
          if (recordingRoute) recordWaypoint()
          await sleep(300)
        }
      } finally { setSprintAllowed(true) }
      return { ok: true, detail: '跟随结束' }
    },
    async come (a, gen) {
      // 动态跟随到玩家身边(玩家会动, 静态坐标会卡住报假失败), 到3格内算到达
      // 目标只设一次(dynamic自动跟玩家动, 不每800ms重置路径打顿); 疾跑延迟+到点减速
      const t0 = Date.now()
      let goalFor = null; let movingSince = null
      try {
        while (gen === generation && Date.now() - t0 < 90000) {
          const e = bot.players[a.player] && bot.players[a.player].entity
          if (!e) return { ok: false, detail: `看不到玩家 ${a.player}, 请他发坐标我寻路过去` }
          const d = e.position.distanceTo(pos())
          if (d <= 3) { try { bot.pathfinder.setGoal(null) } catch {}; return { ok: true, detail: `已到 ${a.player} 身边(${d.toFixed(1)}格)` } }
          if (goalFor !== e.id) { goalFor = e.id; bot.pathfinder.setGoal(new (goals().GoalFollow)(e, 2), true) }
          if (!movingSince) movingSince = Date.now()
          setSprintAllowed(sprintDecision({ dist: d - 2, movingMs: Date.now() - movingSince, food: bot.food }).sprint)
          await sleep(300)
        }
      } finally { setSprintAllowed(true) }
      const e2 = bot.players[a.player] && bot.players[a.player].entity
      return { ok: false, detail: `过来超时, 离 ${a.player} 还有 ${e2 ? e2.position.distanceTo(pos()).toFixed(1) : '?'} 格, 可能被地形挡住` }
    },
    async goto (a, gen) { return gotoNear(+a.x, +a.y, +a.z, a.range || 1, gen, a.timeoutMs || 300000) },
    async collect (a, gen) {
      // 家里允许挖掉自己建错/放错方块修缮; 禁止在家里开矿洞乱挖地基/破坏玩家建筑
      if (/(^stone$|_ore$|deepslate|cobblestone)/.test(a.block) && protectedZone()) {
        const leave = await leaveProtectedZone(gen)
        if (!leave.ok) return { ok: false, detail: `家/基地保护区内禁止开矿洞乱挖地基: ${leave.detail}` }
        log('[collect] ' + leave.detail)
      }
      const want = Math.min(a.count || 8, 64)
      const dropName = DROP_OF[a.block] || a.block
      const invCount = () => bot.inventory.items().filter(i => i.name === dropName).reduce((s, i) => s + i.count, 0)
      const startCount = invCount()
      let digs = 0
      const dugSpots = []
      const id = bot.registry.blocksByName[a.block] && bot.registry.blocksByName[a.block].id
      if (id == null) return { ok: false, detail: `不认识方块 ${a.block}` }
      const blacklist = new Set(); const triedMove = new Set(); let protectedLogged=false; let gotoFails=0
      let searchStep = 0; let rounds = 0
      const pickupDrops = async () => {
        for (let t = 0; t < 6 && gen === generation && invCount() - startCount < want; t++) {
          const drops = Object.values(bot.entities || {})
            .filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(pos()) < 24)
            .sort((e1, e2) => e1.position.distanceTo(pos()) - e2.position.distanceTo(pos()))
          if (!drops.length) break
          const dp = drops[0].position
          if (dp.distanceTo(pos()) > 1.6) await gotoNear(dp.x, dp.y, dp.z, 1, gen, 6000)
          else { try { await bot.lookAt(dp.offset(0, 0.3, 0), true) } catch {}; bot.setControlState('forward', true); await sleep(450); bot.clearControlStates() }
          await sleep(200)
        }
      }
      const searchDirs = [[-Math.sin(bot.entity.yaw), -Math.cos(bot.entity.yaw)],
        [-Math.cos(bot.entity.yaw), Math.sin(bot.entity.yaw)],
        [Math.sin(bot.entity.yaw), Math.cos(bot.entity.yaw)],
        [Math.cos(bot.entity.yaw), -Math.sin(bot.entity.yaw)]]
      // 连挖一批再统一捡: 逐块走过去捡掉落是挖矿停滞大头, 掉落物在脚边会自动吸
      // 只认背包到账: 掉落没捡到就补挖(最多多挖12), 不拿 digs 冒充收集成功
      while (invCount() - startCount < want && digs < want + 12 && gen === generation && ++rounds < 300) { await sleep(30) // 防无进展空转
        const feet = pos().floored()
        const exposed = p => dryExposedTarget([[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].map(([dx,dy,dz]) => {
          const b = bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz))
          return b ? b.name : 'air'
        })) // 石矿只挖干露头: 邻水/水下直接跳过, 不追进水里卡住
        const found = bot.findBlocks({ matching: id, maxDistance: collectSearchRadius(a.block), count: 64 }) // 矿石16只找近处暴露面不透视埋藏矿, 非矿石32不跑太远
          .filter(p => !blacklist.has(p.toString()))
          .filter(p => !(p.x === feet.x && p.z === feet.z && p.y >= feet.y - 1 && p.y <= feet.y + 1))
          .filter(p => p.y <= feet.y + 2)
          // 家园意识: 家/营地周边32格不挖石矿不砍树, 不破坏家园
          .filter(p => !/(^stone$|_ore$|deepslate|cobblestone|_log$|_wood$)/.test(a.block) || !protectedZone(p))
          // 石头/矿石只挖露头的(邻格有空气): 地下埋着的石寻路会钻地卡死乱挖土(监测教训)
          .filter(p => !/(stone|deepslate|cobblestone|_ore$|granite|diorite|andesite|tuff)/.test(a.block) || exposed(p))
          // P0-2 保护区/人造密集区目标直接跳过(村庄/玩家基地不拆不挖农田)
          .filter(p => { const pr = isProtected(p, a.block); if (pr.protected && !protectedLogged) { protectedLogged=true; log(`[collect] 跳过保护区目标 ${a.block}: ${pr.reason} (同批只报一次)`) } return !pr.protected })
        if (!found.length) {
          // 附近没有就移动搜索(区块没加载/目标稀疏), 不原地报错罚站; 四个方向都扫, 走不动换方向
          // 监测教训: 树冠上露头石挖完后同位置连败十几次, 只扫2方向且不看goto结果=原地死循环
          if (searchStep >= 4 || digs > 0) break
          const [dx, dz] = searchDirs[searchStep++]
          const p = pos()
          log(`[skill] 附近没 ${a.block}, 移动搜索第${searchStep}个方向(24格)`)
          const mv = await gotoNear(p.x + dx * 24, p.y, p.z + dz * 24, 2, gen, 45000)
          log(`[skill] 移动搜索第${searchStep}方向结果 ok=${mv.ok} ${mv.detail || ''} 现位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}`)
          continue
        }
        found.sort((p1, p2) => p1.distanceTo(pos()) - p2.distanceTo(pos()))
        let dugThisRound = false
        for (const target of found) {
          if (invCount() - startCount >= want || digs >= want + 12 || gen !== generation) break
          if (target.distanceTo(pos()) > 3.2) continue // 贴近再挖, 远挖掉落吸不到(实测挖45到账11)
          const blk = bot.blockAt(target)
          if (!blk || blk.type !== id || !bot.canDigBlock(blk)) { blacklist.add(target.toString()); continue }
          if (!digLineClear(bot.entity.position.offset(0, 1.62, 0), target, (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return b && b.boundingBox === 'block' && !/_leaves$|vine/.test(b.name) })) {
            if (triedMove.has(target.toString())) { blacklist.add(target.toString()); continue }
            triedMove.add(target.toString())
            log(`[collect] ${a.block}@${target} 隔着方块, 绕过去再挖`)
            await gotoNear(target.x, target.y, target.z, 2, gen, 20000)
            continue
          }
          // digTimeout 内做面中心射线视线检查: 隔墙不挖, 绕过去或换目标
          try {
            const tool = await equipBestTool(blk)
            if (!tool && /stone|ore|deepslate|cobblestone/.test(blk.name)) {
              log('[tool] 没镐不空手挖石, 先合成木镐')
              const made = await impl.craft({ item: 'wooden_pickaxe', count: 1 }, gen)
              if (!made.ok) { blacklist.add(target.toString()); continue }
              await equipBestTool(blk)
            }
            await digTimeout(blk, /(_log|_wood)$/.test(blk.name) ? 'collect_log' : /(_ore|stone|deepslate|cobblestone)/.test(blk.name) ? 'collect_stone' : 'collect')
            digs++; dugThisRound = true; dugSpots.push(target.clone ? target.clone() : target)
            await sleep(60)
            if (digs % 6 === 0 && invCount() - startCount < digs - 3) await pickupDrops() // 掉落落后就先捡, 不越挖越丢
          } catch (e) {
            if (/隔着方块/.test(e.message) && !triedMove.has(target.toString())) {
              // 隔墙不挖: 绕到目标边上能看见的位置再重试一次, 还不行换目标
              triedMove.add(target.toString())
              log(`[collect] ${a.block}@${target} 隔着方块, 绕过去再挖`)
              await gotoNear(target.x, target.y, target.z, 2, gen, 20000)
            } else blacklist.add(target.toString())
          }
        }
        if (dugThisRound) continue
        // 够得着的挖完了, 走到最近一簇边上继续连挖
        const target = found.find(p => !blacklist.has(p.toString()))
        if (!target) break
        const go = await gotoNear(target.x, Math.max(target.y, Math.floor(pos().y) - 2), target.z, 2, gen, Math.min(60000, 15000 + target.distanceTo(pos()) * 1200)) // 不可达不耗60秒
        if (!go.ok) { gotoFails++; let n=0; for (const q of found) if (Math.hypot(q.x-target.x,q.z-target.z)<=10 && Math.abs(q.y-target.y)<=6) { blacklist.add(q.toString()); n++ }
          log(`[collect] 目标簇不可达, 整簇拉黑${n}个换方向 (连续失败${gotoFails})`)
          if (gotoFails>=3 && !digs) { if (searchStep<2) { const [dx,dz]=searchDirs[searchStep++]; await gotoNear(pos().x+dx*16,pos().y,pos().z+dz*16,2,gen,30000); gotoFails=0; continue } break } } else gotoFails=0
      }

      // 砍树砍全: 主干+3x3树枝原木全扫, 够不着垫高(原木也能垫)砍完, 拆垫捡回, 还剩就报失败不假装砍完
      let treeRemaining = 0; const treeRemainSet = new Set()
      if (/(_log|_wood)$/.test(a.block) && digs > 0 && gen === generation) {
        const cols = [...new Map(dugSpots.map(p2 => [p2.x + ',' + p2.z, p2])).values()]
        for (const col of cols) {
          const baseY = Math.min(...dugSpots.filter(p2 => p2.x === col.x && p2.z === col.z).map(p2 => p2.y))
          for (let attempt = 0; attempt < 6 && gen === generation; attempt++) {
            const remaining = []
            for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++)
              for (let y = baseY; y <= baseY + 16; y++) {
                const b = bot.blockAt(new Vec3(col.x + dx, y, col.z + dz))
                if (b && /(_log|_wood)$/.test(b.name)) remaining.push(b)
              }
            remaining.sort((x, y) => x.position.y - y.position.y)
            if (!remaining.length) break
            const top = remaining[remaining.length - 1]
            log(`[collect] 整树砍完: ${col.x},${col.z} 还剩${remaining.length}原木最高y=${top.position.y}, 垫高上去砍(第${attempt + 1}轮)`)
            const sides = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]
            const [sdx, sdz] = sides[attempt % sides.length] // 一侧够不着换一侧垫高, 不只砍下面两格就走
            await gotoNear(col.x + sdx, Math.min(pos().y, baseY), col.z + sdz, 0, gen, 20000)
            // 先清挡路树叶(主干柱1格内), 防高处原木隔叶挖失败
            for (const b of remaining) {
              const leaf = bot.blockAt(b.position.offset(1, 0, 0))
              if (leaf && /_leaves$/.test(leaf.name) && leaf.position.distanceTo(pos()) <= 4.2) {
                try { await equipBestTool(leaf); await digTimeout(leaf, 'collect') } catch {}
              }
            }
            const need = Math.max(0, top.position.y - Math.floor(pos().y) - 2)
            let placedCol = null; let placedN = 0
            if (need > 0) {
              const pr = await impl.pillar({ height: Math.min(need, 12) }, gen)
              placedN = pr.placed || 0; placedCol = pr.column
              if (!pr.ok) log('[collect] 垫高失败: ' + pr.detail + ', 改地面够得着先砍')
            }
            let dugHigh = 0
            for (const b of remaining) {
              const cur = bot.blockAt(b.position)
              if (cur && /(_log|_wood)$/.test(cur.name) && cur.position.distanceTo(pos()) <= 4.6) {
                try { await equipBestTool(cur); await digTimeout(cur, 'collect_log'); digs++; dugHigh++ } catch (e) { log('[collect] 高处原木挖失败 ' + e.message) }
              }
            }
            log(`[collect] 整树本轮砍掉${dugHigh}/${remaining.length} 垫高${placedN}格`)
            // 拆垫高: 站柱顶逐格挖脚下垫块下降, 捡回不留柱子(原木垫块也拆)
            if (placedCol && placedN > 0) {
              for (let i = 0; i < placedN + 2 && gen === generation; i++) {
                const below = bot.blockAt(pos().floored().offset(0, -1, 0))
                if (!below || ['air', 'cave_air', 'grass_block'].includes(below.name)) break
                if (below.position.y < baseY - 1) break
                // 挖掉脚下垫块前查落点: 下方落差>3/岩浆就不拆, 停柱顶等脱困, 不自由落体
                const under = landingVerdictAt(pos().floored().offset(0, -1, 0), { maxHeightDiff: 2 }) // 挖后下落=heightDiff+1<=3无摔伤
                if (!under.verdict.ok) { log(`[collect] 拆垫下方落点不安全(${under.verdict.reason}), 停拆不自由落体`); break }
                try { await equipBestTool(below); await digTimeout(below, 'repair'); await sleep(400) } catch { break }
              }
              log('[collect] 垫高方块已拆掉捡回, 不留柱子')
              await pickupDrops().catch(() => {})
            }
            if (!dugHigh && need > 0 && !placedN && attempt >= 2) break // 多侧都垫不上去才如实报剩余
          }
          // 复查剩余
          for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++)
            for (let y = baseY; y <= baseY + 16; y++) {
              const b = bot.blockAt(new Vec3(col.x + dx, y, col.z + dz))
              if (b && /(_log|_wood)$/.test(b.name)) treeRemainSet.add(`${col.x + dx},${y},${col.z + dz}`)
            }
          treeRemaining = treeRemainSet.size // 2x2粗树多柱扫描去重, 不重复计数假报剩余
          log(`[collect] 整树复查 ${col.x},${col.z} 剩余原木${treeRemaining}`)
        }
      }
      // 统一捡掉落: 先等脚边自动吸, 还差的才走过去捡掉落物实体
      await sleep(800)
      for (let tries = 0; tries < 14 && gen === generation && invCount() - startCount < want; tries++) {
        const drops = Object.values(bot.entities || {})
          .filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(pos()) < 32)
          .sort((e1, e2) => e1.position.distanceTo(pos()) - e2.position.distanceTo(pos()))
        if (!drops.length) {
          // 掉落实体没刷出来/已消失: 回最近挖点站一会儿吸, 还不够就报到账不足让上层按缺口重挖
          const spot = dugSpots[dugSpots.length - 1]
          if (!spot || tries > 1) break
          await gotoNear(spot.x, spot.y, spot.z, 1, gen, 8000)
          await sleep(700)
          continue
        }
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
      const treeNote = /(_log|_wood)$/.test(a.block) ? (treeRemaining ? ` 整树还剩${treeRemaining}原木未砍完` : ' 整树已砍全无悬空') : ''
      return { ok: got >= want && !treeRemaining,
        detail: (got >= want ? `收集 ${a.block} 到账${got}/${want}` : `收集 ${a.block} 到账不足 ${got}/${want}(挖了${digs}块掉落没捡全, 按缺口重挖)`) + treeNote }
    },
    async mine_system (a, gen) {
      // P0-1 真人矿井: 补给门槛->固定入口->阶梯->主巷分支->只挖暴露面->收工回家
      const ore = a.ore || a.block || 'coal_ore'; const count = a.count || 4
      const gate = mineSupplyGate(invMap(), { freeSlots: freeSlots(), pickDurabilityPct: pickDurabilityPct() })
      if (!gate.ok) {
        const mem = loadMemory(); const home = (mem.home && mem.home.x != null) ? mem.home : null
        if (home) await gotoNear(home.x, home.y != null ? home.y : pos().y, home.z, 2, gen, 180000)
        return { ok: false, detail: gate.reason }
      }
      const targetY = /diamond|redstone/.test(ore) ? -54 : /gold/.test(ore) ? -16 : /iron/.test(ore) ? 16 : /coal/.test(ore) ? 48 : 16
      const plan = mineEntrancePlan(loadMemory(), pos())
      const ent = plan.entrance
      if (plan.action === 'establish') {
        chatIfPlayers(`我去 ${ent.x},${ent.z} 开固定矿井入口挖矿, 家门口不挖`, { key: 'mine-entrance' })
        log('[mine] ' + plan.reason)
      }
      if (Math.hypot(ent.x - pos().x, ent.z - pos().z) > 3) {
        const go = await gotoNear(ent.x, ent.y != null ? ent.y : pos().y, ent.z, 2, gen, 240000)
        if (!go.ok) return { ok: false, detail: `去固定矿井入口失败: ${go.detail}, 不随地开洞` }
      }
      const mem = loadMemory()
      const entrance = { x: Math.floor(pos().x), y: Math.floor(pos().y), z: Math.floor(pos().z), dimension: dimensionNow() || 'overworld' }
      if (!mem.mine || !mem.mine.entrance) ensureMineRegistry(mem, entrance, targetY); else mem.mine.targetY = targetY
      if (!Array.isArray(mem.places)) mem.places = []
      if (!mem.places.some(pl => pl && pl.category === 'mine' && /人工矿井/.test(pl.name || '')))
        mem.places.push({ name: '人工矿井入口', x: entrance.x, y: entrance.y, z: entrance.z, category: 'mine', note: '固定矿井入口阶梯主巷分支', at: new Date().toISOString() })
      saveMemory(mem)
      // 入口附近暴露矿先挖(洞穴可见/露天), 不透视
      const surface = await impl.collect({ block: ore, count }, gen)
      if (surface.ok) return surface
      if (Math.floor(pos().y) > targetY) {
        const stair = await digStaircase(targetY, gen)
        if (!stair.ok) return stair
        log('[mine] ' + stair.detail)
      }
      const r2 = await impl.collect({ block: ore, count }, gen)
      if (r2.ok) {
        if (/diamond|emerald|gold/.test(ore)) { const back = await returnFromMine(gen, '贵重矿到手'); return { ok: true, detail: r2.detail + '; ' + back.detail } }
        return r2
      }
      return fishboneTunnel(ore, count, gen)
    },
    async mine (a, gen) { return impl.mine_system(a, gen) },
    async craft (a, gen) {
      const item = bot.registry.itemsByName[a.item]
      if (!item) return { ok: false, detail: `不认识物品 ${a.item}` }
      const count = Math.min(a.count || 1, 64)
      let recipes = bot.recipesFor(item.id, null, 1, null)
      let table = null
      let placedTableSpot = null
      if (!recipes.length) { // 需要工作台: 先复用附近已有工作台, 没有才放一个, 用完挖回
        const tableId = bot.registry.blocksByName.crafting_table.id
        let found = bot.findBlock({ matching: tableId, maxDistance: 32 })
        if (found && found.position.distanceTo(pos()) > 4) {
          const go = await gotoNear(found.position.x, found.position.y, found.position.z, 2, gen, 30000)
          // 附近已有工作台绝不放第二个: 走不过去就报错换位置重试, 不连续放两个
          if (!go.ok && found.position.distanceTo(pos()) > 4) return { ok: false, detail: `附近已有工作台在${found.position.x},${found.position.y},${found.position.z}但走不过去, 不放第二个, 换个位置再合成` }
        }
        if (found) log(`[craft] 复用附近工作台 ${found.position.x},${found.position.y},${found.position.z}`)
        if (!found && invCount('crafting_table') === 0 && a.item !== 'crafting_table') {
          // 没工作台先自己做一个再放: 木板够直接做, 只有原木先合木板(有圆石19木板29还报没工作台烤不了肉教训)
          const invNow = Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
          const tp = craftTablePlan(invNow, a.item)
          if (tp.action === 'craft_planks') {
            const pr = await impl.craft({ item: tp.log.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 8 }, gen)
            log('[craft] 没工作台先合木板: ' + pr.detail)
          }
          const invNow2 = Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
          if (craftTablePlan(invNow2, a.item).action === 'craft_table') {
            const tr = await impl.craft({ item: 'crafting_table', count: 1 }, gen)
            log('[craft] 没工作台先做一个带身上: ' + tr.detail)
          }
        }
        if (!found && invCount('crafting_table') > 0) {
          const tried = new Set()
          for (let i = 0; i < 6 && !found && gen === generation; i++) {
            const spot = await findSafePlaceSpot(gen, tried)
            if (!spot) break
            tried.add(`${spot.x},${spot.y},${spot.z}`)
            const placed = await placeBlockAt(spot, 'crafting_table')
            log(`[craft] 放工作台 ${placed.ok ? placed.detail : '失败:' + placed.detail}`)
            if (placed.ok) { found = bot.blockAt(spot); placedTableSpot = spot }
            else await sleep(400)
          }
          // 地下洞穴兜底: 安全点找不到就贴身四邻放(工作台不需要头顶空间), 不因放位失败合成不了木镐
          if (!found) {
            const feet = pos().floored()
            for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]) {
              const spot = feet.offset(dx, 0, dz)
              const here = bot.blockAt(spot); const below = bot.blockAt(spot.offset(0, -1, 0))
              if (!here || !['air', 'cave_air', 'water'].includes(here.name)) continue // 水下洞穴贴身放台: 水格可被工作台替换, 下面有实地即可
              if (!below || below.boundingBox !== 'block') continue
              const placed = await placeBlockAt(spot, 'crafting_table')
              log(`[craft] 贴身放工作台 ${placed.ok ? placed.detail : '失败:' + placed.detail}`)
              if (placed.ok) { found = bot.blockAt(spot); placedTableSpot = spot; break }
            }
          }
        }
        table = found || null
        recipes = bot.recipesFor(item.id, null, 1, table)
      }
      if (!recipes.length && !/_planks$/.test(a.item)) {
        // 前置补料: 有原木没木板先合木板再查(验收: 木棍合成吃掉木板后木镐报材料不够,
        // 背包明明有4原木却不自己合板); 只补一轮防递归死循环
        const logItem = bot.inventory.items().find(i => /(_log|_wood|_stem|_hyphae)$/.test(i.name))
        const plankCount = bot.inventory.items().filter(i => /_planks$/.test(i.name)).reduce((n, i) => n + i.count, 0)
        if (logItem && plankCount < 3) {
          const pr = await impl.craft({ item: logItem.name.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 12 }, gen)
          log('[craft] 前置补木板: ' + pr.detail)
          recipes = bot.recipesFor(item.id, null, 1, table)
        }
      }
      if (!recipes.length) {
        if (placedTableSpot) await reclaimBlock(placedTableSpot, 'crafting_table')
        return { ok: false, detail: `材料不够或没工作台, 合成不了 ${a.item}` }
      }
      const perCraft = (recipes[0].result && recipes[0].result.count) || 1
      let times = Math.ceil(count / perCraft)
      while (times > 1 && !bot.recipesFor(item.id, null, times, table).length) times--
      try {
        const beforeCount = invCount(a.item)
        // 逐次单合: bot.craft(recipes, times) 多次一调用偶发 updateSlot 超时且部分
        // 到账(隔离验收木棍三轮两现); 单合循环+超时关窗重试, 按到账数收工不重复合
        for (let attempt = 0; attempt < times + 2; attempt++) {
          if (invCount(a.item) - beforeCount >= times * perCraft) break
          try {
            await bot.craft(recipes[0], 1, table)
          } catch (e1) {
            if (!/updateSlot/.test(e1.message)) throw e1
            log('[craft] updateSlot 超时, 关窗后继续单合: ' + e1.message)
            try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch {}
            await sleep(1000)
          }
          await sleep(300)
        }
        await sleep(600)
        if (placedTableSpot) { log('[craft] 工作台保留共用, 批量合成完再挖回'); scheduleTableReclaim(placedTableSpot) }
        const gained = invCount(a.item) - beforeCount
        if (gained <= 0) return { ok: false, detail: `合成 ${a.item} 未到账(背包无增加), 不报假成功` }
        return { ok: true, detail: `合成 ${a.item} x${gained} 已到账` }
      } catch (e) {
        if (placedTableSpot) scheduleTableReclaim(placedTableSpot)
        return { ok: false, detail: '合成失败: ' + e.message }
      }
    },
    async fight (a, gen) {
      const t0 = Date.now(); let following = null; let bestDist = 999; let bestAt = Date.now()
      await equipBestArmor('战斗前'); await equipWeapon()
      while (gen === generation && Date.now() - t0 < 60000) {
        if (bot.health <= 8) return impl.flee(a, gen) // 血低撤退保命
        const hs = Object.values(bot.entities || {}).filter(e => e && HOSTILES.has(e.name) && e.position && e.position.distanceTo(pos()) <= 16)
          .map(e => ({ name: e.name, dist: e.position.distanceTo(pos()), e }))
        const decision = combatDecision({ hostiles: hs, hp: bot.health,
          hasSword: bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_sword$/.test(i.name)),
          hasBow: bot.inventory.items().some(i => i.name === 'bow') && bot.inventory.items().some(i => i.name === 'arrow'),
          hasShield: bot.inventory.items().some(i => i.name === 'shield') })
        log(`[fight] 判断 ${decision.act}: ${decision.reason}`)
        if (decision.act === 'none') return { ok: true, detail: '附近没怪了' }
        if (decision.act === 'flee') return impl.flee(a, gen)
        const target = nearestHostile(16)
        if (!target) return { ok: true, detail: '附近没怪了' }
        { const dNow = target.position.distanceTo(pos())
          if (dNow < bestDist - 0.5) { bestDist = dNow; bestAt = Date.now() }
          else if (dNow > 3.5 && Date.now() - bestAt > 8000) { log('[fight] 怪够不着8秒没接近, 撤退不空转'); bot.pathfinder.setGoal(null); return impl.flee(a, gen) } }
        if (decision.act === 'bow') {
          // 苦力怕弓箭风筝: 保持8格以上, 拉弓射, 近了后退不贴身
          const bow = bot.inventory.items().find(i => i.name === 'bow')
          try {
            await bot.equip(bow, 'hand')
            await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true)
            if (target.position.distanceTo(pos()) < 8) { bot.setControlState('back', true); bot.setControlState('sprint', true); await sleep(700); bot.clearControlStates() }
            bot.activateItem(); await sleep(1100); bot.deactivateItem()
            log('[fight] 弓箭射苦力怕, 不贴身')
          } catch {}
          await equipWeapon()
          continue
        }
        try { await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true) } catch {}
        // 打骷髅技巧: 举盾挡箭+之字走位躲箭+贴身近战+找掩体; 没盾血低撤退
        if (/skeleton|stray/.test(target.name) && target.position.distanceTo(pos()) > 3) {
          const shield = bot.inventory.items().find(i => i.name === 'shield')
          if (!shield && bot.health < 14) { log('[fight] 没盾血低打骷髅, 撤退找掩体'); return impl.flee(a, gen) }
          if (shield) {
            try { await bot.equip(shield, 'off-hand'); bot.activateItem(true); log('[fight] 举盾挡箭接近骷髅') } catch {}
          }
          // 之字走位: 朝目标前进同时左右横移, 箭难命中; 附近有墙/树先贴掩体侧
          const tp = target.position
          const zig = Math.floor(Date.now() / 700) % 2 === 0 ? 'left' : 'right'
          bot.clearControlStates()
          bot.setControlState('forward', true); bot.setControlState('sprint', true); bot.setControlState(zig, true)
          await sleep(650); bot.clearControlStates()
          try { bot.deactivateItem() } catch {}
          await equipWeapon()
          continue
        }
        if (target.position.distanceTo(pos()) > 3) {
          if (following !== target) {
            bot.pathfinder.setGoal(new (goals().GoalFollow)(target, 2), true)
            following = target
          }
          await sleep(400)
        } else {
          bot.pathfinder.setGoal(null); following = null
          await critAttack(target) // 跳劈暴击+绕圈走位
        }
      }
      return { ok: true, detail: '战斗结束' }
    },
    async flee (a, gen) {
      // 夜里逃脱: 8方向扫坑/岩浆/所有怪距离, 跑完按安全距离验收, 不够再第二段横移拉开
      const startPos = pos().clone ? pos().clone() : pos()
      const hp0 = bot.health
      const pitDepth = (x, y, z) => { // 返回 {heightDiff, verdict}: 采样列落点生死判断
        const r = landingVerdictAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)), { maxScan: 16 })
        return r
      }
      const hostiles = () => Object.values(bot.entities || {})
        .filter(e => e && HOSTILES.has(e.name) && e.position && e.position.distanceTo(pos()) < 32)
      const nearestDist = () => {
        const hs = hostiles()
        return hs.length ? Math.min(...hs.map(e => e.position.distanceTo(pos()))) : 999
      }
      const pickDirection = (from, excludeAng) => {
        let best = null
        for (let i = 0; i < 16; i++) {
          const ang = i * Math.PI / 8
          if (excludeAng != null && Math.abs(((ang - excludeAng + Math.PI * 3) % (Math.PI * 2)) - Math.PI) < 0.4) continue
          const dx = Math.cos(ang), dz = Math.sin(ang)
          let score = 0
          for (let d = 2; d <= 20; d += 2) {
            const r = pitDepth(from.x + dx * d, from.y, from.z + dz * d)
            if (!r.verdict.ok) score -= 1000 // 悬崖/岩浆/摔死高度: 这方向等于跳崖自杀, 硬排除(全方向都致命才选最不坏)
            else if (r.heightDiff >= 3) score -= 60
            else if (r.heightDiff >= 2) score -= 15
            else if (r.landing === 'water') score -= 20 // 下水减速易被追上, 能绕岸不下水
          }
          const ex = from.x + dx * 20, ez = from.z + dz * 20
          for (const e of hostiles()) score += Math.min(32, Math.hypot(ex - e.position.x, ez - e.position.z)) * 2
          // P1-1 flee优先往家方向(家在64格内): 朝家跑有墙有床有箱子, 不背向乱跑
          const homeF = homeStatus(loadMemory())
          if (homeF.hasHome && Math.hypot(homeF.x - from.x, homeF.z - from.z) <= 64) {
            score -= Math.hypot(ex - homeF.x, ez - homeF.z) * 1.5
          }
          if (!best || score > best.score) best = { dx, dz, ang, score }
        }
        return best
      }
      applyMovements(10, true) // 逃跑关跑酷、限下落绕坑
      let lastAng = null; let legs = 0
      try {
        while (gen === generation && legs < 2) {
          legs++
          const from = pos()
          const best = pickDirection(from, legs > 1 ? lastAng : null)
          lastAng = best.ang
          const away = from.offset(best.dx * 20, 0, best.dz * 20)
          log(`[flee] 第${legs}段 无坑方向 score=${Math.round(best.score)} 目标 ${Math.round(away.x)},${Math.round(away.z)} 最近怪${nearestDist() === 999 ? '无' : nearestDist().toFixed(1) + '格'}`)
          bot.setControlState('sprint', true)
          await gotoNear(away.x, away.y, away.z, 2, gen, 30000)
          bot.setControlState('sprint', false)
          if (nearestDist() >= 14) break
          await sleep(300)
        }
      } finally {
        try { bot.setControlState('sprint', false) } catch {}
        applyMovements()
      }
      const moved = Math.hypot(pos().x - startPos.x, pos().z - startPos.z)
      const nd = nearestDist()
      const safe = nd >= 14 || (nd >= 10 && moved >= 14)
      return { ok: safe,
        detail: safe
          ? `已逃到安全距离: 移动${moved.toFixed(1)}格 最近怪${nd === 999 ? '无' : nd.toFixed(1) + '格'} 血${Math.round(hp0)}->${Math.round(bot.health)}`
          : `逃跑未拉开: 移动${moved.toFixed(1)}格 最近怪${nd.toFixed(1)}格 血${Math.round(bot.health)}, 换方向继续逃/躲` }
    },
    async equip () { const worn = await equipBestArmor('指令'); return { ok: true, detail: worn.length ? '已穿上 ' + worn.join(',') : '已是最好盔甲, 无需更换' } },
    async eat () {
      // 饥饿满/饱和度够回血就不吃不浪费, 回血期间干活不傻站拿食物等
      if (bot.food >= 20) return { ok: true, detail: `饥饿已满${bot.food}饱和度${bot.foodSaturation ?? '?'}，不吃东西浪费，边干活边回血` }
      if (bot.food >= 18 && (bot.foodSaturation == null || bot.foodSaturation > 0) && bot.health < 20)
        return { ok: true, detail: `饥饿${bot.food}饱和度${bot.foodSaturation ?? '?'}够自动回血，不吃，边干活边回血` }
      const items = bot.inventory.items().filter(i => FOODS.includes(i.name))
      // 生肉留着烤熟做储备, 不直接吃(生羊肉消失根因); 只有饿到<=6且没别的才吃生肉应急
      const RAW = /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/
      // 储备与进食分开: 熟食储备线16不随便吃, 先吃采摘食物/超出储备的熟食; 紧急(饥饿<=6或血<=8)才动储备
      const cookedTotal = items.filter(i => COOKED_RE.test(i.name)).reduce((x, i) => x + i.count, 0)
      const emergency = bot.food <= 10 || bot.health <= 8 || (bot.health < 16 && bot.food < 18) // 饿/残血就吃储备回血, 吃完从食物箱补, 不守储备饿着
      const food = items.find(i => !COOKED_RE.test(i.name) && !RAW.test(i.name)) ||
        (cookedTotal > 16 || emergency ? items.find(i => COOKED_RE.test(i.name)) : null) ||
        (bot.food <= 6 ? items.find(i => RAW.test(i.name)) : null)
      if (!food && cookedTotal > 0 && !emergency) return { ok: false, detail: `熟食${cookedTotal}是储备线16内, 不吃储备; 先采摘/打猎补进食缓冲` }
      if (!food) return { ok: false, detail: '背包里没吃的' }
      try { await bot.equip(food, 'hand'); await bot.consume(); return { ok: true, detail: `吃了 ${food.name}, 饥饿 ${bot.food}` } }
      catch (e) { return { ok: false, detail: '吃东西失败: ' + e.message } }
    },
    async sleep (a, gen) {
      // 夜里放床睡觉跳夜+设重生点; 全员睡觉才跳夜, 有玩家在线先聊天确认
      if (pos().y < 55) return { ok: false, detail: `地下 y=${Math.round(pos().y)} 不放床不睡觉, 先回地面再睡(防重生点设洞里)` }
      const night = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
      if (!night) return { ok: false, detail: '还没到夜晚, 白天睡不了' }
      const others = Object.keys(bot.players || {}).filter(n => n !== bot.username)
      if (others.length && !a.confirmed) {
        if (Date.now() - (impl._lastSleepAsk || 0) < 600000) return { ok: false, detail: '10分钟内已问过玩家是否睡觉, 等确认中先躲着不重复问' }
        impl._lastSleepAsk = Date.now()
        chatIfPlayers(['天黑了, 我想睡一觉跳夜, 你们睡吗?', '我放床了, 一起睡跳过晚上吧', '夜里怪多, 睡一觉天亮再干活?'][Math.floor(Math.random() * 3)], { key: 'sleep-ask' })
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
      // P1-1 睡觉优先回家的床: 家在128格内先go_home, 野外临时床只作回不去的例外
      const homeS = homeStatus(loadMemory())
      const homeDistS = homeS.hasHome ? Math.hypot(homeS.x - pos().x, homeS.z - pos().z) : 999
      if (homeS.hasHome && homeDistS > 8 && homeDistS <= 128 && !a.atHome) {
        const gr = await impl.go_home({ reason: '夜里回家的床睡觉', sleep: true }, gen)
        if (gr.ok) return gr
        log('[sleep] 回家失败改野外临时床: ' + gr.detail)
      }
      let bed = null
      if (homeS.bed) {
        const hb = bot.blockAt(new Vec3(homeS.bed.x, homeS.bed.y, homeS.bed.z))
        if (hb && /_bed$/.test(hb.name)) bed = hb
      }
      if (!bed) bed = bot.findBlock({ matching: b => b && b.name && b.name.endsWith('_bed') && b.position && b.position.y >= 55, maxDistance: 32 })
      let placedWildBed = null
      const wildRec = loadMemory().wildBed
      if (bed && wildRec && Math.abs(bed.position.x - wildRec.x) <= 1 && Math.abs(bed.position.z - wildRec.z) <= 1) {
        placedWildBed = bed.position.clone ? bed.position.clone() : bed.position // 上次自己放的野外床, 睡完回收, 不是玩家的床不拆
      }
      if (!bed) {
        const bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
        if (!bedItem) return { ok: false, detail: '背包没床附近也没床, 先收集3羊毛+3木板做床' }
        let placed = false
        let placedFoot = null
        // 床是双格方块: 旧逻辑按单格放, 床头常撞到自己/墙导致放不下(隔离验收实测)。
        // 先按双格放: 脚格在身前2格、头格再往前1格, 两格都空且下面有实地, 朝向对齐方向。
        try {
          await bot.equip(bedItem, 'hand')
          const feet = pos().floored()
          for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            if (placed || gen !== generation) break
            const foot = feet.offset(dx * 2, 0, dz * 2)
            const head = feet.offset(dx * 3, 0, dz * 3)
            const clear = p => ['air', 'cave_air', 'short_grass', 'tall_grass', 'fern', 'snow'].includes(blockNameAt(p))
            const solidBelow = p => { const b = blockNameAt(p.offset(0, -1, 0)); return b && b !== 'air' && !LIQUIDS.has(b) }
            if (!clear(foot) || !clear(head) || !solidBelow(foot) || !solidBelow(head)) continue
            const ref = bot.blockAt(foot.offset(0, -1, 0))
            if (!ref) continue
            try {
              bot.setControlState('sneak', true)
              await bot.lookAt(head.offset(0.5, 0.5, 0.5), true) // 朝向决定床头方向
              await bot.placeBlock(ref, new Vec3(0, 1, 0))
              await sleep(400)
              placed = /_bed$/.test(blockNameAt(foot) || '') || /_bed$/.test(blockNameAt(head) || '')
              if (placed) { placedFoot = /_bed$/.test(blockNameAt(foot) || '') ? foot : head; log(`[sleep] 双格放床成功 ${foot.x},${foot.y},${foot.z} 方向${dx},${dz}`) }
            } catch (e) { log('[sleep] 双格放床失败换方向: ' + e.message) }
            bot.setControlState('sneak', false)
          }
        } catch {}
        const tried = new Set()
        for (let i = 0; i < 6 && !placed && gen === generation; i++) {
          const spot = await findSafePlaceSpot(gen, tried)
          if (!spot) break
          tried.add(`${spot.x},${spot.y},${spot.z}`)
          placed = (await placeBlockAt(spot, bedItem.name)).ok
          if (!placed) await sleep(500)
        }
        bed = (placedFoot && bot.blockAt(placedFoot)) ||
          bot.findBlock({ matching: b => b && b.name && b.name.endsWith('_bed') && b.position, maxDistance: 8 })
        if (!bed || !/_bed$/.test(bed.name || '')) return { ok: false, detail: '床放不下, 换平坦安全处再试' }
        placedWildBed = bed.position.clone ? bed.position.clone() : bed.position // 野外临时床睡完拆掉带走, 不覆盖家的重生点
        { const memW = loadMemory(); memW.wildBed = { x: bed.position.x, y: bed.position.y, z: bed.position.z, at: Date.now() }; saveMemory(memW) } // 中断/重启后也能回来回收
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
        if (placedWildBed) await reclaimWildBed(placedWildBed, gen)
        return { ok: true, detail: skipped
          ? `睡觉跳过夜晚成功(时间${before}->${tod}), 重生点设在床 ${bed.position.x},${bed.position.y},${bed.position.z}`
          : `已睡下设重生点 ${bed.position.x},${bed.position.y},${bed.position.z}, 但没全员睡觉未跳夜, 起床躲着` }
      } catch (e) {
        if (placedWildBed) await reclaimWildBed(placedWildBed, gen) // 睡失败也把自己放的床带走, 不丢地上
        return { ok: false, detail: '睡不了: ' + e.message + '(附近有怪/床被挡)' }
      }
    },
    async build (a, gen) {
      // P1-2 建房: 选址检查+材料白名单数量门禁+完整蓝图入驻+完工验收才标记home; shelter限频登记可拆除回收
      const mem0 = loadMemory()
      if (a && a.dismantle) {
        const sh = (mem0.shelters || []).filter(x => x && !x.dismantled).sort((x, y) => (y.atMs || 0) - (x.atMs || 0))[0]
        if (!sh) return { ok: false, detail: '没有登记的临时遮挡可拆除' }
        let removed = 0
        for (const b of (sh.blocks || []).slice().reverse()) {
          if (gen !== generation) break
          const blk = bot.blockAt(new Vec3(b.x, b.y, b.z))
          if (!blk || blk.name === 'air') continue
          if (blk.position.distanceTo(pos()) > 5) await gotoNear(b.x, b.y, b.z, 3, gen, 30000)
          try { await digTimeout(bot.blockAt(new Vec3(b.x, b.y, b.z)), 'repair'); removed++ } catch {}
        }
        await pickupNearbyDrops(gen)
        const mem = loadMemory()
        const target = (mem.shelters || []).find(x => x && x.atMs === sh.atMs)
        if (target) target.dismantled = true
        saveMemory(mem)
        return { ok: removed > 0, detail: `临时遮挡已拆除回收${removed}块, 材料捡回背包` }
      }
      const gate = buildGate(mem0, a || {})
      if (!gate.ok) return { ok: false, detail: gate.reason }
      const base = pos().floored()
      if (gate.temporary) {
        const sg = shelterGate(mem0, base)
        if (!sg.ok) return { ok: false, detail: sg.reason }
      } else {
        // 选址: 7x5地面样本落差/水/人造密集
        const samples = []
        for (let dx = -3; dx <= 3; dx++) for (let dz = -2; dz <= 2; dz++) {
          let dy = null; let block = 'air'
          for (let y = base.y + 2; y >= base.y - 4; y--) {
            const b = bot.blockAt(base.offset(dx, y - base.y, dz))
            if (b && (b.boundingBox === 'block' || /water|lava/.test(b.name))) { dy = y - base.y; block = b.name; break }
          }
          samples.push({ dy: dy == null ? -5 : dy, block, manMade: isManMadeBlock(block) })
        }
        const site = houseSiteCheck(samples)
        if (!site.ok) return { ok: false, detail: '建房选址不合格: ' + site.reason }
        const invMap0 = Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
        const mg = houseMaterialGate(invMap0)
        if (!mg.ok) return { ok: false, detail: `建固定家材料不够不半成品: 缺 ${mg.missing.join(', ')}; 先收集(木板/原木/圆石/玻璃/门/火把/床/工作台/熔炉/箱子)不用泥土沙子火柴盒` }
      }
      const inv = bot.inventory.items()
      const pick = re => inv.filter(i => re.test(i.name)).sort((x, y) => y.count - x.count)[0]
      const foundation = pick(/^(stone_bricks|cobblestone|stone|deepslate_bricks|cobbled_deepslate)$/)
      const pillar = pick(/(_log|_wood|_stem|_hyphae)$/)
      const wallMat = pick(/_planks$/)
      const glass = pick(/glass/)
      const roof = pick(/(_stairs|_slab)$/) || wallMat
      const shelterMat = foundation || wallMat || pick(/^(dirt|cobblestone)$/)
      if (gate.temporary && !shelterMat) return { ok: false, detail: '临时遮挡没方块材料' }
      const plan = [] // [dx,dy,dz,mat,role]
      for (let dx = -3; dx <= 3; dx++) for (let dz = -2; dz <= 2; dz++) plan.push([dx, -1, dz, foundation || shelterMat, 'foundation'])
      for (let dy = 0; dy <= 2; dy++) {
        for (let dx = -3; dx <= 3; dx++) for (let dz = -2; dz <= 2; dz++) {
          const edge = Math.abs(dx) === 3 || Math.abs(dz) === 2
          if (!edge) continue
          const corner = Math.abs(dx) === 3 && Math.abs(dz) === 2
          const door = dy < 2 && dx === 0 && dz === 2
          const window_ = dy === 1 && ((Math.abs(dx) === 2 && Math.abs(dz) === 2) || (Math.abs(dx) === 3 && dz === 0))
          if (door) continue
          plan.push([dx, dy, dz, corner ? pillar : window_ && glass ? glass : wallMat || shelterMat, window_ ? 'window' : corner ? 'pillar' : 'wall'])
        }
      }
      for (let dx = -4; dx <= 4; dx++) {
        plan.push([dx, 3, -3, roof, 'roof']); plan.push([dx, 3, 3, roof, 'roof'])
        plan.push([dx, 4, -2, roof, 'roof']); plan.push([dx, 4, 2, roof, 'roof'])
        plan.push([dx, 5, -1, roof, 'roof']); plan.push([dx, 5, 1, roof, 'roof']); plan.push([dx, 5, 0, roof, 'roof'])
      }
      plan.push([0, -1, 3, foundation || shelterMat, 'porch']); plan.push([-1, 2, 3, pillar || shelterMat, 'porch']); plan.push([1, 2, 3, pillar || shelterMat, 'porch'])
      let placed = 0; const placedBlocks = []
      for (const [dx, dy, dz, mat] of plan) {
        if (gen !== generation || !mat) continue
        const target = base.offset(dx, dy, dz)
        const existing = bot.blockAt(target)
        if (existing && existing.name !== 'air') { placed++; continue }
        const ref = bot.blockAt(target.offset(0, -1, 0))
        if (!ref || ref.name === 'air') continue
        try {
          const item = bot.inventory.items().find(i => i.name === mat.name)
          if (!item) continue
          await bot.equip(item, 'hand'); await bot.placeBlock(ref, new Vec3(0, 1, 0)); placed++
          placedBlocks.push({ x: target.x, y: target.y, z: target.z })
        } catch {}
      }
      if (gate.temporary) {
        const mem = loadMemory()
        if (!Array.isArray(mem.shelters)) mem.shelters = []
        mem.shelters.push({ x: base.x, y: base.y, z: base.z, atMs: Date.now(), blocks: placedBlocks.slice(0, 200), dismantled: false })
        saveMemory(mem)
        return { ok: placed > 20, detail: `临时遮挡放了 ${placed} 块已登记坐标(不算家, 未标记home; build dismantle可拆除回收)` }
      }
      // 入驻功能件: 门/床/工作台/熔炉/箱子/火把(屋内+屋外防刷怪照明)
      const furnish = [
        ['door', base.offset(0, 0, 2), /_door$/], ['bed', base.offset(-2, 0, -1), /_bed$/],
        ['crafting_table', base.offset(2, 0, -1), /^crafting_table$/], ['furnace', base.offset(2, 0, 0), /^furnace$/],
        ['chest', base.offset(-2, 0, 0), /^chest$/]
      ]
      const fnOk = {}
      for (const [key, spot, re] of furnish) {
        const item = bot.inventory.items().find(i => re.test(i.name))
        if (!item) { fnOk[key] = false; continue }
        const r = await placeBlockAt(spot, item.name)
        fnOk[key] = r.ok
        if (!r.ok) log(`[build] 入驻${key}失败: ${r.detail}`)
      }
      let torches = 0
      for (const spot of [base.offset(-2, 0, 1), base.offset(2, 0, 1), base.offset(-4, 0, 3), base.offset(4, 0, 3), base.offset(-4, 0, -3), base.offset(4, 0, -3)]) {
        if (invCount('torch') <= 0) break
        const r = await placeBlockAt(spot, 'torch')
        if (r.ok) torches++
      }
      const nearBlock = re => !!bot.findBlock({ matching: b => b && re.test(b.name), maxDistance: 8 })
      const checks = { planned: plan.length, placed,
        door: fnOk.door || nearBlock(/_door$/), bed: fnOk.bed || nearBlock(/_bed$/),
        chest: fnOk.chest || nearBlock(/^chest$/), furnace: fnOk.furnace || nearBlock(/^furnace$/),
        crafting_table: fnOk.crafting_table || nearBlock(/^crafting_table$/),
        torch: torches >= 4, window: nearBlock(/glass/), roof: placed > 30 }
      const comp = houseCompleteness(checks)
      if (!comp.ok) {
        return { ok: false, detail: `房子未完工不标记home: 结构${placed}/${plan.length}(${(comp.ratio * 100).toFixed(0)}%) 缺[${comp.missing.join(',')}] 火把${torches}; 补齐再build验收` }
      }
      const mem = loadMemory()
      const doorPos = { x: base.x, y: base.y, z: base.z + 2 }
      const bedPos = { x: base.x - 2, y: base.y, z: base.z - 1 }
      mem.home = { x: base.x, y: base.y, z: base.z, dimension: (bot.game && bot.game.dimension) || 'overworld',
        door: doorPos, bed: bedPos, confirmed: true }
      mem.homeConfirmed = true
      if (!Array.isArray(mem.places)) mem.places = []
      const oldHome = mem.places.find(x => x && (x.category === 'home' || x.name === '家'))
      const entry = { name: '家', x: base.x, y: base.y, z: base.z, category: 'home',
        dimension: mem.home.dimension, note: `y=${base.y}; 固定家完工验收通过, 不再建第二个`, at: new Date().toISOString() }
      if (oldHome) Object.assign(oldHome, entry); else mem.places.push(entry)
      saveMemory(mem)
      return { ok: true, detail: `固定家完工 ${base.x},${base.y},${base.z}: 石地基+原木柱+木板墙+玻璃窗+斜屋顶屋檐+门廊, 结构${placed}/${plan.length}, 门/床/箱/熔炉/工作台/火把${torches}齐全, 已标记home(door/bed坐标已存)` }
    },
    async hunt (a, gen) {
      // 地下没储备不许打猎空转(洞里没动物只会饿死): 先 escape_up 合成木镐/垫柱回地面
      if (pos().y < 55 && cookedFoodCount(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))) < 16) {
        log('[hunt] 地下 y=' + Math.round(pos().y) + ' 储备不够, 改 escape_up 回地面再采食')
        return impl.escape_up({}, gen)
      }
      // 采食补储备: 打猎/浆果/苹果/作物/钓鱼/农场, 烤熟到身上熟食>=16才算达标。
      // 只在锚点附近系统搜索, 不为找吃的远行耗死; 血低/附近有怪先保命。
      const needWool = !!(a.needWool || a.purpose === 'bed')
      const woolNow = () => woolForBed(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])))
      const targetCooked = needWool ? Math.min(cookedFoodCount(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))), 16)
        : Math.min(Math.max(a.targetCooked || 18, 1), 64) // 储备16+进食缓冲2, 吃掉缓冲不破储备线; 凑床模式不为熟食18去采树叶
      const anchor = pos().clone()
      const invMap = () => Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
      const cookedNow = () => cookedFoodCount(invMap())
      const rawNames = ['beef', 'porkchop', 'chicken', 'mutton', 'rabbit', 'cod', 'salmon', 'potato']
      let killed = 0; let foraged = 0; const notes = []; const forageTried = new Set() // 树叶/作物采过无收获不反复空转
      if (Date.now() - (globalThis.__bbLeafAt || 0) < 600000) forageTried.add('oak_leaves') // 跨hunt轮次树叶10分钟冷却
      const hasCoreKit = (invCount('stone_pickaxe') > 0 || bot.inventory.items().some(i => /^(iron|diamond|netherite)_pickaxe$/.test(i.name))) &&
        (invCount('stone_sword') > 0 || bot.inventory.items().some(i => /^(iron|diamond|netherite)_sword$/.test(i.name)))
      if (!hasCoreKit && !a.force && bot.food > 6 && bot.health > 8) { // 空背包没核心件先develop砍树做工具, 不夜里空手hunt采叶; 石斧石锹缺件不挡打猎(08:45教训)
        log('[hunt] 核心件(石镐+石剑)不齐, 改 develop 补核心件再打猎')
        if (a.fromDevelop) return { ok: false, detail: '核心件不齐且已在develop内, 不嵌套死循环, 回develop补核心件' }
        return impl.develop({ target: 'stone', minutes: 3 }, gen)
      }
      // 没武器不空手打猎: 有木板先做木剑+木镐(必要工具), 再打猎/挖石做熔炉
      if (!bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name))) {
        if (invCount('stick') < 2 && aggregateItems(bot.inventory.items()).some(i => /_planks$/.test(i.name) && i.count >= 2)) await impl.craft({ item: 'stick', count: 4 }, gen)
        const r = await impl.craft({ item: 'wooden_sword', count: 1 }, gen); notes.push('做木剑:' + r.detail)
      }
      if (!bot.inventory.items().some(i => /_pickaxe$/.test(i.name))) {
        const r = await impl.craft({ item: 'wooden_pickaxe', count: 1 }, gen); notes.push('做木镐:' + r.detail)
      }
      const deadline = Date.now() + Math.min(a.minutes || (needWool ? 3 : 4), 5.5) * 60000
      async function cookRaw (force = false) { if (needWool) return
        const rawTotal = rawNames.reduce((n, r) => n + invCount(r), 0)
        const batch = cookBatchDecision({ raw: rawTotal, cooked: cookedNow(), target: targetCooked, force, msLeft: deadline - Date.now(), hungry: bot.food <= 8 })
        if (!batch.cook) { log('[hunt] ' + batch.reason); return } // 凑床先凑羊毛回营地, 羊肉回去再烤, 不在外面耗
        for (const raw of rawNames) {
          if (cookedNow() >= targetCooked || gen !== generation) break
          if (!invCount(raw)) continue
          // 没熔炉且没圆石时先挖8圆石; 没燃料时 smelt 会明确报错, 不死磕
          if (!invCount('furnace') && invCount('cobblestone') < 8) {
            log('[hunt] 明确目标: 挖8圆石做熔炉烤肉, 不是乱挖')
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
      async function collectDueFurnace () {
        const d = furnaceInterruptDecision(loadMemory(), Date.now(), pos(), bot.health)
        if (!d) return false
        log('[hunt] ' + d.reason)
        const r = await impl.collect_furnace({}, gen)
        notes.push('中断取炉:' + r.detail)
        return true
      }
      async function foragePlants () {
        // 浆果/作物/苹果: 采到先充饥或做面包/烤土豆, 不采一口就收工
        let gained = false
        for (const crop of ['sweet_berry_bush', 'carrots', 'potatoes', 'wheat', 'beetroots', 'kelp', 'oak_leaves']) { // 树叶最后, 苹果概率低不优先空转
          if (gen !== generation || cookedNow() >= targetCooked) break
          if (forageTried.has(crop)) continue; forageTried.add(crop); if (crop==='oak_leaves') globalThis.__bbLeafAt = Date.now()
          const cid = bot.registry.blocksByName[crop] && bot.registry.blocksByName[crop].id
          if (cid == null) continue
          if (!bot.findBlocks({ matching: cid, maxDistance: 48, count: 1 }).length) continue
          const before = invMap()
          const r = await impl.collect({ block: crop, count: crop === 'oak_leaves' ? 12 : 16 }, gen)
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
      // 系统搜索: 候选点绕当前位置生成+已搜区域跨轮次记忆20分钟, 选最近未搜点分段步行,
      // 途中出现猎物立刻中断寻路去打; 不固定Y、不一口气走90格(2026-12-17饥饿5->2饿死实证)
      if (!Array.isArray(globalThis.__bbHuntVisited)) globalThis.__bbHuntVisited = []
      globalThis.__bbHuntVisited = globalThis.__bbHuntVisited.filter(v => Date.now() - v.at < 1200000)
      const visited = globalThis.__bbHuntVisited
      const markVisited = (x, z) => { if (!visited.some(v => Math.hypot(v.x - x, v.z - z) < 12)) visited.push({ x, z, at: Date.now() }) }
      const campPos = (loadMemory().places || []).find(p => p && p.category === 'survival_base') || null
      const preyNear = () => Object.values(bot.entities || {}).some(e => e && e.position &&
        (needWool ? e.name === 'sheep' : ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name)) &&
        !preyBlacklist.has(e.id) && Math.abs(e.position.y - pos().y) <= 12 && e.position.distanceTo(pos()) < 44 &&
        huntPreyAllowed(pos(), e.position, campPos))
      let searchIdx = 0; let campFails = 0
      async function walkSearch (tx, tz, why, maxStep = 32) {
        markVisited(pos().x, pos().z)
        const step = huntStepTarget(pos(), { x: tx, z: tz }, maxStep)
        log(`[hunt] ${why} -> ${Math.round(tx)},${Math.round(tz)} 本段步行到${Math.round(step.x)},${Math.round(step.z)} 途中见猎物立刻停`)
        applyMovements(10, false) // 步行不疾跑, 省饱食度
        const go = await gotoNearXZ(step.x, step.z, 3, gen, 45000, { shouldStop: preyNear })
        applyMovements()
        if (go.interrupted) log('[hunt] 搜索途中发现猎物, 停下打猎')
        else if (!go.ok) { markVisited(tx, tz); log(`[hunt] 搜索段走不到(${go.detail}), 标记该方向已搜换方向, 不反复撞`) }
        return go
      }
      const preyBlacklist = new Set() // 够不着/峡谷对面的猎物拉黑换目标, 不反复追掉坑
      while (gen === generation && Date.now() < deadline && (needWool ? !woolNow().ok : cookedNow() < targetCooked)) {
        await collectDueFurnace()
        await placeTorchIfDark(gen)
        const emergencyFood = bot.food <= 6 // 紧急食物最高优先: 附近有猎物先打猎, 怪不贴脸不逃跑打断采食
        if (bot.health <= 8 && nearestHostile(16)) { log('[hunt] 残血有怪先撤退保命, 不采食硬扛'); await impl.flee({}, gen); return { ok: false, detail: `残血撤退保命, 熟食${cookedNow()}/${targetCooked}` } }
        const hostile = nearestHostile(14)
        if (hostile && bot.health >= 14 && bot.inventory.items().some(i => /sword|axe/.test(i.name))) { await impl.fight({}, gen); continue }
        if (hostile && bot.health < 16 && (!emergencyFood || hostile.position.distanceTo(pos()) < 8)) { await impl.flee({}, gen); continue }
        if (bot.food <= 12 && bot.inventory.items().some(i => FOODS.includes(i.name))) await impl.eat({}, gen)
        await cookRaw()
        if (!needWool && cookedNow() >= targetCooked) break
        if (needWool && woolNow().ok) break
        const wool = Math.max(0, ...aggregateItems(bot.inventory.items()).filter(i => /_wool$/.test(i.name)).map(i => i.count)) // 同色羊毛才做床, 灰2+白1不算够
        const prey = Object.values(bot.entities || {})
          .filter(e => e && e.position && (needWool ? e.name === 'sheep' : ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name)) &&
            !preyBlacklist.has(e.id) && Math.abs(e.position.y - pos().y) <= 12 &&
            e.position.distanceTo(pos()) < 56 && huntPreyAllowed(pos(), e.position, campPos))
          .sort((x, y) => ((wool < 3 && y.name === 'sheep') - (wool < 3 && x.name === 'sheep')) ||
            x.position.distanceTo(pos()) - y.position.distanceTo(pos()))[0]
        if (prey) {
          log(`[hunt] 目标${prey.name}${prey.name === 'sheep' && wool < 3 ? '(剪羊毛/打羊做床)' : '(打猎食物)'}`)
          const shears = bot.inventory.items().find(i => i.name === 'shears')
          if (prey.name === 'sheep' && wool < 3 && shears) {
            await gotoNear(prey.position.x, prey.position.y, prey.position.z, 1, gen, 15000)
            try { await bot.equip(shears, 'hand'); await bot.useOn(prey); notes.push('剪羊毛'); await sleep(700); continue } catch {}
          }
          await equipWeapon(); applyMovements(10, true) // 追猎限下落绕坑
          const t0 = Date.now()
          while (gen === generation && Date.now() - t0 < 45000 && bot.entities[prey.id]) {
            if (bot.health <= 8 && nearestHostile(12)) { log('[hunt] 追猎残血有怪, 放弃猎物撤退'); break }
            const cur = bot.entities[prey.id]
            if (!cur || !cur.position) break
            const d = cur.position.distanceTo(pos())
            try { await bot.lookAt(cur.position.offset(0, 0.5, 0), true) } catch {}
            if (d > 2.8) {
              const go = await gotoNear(cur.position.x, cur.position.y, cur.position.z, 1, gen, 10000)
              if (!go.ok && cur.position.distanceTo(pos()) > 7) { preyBlacklist.add(prey.id); log(`[hunt] 猎物${prey.name}够不着拉黑换目标`); break }
            } else {
              await critAttack(cur)
            }
          }
          bot.clearControlStates(); applyMovements()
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
        if (!needWool && await foragePlants()) continue // 凑床不采树叶浆果, 只找羊
        // 农场: 收成熟作物补种+繁殖, 有收获就继续
        const farmR = needWool ? { ok: false, detail: '凑床跳过农场' } : await impl.farm({}, gen).catch(e => ({ ok: false, detail: e.message }))
        if (farmR.ok) { notes.push('农场:' + farmR.detail); await cookRaw(); continue }
        if (!needWool && await fishOnce()) continue
        if (bot.food <= 6) {
          // 饿到紧急附近没吃的: 分段步行换区域, 先朝营地方向(周边常有动物/作物),
          // 营地方向连续走不到2段就放弃换未搜区域; 已搜区域20分钟不回头。
          const mem0 = loadMemory()
          const base0 = (mem0.places || []).find(p => p && p.category === 'survival_base')
          searchIdx++
          if (base0 && campFails < 2 && Math.hypot(base0.x - pos().x, base0.z - pos().z) > 24) {
            notes.push('饥饿紧急步行回营地方向找食物')
            const go = await walkSearch(base0.x, base0.z, `饥饿${bot.food}紧急附近无食物, 步行回营地方向找食物`)
            if (!go.ok && !go.interrupted) campFails++
          } else {
            let pick = huntSearchPick(huntSearchCandidates(pos()), pos(), visited)
            if (!pick) { visited.length = 0; pick = huntSearchPick(huntSearchCandidates(pos()), pos(), visited); notes.push('已搜区域走完, 清记忆扩大搜索不原地等死') }
            notes.push(`饥饿紧急步行换区域搜索第${searchIdx}段`)
            await walkSearch(pick.x, pick.z, `饥饿${bot.food}紧急附近无食物, 步行换区域搜索第${searchIdx}段`)
          }
          continue
        }
        if (await collectDueFurnace()) continue
        searchIdx++
        if (campPos && campFails < 2 && Math.hypot(campPos.x - pos().x, campPos.z - pos().z) > 128) {
          const go = await walkSearch(campPos.x, campPos.z, `离营地${Math.round(Math.hypot(campPos.x - pos().x, campPos.z - pos().z))}格太远, 边打猎边往营地回, 熟食${cookedNow()}/${targetCooked}`, 40)
          if (!go.ok && !go.interrupted) campFails++
          continue
        }
        let pick2 = huntSearchPick(huntSearchCandidates(pos()), pos(), visited)
        if (!pick2) { visited.length = 0; pick2 = huntSearchPick(huntSearchCandidates(pos()), pos(), visited) }
        await walkSearch(pick2.x, pick2.z, `系统搜索第${searchIdx}段 熟食${cookedNow()}/${targetCooked}`, 40)
      }
      await collectDueFurnace()
      await cookRaw(true)
      if ((bot.food < 14 || bot.health < 16) && bot.inventory.items().some(i => FOODS.includes(i.name))) {
        await impl.eat({}, gen)
      }
      const cooked = cookedNow()
      if (needWool) { const w = woolNow(); return { ok: w.ok,
        detail: `凑床羊毛 ${w.name || '无'}x${w.count}/3${w.ok ? ' 同色够了回营地做床' : ` 还差${w.need}个同色羊毛`} 打羊${killed}只 饥饿${bot.food} 血量${Math.round(bot.health)}` } }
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
      let placedFurnaceSpot = null
      const fId = bot.registry.blocksByName.furnace && bot.registry.blocksByName.furnace.id
      try { furnaceBlock = fId != null ? bot.findBlock({ matching: fId, maxDistance: 12 }) : null } catch {}
      if (furnaceBlock) {
        const goF = await gotoNear(furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 2, gen, 20000)
        if (!goF.ok || furnaceBlock.position.distanceTo(pos()) > 4.5) { log('[smelt] 附近熔炉走不过去, 改放自己熔炉不硬闯'); furnaceBlock = null }
        else log(`[smelt] 复用附近熔炉 ${furnaceBlock.position.x},${furnaceBlock.position.y},${furnaceBlock.position.z}`)
      }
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
        placedFurnaceSpot = spot
        log(`[smelt] 熔炉放在 ${spot.x},${spot.y},${spot.z}`)
      }
      await gotoNear(furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 2, gen, 30000)
      const fuelItem = bot.inventory.items().find(i => ['coal', 'charcoal'].includes(i.name)) ||
        bot.inventory.items().find(i => /_planks$/.test(i.name) || /(_log|_wood)$/.test(i.name))
      if (!fuelItem) {
        if (placedFurnaceSpot) await reclaimBlock(placedFurnaceSpot, 'furnace')
        return { ok: false, detail: '没燃料(煤/木炭/木板/原木), 先挖煤或砍树' }
      }
      let win = null
      try {
        win = await bot.openFurnace(furnaceBlock)
        const inputType = bot.registry.itemsByName[inputName].id
        await win.putInput(inputType, null, count)
        const fuelCount = Math.min(fuelItem.count, fuelCountFor(fuelItem.name, count))
        await win.putFuel(fuelItem.type, null, fuelCount)
        log(`[smelt] 冶炼 ${inputName}x${count}, 燃料 ${fuelItem.name}x${fuelCount}${fuelItem.count < fuelCountFor(fuelItem.name, count) ? '(燃料不够, 取炉时补燃料)' : ''}, 等出炉`)
        // 记熔炉位置和烧制时间: 不守但不忘, 中断/死亡/重启后到时回来取
        { const memF = loadMemory(); upsertFurnace(memF, furnaceRecord(furnaceBlock.position, inputName, count, Date.now(), !!placedFurnaceSpot)); saveMemory(memF)
          log(`[smelt] 熔炉已记 ${furnaceBlock.position.x},${furnaceBlock.position.y},${furnaceBlock.position.z} ${inputName}x${count} 约${count * 10}秒后回来取`) }
        const t0 = Date.now()
        // 不守熔炉: 关窗去附近干活(砍树/整理), 到时回来取; 全部烧熟才回收熔炉, 烧制中绝不挖
        let done = false
        while (gen === generation && Date.now() - t0 < count * 12000 + 60000) {
          await sleep(3000)
          const out = win.outputItem && win.outputItem()
          const inp = win.inputItem && win.inputItem()
          if (out && out.count >= count && !inp) { done = true; break }
          if (bot.health <= 6) break // 保命先撤, 熔炉留着之后回来取, 不挖
          // 附近干活一小轮再回来查炉(剩余时间>25秒才走开, 快好了就等)
          const remainMs = count * 10500 - (Date.now() - t0)
          if (remainMs > 25000 && !nearestHostile(12)) {
            await closeChestWindow(win); win = null
            log(`[smelt] 烧制中不守炉, 附近干活约20秒再回来取(剩${Math.round(remainMs/1000)}秒)`)
            try {
              const nearLog = bot.findBlock({ matching: b => b && /(_log|_wood)$/.test(b.name), maxDistance: 20 })
              if (nearLog) await impl.collect({ block: nearLog.name, count: 2 }, gen)
              else await impl.organize({}, gen)
            } catch {}
            if (gen !== generation) break
            await gotoNear(furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 2, gen, 30000)
            win = await bot.openFurnace(furnaceBlock)
          }
        }
        if (!win) win = await bot.openFurnace(furnaceBlock)
        const out2 = win.outputItem && win.outputItem()
        const inp2 = win.inputItem && win.inputItem()
        done = done || (out2 && out2.count >= count && !inp2)
        let got = 0
        if (done) { try { const taken = await win.takeOutput(); got = taken ? taken.count : 0 } catch {} }
        await closeChestWindow(win); win = null
        if (done) { const memF = loadMemory(); memF.furnaces = (memF.furnaces || []).filter(f => !(f.x === furnaceBlock.position.x && f.y === furnaceBlock.position.y && f.z === furnaceBlock.position.z)); saveMemory(memF) }
        if (done && placedFurnaceSpot) await reclaimBlock(placedFurnaceSpot, 'furnace')
        if (!done) return { ok: false, detail: `冶炼 ${inputName}x${count} 还没烧完(出炉${out2 ? out2.count : 0}), 熔炉留着不挖, 之后回来取; 生肉不吃等熟肉` }
        return { ok: got > 0, detail: `冶炼 ${inputName}x${count} 全部烧熟出炉${got}个才回收熔炉, 饥饿${bot.food} 血量${Math.round(bot.health)}` }
      } catch (e) {
        await closeChestWindow(win); win = null
        // 异常不挖熔炉: 里面可能还在烧, 留着回来取
        return { ok: false, detail: '冶炼失败(熔炉留着不挖): ' + e.message }
      } finally { await closeChestWindow(win) }
    },
    async collect_furnace (a, gen) {
      // 到时回来取熔炉: 去记的位置开炉取成品, 取完清记忆, 自己放的空炉挖回
      const mem = loadMemory()
      const rec = furnaceDue(mem, Date.now(), pos())
      if (!rec) return { ok: true, detail: '附近没有值得专程取的到期熔炉(旧炉顺路再取, 不为1块肉跑远)' }
      const go = await gotoNear(rec.x, rec.y, rec.z, 2, gen, 120000)
      if (!go.ok) {
        const m2 = loadMemory(); const r2 = (m2.furnaces || []).find(f => f.x === rec.x && f.y === rec.y && f.z === rec.z)
        if (r2) { r2.fails = (r2.fails || 0) + 1; if (r2.fails >= 3) m2.furnaces = m2.furnaces.filter(f => f !== r2) }
        saveMemory(m2)
        return { ok: false, detail: `回熔炉 ${rec.x},${rec.y},${rec.z} 取${rec.item}失败: ${go.detail}, ${r2 && r2.fails >= 3 ? '失败3次清记忆不空跑' : '记忆保留下次再取'}` }
      }
      const blk = bot.blockAt(new Vec3(rec.x, rec.y, rec.z))
      if (!blk || !/furnace|smoker/.test(blk.name)) {
        const m2 = loadMemory(); m2.furnaces = (m2.furnaces || []).filter(f => f !== rec && !(f.x === rec.x && f.y === rec.y && f.z === rec.z)); saveMemory(m2)
        return { ok: false, detail: `熔炉 ${rec.x},${rec.y},${rec.z} 已不在(被挖/消失), 清掉记忆不空跑` }
      }
      let win = null
      try {
        win = await bot.openFurnace(blk)
        const inp = win.inputItem && win.inputItem()
        const out = win.outputItem && win.outputItem()
        if (inp && inp.count > 0) {
          const fuelNow = win.fuelItem && win.fuelItem()
          if (!fuelNow) { const f = bot.inventory.items().find(i => ['coal','charcoal'].includes(i.name)) || bot.inventory.items().find(i => /_planks$/.test(i.name) || /(_log|_wood)$/.test(i.name))
            if (f) { try { await win.putFuel(f.type, null, Math.min(f.count, fuelCountFor(f.name, inp.count))); log('[smelt] 取炉发现熄火, 补燃料' + f.name) } catch {} } }
          // 还没烧完: 更新预计完成时间, 继续干别的到时再来, 不守不挖
          const m2 = loadMemory(); upsertFurnace(m2, { ...rec, count: inp.count, readyAt: Date.now() + inp.count * 10000 + 3000 }); saveMemory(m2)
          await closeChestWindow(win)
          return { ok: false, detail: `熔炉${rec.item}还没烧完剩${inp.count}, 已记新时间约${inp.count * 10}秒后回来取, 不守炉` }
        }
        let got = 0
        if (out && out.count > 0) { const taken = await win.takeOutput(); got = taken ? taken.count : out.count }
        await closeChestWindow(win); win = null
        const m2 = loadMemory(); m2.furnaces = (m2.furnaces || []).filter(f => !(f.x === rec.x && f.y === rec.y && f.z === rec.z)); saveMemory(m2)
        if (rec.placed) await reclaimBlock(new Vec3(rec.x, rec.y, rec.z), 'furnace')
        log(`[smelt] 回来取熔炉 ${rec.item} 成品${got}个, 记忆已清`)
        return { ok: true, detail: `熔炉到时回来取了 ${rec.item} 成品${got}个${rec.placed ? ', 空炉挖回' : ''}` }
      } catch (e) { await closeChestWindow(win); return { ok: false, detail: '取熔炉失败记忆保留: ' + e.message } }
    },
    async escape_up (a, gen) {
      // 地下重生床陷阱: y<55床边怪贴脸重生即死循环, 先回收地下床清重生点(床进背包不丢), 再逃生
      if (pos().y < 55) {
        const bedBlk = bot.findBlock({ matching: b => b && /_bed$/.test(b.name), maxDistance: 8 })
        if (bedBlk) {
          log(`[escape] 地下床 ${bedBlk.name}@${bedBlk.position.x},${bedBlk.position.y},${bedBlk.position.z} 回收清重生陷阱`)
          try { await gotoNear(bedBlk.position.x, bedBlk.position.y, bedBlk.position.z, 2, gen, 10000); await digTimeout(bedBlk, 'repair'); await pickupNearbyDrops(gen) } catch (e) { log('[escape] 地下床回收失败: ' + e.message) }
        }
      }
      // 楼梯式挖回地面: 斜向上挖台阶, 不垂直上挖防沙砾/岩浆
      if (!bot.inventory.items().some(i => /_pickaxe$/.test(i.name))) {
        log('[escape] 没镐先合成木镐, 不空手挖石')
        const planksTotal = () => aggregateItems(bot.inventory.items()).filter(i => /_planks$/.test(i.name)).reduce((s, i) => s + i.count, 0)
        let logItem = bot.inventory.items().find(i => /(_log|_wood)$/.test(i.name))
        // 地下材料不够不去够不着的矿井木头, 直接垫柱出洞
        if (planksTotal() < 7 && logItem) {
          const r = await impl.craft({ item: logItem.name.replace(/(_log|_wood)$/, '_planks'), count: 16 }, gen)
          log('[escape] 锯木板: ' + r.detail)
        }
        if (!invCount('crafting_table') && planksTotal() >= 4) {
          const r = await impl.craft({ item: 'crafting_table', count: 1 }, gen)
          log('[escape] 做工作台: ' + r.detail)
        }
        if (invCount('stick') < 2 && planksTotal() >= 2) {
          const r = await impl.craft({ item: 'stick', count: 4 }, gen)
          log('[escape] 做木棍: ' + r.detail)
        }
        if (planksTotal() >= 3 && invCount('stick') >= 2) {
          const r = await impl.craft({ item: 'wooden_pickaxe', count: 1 }, gen)
          log('[escape] 合成木镐: ' + r.detail)
        } else {
          log(`[escape] 木镐材料不够 木板${planksTotal()} 木棍${invCount('stick')} 工作台${invCount('crafting_table')}, 改垫柱`)
        }
      }
      const startY = pos().y
      // 先沿洞穴寻路回已知地面点(箱子/标记地点), 不原地垫柱挖软方块掉更深(正式服 y51->41 教训)
      if (startY < 60 && bot.inventory.items().some(i => /_pickaxe$/.test(i.name))) { // 没镐洞穴寻路只会乱走掉更深, 直接挖软方块垫柱/楼梯
        const targets = []
        try { for (const c of chestSummary()) if (c.y >= 60) targets.push([c.x, c.y, c.z]) } catch {}
        try { for (const p of findPlaces(loadMemory())) { const y = p.y != null ? p.y : (p.note && /y=(\d+)/.test(p.note) ? +p.note.match(/y=(\d+)/)[1] : null); if (y >= 60) targets.push([p.x, y, p.z]) } } catch {}
        targets.push([0, 72, 0])
        applyMovements(10, true, true) // 脱困回地面才开寻路挖掘
        for (const [tx, ty, tz] of targets.slice(0, 3)) {
          if (gen !== generation) break
          log(`[escape] 沿洞穴寻路回地面点 ${tx},${ty},${tz} 当前y=${Math.round(pos().y)}`)
          const r = await gotoNear(tx, ty, tz, 3, gen, 90000)
          if (pos().y >= 60) { applyMovements(); return { ok: true, detail: `沿洞穴回地面 y=${Math.round(pos().y)}` } }
          log(`[escape] 寻路回地面未达 ok=${r.ok} y=${Math.round(pos().y)}, 换下一个地面点`)
          if (pos().y > startY + 8) break
        }
        applyMovements()
        if (pos().y >= 60) return { ok: true, detail: `已回地面 y=${Math.round(pos().y)}` }
      }
      // 没镐被石头围住楼梯挖不动: 用泥土/圆石垫柱跳上地面(头顶软方块才挖, 石头挡路就停)
      if (!bot.inventory.items().some(i => /_pickaxe$/.test(i.name))) {
        // 先挖够软方块垫块(泥土/沙砾/沙, 空手可挖)再垫柱, 防垫一半没块掉回去
        const fillerCount = () => bot.inventory.items().filter(i => /^(dirt|cobblestone|stone|gravel|sand|.*_planks|.*_log|crafting_table|.*_wool)$/.test(i.name)).reduce((x, i) => x + i.count, 0)
        const softBlacklist = new Set()
        for (let n = 0; n < 60 && fillerCount() < 36 && gen === generation; n++) {
          const softs = bot.findBlocks({ matching: b => b && /^(dirt|gravel|sand|grass_block|coarse_dirt)$/.test(b.name), maxDistance: 10, count: 64 })
            .filter(q => !softBlacklist.has(`${q.x},${q.y},${q.z}`))
            .filter(q => digLineClear(pos().offset(0, 1.62, 0), q, (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return !!(b && b.boundingBox === 'block' && !['air','cave_air','water','lava'].includes(b.name)) })) // 只挖看得见的软方块, 隔地板沙砾挖不到空转
            .sort((a, b) => a.distanceTo(pos()) - b.distanceTo(pos()))
          if (!softs.length) break
          const q = softs[0]; const soft = bot.blockAt(q)
          if (!soft) { softBlacklist.add(`${q.x},${q.y},${q.z}`); continue }
          try {
            if (q.distanceTo(pos()) > 4.5) await gotoNear(q.x, q.y, q.z, 3, gen, 12000)
            await equipBestTool(soft); await digTimeout(soft, 'escape'); await pickupNearbyDrops(gen)
          } catch { softBlacklist.add(`${q.x},${q.y},${q.z}`) } // 一块够不着换下一块, 不整轮放弃垫块
          await sleep(200)
        }
        log(`[escape] 没镐, 垫块${fillerCount()}个, 垫柱上地面`)
        for (let i = 0; i < 45 && gen === generation; i++) {
          const p = pos().floored()
          const sky = (() => { for (let y = p.y + 2; y < p.y + 40; y++) { const b = bot.blockAt(p.offset(0, y - p.y, 0)); if (b && b.name !== 'air' && b.boundingBox === 'block') return false } return true })()
          if (sky && p.y > 55) return { ok: true, detail: `垫柱已回地面 y=${p.y}` }
          const head = bot.blockAt(p.offset(0, 2, 0))
          if (head && head.boundingBox === 'block') {
            if (/stone|deepslate|andesite|diorite|granite|tuff|ore|bedrock|obsidian/.test(head.name)) { log('[escape] 头顶石头没镐挖不动, 停垫柱'); break }
            try { await digTimeout(head, 'escape') } catch {}
          }
          let filler = bot.inventory.items().find(x => /^(dirt|cobblestone|stone|.*_planks|.*_log|gravel|sand|crafting_table|.*_wool)$/.test(x.name))
          if (!filler) {
            const soft = bot.findBlock({ matching: b => b && /^(dirt|gravel|sand|grass_block)$/.test(b.name), maxDistance: 6 })
            if (soft) { log('[escape] 没垫块, 先挖软方块凑垫块'); try { await equipBestTool(soft); await digTimeout(soft, 'escape') } catch {} ; filler = bot.inventory.items().find(x => /^(dirt|gravel|sand)$/.test(x.name)) }
          }
          if (!filler) { log('[escape] 没垫块了'); break }
          const below = bot.blockAt(p.offset(0, -1, 0))
          try {
            await bot.equip(filler, 'hand')
            try { await bot.lookAt(below.position.offset(0.5, 1, 0.5), true) } catch {}
            bot.setControlState('jump', true); await sleep(260)
            await bot.placeBlock(below, { x: 0, y: 1, z: 0 })
            await sleep(350); bot.clearControlStates()
          } catch { bot.clearControlStates(); await sleep(400) }
        }
        if (pos().y > startY + 3) return { ok: true, detail: `垫柱上升 y ${Math.round(startY)}->${Math.round(pos().y)}` }
      }
      let dir = [1, 0]
      for (let step = 0; step < 60 && gen === generation; step++) {
        const p = pos().floored()
        const sky = (() => { for (let y = p.y + 2; y < p.y + 40; y++) { const b = bot.blockAt(p.offset(0, y - p.y, 0)); if (b && b.name !== 'air' && b.boundingBox === 'block') return false } return true })()
        if (sky && p.y > 55) return { ok: true, detail: `已回地面 y=${p.y}` }
        if (p.y >= startY + 40) return { ok: true, detail: `已上挖到 y=${p.y}` }
        // 选最软方向: 没镐绝不空手挖石, 优先泥土/草/沙方向; 有镐也避开基岩黑曜石
        const hasPick = bot.inventory.items().some(i => /_pickaxe$/.test(i.name))
        const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]]
        let best = null
        for (const d of dirs) {
          let score = (d[0] === dir[0] && d[1] === dir[1]) ? -1 : 0
          for (const dy of [1, 2]) {
            const b = bot.blockAt(p.offset(d[0], dy, d[1]))
            if (!b || b.boundingBox !== 'block') continue
            if (/bedrock|obsidian/.test(b.name)) score += 100
            else if (/stone|deepslate|granite|diorite|andesite|tuff|ore/.test(b.name)) score += hasPick ? 3 : 50
            else if (/sand|gravel/.test(b.name)) score += 20
            else score += 1
          }
          const stepB = bot.blockAt(p.offset(d[0], 0, d[1]))
          // 没台阶又没垫块=平地乱走不上升, 重罚; 有实心台阶才真上楼梯
          const hasFiller = bot.inventory.items().some(i => /^(cobblestone|dirt|stone|.*_planks|.*_fence|.*_log)$/.test(i.name))
          if (!stepB || stepB.boundingBox !== 'block') score += hasFiller ? 2 : 30
          if (!best || score < best.score) best = { d, score }
        }
        if (best) dir = best.d
        const front = p.offset(dir[0], 0, dir[1])
        // 台阶在 front 脚下层(y), 只挖 front 的 y+1/y+2 和自己头顶 y+2, 绝不挖台阶本身
        for (const bp of [p.offset(0, 2, 0), front.offset(0, 2, 0), front.offset(0, 1, 0)]) {
          const blk = bot.blockAt(bp)
          if (blk && blk.name !== 'air' && blk.boundingBox === 'block' && !/bedrock|obsidian/.test(blk.name)) {
            if (/sand|gravel/.test(blk.name)) { dir = [dir[1], -dir[0]]; log('[escape] 头顶沙砾换方向'); break }
            if (!hasPick && /stone|deepslate|andesite|diorite|granite|tuff|ore/.test(blk.name)) { dir = [dir[1], -dir[0]]; log('[escape] 没镐不空手挖石, 换方向'); break }
            await equipBestTool(blk)
            try { await digTimeout(blk, 'escape') } catch {}
          }
        }
        // front 脚下没台阶就垫一块圆石/泥土
        const stepBlk = bot.blockAt(front)
        if (!stepBlk || stepBlk.boundingBox !== 'block') {
          const filler = bot.inventory.items().find(i => /^(cobblestone|dirt|stone|.*_planks|.*_fence|.*_log)$/.test(i.name))
          const below = bot.blockAt(front.offset(0, -1, 0))
          if (filler && below && below.boundingBox === 'block') {
            try { await bot.equip(filler, 'hand'); await bot.placeBlock(below, { x: 0, y: 1, z: 0 }) } catch {}
          }
        }
        // 台阶没垫上且前方是深坑: 不盲跳, 换方向(脱困不能跳崖)
        const stepNow = bot.blockAt(front)
        if ((!stepNow || stepNow.boundingBox !== 'block') && !landingVerdictAt(front, { maxHeightDiff: 2 }).verdict.ok) {
          log('[escape] 前方无台阶且落点不安全, 不盲跳换方向'); dir = [dir[1], -dir[0]]; await hopAside(); continue
        }
        // 面朝台阶方向再手动跳上去(平视, 只在跳台阶时看向目标)
        try { await bot.lookAt(front.offset(0.5, 1.6, 0.5), true) } catch {}
        bot.setControlState('forward', true); bot.setControlState('jump', true)
        await sleep(750); bot.clearControlStates()
        if (pos().y <= p.y + 0.2) {
          const r = await gotoNear(front.x, front.y + 1, front.z, 0, gen, 8000)
          if (!r.ok) { dir = [dir[1], -dir[0]]; await hopAside() }
        }
        await placeTorchIfDark(gen)
      }
      return { ok: pos().y > startY + 5, detail: `上挖 y ${Math.round(startY)}->${Math.round(pos().y)}` }
    },
    async camp (a, gen) {
      // 安全营地: 标记生存基地+围墙+火把+分类箱存物+床; 夜里回营地睡觉
      // 已有生存基地就回原地维护, 不到处新建营地(死亡循环/多营地教训)
      const existing = findPlaces(loadMemory()).find(x => ['survival_base', 'base', 'home'].includes(x.category) && x.x != null)
      if (existing && Math.hypot(existing.x - pos().x, existing.z - pos().z) > 6) {
        const back = await gotoNear(existing.x, existing.y || Math.round(pos().y), existing.z, 2, gen, 120000)
        if (!back.ok) return { ok: false, detail: `回已有生存基地 ${existing.x},${existing.z} 失败: ${back.detail}, 不另建营地` }
      }
      const base = existing && Math.hypot(existing.x - pos().x, existing.z - pos().z) <= 6
        ? new Vec3(existing.x, existing.y || Math.floor(pos().y), existing.z) : pos().floored()
      const notes = []
      try { await impl.mark({ name: '生存基地', category: 'survival_base', x: base.x, y: base.y, z: base.z, note: '安全营地: 床/分类箱/火把/围墙, 夜里回来' }, gen); notes.push('标记生存基地') } catch {}
      // 临时围墙一圈(留门洞), 材料用圆石/泥土/木板
      let wall = 0
      for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
        if (Math.abs(dx) !== 3 && Math.abs(dz) !== 3) continue
        if (dx === 0 && dz === 3) continue // 门洞
        for (let dy = 0; dy < 2; dy++) {
          const target = base.offset(dx, dy, dz)
          const ex = bot.blockAt(target)
          if (ex && ex.name !== 'air') continue
          const mat = bot.inventory.items().find(i => /^(cobblestone|dirt|.*_planks)$/.test(i.name))
          const ref = bot.blockAt(target.offset(0, -1, 0))
          if (!mat || !ref || ref.name === 'air') continue
          try { await bot.equip(mat, 'hand'); await bot.placeBlock(ref, new Vec3(0, 1, 0)); wall++ } catch {}
        }
      }
      notes.push(`围墙${wall}块`)
      // 火把照明
      if (!invCount('torch') && ((invCount('coal') + invCount('charcoal')) > 0) && invCount('stick') > 0) {
        const r = await impl.craft({ item: 'torch', count: 8 }, gen); notes.push('火把:' + r.detail)
      }
      for (const [dx, dz] of [[-2,-2],[2,-2],[-2,2],[2,2]]) {
        if (!invCount('torch')) break
        const spot = base.offset(dx, 0, dz)
        const ex = bot.blockAt(spot)
        if (ex && ex.name === 'air') { const r = await placeBlockAt(spot, 'torch'); if (r.ok) notes.push('插火把') }
      }
      // 分类箱: 做2个箱子存多余物资(装备食物备份, 死亡不全丢)
      if (invCount('chest') < 2) {
        const planks = bot.inventory.items().filter(i => /_planks$/.test(i.name)).reduce((x, i) => x + i.count, 0)
        if (planks >= 8) { const r = await impl.craft({ item: 'chest', count: 2 }, gen); notes.push('箱子:' + r.detail) }
        else notes.push('木板不够做箱子, 先砍树补')
      }
      for (const cat of ['food', 'tool']) {
        try { const r = await impl.store({ category: cat }, gen); notes.push('存箱' + cat + ':' + r.detail) } catch (e) { notes.push('存箱失败:' + e.message) }
      } // 营地只存食物/工具备份, 矿石木材箱缺木板不反复失败卡营地
      // 床: 有羊毛木板就做, 夜里睡觉设重生点
      const woolAgg = () => { const w = woolForBed(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))); return w.ok ? { name: w.name, count: w.count } : null }
      let wool = woolAgg()
      let bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
      if (!bedItem && !bot.findBlock({ matching: b => b && /_bed$/.test(b.name), maxDistance: 8 })) {
        // 缺床: 先查记忆箱子取床, 没有就打羊凑同色羊毛3个, 不原地 camp 空转
        for (const bn of ['white_bed','gray_bed','light_gray_bed','brown_bed','black_bed']) {
          const r = await impl.retrieve({ item: bn, count: 1 }, gen).catch(() => null)
          if (r && r.ok) { notes.push('从箱子取床:' + r.detail); break }
        }
        bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
        // 羊毛刚被存进分类箱也先取回来凑床, 不重复打羊浪费
        if (!bedItem && !wool) {
          for (const wn of ['gray_wool','white_wool','light_gray_wool','brown_wool','black_wool']) {
            const r = await impl.retrieve({ item: wn, count: 3 }, gen).catch(() => null)
            if (r && r.ok) notes.push('从箱子取羊毛:' + r.detail)
          }
          wool = woolAgg()
        }
        // 凑床循环: 灰2+白1这种混色不算够, 一轮轮只打羊凑同色3个, 最多3轮不无限耗
        for (let round = 0; !bedItem && !wool && round < 3 && gen === generation; round++) {
          const w0 = woolForBed(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])))
          notes.push(`缺床凑羊毛第${round + 1}轮(现有${w0.name || '无'}x${w0.count}, 还差${w0.need}同色)`)
          try { const r = await impl.hunt({ needWool: true, purpose: 'bed', force: true, fromDevelop: true, minutes: 3 }, gen); notes.push('打羊凑床:' + r.detail) } catch (e) { notes.push('打羊失败:' + e.message); break }
          wool = woolAgg()
          bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
          if (pos().distanceTo(base) > 24) { const back2 = await gotoNear(base.x, base.y, base.z, 2, gen, 90000); notes.push('凑羊毛后回营地:' + (back2.ok ? 'ok' : back2.detail)) }
        }
      }
      if (!bedItem && wool) {
        const planksNow = bot.inventory.items().filter(i => /_planks$/.test(i.name)).reduce((x, i) => x + i.count, 0)
        if (planksNow < 3) { const logItem = bot.inventory.items().find(i => /(_log|_wood)$/.test(i.name)); if (logItem) await impl.craft({ item: logItem.name.replace(/(_log|_wood)$/, '_planks'), count: 4 }, gen) }
        const r = await impl.craft({ item: wool.name.replace(/_wool$/, '_bed'), count: 1 }, gen); notes.push('床:' + r.detail)
      }
      const night = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
      if (night) { const r = await impl.sleep({}, gen); notes.push('营地睡觉:' + r.detail) }
      else notes.push('白天营地建成, 夜里回来睡觉设重生点')
      // 如实判定建成: 围墙周长实块+箱子+床(身上或附近)缺一不可, 不假报ok
      let perimeter = 0
      for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
        if (Math.abs(dx) !== 3 && Math.abs(dz) !== 3) continue
        if (dx === 0 && dz === 3) continue
        for (let dy = 0; dy < 2; dy++) { const b = bot.blockAt(base.offset(dx, dy, dz)); if (b && b.name !== 'air') perimeter++ }
      }
      const chestNear = !!bot.findBlock({ matching: b => b && /chest$/.test(b.name), maxDistance: 8 })
      const bedOk = !!bot.inventory.items().find(i => /_bed$/.test(i.name)) ||
        !!bot.findBlock({ matching: b => b && /_bed$/.test(b.name), maxDistance: 8 })
      const built = perimeter >= 20 && chestNear && bedOk
      if (built) { try { await impl.mark({ name: '生存基地', category: 'survival_base', x: base.x, y: base.y, z: base.z, note: '安全营地建成: 围墙/分类箱/床, 夜里回来' }, gen) } catch {} }
      notes.push(`验收 围墙实块${perimeter}/46 箱子${chestNear ? '有' : '无'} 床${bedOk ? '有' : '无'}`)
      return { ok: built, detail: `安全营地 ${base.x},${base.y},${base.z}${built ? '建成' : '未完全建成'}: ` + notes.join('; ') }
    },
    async go_home (a, gen) {
      // P1-1 回家闭环: 门外->开门进屋->床/箱子区; 默认存仓, 夜里睡家床; 回不去报告+就地shelter
      const reason = a.reason || '回家'
      const cd = goHomeCooldown(loadMemory().goHomeFail, reason)
      if (cd) { // 同原因5分钟内不重试: 直接报告不赶路, 也不重复计数(被拦下不算新失败)
        const detail = `回家冷却中: 同原因(${reason})5分钟内不重试, 已失败${cd.count}次, 还剩${Math.ceil(cd.remainMs / 1000)}秒; 上次失败: ${cd.detail}`
        log('[go_home] ' + detail)
        return { ok: false, detail, cooldown: true }
      }
      const fail = detail => {
        const mem = loadMemory(); const rec = recordGoHomeFailure(mem, reason, detail); saveMemory(mem)
        log(`[go_home] 回家失败第${rec.count}次(${reason}), 同原因冷却5分钟: ${detail}`)
        return { ok: false, detail: `${detail}(回家失败第${rec.count}次, 同原因5分钟内不重试)`, goHomeFailRecorded: true }
      }
      const home = homeStatus(loadMemory())
      if (!home.hasHome) return fail('还没有家标记, 回不了家; 先选址聊天确认再建房/营地')
      const dim = (bot.game && bot.game.dimension) || 'overworld'
      if (home.dimension && dim !== home.dimension) {
        const route = findRoute(loadMemory(), a.route)
        if (route) { const rr = await impl.route({ name: route.name }, gen); if (!rr.ok) return fail(`跨维度回家路线失败: ${rr.detail}`) }
        else return fail(`家在${home.dimension}当前在${dim}, 没记住传送门路线回不去, 先跟玩家走一遍记录路线`)
      }
      const door = home.door || { x: home.x, y: home.y == null ? Math.round(pos().y) : home.y, z: home.z + 3 }
      const dist0 = Math.hypot(door.x - pos().x, door.z - pos().z)
      log(`[go_home] 回家 ${home.x},${home.y},${home.z} 门${door.x},${door.y},${door.z} 距${Math.round(dist0)}格 原因:${a.reason || '回家'}`)
      behaviorLog('决策', 'go_home', a.reason || '回家闭环')
      if (bot.food <= 10 && bot.inventory.items().some(i => FOODS.includes(i.name))) await impl.eat({}, gen)
      const t0 = Date.now()
      while (gen === generation && Date.now() - t0 < 300000) {
        const d = Math.hypot(door.x - pos().x, door.z - pos().z)
        if (d <= 3) break
        const step = Math.min(96, d)
        const wx = pos().x + (door.x - pos().x) / d * step
        const wz = pos().z + (door.z - pos().z) / d * step
        const go = await gotoNear(wx, door.y, wz, 3, gen, 120000)
        if (!go.ok) {
          const night = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
          let shelterNote = ''
          if (night) { const sr = await impl.build({ blueprint: 'shelter' }, gen); shelterNote = '; 夜里就地临时遮挡: ' + sr.detail }
          return fail(`回家路断/走不到(距门${Math.round(d)}格): ${go.detail}${shelterNote}`)
        }
        if (bot.health <= 8 && nearestHostile(12)) { await impl.flee({}, gen) }
      }
      if (gen !== generation) return { ok: false, detail: '回家被新技能打断' }
      // 开门进屋到床/箱子区, 关门
      const doorBlock = bot.blockAt(new Vec3(door.x, door.y, door.z))
      if (doorBlock && /_door$/.test(doorBlock.name)) {
        try { await bot.lookAt(doorBlock.position.offset(0.5, 0.5, 0.5), true); await bot.activateBlock(doorBlock); await sleep(400) } catch {}
      }
      await gotoNear(home.x, home.y == null ? pos().y : home.y, home.z, 2, gen, 60000)
      const doorBlock2 = bot.blockAt(new Vec3(door.x, door.y, door.z))
      if (doorBlock2 && /_door$/.test(doorBlock2.name)) {
        try { await bot.lookAt(doorBlock2.position.offset(0.5, 0.5, 0.5), true); await bot.activateBlock(doorBlock2) } catch {}
      }
      const notes = [`已回家 ${home.x},${home.y},${home.z} 血${Math.round(bot.health)} 饥饿${bot.food}`]
      const mem = loadMemory(); mem.lastHomeAt = new Date().toISOString(); clearGoHomeFailure(mem); saveMemory(mem) // 到家成功, 失败计数清零
      if (a.store !== false) {
        const sr = await impl.store({ allMaterials: true, local: true }, gen)
        notes.push('存仓:' + sr.detail)
      }
      const night = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
      if (a.sleep || night) {
        const sl = await impl.sleep({ atHome: true, confirmed: a.confirmed }, gen)
        notes.push('睡觉:' + sl.detail)
      }
      return { ok: true, detail: notes.join('; ') }
    },
    async develop (a, gen) {
      // 阶段发育循环: 每轮按 developPlan 决策一步, 保命+食物永远排在装备前面
      const target = a.target || 'diamond'
      const minutes = Math.min(a.minutes || 5, 5.5)
      const t0 = Date.now(); const steps = []; let failKey = ''; let failStreak = 0
      const invMap = () => Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
      while (gen === generation && Date.now() - t0 < minutes * 60000) {
        const plan = developPlan({
          inventory: invMap(), hp: bot.health, food: bot.food, target, y: pos().y,
          isNight: bot.time ? (bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) : false,
          hostileNear: !!nearestHostile(14),
          sheepNear: Object.values(bot.entities || {}).some(e => e && e.name === 'sheep' && e.position && e.position.distanceTo(pos()) < 56),
          bedNear: !!bot.findBlock({ matching: b => b && b.name && b.name.endsWith('_bed') && b.position, maxDistance: 32 }),
          tableNear: !!bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 16 }),
          furnaceNear: !!bot.findBlock({ matching: b => b && (b.name === 'furnace' || b.name === 'blast_furnace' || b.name === 'smoker'), maxDistance: 32 }),
          packedForTravel: !!loadMemory().packedForTravel,
          hasHome: homeStatus(loadMemory()).hasHome,
          homeDist: (() => { const h = homeStatus(loadMemory()); return h.hasHome ? Math.hypot(h.x - pos().x, h.z - pos().z) : 999 })(),
          timeOfDay: bot.time ? bot.time.timeOfDay : null,
          emptySlots: typeof bot.inventory.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : 99,
          valuable: Object.entries(invMap()).filter(([n]) => /^(diamond|netherite_ingot|emerald|ancient_debris)$/.test(n)).reduce((x, [, c]) => x + c, 0),
          goHomeFail: loadMemory().goHomeFail,
          hasCamp: findPlaces(loadMemory()).some(x => ['survival_base','base','home'].includes(x.category) && /建成/.test(x.note || '')),
          campDist: (() => { const c = findPlaces(loadMemory()).find(x => ['survival_base','base','home'].includes(x.category) && x.x != null); return c ? Math.hypot(c.x - pos().x, c.z - pos().z) : 999 })(),
          furnaceDue: furnaceDue(loadMemory(), Date.now(), pos()),
          furnaceDist: (() => { const f = furnaceDue(loadMemory(), Date.now(), pos()); return f ? Math.hypot(f.x - pos().x, f.z - pos().z) : null })(),
          chestFood: chestSummary().filter(c => c.category === 'food')
            .reduce((sum, c) => sum + Object.entries(c.items || {})
              .filter(([n]) => /^(cooked_|bread|baked_potato)/.test(n)).reduce((x, [, v]) => x + v, 0), 0)
        })
        // 死亡掉落回收优先: 5分钟消失, 重生后先回去捡, 危险先保命
        let dd = loadMemory().deathDrop
        // 掉落不值钱(空/只有泥土树叶)不回去捡, 放弃继续发育(用户: 找不到就放弃)
        if (dd && (!(dd.items || []).length || (dd.items || []).every(s => /^(dirt|leaf_litter|grass_block|cobblestone)x?\d*$/.test(String(s))))) {
          const mem0 = loadMemory(); mem0.deathDrop = null; saveMemory(mem0); dd = null
          log('[death-drop] 掉落不值钱, 放弃回去捡, 继续发育')
        }
        if (dd && dd.y < 60 && !bot.inventory.items().some(i => /_pickaxe$/.test(i.name))) {
          const mem0 = loadMemory(); mem0.deathDrop = null; saveMemory(mem0); dd = null
          log('[death-drop] 掉落在地下且没镐, 放弃不卡死掉坑, 继续发育(监测教训)')
        }
        if (dd && Math.hypot(dd.x - pos().x, dd.z - pos().z) > 128) {
          const mem0 = loadMemory(); mem0.deathDrop = null; saveMemory(mem0)
          log(`[death-drop] 掉落距${Math.round(Math.hypot(dd.x - pos().x, dd.z - pos().z))}格太远, 5分钟捡不回还送死, 放弃重新发育(用户: 找不到就放弃)`)
          dd = null
        }
        if (dd && Date.now() - dd.at < 270000 && bot.health > 6 && !(dd.lastTryAt && Date.now() - dd.lastTryAt < 30000)) {
          const dist = Math.hypot(dd.x - pos().x, dd.z - pos().z)
          if (dist > 3 && dist <= 128) {
            const danger = nearestHostile(12)
            if (danger && bot.health < 16) { log('[death-drop] 掉落点附近有怪血不够, 先保命不冲'); await impl.flee({}, gen) }
            else {
              log(`[death-drop] 回去捡掉落 ${dd.x},${dd.y},${dd.z} 距${Math.round(dist)}格 剩${Math.round((300000-(Date.now()-dd.at))/1000)}秒`)
              behaviorLog('决策', 'recover_drop', `回死亡点捡掉落距${Math.round(dist)}格`)
              const go = await gotoNearXZ(dd.x, dd.z, 2, gen, 90000) // 重生点与死亡点高差大, 固定Y算不出路捡不回
              const distNow = Math.hypot(dd.x - pos().x, dd.z - pos().z)
              const verdict = deathDropClearDecision({ dist: distNow, gotoOk: go.ok })
              if (verdict.clear) {
                await pickupNearbyDrops(gen)
                const mem2 = loadMemory(); mem2.deathDrop = null; saveMemory(mem2)
                log('[death-drop] 已到死亡点捡掉落')
              } else {
                const mem2 = loadMemory(); if (mem2.deathDrop) { mem2.deathDrop.lastTryAt = Date.now(); saveMemory(mem2) }
                log('[death-drop] ' + verdict.reason)
              }
              continue
            }
          } else if (dist <= 3) { await pickupNearbyDrops(gen); const mem2 = loadMemory(); mem2.deathDrop = null; saveMemory(mem2) }
        } else if (dd && Date.now() - dd.at >= 270000) { const mem2 = loadMemory(); mem2.deathDrop = null; saveMemory(mem2); log('[death-drop] 掉落已超时消失, 不再回去') }
        // 路过没标记箱子打开看: 有用拿贵重不拿并标记, 血安全才去
        if (bot.health > 12 && !nearestHostile(10)) {
          const memC = loadMemory(); const knownC = new Set((memC.chests || []).map(c => `${c.x},${c.y},${c.z}`))
          const chestId = bot.registry.blocksByName.chest && bot.registry.blocksByName.chest.id
          const nearChest = chestId != null && bot.findBlocks({ matching: chestId, maxDistance: 14, count: 8 }).some(p2 => !knownC.has(`${p2.x},${p2.y},${p2.z}`))
          if (nearChest) { const rc = await impl.inspect_chest({}, gen); log('[develop] 检查没标记箱子: ' + rc.detail) }
        }
        // 白天路过/醒来先回收自己野外临时床(记录在记忆), 不把床丢在野外
        const wildBedRec = loadMemory().wildBed
        if (wildBedRec && !(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) &&
            !bot.inventory.items().some(i => /_bed$/.test(i.name)) &&
            Math.hypot(wildBedRec.x - pos().x, wildBedRec.z - pos().z) <= 64 && bot.health > 8) {
          log(`[sleep] 白天回收野外临时床 ${wildBedRec.x},${wildBedRec.y},${wildBedRec.z}`)
          await reclaimWildBed(new Vec3(wildBedRec.x, wildBedRec.y, wildBedRec.z), gen)
          continue
        }
        currentPlan = { action: plan.action, item: plan.item || null, reason: plan.reason, at: Date.now() }
        await placeTorchIfDark(gen)
        log(`[develop] 阶段${plan.stage} 下一步 ${plan.action}${plan.item ? ' ' + plan.item : ''}: ${plan.reason}`)
        behaviorLog('决策', plan.action + (plan.item ? '/' + plan.item : ''), plan.reason)
        steps.push(plan.action)
        // 有矿不挖别的: 附近16格有矿石且镐等级够, 先挖矿捡掉落再按计划
        if (['collect_stone','collect_log','collect'].includes(plan.action)) {
          const pickTier = bot.inventory.items().some(i=>/^(diamond|netherite)_pickaxe$/.test(i.name)) ? 4
            : bot.inventory.items().some(i=>/^iron_pickaxe$/.test(i.name)) ? 3
            : bot.inventory.items().some(i=>/^stone_pickaxe$/.test(i.name)) ? 2
            : bot.inventory.items().some(i=>/^wooden_pickaxe$/.test(i.name)) ? 1 : 0
          for (const ore of ORE_PRIORITY) {
            if (!orePickable(ore, pickTier)) continue
            // 有目的挖矿: 煤/铜够用不抢当前计划; 只挖露头且视线可见的近矿, 隔墙埋着的不绕不乱挖
            const coalHave = invCount('coal') + invCount('charcoal')
            if (/coal_ore/.test(ore) && coalHave >= 8) continue
            if (/copper_ore/.test(ore) && invCount('raw_copper') >= 16) continue
            const oid = bot.registry.blocksByName[ore] && bot.registry.blocksByName[ore].id
            if (oid == null) continue
            const near = bot.findBlocks({ matching: oid, maxDistance: 10, count: 16 })
              .map(p => bot.blockAt(p)).filter(b => b && b.position.distanceTo(pos()) <= 10)
              .filter(b => dryExposedTarget([[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].map(([dx,dy,dz]) => {
                const n = bot.blockAt(b.position.offset(dx, dy, dz)); return n ? n.name : 'air'
              }))) // 水下矿不优先挖
              .filter(b => digLineClear(bot.entity.position.offset(0, 1.62, 0), b.position,
                (x, y, z) => { const n = bot.blockAt(new Vec3(x, y, z)); return n && n.boundingBox === 'block' && !/_leaves$|vine/.test(n.name) }))
              .sort((b1, b2) => b1.position.distanceTo(pos()) - b2.position.distanceTo(pos()))[0]
            if (near) {
              log(`[develop] 附近露头矿 ${ore}@${near.position.x},${near.position.y},${near.position.z} 优先挖(目的:补${/coal/.test(ore) ? '煤做火把燃料' : '矿石储备'}), 挖完回计划`)
              behaviorLog('决策', 'mine/' + ore, '附近露头矿石优先, 有目的挖矿不乱挖')
              await impl.collect({ block: ore, count: 8 }, gen)
              break
            }
          }
        }
        let r = { ok: true, detail: '' }
        try {
          if (plan.action === 'eat') r = await impl.eat({}, gen)
          else if (plan.action === 'sleep') r = await impl.sleep({}, gen)
          else if (plan.action === 'fight') r = await impl.fight({}, gen)
          else if (plan.action === 'hide') {
            // 回血期间干活不傻站: 饥饿<18才吃顶到18+, 满了不吃; 附近整理/砍树/挖石轻活, 怪靠近立刻逃
            const tHide = Date.now(); let worked = 0
            while (gen === generation && bot.health < 16 && Date.now() - tHide < 90000) {
              if (nearestHostile(10)) { r = await impl.flee({}, gen); break }
              if (bot.food < 18 && bot.inventory.items().some(i => FOODS.includes(i.name))) await impl.eat({}, gen)
              // 轻活一轮: 整理背包或砍附近原木, 不拿食物傻站等回血
              try { await impl.organize({}, gen); worked++ } catch {}
              if (bot.health >= 16 || gen !== generation) break
              const nearLog = bot.findBlock({ matching: b => b && /(_log|_wood)$/.test(b.name), maxDistance: 16 })
              if (nearLog && !nearestHostile(12)) { try { await impl.collect({ block: nearLog.name, count: 2 }, gen); worked++ } catch {} }
              else await sleep(2000)
            }
            if (!r.detail) r = { ok: bot.health >= 14, detail: `边干活边回血结束(轻活${worked}轮) 血${Math.round(bot.health)} 饥饿${bot.food}饱和度${bot.foodSaturation ?? '?'}` }
          }
          else if (plan.action === 'flee') r = await impl.flee({}, gen)
          else if (plan.action === 'camp') r = await impl.camp({}, gen)
          else if (plan.action === 'go_home') r = await impl.go_home({ reason: plan.reason }, gen)
          else if (plan.action === 'hunt') r = await impl.hunt({ count: 3, needWool: !!plan.needWool, purpose: plan.needWool ? 'bed' : undefined, force: true, fromDevelop: true }, gen) // develop派的hunt不许再嵌套develop死循环
          else if (plan.action === 'escape_up') r = await impl.escape_up({}, gen)
          else if (plan.action === 'collect_log') {
            r = { ok: false, detail: '附近没树' }
            // 砍最近的树种, 不按固定顺序跑远找白桦(重生点深色橡木在眼前却卡2分钟教训)
            const nearLogs = bot.findBlocks({ matching: b => b && /(_log|_wood)$/.test(b.name), maxDistance: collectSearchRadius('oak_log'), count: 16 })
              .sort((a, b) => a.distanceTo(pos()) - b.distanceTo(pos()))
            const logTypes = [...new Set(nearLogs.map(p => { const b = bot.blockAt(p); return b && b.name }).filter(Boolean))]
            for (const lt of logTypes.slice(0, 3)) {
              r = await impl.collect({ block: lt, count: plan.count || 4 }, gen)
              if (r.ok) break
              log(`[develop] 砍 ${lt} 失败(${r.detail}), 换下一种树目标, 不乱逛`)
            }
            if (!r.ok) r = await impl.wander({ purpose: '找树砍原木' }, gen)
          } else if (plan.action === 'collect_stone') r = await impl.collect({ block: 'stone', count: plan.count || 24 }, gen)
          else if (plan.action === 'craft') {
            r = await impl.craft({ item: plan.item, count: plan.count || 1 }, gen)
            if (!r.ok && /工作台/.test(r.detail) && !invCount('crafting_table')) {
              // 没工作台才做一个带身上, craft 内部复用/放置/挖回, 不重复放地上
              const mk = await impl.craft({ item: 'crafting_table', count: 1 }, gen)
              if (mk.ok) r = await impl.craft({ item: plan.item, count: plan.count || 1 }, gen)
            }
            if (r.ok && /_(helmet|chestplate|leggings|boots)$/.test(plan.item)) {
              const piece = bot.inventory.items().find(i => i.name === plan.item)
              const dest = plan.item.endsWith('_helmet') ? 'head' : plan.item.endsWith('_chestplate') ? 'torso'
                : plan.item.endsWith('_leggings') ? 'legs' : 'feet'
              if (piece) try { await bot.equip(piece, dest) } catch {}
            }
          } else if (plan.action === 'mine') r = await impl.mine({ ore: plan.ore, count: plan.count || 12 }, gen)
          else if (plan.action === 'smelt') r = await impl.smelt({ item: plan.item }, gen)
          else if (plan.action === 'collect_furnace') r = await impl.collect_furnace({}, gen)
          else if (plan.action === 'retrieve_food') {
            const knownFood = ['bread','cooked_beef','cooked_porkchop','cooked_mutton','cooked_chicken','baked_potato']
              .filter(fn => findChestsForItem(loadMemory(), fn).length)
            r = { ok: false, detail: '食物箱记忆里没找到熟食' }
            for (const fn of knownFood) { const rr = await impl.retrieve({ item: fn, count: 18 }, gen); if (rr.ok) { r = rr; break } r = rr }
          }
          else if (plan.action === 'store_food') {
            const cookedItems = aggregateItems(bot.inventory.items()).filter(i => COOKED_RE.test(i.name))
              .sort((x, y) => y.count - x.count)
            const excess = cookedItems.reduce((sum, i) => sum + i.count, 0) - 16
            r = cookedItems.length && excess > 0
              ? await impl.store({ item: cookedItems[0].name, count: Math.min(excess, cookedItems[0].count) }, gen)
              : { ok: false, detail: '熟食没有超出随身16的余量可存' }
          }
          else if (plan.action === 'mine_diamond') {
            r = await impl.mine({ ore: 'deepslate_diamond_ore', count: 4 }, gen)
            if (!r.ok) r = await impl.mine({ ore: 'diamond_ore', count: 4 }, gen)
          }
        } catch (e) { r = { ok: false, detail: e.message } }
        log(`[develop] ${plan.action} 结果 ok=${r.ok} ${r.detail}`)
        if (!r.ok) {
          const key = plan.action + ':' + (plan.item || '')
          failStreak = key === failKey ? failStreak + 1 : 1; failKey = key
          const wait = Math.min(30000, 3000 * failStreak)
          log(`[develop] ${key} 连续失败${failStreak}次, 退避${wait / 1000}秒再决策, 不空转`)
          await sleep(wait)
          // 同一收集连败2次=这地方没目标, 换地方再找, 不原地重试死循环(树冠找石教训)
          if (failStreak >= 2 && ['collect_stone', 'collect_log', 'collect'].includes(plan.action) && gen === generation) {
            log(`[develop] ${key} 连败${failStreak}次, 换地方搜索, 不原地死循环`)
            await impl.wander({ purpose: `换地方找${plan.action === 'collect_stone' ? '露头石头' : '目标'}` }, gen)
            failStreak = 0; failKey = ''
          }
        } else { failKey = ''; failStreak = 0 }
        if (bot.health <= 6) { await impl.flee({}, gen); break }
      }
      const inv = invMap()
      return { ok: steps.length > 0 && bot.health > 0,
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
          try { await digTimeout(bot.blockAt(spot), 'farm'); harvested++ } catch { continue }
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
      { const m = loadMemory(); m.packedForTravel = true; m.travelGoal = { x: tx, z: tz }; saveMemory(m) }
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
        if (d < 24) { const m = loadMemory(); m.packedForTravel = false; saveMemory(m); return { ok: true, detail: `已到目标附近(${Math.round(pos().x)},${Math.round(pos().z)}距${Math.round(d)}格), 停下等确认家地点不建房; ${notes.join('; ')}` } }
        const night = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
        if (night) {
          await placeTorchIfDark(gen)
          const hostile = nearestHostile(14)
          if (hostile && bot.health >= 14 && bot.inventory.items().some(i => /sword|axe/.test(i.name))) { await impl.fight({}, gen); continue }
          if (hostile && bot.health < 14) { await impl.flee({}, gen); continue }
          notes.push('夜里带火把继续赶路/发育, 不挂机')
        }
        if (bot.health <= 10 || bot.food <= 12) {
          if (bot.inventory.items().some(i => FOODS.includes(i.name))) { const er = await impl.eat({}, gen); notes.push('赶路先吃储备:' + er.detail); if (bot.food > 12 && bot.health > 10) continue }
          const r = await impl.hunt({ count: 3 }, gen); notes.push('补给:' + r.detail)
          if (bot.food <= 6) { const r2 = await impl.develop({ target: 'stone', minutes: 2 }, gen); notes.push(r2.detail) }
          continue
        }
        // 路标: 朝目标走最多96格, 短路标绕地形不卡死
        const step = Math.min(96, d)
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
        let go = await gotoNear(wx, pos().y, wz, 3, gen, 120000)
        notes.push(go.ok ? `到路标${Math.round(wx)},${Math.round(wz)}距${Math.round(distTo())}` : '路标受阻:' + go.detail)
        if (!go.ok && gen === generation) {
          // 受阻换角度绕: 垂直方向偏移48格再朝目标, 不发育空转不直线送死
          const px = -(tz - pos().z) / d, pz = (tx - pos().x) / d
          const side = Math.random() < 0.5 ? 1 : -1
          go = await gotoNear(pos().x + px * 48 * side, pos().y, pos().z + pz * 48 * side, 3, gen, 90000)
          notes.push(go.ok ? '绕行成功继续赶路' : '绕行也受阻:' + go.detail)
        }
      }
      return { ok: distTo() < 24, detail: `赶路${Math.round((Date.now() - t0) / 1000)}秒 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 距目标${Math.round(distTo())}格 血${Math.round(bot.health)} 饿${bot.food}; ${notes.slice(-4).join('; ')}` }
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
        if (existing && LANDING_HAZARDS.has(existing.name) && existing.boundingBox === 'block') {
          bot.clearControlStates(); return { ok: placed > 0, detail: `搭路前方是${existing.name}危险块, 不走上去, 已搭${placed}格` }
        }
        if (!existing || ['air', 'cave_air', 'water', 'lava', 'fire', 'soul_fire'].includes(existing.name)) {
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
        const padRank = n => /^(dirt|grass_block|coarse_dirt|rooted_dirt)$/.test(n) ? 0
          : /^(cobblestone|cobbled_deepslate|stone|netherrack|tuff|andesite|diorite|granite)$/.test(n) ? 1
          : /_planks$/.test(n) ? 2 : /(_log|_wood|_stem|_hyphae)$/.test(n) ? 3 : 9 // 原木最后垫, 没垫块也能整棵砍完再拆回
        const blockItem = bot.inventory.items().filter(x => padRank(x.name) < 9)
          .sort((x, y) => padRank(x.name) - padRank(y.name))[0]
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
      return { ok: Math.floor(pos().y) > startY, placed, column: pos().floored(), detail: `垫脚升${placed}格 y ${startY}->${Math.floor(pos().y)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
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
      // 无目标不乱动: 没写明目的的 wander 一律转发育计划; 搜索必须带 purpose 且限16格
      if (!a || !a.purpose) {
        log('[wander] 无目的乱逛拦截, 转 develop 按发育计划干活')
        return impl.develop({ target: 'diamond', minutes: 4 }, gen)
      }
      const p = pos()
      const x = p.x + (Math.random() * 32 - 16), z = p.z + (Math.random() * 32 - 16)
      log(`[wander] 目的搜索: ${a.purpose}`)
      return gotoNear(x, p.y, z, 2, gen, 60000)
    },
    async organize (a, gen) {
      const r = await organizeInventory(gen)
      let detail = `背包整理好了(移动${r.moves}次): ${r.summary.text}`
      // 背包满(空位<=1)自动把材料存进箱子腾地方, 工具/食物/火把留随身
      if (r.summary.freeSlots <= 1 && a.autoStore !== false && !loadMemory().packedForTravel && gen === generation) {
        const plan = depositPlan(bot.inventory.items(), { allMaterials: true })
        if (plan.length) {
          const s = await impl.store({ allMaterials: true }, gen)
          detail += `; 背包满自动存材料: ${s.detail}`
        }
      }
      return { ok: true, detail, summary: r.summary }
    },
    async store (a, gen) {
      // P1-1 store默认回家存仓: 有家且不在家先go_home; 临时箱只作离家太远+背包满的例外并登记回收
      const homeSt = homeStatus(loadMemory())
      const homeDistSt = homeSt.hasHome ? Math.hypot(homeSt.x - pos().x, homeSt.z - pos().z) : 999
      if (homeSt.hasHome && homeDistSt > 24 && homeDistSt <= 256 && !a.local && !loadMemory().packedForTravel) {
        const gr = await impl.go_home({ reason: '回家存仓', store: false }, gen)
        if (!gr.ok) {
          const empty = typeof bot.inventory.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : 99
          if (empty > 2) return { ok: false, detail: `回家存仓失败(${gr.detail}), 背包还有空位${empty}不沿途乱放箱子, 稍后再存` }
          log('[store] 回家失败且背包满, 临时箱例外登记坐标之后回收合并: ' + gr.detail)
        }
      }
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
    async inspect_chest (a, gen) {
      // 没标记箱子打开看: 有用基础物拿, 贵重不拿, 标记记录坐标+剩余清单
      const mem0 = loadMemory()
      const known = new Set((mem0.chests || []).map(c => `${c.x},${c.y},${c.z}`))
      const ids = ['chest','barrel'].map(n => bot.registry.blocksByName[n] && bot.registry.blocksByName[n].id).filter(x => x != null)
      let spots = []
      for (const id of ids) spots = spots.concat(bot.findBlocks({ matching: id, maxDistance: 32, count: 16 }))
      spots = spots.filter(p2 => !known.has(`${p2.x},${p2.y},${p2.z}`)).sort((x, y) => x.distanceTo(pos()) - y.distanceTo(pos()))
      if (!spots.length) return { ok: true, detail: '附近没有没标记的箱子' }
      const chestPos = spots[0]
      const go = await gotoNear(chestPos.x, chestPos.y, chestPos.z, 2, gen, 60000)
      if (!go.ok) return { ok: false, detail: `没标记箱子 ${chestPos.x},${chestPos.y},${chestPos.z} 走不到: ${go.detail}` }
      const blk = bot.blockAt(chestPos)
      if (!blk || !/chest|barrel/.test(blk.name)) return { ok: false, detail: '箱子不见了' }
      let win = null
      try {
        win = await openChestWindow(blk)
        const inside = readContainerItems(win)
        const plan = chestLootPlan(inside, {})
        const taken = []
        for (const t of plan.take) {
          const takeN = Math.min(t.count, inventorySpaceFor(t.name))
          if (takeN <= 0) continue
          try { await win.withdraw(t.type, null, takeN); taken.push(`${t.name}x${takeN}`); await sleep(150) } catch {}
        }
        const after = readContainerItems(win)
        await closeChestWindow(win); win = null
        updateChestMemory(chestPos, aggregateToMap(after), `发现的没标记箱子已检查标记, 拿了有用基础物[${taken.join(',') || '无'}], 贵重/用不上的留着不拿别人贵重物品`)
        const mem = loadMemory(); if (!Array.isArray(mem.places)) mem.places = []
        if (!mem.places.some(pl => pl.name === '发现箱子' && pl.x === chestPos.x && pl.z === chestPos.z))
          mem.places.push({ name: '发现箱子', x: chestPos.x, y: chestPos.y, z: chestPos.z, category: 'other', note: `y=${chestPos.y}; 已检查标记, 剩余: ${itemsText(aggregateToMap(after))}`, at: new Date().toISOString() })
        saveMemory(mem)
        log(`[chest] 没标记箱子 ${chestPos.x},${chestPos.y},${chestPos.z} 里面[${itemsText(aggregateToMap(inside))}] 拿[${taken.join(',')}] 留[${plan.leave.map(x => x.name + 'x' + x.count).join(',')}] 已标记记录`)
        return { ok: true, detail: `没标记箱子(${chestPos.x},${chestPos.y},${chestPos.z})打开看了: 里面${itemsText(aggregateToMap(inside))}; 拿有用${taken.join(',') || '无'}; 贵重不拿; 已标记记录剩余${itemsText(aggregateToMap(after))}` }
      } catch (e) { await closeChestWindow(win); return { ok: false, detail: '打开没标记箱子失败: ' + e.message } }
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
    async pack (a, gen) {
      // 收拾营地全部家当出发: 营地周边分类箱逐件取回(食物/装备/铁锭优先, 杂物有空位才带), 穿甲带盾整理
      const mem = loadMemory(); mem.packedForTravel = true; saveMemory(mem)
      const base = findPlaces(mem).find(x => ['survival_base', 'base', 'home'].includes(x.category) && x.x != null)
      const cx = base ? base.x : pos().x, cz = base ? base.z : pos().z
      const chests = (Array.isArray(mem.chests) ? mem.chests : [])
        .filter(c => Math.hypot(c.x - cx, c.z - cz) <= 64)
      if (!chests.length) return { ok: false, detail: `营地(${Math.round(cx)},${Math.round(cz)})周边64格记忆里没箱子, 没东西可收拾` }
      const prio = n => /^(cooked_|bread|baked_potato)/.test(n) ? 0
        : /_(helmet|chestplate|leggings|boots)$|^shield$/.test(n) ? 1
        : /^(iron_ingot|diamond|gold_ingot|raw_iron|coal|charcoal|torch)$/.test(n) ? 2
        : /_(pickaxe|axe|sword|shovel)$|_wool$|_bed$/.test(n) ? 3
        : /(_log|_planks|stick|cobblestone)$/.test(n) ? 4 : 5
      const wanted = new Map()
      for (const c of chests) for (const [name, count] of Object.entries(c.items || {}))
        wanted.set(name, (wanted.get(name) || 0) + count)
      const notes = []
      for (const [name, count] of [...wanted.entries()].sort((x, y) => prio(x[0]) - prio(y[0]))) {
        if (gen !== generation) break
        if (prio(name) >= 5 && inventorySpaceFor(name) < count) { notes.push(`${name}x${count}背包没空位先不带`); continue }
        const r = await impl.retrieve({ item: name, count }, gen)
        notes.push(`${name}x${count}:${r.ok ? '已带上' : r.detail}`)
        log('[pack] ' + notes[notes.length - 1])
      }
      const worn = await equipBestArmor('收拾出发')
      try { await organizeInventory(gen) } catch {}
      const invNow = Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
      const cooked = cookedFoodCount(invNow)
      const left = (loadMemory().chests || []).filter(c => Math.hypot(c.x - cx, c.z - cz) <= 64)
        .flatMap(c => Object.entries(c.items || {}).map(([n, v]) => `${n}x${v}`))
      return { ok: cooked >= 16, detail: `收拾营地家当完成: 身上熟食${cooked} 穿甲${worn.join(',') || '已穿'} 背包${itemsText(invNow, 14)}; 营地箱子剩余${left.length ? left.join(',') : '空'}; ${notes.join('; ')}` }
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
  function safeSpotNear (exclude = new Set()) {
    const feet = pos().floored()
    const candidates = []
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      if (Math.abs(dx) + Math.abs(dz) < 1) continue
      for (const dy of [0, -1, 1]) {
        const target = feet.offset(dx, dy, dz)
        if (exclude.has(`${target.x},${target.y},${target.z}`)) continue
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
  async function findSafePlaceSpot (gen, exclude = new Set()) {
    let spot = safeSpotNear(exclude)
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
    spot = safeSpotNear(exclude)
    return spot
  }
  async function placeBlockAt (target, itemName) {
    const item = bot.inventory.items().find(i => i.name === itemName)
    if (!item) return { ok: false, detail: `背包里没有 ${itemName}` }
    const ref = bot.blockAt(target.offset(0, -1, 0))
    if (!ref || ref.name === 'air') return { ok: false, detail: '下面没有实地垫着' }
    try {
      await bot.equip(item, 'hand')
      bot.setControlState('sneak', true)
      const faces = [
        [ref, new Vec3(0, 1, 0)],
        [bot.blockAt(target.offset(1, 0, 0)), new Vec3(-1, 0, 0)],
        [bot.blockAt(target.offset(-1, 0, 0)), new Vec3(1, 0, 0)],
        [bot.blockAt(target.offset(0, 0, 1)), new Vec3(0, 0, -1)],
        [bot.blockAt(target.offset(0, 0, -1)), new Vec3(0, 0, 1)]
      ]
      let lastErr = ''
      for (const [refBlock, face] of faces) {
        if (!refBlock || refBlock.name === 'air' || LIQUIDS.has(refBlock.name)) continue
        try {
          await bot.lookAt(refBlock.position.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5), true)
          await bot.placeBlock(refBlock, face)
          await sleep(250)
          if (blockNameAt(target) === itemName) {
            bot.setControlState('sneak', false)
            return { ok: true, detail: `已放在 ${target.x},${target.y},${target.z}` }
          }
          lastErr = `放完检查是 ${blockNameAt(target) || '未知'}`
        } catch (e) { lastErr = e.message }
      }
      bot.setControlState('sneak', false)
      return { ok: false, detail: lastErr || '所有面都放不上' }
    } catch (e) { bot.setControlState('sneak', false); return { ok: false, detail: e.message } }
  }
  // 没箱子时合成: 8 木板(缺木板有原木先锯木板; 没工作台先做一个放旁边), 材料不够明确报错
  async function ensureChestItem (gen) {
    if (invCount('chest') > 0) return { ok: true, detail: '背包里已有箱子' }
    const tableId = bot.registry.blocksByName.crafting_table && bot.registry.blocksByName.crafting_table.id
    let tableBlock = null
    try { tableBlock = tableId != null ? bot.findBlock({ matching: tableId, maxDistance: 32 }) : null } catch {}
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
    if (!tableBlock && invCount('crafting_table') === 0) {
      const madeTable = await impl.craft({ item: 'crafting_table', count: 1 }, gen)
      if (!madeTable.ok) return { ok: false, detail: '合成工作台失败: ' + madeTable.detail }
    }
    // craft 内部复用附近工作台, 没有才放一个并挖回, 不重复放置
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
  const STONE_LIKE = /stone|deepslate|granite|diorite|andesite|tuff|calcite|basalt|netherrack|_ore$|obsidian|brick|concrete|terracotta|cobblestone/
  async function pickupNearbyDrops (gen, maxDist = 16) {
    // 挖/打/合成后捡完附近掉落再走, 背包到账确认
    const before = bot.inventory.items().reduce((x, i) => x + i.count, 0)
    for (let t = 0; t < 10 && gen === generation; t++) {
      const drops = Object.values(bot.entities || {}).filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(pos()) < maxDist)
        .sort((a, b) => a.position.distanceTo(pos()) - b.position.distanceTo(pos()))
      if (!drops.length) break
      const dp = drops[0].position
      if (dp.distanceTo(pos()) > 2.5) await gotoNear(dp.x, dp.y, dp.z, 1, gen, 8000)
      else { try { await bot.lookAt(dp.offset(0, 0.3, 0), true) } catch {}; bot.setControlState('forward', true); await sleep(500); bot.clearControlStates() }
      await sleep(250)
    }
    const after = bot.inventory.items().reduce((x, i) => x + i.count, 0)
    if (after > before) log(`[pickup] 捡掉落到账 +${after - before}`)
    return after - before
  }
  async function digTimeout (blk, ms = 12000, purpose) {
    if (typeof ms === 'string') { purpose = ms; ms = 12000 }
    const gate = digGate(purpose)
    if (!gate.ok) { log(`[dig] 拦截无目标挖掘 ${blk && blk.name}: ${gate.reason}`); throw new Error(gate.reason) }
    // P0-2 中央硬门禁: 人造方块/保护区不挖; repair 只许挖回自己临时工作台/熔炉/火把
    if (blk && blk.position) {
      const ownShelter = purpose === 'repair' && (loadMemory().shelters || []).some(sh => sh && !sh.dismantled &&
        (sh.blocks || []).some(b => b.x === blk.position.x && b.y === blk.position.y && b.z === blk.position.z))
      const ownTemp = purpose === 'repair' && (['crafting_table','furnace','torch','wall_torch'].includes(blk.name) || /_bed$/.test(blk.name) || ownShelter)
      const pr = isProtected(blk.position, ownTemp ? null : blk.name)
      if (pr.protected && !ownTemp) {
        log(`[dig] 保护区拦截 ${blk.name}@${blk.position}: ${pr.reason}`)
        throw new Error(`保护区不挖 ${blk.name}: ${pr.reason}`)
      }
      if (purpose === 'escape' && !isNaturalDigBlock(blk.name)) throw new Error(`脱困只挖天然方块, 不挖 ${blk.name}`)
    }
    log(`[dig] 目标${purpose} 挖 ${blk.name}@${blk.position}`)
    if (blk && STONE_LIKE.test(blk.name) && !bot.inventory.items().some(i => /_pickaxe$/.test(i.name))) {
      log(`[tool] 硬禁空手挖石: ${blk.name}, 先合成木镐`)
      throw new Error(`没镐禁止挖 ${blk.name}, 先合成木镐`)
    }
    await equipBestTool(blk)
    const eye = pos().offset(0, 1.62, 0)
    const clear = digLineClear(eye, blk.position, (x, y, z) => {
      const b = bot.blockAt(new Vec3(x, y, z))
      return !!(b && b.boundingBox === 'block' && !['air','cave_air','water','lava'].includes(b.name) && !/_leaves$|vine/.test(b.name))
    })
    if (!clear) throw new Error(`隔着方块不挖 ${blk.name}@${blk.position}, 先绕到能看见目标的位置`)
    try { await bot.lookAt(blk.position.offset(0.5, 0.5, 0.5), true) } catch {}
    let timer
    try {
      await Promise.race([bot.dig(blk), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('挖方块超时')), ms) })])
    } catch (e) { try { bot.stopDigging() } catch {}; throw e } finally { clearTimeout(timer) }
  }
  async function reclaimBlock (spot, name) {
    // 自己临时放的工作台/熔炉用完挖回带走, 不在地上留一排
    try {
      const blk = bot.blockAt(spot)
      if (!blk || blk.name !== name) return false
      await equipBestTool(blk)
      await digTimeout(blk, 'repair')
      await sleep(500)
      await gotoNear(spot.x, spot.y, spot.z, 0, generation, 8000)
      await sleep(400)
      log(`[reclaim] 挖回 ${name} 背包现有${invCount(name)}`)
      return invCount(name) > 0
    } catch (e) { log(`[reclaim] 挖回 ${name} 失败: ${e.message}`); return false }
  }
  async function reclaimWildBed (spot, gen) {
    // 野外临时床回收带走并验证到账: 两半都扫, 挖完捡掉落, 背包有床才清记录(睡完床丢地上教训)
    if (!spot) return false
    const bedCount = () => bot.inventory.items().filter(i => /_bed$/.test(i.name)).reduce((x, i) => x + i.count, 0)
    const before = bedCount()
    try {
      if (Math.hypot(spot.x - pos().x, spot.z - pos().z) > 3) await gotoNear(spot.x, spot.y, spot.z, 2, gen, 60000)
      for (let round = 0; round < 4 && gen === generation; round++) {
        let foundBed = null
        for (let dx = -1; dx <= 1 && !foundBed; dx++) for (let dz = -1; dz <= 1; dz++) {
          const b = bot.blockAt(new Vec3(spot.x + dx, spot.y, spot.z + dz))
          if (b && /_bed$/.test(b.name)) { foundBed = b; break }
        }
        if (!foundBed) break
        await digTimeout(foundBed, 'repair')
        await sleep(500); await pickupNearbyDrops(gen, 16)
      }
      await pickupNearbyDrops(gen, 16)
      const ok = bedCount() > before || bedCount() > 0
      if (ok) { const mem = loadMemory(); mem.wildBed = null; saveMemory(mem); log(`[sleep] 野外临时床已回收带走, 背包床x${bedCount()}`) }
      else log(`[sleep] 野外临时床回收未到账(背包床x${bedCount()}), 保留记录下次回来拿 ${spot.x},${spot.y},${spot.z}`)
      return ok
    } catch (e) { log('[sleep] 回收临时床失败保留记录: ' + e.message); return false }
  }
  let lastTorchAt = 0
  async function placeTorchIfDark (gen, opts2 = {}) {
    const night = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
    // opts2.dark: 白天矿洞/暗处也插(mode传); opts2.nearOnly: 只放脚边, 不为插火把走开12格
    if ((!night && !opts2.dark) || Date.now() - lastTorchAt < 45000 || !invCount('torch')) return false
    const torchId = bot.registry.blocksByName.torch && bot.registry.blocksByName.torch.id
    if (torchId != null && bot.findBlock({ matching: torchId, maxDistance: 6 })) return false
    const spot = opts2.nearOnly ? safeSpotNear() : await findSafePlaceSpot(gen)
    if (!spot) return false
    const placed = await placeBlockAt(spot, 'torch')
    if (placed.ok) { lastTorchAt = Date.now(); log(`[torch] 夜里插火把照明 ${spot.x},${spot.y},${spot.z}`) }
    return placed.ok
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

  let armorBusy = false
  async function equipBestArmor (why = '自查') {
    if (armorBusy || !bot.entity || !(bot.health > 0) || bot.targetDigBlock) return []
    armorBusy = true
    const worn = []
    try {
      const slots = bot.inventory.slots || []
      const equipped = { head: slots[5], torso: slots[6], legs: slots[7], feet: slots[8], 'off-hand': slots[45] }
      for (const step of armorPlan(bot.inventory.items(), equipped)) {
        try {
          await bot.equip(step.item, step.dest)
          worn.push(step.item.name)
          log(`[equip] 自动穿甲(${why}): ${step.item.name} -> ${step.dest}${step.replace ? ' 换下' + step.replace : ''}`)
          await sleep(250)
        } catch (e) { log(`[equip] 穿 ${step.item.name} 失败: ${e.message}`) }
      }
    } catch {} finally { armorBusy = false }
    return worn
  }
  async function equipWeapon () {
    const rank = n => {
      const tier = n.startsWith('netherite') ? 50 : n.startsWith('diamond') ? 40 : n.startsWith('iron') ? 30
        : n.startsWith('stone') ? 20 : n.startsWith('golden') ? 15 : n.startsWith('wooden') ? 10 : 0
      return tier + (n.endsWith('_sword') ? 5 : n.endsWith('_axe') ? 3 : 0)
    }
    const w = bot.inventory.items().filter(i => /_(sword|axe)$/.test(i.name))
      .sort((a, b) => rank(b.name) - rank(a.name))[0]
    if (w) {
      try { await bot.equip(w, 'hand'); log(`[combat] 装备最强武器 ${w.name}`) } catch {}
      return w.name
    }
    log('[combat] 背包没剑/斧, 只能空手, 优先做武器')
    return null
  }
  let lastAttackAt = 0
  async function critAttack (target) {
    const weapon = await equipWeapon()
    const cooldown = weapon && weapon.endsWith('_axe') ? 1000 : 650
    const wait = cooldown - (Date.now() - lastAttackAt)
    if (wait > 0) await sleep(wait)
    try { await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true) } catch {}
    // 暴击条件: 离地、下落 vy<0、非疾跑; 疾跑攻击只击退不暴击
    bot.clearControlStates()
    bot.setControlState('sprint', false)
    bot.setControlState('jump', true)
    await sleep(120)
    bot.setControlState('jump', false)
    let falling = false
    for (let i = 0; i < 24; i++) {
      const vy = bot.entity.velocity ? bot.entity.velocity.y : 0
      if (!bot.entity.onGround && vy < -0.08) { falling = true; break }
      await sleep(25)
    }
    try { await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true) } catch {}
    bot.attack(target)
    lastAttackAt = Date.now()
    log(`[combat] ${falling ? '下落暴击' : '普通攻击(未等到下落)'} weapon=${weapon || '空手'} vy=${bot.entity.velocity ? bot.entity.velocity.y.toFixed(2) : '?'}`)
    let dir = Math.random() < 0.5 ? 'left' : 'right'
    const sideOk = d => { const yaw = bot.entity.yaw || 0; const sgn = d === 'left' ? 1 : -1
      const cell = pos().offset(Math.cos(yaw) * sgn * 1.5, 0, -Math.sin(yaw) * sgn * 1.5).floored()
      const f = bot.blockAt(cell)
      return (f && f.boundingBox === 'block' && !LANDING_HAZARDS.has(f.name)) || landingVerdictAt(cell, { maxHeightDiff: 2 }).verdict.ok }
    if (!sideOk(dir)) dir = sideOk(dir === 'left' ? 'right' : 'left') ? (dir === 'left' ? 'right' : 'left') : null
    if (dir) bot.setControlState(dir, true) // 两边都是悬崖就不侧移, 不为走位掉坑
    await sleep(300)
    bot.clearControlStates()
  }
  async function equipBestTool (blk) {
    // 挖任何方块前装备对应工具: 镐挖石/矿, 斧砍木, 锹挖土沙, 剪刀剪羊毛/树叶
    try {
      const name = blk.name || ''
      const want = /crafting_table|chest|barrel|_log|_wood|planks|_stem|_hyphae|fence|door|trapdoor|stairs|slab|bookshelf|ladder|sign|bed/.test(name) ? /_axe$/ // 木质方块/工作台/箱子用斧, 不用镐
        : /stone|ore|deepslate|cobblestone|granite|diorite|andesite|tuff|calcite|basalt|netherrack|obsidian|brick|concrete|terracotta|furnace/.test(name) ? /_pickaxe$/
          : /dirt|grass_block|sand|gravel|clay|snow|mud|soul|podzol|mycelium/.test(name) ? /_shovel$/
            : /leaves|wool|cobweb|vine/.test(name) ? /shears/
              : /glass/.test(name) ? /shears|_pickaxe$/ // 玻璃需精准采集才掉, 没附魔不硬挖
                : /pickaxe|axe|shovel|shears/
      const rank = n => n.startsWith('netherite') ? 5 : n.startsWith('diamond') ? 4 : n.startsWith('iron') ? 3 : n.startsWith('stone') ? 2 : 1
      const durLeft = i => (i.maxDurability ? i.maxDurability - (i.durabilityUsed || 0) : 9999)
      const tools = bot.inventory.items().filter(i => want.test(i.name))
        .sort((a, b) => rank(b.name) - rank(a.name) || durLeft(a) - durLeft(b)) // 同档先用耐久低的用完不浪费
      if (!tools.length) {
        // 空手能掉落的方块(原木/木板/泥土/沙/树叶等)允许空手, 否则开局没斧砍不了树死循环(单人训练实测)
        // 只有石/矿类没镐不掉落, 才硬禁空手挖
        if (/stone|ore|deepslate|cobblestone|granite|diorite|andesite|tuff|calcite|basalt|netherrack|obsidian|brick|concrete|terracotta|furnace/.test(name)) {
          log(`[tool] 挖 ${name} 没镐, 不空手挖石/矿`)
          return null
        }
        log(`[tool] 挖 ${name} 没对应工具, 空手能掉落先空手挖`)
        return 'hand'
      }
      const best = tools[0]
      if (!bot.heldItem || bot.heldItem.type !== best.type) await bot.equip(best, 'hand')
      const dl = best.maxDurability ? best.maxDurability - (best.durabilityUsed || 0) : null
      log(`[tool] 挖 ${name} 装备 ${best.name}${dl != null && dl < 20 ? ` 耐久只剩${dl}, 提前补备用工具不半路断` : ''}`)
      return best.name
    } catch { return null }
  }


  // 300ms保命反射: 不等技能/AI决策, 危险立刻中断当前动作逃跑/进食, 安全后恢复原技能
  let lastReflexAt = 0; let reflexBusy = false; let reflexPromise = null; let reflexAct = null
  let hpTrack = { hp: 20, at: Date.now() } // 掉血速率: 夜里僵尸11秒打掉16血, 只看血量阈值太晚
  const reflexTimer = setInterval(async () => {
    try {
      if (!bot.entity || !(bot.health > 0) || reflexBusy || Date.now() - lastReflexAt < 5000) return // 出生/死亡血量0不误触发
      // 氧气反射(self_preservation): 头在水下氧气<=6立刻上浮换气, 微动作不打断赶路/技能
      const headBlk = bot.blockAt(pos().floored().offset(0, 1, 0))
      if (bot.oxygenLevel != null && bot.oxygenLevel <= 6 && headBlk && headBlk.name === 'water') {
        lastReflexAt = Date.now()
        log(`[保命反射300ms] 氧气${bot.oxygenLevel}低, 上浮换气不溺水`)
        try { await bot.look(bot.entity.yaw || 0, 0.5, true) } catch {}
        bot.setControlState('jump', true)
        setTimeout(() => { try { bot.setControlState('jump', false) } catch {} }, 2500)
        return
      }
      if (current && ['flee','fight','eat','sleep','hide'].includes(current.name)) return
      const hostile = nearestHostile(10)
      const isNight = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
      const hasStoneSword = bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_sword$/.test(i.name))
      const inLava = (() => { const b = bot.blockAt(pos().floored()); return b && b.name === 'lava' })()
      let act = null; let why = ''
      const nowMs = Date.now()
      const hpDrop = (nowMs - hpTrack.at <= 4000) ? hpTrack.hp - bot.health : 0
      if (nowMs - hpTrack.at > 4000 || bot.health > hpTrack.hp) hpTrack = { hp: bot.health, at: nowMs }
      const hostileDist = hostile ? hostile.position.distanceTo(pos()) : 999
      if (inLava || (bot.health <= 8 && hostile) || hpDrop >= 5 || (hostile && bot.health < 16) || // 血低无怪不逃: 交给计划吃/躲回血, 逃跑打断一切只会耗死(监测教训)
        (isNight && hostile && (hostileDist < 8 || !hasStoneSword || bot.health < 18))) {
        // 夜里怪贴脸(<8格)不管血满不满先拉开, 有石剑血>=16改战斗不怂跑
        const hsAll = Object.values(bot.entities || {}).filter(e => e && HOSTILES.has(e.name) && e.position && e.position.distanceTo(pos()) <= 16)
          .map(e => ({ name: e.name, dist: e.position.distanceTo(pos()) }))
        const cd = combatDecision({ hostiles: hsAll, hp: bot.health, hasSword: hasStoneSword,
          hasBow: bot.inventory.items().some(i => i.name === 'bow') && bot.inventory.items().some(i => i.name === 'arrow'),
          hasShield: bot.inventory.items().some(i => i.name === 'shield') })
        act = (cd.act === 'fight' && hpDrop < 5 && hostileDist < 10) ? 'fight' : 'flee'
        why += ' | ' + cd.reason
        why = inLava ? '岩浆' : `怪${hostile ? hostile.name : ''}${hostileDist.toFixed(1)}格/血${Math.round(bot.health)}/4秒掉${Math.round(hpDrop)}${hasStoneSword ? '' : '/没石剑'}`
      }
      else if (bot.food <= 6) { // 紧急食物最高优先, 中断一切: 有食物吃任何食物, 没食物立刻打猎采食
        act = bot.inventory.items().some(i => FOODS.includes(i.name)) ? 'eat' : 'hunt'
        why = `饥饿${bot.food}紧急, ${act === 'eat' ? '吃任何食物保命' : '没食物立刻打猎采食'}`
      }
      else if (bot.health < 16 && bot.food < 18 && bot.inventory.items().some(i => FOODS.includes(i.name))) { act = 'eat'; why = `残血${Math.round(bot.health)}/饥饿${bot.food}, 吃熟食顶到18+回血` }
      if (!act) return
      const gate = reflexInterruptDecision({ currentName: current && current.name, currentPlanAction: currentPlan && currentPlan.action,
        y: pos().y, hp: bot.health, inLava })
      if (!gate.interrupt) { lastReflexAt = Date.now(); log('[保命反射] 不打断: ' + gate.reason); return }
      lastReflexAt = Date.now(); reflexBusy = true
      const resume = current ? { name: current.name, args: current.args } : null
      log(`[保命反射300ms] ${why}, 中断 ${resume ? resume.name : '无'} -> ${act}`)
      generation++ // 保命抢占: 中断当前动作, 旧技能gen失效自动退出; 排队技能作废防恢复后打架
      current = null
      if (queued) { const q = queued; queued = null; q.resolve(result(q.name, false, '保命反射抢占, 排队技能取消')) }
      try { bot.pathfinder.setGoal(null); bot.clearControlStates(); bot.stopDigging() } catch {}
      const gen = generation
      reflexAct = act
      reflexPromise = (async () => {
        try {
          const r = await impl[act]({}, gen)
          // 扣血先撤安全再吃: flee 拉开怪距离后, 确认安全立刻吃熟食回血, 不站着挨打吃
          if (act === 'flee' && bot.health < 18 && bot.food < 18 && bot.inventory.items().some(i => FOODS.includes(i.name))) {
            const h = nearestHostile(10)
            if (!h || h.position.distanceTo(pos()) > 10) { log(`[回血] 已撤到安全处 血${Math.round(bot.health)}, 吃熟食回血`); await impl.eat({}, gen) }
            else log('[回血] 怪还贴脸, 先不吃, 继续拉开距离')
          }
          return result(act, r.ok, r.detail)
        } catch (e) { return result(act, false, '保命反射出错: ' + e.message) }
      })()
      await reflexPromise
      reflexBusy = false; reflexPromise = null; reflexAct = null
      if (resume && ['develop','travel','hunt','collect','mine'].includes(resume.name) && bot.health > 6) {
        log(`[保命反射] 安全, 恢复 ${resume.name}`)
        run(resume.name, resume.args).catch(() => {})
      }
    } catch { reflexBusy = false }
  }, 300)
  if (reflexTimer.unref) reflexTimer.unref()
  // 拟人化批次A modes: 300ms本地tick(保命hard由上面reflexTimer管, 这里只做micro/soft,
  // 不generation++不取消当前技能; soft只在待机时做, 新技能抢占idle后gen变化自动退出)
  let modeBusy = false; let lastMode = null
  const modeCooldownUntil = {}
  let modeAnchor = null; let modeAnchorAt = Date.now(); let nextGlanceAt = Date.now() + 4000
  const modesTimer = setInterval(async () => {
    try {
      if (!bot.entity || !(bot.health > 0) || modeBusy || reflexBusy) return
      const now = Date.now()
      const p = pos()
      if (!modeAnchor || p.distanceTo(modeAnchor) > 0.5) { modeAnchor = p.clone(); modeAnchorAt = now }
      const stillMs = now - modeAnchorAt
      const players = Object.values(bot.entities || {})
        .filter(e => e && e.type === 'player' && e.position && e.id !== bot.entity.id)
        .sort((x, y) => x.position.distanceTo(p) - y.position.distanceTo(p))
      const player = players[0] || null
      const playerDist = player ? player.position.distanceTo(p) : null
      const drops = Object.values(bot.entities || {})
        .filter(e => e && e.name === 'item' && e.position)
        .map(e => e.position.distanceTo(p)).sort((x, y) => x - y)
      const hostile = nearestHostile(32)
      const night = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
      let light = null
      try { const b = bot.blockAt(p.floored().offset(0, 1, 0)); if (b && b.light != null) light = b.light } catch {}
      const isDark = !!night || p.y < 45 || (light != null && light <= 7)
      let torchNear = false
      try {
        const torchId = bot.registry.blocksByName.torch && bot.registry.blocksByName.torch.id
        torchNear = torchId != null && !!bot.findBlock({ matching: torchId, maxDistance: 6 })
      } catch {}
      const cur = current ? current.name : null
      const decision = modeDecision({
        currentSkill: cur, hp: bot.health, food: bot.food,
        inLava: (() => { const b = bot.blockAt(p.floored()); return !!(b && b.name === 'lava') })(),
        hostileDist: hostile ? hostile.position.distanceTo(p) : 999,
        playerDist, dropDist: drops.length ? drops[0] : null,
        isDark, hasTorch: invCount('torch') > 0, torchNear,
        stuckMs: stillMs, wantsMove: (cur === 'follow' || cur === 'come') && playerDist != null && playerDist > 4,
        digging: !!bot.targetDigBlock,
        pathWorking: !!(bot.pathfinder.isMining && (bot.pathfinder.isMining() || bot.pathfinder.isBuilding())),
        glanceDue: now >= nextGlanceAt && stillMs >= 3000
      })
      if (!decision.mode || decision.preempt === 'hard') return // hard等reflexTimer同周期接管
      if (modeCooldownUntil[decision.mode] && now < modeCooldownUntil[decision.mode]) return
      modeBusy = true
      lastMode = { mode: decision.mode, preempt: decision.preempt, reason: decision.reason, at: now }
      log(`[mode] ${decision.mode}(${decision.preempt}) ${decision.reason} 当前技能=${cur || '无'}`)
      const gen = generation
      try {
        if (decision.mode === 'elbow_room' && player) {
          modeCooldownUntil.elbow_room = now + 2500
          // 沿远离玩家的方向侧移一步(选与远离方向最贴合的按键), 落点深坑>2格不退
          const away = p.minus(player.position); away.y = 0
          if (away.norm() > 0.01) {
            away.normalize()
            const yaw = bot.entity.yaw || 0
            const fwd = { x: -Math.sin(yaw), z: -Math.cos(yaw) }
            const right = { x: Math.cos(yaw), z: -Math.sin(yaw) }
            const df = away.x * fwd.x + away.z * fwd.z
            const dr = away.x * right.x + away.z * right.z
            const ctrl = Math.abs(df) >= Math.abs(dr) ? (df >= 0 ? 'forward' : 'back') : (dr >= 0 ? 'right' : 'left')
            const c = p.offset(away.x * 1.5, 0, away.z * 1.5).floored()
            const lv = landingVerdictAt(c, { maxHeightDiff: 2 })
            if (lv.verdict.ok) {
              bot.setControlState(ctrl, true)
              await sleep(380)
              bot.setControlState(ctrl, false)
            } else log(`[mode] elbow_room 身后落点不安全(${lv.verdict.reason}), 不退`)
          }
        } else if (decision.mode === 'unstuck') {
          modeCooldownUntil.unstuck = now + 9000
          modeAnchorAt = Date.now() // 跳完重新计时, 不连跳
          await hopAside()
        } else if (decision.mode === 'torch_placing') {
          modeCooldownUntil.torch_placing = now + 20000
          await placeTorchIfDark(gen, { dark: isDark, nearOnly: true })
        } else if (decision.mode === 'item_collecting') {
          modeCooldownUntil.item_collecting = now + 6000
          await pickupNearbyDrops(gen, 8)
        } else if (decision.mode === 'idle_staring') {
          nextGlanceAt = now + 4000 + Math.random() * 5000 // 4~9秒瞥一次, 不死盯
          if (player) {
            await lookSmooth(player.position.offset(0, 1.62, 0), { gen, abortOnGenChange: true })
          } else {
            const yaw = (bot.entity.yaw || 0) + (Math.random() * 2 - 1) * 0.8
            const pitch = (Math.random() * 2 - 1) * 0.12
            await lookSmooth(p.offset(-Math.sin(yaw) * 8, 1.62 + Math.tan(pitch) * 8, -Math.cos(yaw) * 8),
              { gen, abortOnGenChange: true })
          }
        }
      } finally { modeBusy = false }
    } catch { modeBusy = false }
  }, 300)
  if (modesTimer.unref) modesTimer.unref()
  // 被打第一时间反应: 先记攻击者 source(谁/武器还是空手/伤害/距离), 再分反应:
  // 怪->反射战斗或逃; 玩家空手轻拍->喊名字调皮回应不还手; 玩家武器/连续重打->撤退+聊天问原因不打玩家;
  // 环境(摔落/岩浆/溺水/窒息/饥饿)->对应避险反射; 证据不够 unknown 不冤枉人
  const hitHistory = [] // {key, at, damage} 10秒窗口判连续重打
  const lastSwingAt = new Map() // entityId -> 挥手时刻, 推断攻击者的最强信号
  let lastKnownHp = (bot.health == null ? 20 : bot.health)
  let pendingHit = null
  let motionTrack = { minVy: 0, landedAt: 0 }
  let lastHitChatAt = 0; let lastEnvLogAt = 0; let lastAttackerSaveAt = 0
  try { bot.on('entitySwingArm', e => { if (e && bot.entity && e.id !== bot.entity.id) lastSwingAt.set(e.id, Date.now()) }) } catch {}
  try {
    setInterval(() => {
      try {
        if (!bot.entity) return
        const vy = bot.entity.velocity ? bot.entity.velocity.y : 0
        if (!bot.entity.onGround) motionTrack.minVy = Math.min(motionTrack.minVy, vy)
        else if (motionTrack.minVy < 0 && Date.now() - motionTrack.landedAt > 1500) motionTrack.minVy = 0
        if (bot.entity.onGround && motionTrack.minVy < -0.3 && !motionTrack.landedAt) motionTrack.landedAt = Date.now()
        if (!bot.entity.onGround) motionTrack.landedAt = 0
      } catch {}
    }, 100).unref?.()
  } catch {}
  function hitSnapshot () {
    const p = pos(); const now = Date.now()
    const feet = bot.blockAt(p.floored()); const head = bot.blockAt(p.floored().offset(0, 1, 0))
    const candidates = Object.values(bot.entities || {})
      .filter(e => e && e.position && bot.entity && e.id !== bot.entity.id)
      .map(e => {
        const dist = e.position.distanceTo(p)
        const isPlayer = e.type === 'player' || (e.username && e.username !== bot.username)
        const heldItem = e.heldItem ? e.heldItem.name : null
        return { kind: isPlayer ? 'player' : 'mob', name: e.name, username: e.username || null,
          dist, heldItem, swingAgeMs: lastSwingAt.has(e.id) ? now - lastSwingAt.get(e.id) : null,
          dx: p.x - e.position.x, dz: p.z - e.position.z, entity: e }
      })
      .filter(c => (c.kind === 'player' || HOSTILES.has(c.name) || /wolf|iron_golem|bee|llama|polar_bear|panda/.test(c.name || '')) &&
        (c.dist <= 7 || ((/skeleton|stray|pillager|blaze|ghast|witch/.test(c.name || '') || heldKindOf(c.heldItem) === 'ranged') && c.dist <= 32)))
    return { at: now, hpBefore: lastKnownHp, candidates,
      velBefore: bot.entity && bot.entity.velocity ? { x: bot.entity.velocity.x, z: bot.entity.velocity.z } : { x: 0, z: 0 },
      env: { inLava: !!(feet && feet.name === 'lava'), onFire: !!(bot.entity && bot.entity.metadata && bot.entity.metadata[0] & 1),
        headSolid: !!(head && head.boundingBox === 'block' && !['air', 'cave_air', 'water', 'lava'].includes(head.name)),
        headInWater: !!(head && head.name === 'water'), oxygen: bot.oxygenLevel == null ? null : bot.oxygenLevel,
        food: bot.food, minVy: motionTrack.minVy, onGround: !!(bot.entity && bot.entity.onGround) } }
  }
  function finalizeHit (snap, damage) {
    const now = Date.now()
    const vel = bot.entity && bot.entity.velocity ? bot.entity.velocity : { x: 0, z: 0 }
    const dvx = vel.x - snap.velBefore.x; const dvz = vel.z - snap.velBefore.z
    const dvLen = Math.hypot(dvx, dvz)
    for (const c of snap.candidates) {
      const len = Math.hypot(c.dx, c.dz)
      c.knockAlign = (dvLen > 0.04 && len > 0.1) ? (dvx * c.dx + dvz * c.dz) / (dvLen * len) : null
    }
    const src = classifyHitSource({ damage, hpBefore: snap.hpBefore, hpAfter: bot.health,
      candidates: snap.candidates, env: snap.env, recentHits: hitHistory, now })
    lastAttacker = src
    if (src.type === 'player' || src.type === 'mob') {
      hitHistory.push({ key: src.username || src.name, at: now, damage: damage || 0 })
      while (hitHistory.length && now - hitHistory[0].at > 30000) hitHistory.shift()
    }
    const repeatEnv = src.type === 'environment' && now - lastEnvLogAt < 2000
    if (src.type === 'environment') lastEnvLogAt = now
    if (!repeatEnv) log(`[行为] 受伤 source=${src.type} 攻击者=${attackerText(src)} 血${Math.round(snap.hpBefore)}->${Math.round(bot.health)} 判定=${src.reason} 反应=${src.reaction}`)
    if ((src.type === 'player' || src.type === 'mob') && now - lastAttackerSaveAt > 3000) {
      lastAttackerSaveAt = now
      try { const mem = loadMemory(); mem.lastAttacker = { ...src }; saveMemory(mem) } catch {}
    }
    // 反应(聊天带冷却防刷屏, 记录本身每次都记)
    try {
      const ent = snap.candidates.find(c => (src.type === 'player' && c.username === src.username) ||
        (src.type === 'mob' && c.name === src.name && Math.abs(c.dist - (src.dist || 0)) < 2))
      if (src.type === 'player' && src.severity === 'light') {
        const name = src.username
        if (ent) try { bot.lookAt(ent.entity.position.offset(0, 1.6, 0), true) } catch {}
        bot.setControlState('jump', true); setTimeout(() => { try { bot.setControlState('jump', false) } catch {} }, 350)
        if (now - lastHitChatAt > 8000) {
          lastHitChatAt = now
          const noTease = (() => { try { return (loadMemory().noTeasePlayers || []).includes(name) } catch { return false } })()
          const lines = noTease
            ? [`哎 ${name} 别拍啦, 我干活呢`, `${name} 好啦好啦, 我不闹你, 你也别拍我啦`]
            : [`哎哟 ${name} 你偷袭我`, `嘿 ${name}, 等我发育好了再找你玩`, `${name} 别闹, 我正忙着呢`, `哎 ${name} 拍我干嘛, 我可看见你了`]
          try { bot.chat(lines[Math.floor(Math.random() * lines.length)]) } catch {}
        }
      } else if (src.type === 'player' && src.severity === 'heavy') {
        const name = src.username
        if (now - lastHitChatAt > 10000) {
          lastHitChatAt = now
          try { bot.chat(`${name} 你为什么打我呀, 我先躲开啦, 别打了`) } catch {}
        }
        // 撤退: 朝远离玩家的方向疾跑1.2秒(前方深坑/岩浆就不冲), 不主动攻击玩家
        if (ent) {
          const away = { x: ent.dx, z: ent.dz }; const len = Math.hypot(away.x, away.z) || 1
          const tx = pos().x + away.x / len * 3; const tz = pos().z + away.z / len * 3
          let depth = 0
          for (let dy = 1; dy <= 6; dy++) {
            const b = bot.blockAt(new Vec3(Math.floor(tx), Math.floor(pos().y) - dy, Math.floor(tz)))
            if (b && b.name === 'lava') { depth = 99; break }
            if (b && (b.boundingBox === 'block' || b.name === 'water')) break
            depth = dy
          }
          if (depth <= 2) {
            try { bot.pathfinder.setGoal(null) } catch {}
            bot.lookAt(new Vec3(tx, pos().y + 1.6, tz), true).catch(() => {})
            bot.setControlState('forward', true); bot.setControlState('sprint', true)
            setTimeout(() => { try { bot.clearControlStates() } catch {} }, 1200)
            log(`[被打反应] 玩家${name}重打, 撤退拉开不还手`)
          } else log(`[被打反应] 玩家${name}重打, 身后是坑/岩浆不盲退, 先喊话`)
        }
      } else if (src.type === 'mob') {
        if (ent) try { bot.lookAt(ent.entity.position.offset(0, 1.2, 0), true) } catch {}
        // 反击还是逃由300ms保命反射按combatDecision接管, 这里只确认目标不乱打玩家
      }
    } catch {}
  }
  try {
    bot.on('health', () => {
      try {
        if (pendingHit && bot.health < pendingHit.hpBefore) {
          const snap = pendingHit; pendingHit = null
          finalizeHit(snap, snap.hpBefore - bot.health)
        }
        lastKnownHp = bot.health
      } catch {}
    })
    bot.on('entityHurt', (entity) => {
      try {
        if (!entity || !bot.entity || entity.id !== bot.entity.id) return
        if (pendingHit) return // 同一次伤害的重复动画不重复记
        const snap = hitSnapshot()
        pendingHit = snap
        // health包可能先到也可能后到: 350ms内没等到掉血就按当前血结算(护甲全挡时伤害0也记source)
        setTimeout(() => {
          if (pendingHit === snap) { pendingHit = null; finalizeHit(snap, Math.max(0, snap.hpBefore - bot.health)) }
        }, 350)
      } catch {}
    })
    // 玩家说别闹/别拍: 立刻停调皮并记住该玩家不喜欢被闹(以后对他只礼貌回应)
    bot.on('chat', (user, msg) => {
      try {
        if (!user || user === bot.username) return
        if (!/(别闹|不要闹|别拍我|不要拍|停下.*闹|闹.*停|不喜欢.*(闹|拍))/.test(String(msg || ''))) return
        const mem = loadMemory()
        mem.noTeasePlayers = [...new Set([...(mem.noTeasePlayers || []), user])]
        saveMemory(mem)
        log(`[被打反应] 玩家${user}说别闹, 记住不调皮他了`)
        try { bot.chat(`好, ${user}, 我不闹你了`) } catch {}
      } catch {}
    })
  } catch {}
  // 落地水反射: 高速下落时脚下放水/找水面减伤
  let lastFallAt = 0
  const fallTimer = setInterval(async () => {
    try {
      if (!bot.entity || bot.entity.onGround || Date.now() - lastFallAt < 3000) return
      const vy = bot.entity.velocity ? bot.entity.velocity.y : 0
      if (vy > -0.55) return // 提前触发: vy-0.9才放水太晚, 隔离20格摔到4血教训
      // 脚下离地高度: 太低来不及/普通跳跃不浪费水
      let groundDist = 99
      const feet = pos().floored()
      for (let dy = 1; dy <= 30; dy++) { const b = bot.blockAt(feet.offset(0, -dy, 0)); if (b && (b.boundingBox === 'block' || b.name === 'water')) { groundDist = dy; break } }
      const bucket = bot.inventory.items().find(i => i.name === 'water_bucket')
      if (!bucket) return
      if (groundDist > 4) { // 高处先拿好水桶低头瞄地面, 到够得着的窗口立刻放
        if (!bot.heldItem || bot.heldItem.name !== 'water_bucket') await bot.equip(bucket, 'hand')
        try { await bot.lookAt(pos().offset(0, -3, 0), true) } catch {}
        return
      }
      if (groundDist < 2) return
      lastFallAt = Date.now()
      log(`[落地水] 下落vy=${vy.toFixed(2)} 离地${groundDist}格, 脚下放水减伤`)
      if (!bot.heldItem || bot.heldItem.name !== 'water_bucket') await bot.equip(bucket, 'hand')
      try { await bot.lookAt(pos().offset(0, -3, 0), true); bot.activateItem() } catch {}
    } catch {}
  }, 50)
  if (fallTimer.unref) fallTimer.unref()
  // 防苦力怕反射: 7格内立刻疾跑拉开(听声撤退的等价: 实体接近即撤, 不等引线)
  let lastCreeperFleeAt = 0
  const creeperTimer = setInterval(() => {
    try {
      if (!bot.entity || Date.now() - lastCreeperFleeAt < 4000) return
      const c = Object.values(bot.entities || {}).find(e => e && e.name === 'creeper' && e.position && e.position.distanceTo(pos()) < 7)
      if (!c) return
      lastCreeperFleeAt = Date.now()
      log(`[苦力怕] ${c.position.distanceTo(pos()).toFixed(1)}格内, 立刻疾跑撤退拉开`)
      try { bot.pathfinder.setGoal(null) } catch {}
      const away = pos().minus(c.position); away.y = 0
      if (away.norm() > 0.01) { const t = pos().plus(away.normalize().scaled(12)); bot.lookAt(t.offset(0, 1.6, 0), true).catch(() => {}) }
      bot.clearControlStates()
      // 逃跑方向先查落点: 前方2-3格是悬崖/岩浆就不盲跳, 改侧移拉开(躲爆炸不能跳崖自杀)
      const yaw = bot.entity.yaw || 0
      const fwdCell = d => pos().offset(-Math.sin(yaw) * d, 0, -Math.cos(yaw) * d).floored()
      const fwdSafe = [2, 3].every(d => { const cell = fwdCell(d); const f = bot.blockAt(cell)
        return (f && f.boundingBox === 'block' && !LANDING_HAZARDS.has(f.name)) || landingVerdictAt(cell, { maxHeightDiff: 2 }).verdict.ok })
      if (fwdSafe) {
        bot.setControlState('sprint', true); bot.setControlState('forward', true); bot.setControlState('jump', true)
      } else {
        const sideSafe = dir => { const sgn = dir === 'left' ? 1 : -1
          const cell = pos().offset(Math.cos(yaw) * sgn * 2, 0, -Math.sin(yaw) * sgn * 2).floored()
          const f = bot.blockAt(cell)
          return (f && f.boundingBox === 'block' && !LANDING_HAZARDS.has(f.name)) || landingVerdictAt(cell, { maxHeightDiff: 2 }).verdict.ok }
        const dir = sideSafe('left') ? 'left' : sideSafe('right') ? 'right' : null
        log(`[苦力怕] 前方落点不安全不盲跳, ${dir ? '侧移' + dir + '拉开' : '四周危险原地潜行'}`)
        if (dir) { bot.setControlState('sprint', true); bot.setControlState(dir, true) } else bot.setControlState('sneak', true)
      }
      setTimeout(() => { try { bot.clearControlStates() } catch {} }, 1400)
    } catch {}
  }, 300)
  if (creeperTimer.unref) creeperTimer.unref()
  // 防掉矿洞: 前方脚下深坑(>=5格无水)急停潜行, 不盲走掉洞; travel/bridge/pillar 有自己逻辑不干预
  let lastEdgeStopAt = 0
  const edgeTimer = setInterval(() => {
    try {
      tightenMovementsForHealth()
      if (!bot.entity || !bot.entity.onGround || Date.now() - lastEdgeStopAt < 1500) return
      if (current && ['bridge', 'pillar', 'sneak', 'mine', 'craft'].includes(current.name)) return // develop/hunt/collect/flee 也防掉洞: 正式服追羊掉 y36 连死, 深坑急停优先于动作连贯
      const v = bot.entity.velocity; if (!v || Math.hypot(v.x, v.z) < 0.04) return
      // 按实际速度方向采样将进入的格子(不用朝向斜扫3格: 绕桥转弯时斜前方是峡谷会误停, 隔离实测)
      const sp = Math.hypot(v.x, v.z)
      const front = pos().offset(v.x / sp * 1.5, 0, v.z / sp * 1.5).floored()
      const frontBlk = bot.blockAt(front)
      let danger = null
      if (frontBlk && LANDING_HAZARDS.has(frontBlk.name)) danger = `前方${frontBlk.name}`
      else if (!frontBlk || frontBlk.boundingBox !== 'block') { // 前面有台阶/墙正常跳, 不查
        const r = landingVerdictAt(front, { maxScan: 16 })
        if (!r.verdict.ok || r.heightDiff >= 3) danger = r.verdict.ok ? `前方下落${r.heightDiff}格` : r.verdict.reason
      }
      if (danger) {
        lastEdgeStopAt = Date.now()
        log(`[防掉洞] ${danger}, 急停潜行不盲走`)
        // 不清寻路目标: movements 本就不规划跳崖路径, 刹车后让寻路器自己绕; 手动冲刺靠清按键停
        bot.clearControlStates(); bot.setControlState('sneak', true); bot.setControlState('back', true)
        setTimeout(() => { try { bot.clearControlStates() } catch {} }, 700)
      }
    } catch {}
  }, 150)
  if (edgeTimer.unref) edgeTimer.unref()
  const suffTimer = setInterval(async () => {
    try {
      if (!bot.entity) return
      const feet = pos().floored()
      const head = bot.blockAt(feet.offset(0, 1, 0))
      const solid = b => b && !['air', 'cave_air', 'water', 'lava'].includes(b.name) && b.boundingBox === 'block'
      if (solid(head)) {
        log(`[窒息脱困] 头顶 ${head.name} 立刻挖开脱困`)
        try { bot.pathfinder.setGoal(null) } catch {}
        bot.clearControlStates()
        await equipBestTool(head)
        try { await digTimeout(head, 8000, 'escape') } catch {}
        const yaw2 = bot.entity.yaw || 0
        const fwdCell2 = feet.offset(Math.round(-Math.sin(yaw2)) * 2, 0, Math.round(-Math.cos(yaw2)) * 2)
        const f2 = bot.blockAt(fwdCell2)
        bot.setControlState('jump', true)
        if ((f2 && f2.boundingBox === 'block' && !LANDING_HAZARDS.has(f2.name)) || landingVerdictAt(fwdCell2, { maxHeightDiff: 2 }).verdict.ok)
          bot.setControlState('forward', true) // 前方悬崖只原地跳出窒息, 不往前送
        setTimeout(() => bot.clearControlStates(), 800)
      }
    } catch {}
  }, 1000)
  if (suffTimer.unref) suffTimer.unref()
  // ---------- 运行器: 普通技能不互相打断(排队), 保命/强制抢占, 超时真停 ----------
  function drainQueue () {
    if (!queued || current) return
    const q = queued; queued = null
    log(`[skill] 排队技能开始 ${q.name}`)
    run(q.name, q.args).then(q.resolve, q.resolve)
  }
  function run (name, args = {}) { // 非 async: 重复派发直接返回同一 promise 合并
    if (name === 'stop') {
      stop()
      return result(name, true, '已停下, 排队技能已取消')
    }
    if (!impl[name]) return result(name, false, '未知技能, 可用: ' + CATALOG.map(c => c.name).join(','))
    if (reflexBusy && reflexPromise && name === reflexAct) {
      log(`[skill] 保命反射 ${name} 执行中, 重复派发合并, 不并发`)
      return reflexPromise
    }
    const decision = dispatchDecision(current && current.name, name, args)
    if (decision === 'duplicate') {
      log(`[skill] ${name} 已在执行, 重复派发合并, 不打断`)
      return current.promise
    }
    if (decision === 'queue') {
      if (queued && queued.name === name) {
        log(`[skill] ${name} 已排队, 重复派发合并`)
        return queued.promise
      }
      if (queued) {
        const old = queued
        old.resolve(result(old.name, false, `排队技能被更新的 ${name} 替换, 未执行`))
      }
      log(`[skill] ${current.name} 执行中, ${name} 排队不打断`)
      queued = { name, args }
      queued.promise = new Promise(resolve => { queued.resolve = resolve })
      return queued.promise
    }
    // 打断收尾: 带贵重/夜晚且有家, 先go_home存仓再切换(原技能排队, 不丢)
    if (decision === 'preempt' && current && !args._wrapped && skillPriority(name, args) < 3) {
      const h = homeStatus(loadMemory())
      const wrap = interruptWrapDecision({ hasHome: h.hasHome, packedForTravel: !!loadMemory().packedForTravel,
        homeDist: h.hasHome ? Math.hypot(h.x - pos().x, h.z - pos().z) : 999,
        isNight: bot.time ? (bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500) : false,
        valuable: bot.inventory.items().filter(i => /^(diamond|netherite_ingot|emerald|ancient_debris)$/.test(i.name)).reduce((x, i) => x + i.count, 0),
        emptySlots: typeof bot.inventory.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : 99,
        cooked: cookedFoodCount(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))),
        goHomeFail: loadMemory().goHomeFail }, name)
      if (wrap) {
        log(`[skill] 打断收尾: ${wrap.reason}, 先go_home再${name}`)
        queued = { name, args: { ...args, _wrapped: true } }
        queued.promise = new Promise(resolve => { queued.resolve = resolve })
        const wrapPromise = queued.promise
        run('go_home', { reason: wrap.reason, force: true })
        return wrapPromise
      }
    }
    if (decision === 'preempt' && current) {
      log(`[skill] ${name} 抢占 ${current.name}(${skillPriority(name, args) >= 3 ? '保命/强制' : '待机让位'})`)
      generation++
      try { bot.pathfinder.setGoal(null); bot.clearControlStates(); bot.stopDigging() } catch {}
    }
    const gen = ++generation
    const entry = { name, args, startedAt: Date.now(), promise: null }
    current = entry
    log(`[skill] 开始 ${name} ${JSON.stringify(args)}`)
    behaviorLog('开始', name, JSON.stringify(args))
    const timeoutMs = skillTimeoutMs(name)
    entry.promise = (async () => {
      try {
        let timedOut = false
        const r = timeoutMs
          ? await Promise.race([impl[name](args, gen),
              sleep(timeoutMs).then(() => { timedOut = true; return { ok: false, detail: `技能超时${Math.round(timeoutMs / 60000)}分钟(${name}分档), 已真停` } })])
          : await impl[name](args, gen)
        if (timedOut && gen === generation) {
          generation++
          try { bot.pathfinder.setGoal(null); bot.clearControlStates(); bot.stopDigging() } catch {}
        }
        if (['collect','mine','fight','hunt','craft','farm'].includes(name) && gen === generation && bot.health > 6) {
          try { await pickupNearbyDrops(gen) } catch {}
        }
        if (name === 'go_home' && !r.ok && !r.goHomeFailRecorded && !r.cooldown && !/被新技能打断/.test(r.detail || '')) {
          const mem = loadMemory(); recordGoHomeFailure(mem, args.reason || '回家', r.detail); saveMemory(mem)
        }
        behaviorLog(r.ok ? '完成' : '失败', name, r.detail)
        return result(name, r.ok, r.detail)
      } catch (e) {
        if (name === 'go_home') { const mem = loadMemory(); recordGoHomeFailure(mem, args.reason || '回家', '出错: ' + e.message); saveMemory(mem) }
        log(`[skill-error] ${name} ${(e && e.stack || e.message || e).toString().split('\n').slice(0, 3).join(' | ')}`)
        return result(name, false, '出错: ' + e.message)
      } finally {
        if (current === entry) {
          current = null
          setTimeout(drainQueue, 0)
        }
      }
    })()
    return entry.promise
  }
  function stop () {
    generation++; current = null
    if (queued) { const q = queued; queued = null; q.resolve(result(q.name, false, '已停下, 排队技能取消')) }
    try { bot.pathfinder.setGoal(null); bot.clearControlStates(); bot.stopDigging() } catch {}
  }

  return { run, stop, state, catalog: CATALOG, current: () => current }
}

module.exports = { attach, CATALOG,
  _test: { classifyItem, keepCount, depositPlan, inventorySummary, itemsText,
    recordChestInMemory, findChestsForItem, developPlan, digLineClear, digGate, classifyDeath, deathLesson, mergeLesson, classifyHitSource, heldKindOf, attackerText, combatDecision, mineMethod, orePickable, ORE_PRIORITY, stoneKitPlan, dryExposedTarget, craftTablePlan, dispatchDecision, skillPriority, chestCategory, CHEST_CATEGORIES, cookedFoodCount, foodReserveStatus, travelGate, homeStatus, buildGate, protectedSpots, nearHome, mineSitePlan, isProtectedPos, isManMadeBlock, isNaturalDigBlock, mineSupplyGate, mineEntrancePlan, ensureMineRegistry, mineFinishReason, furnaceRecord, furnaceDue, upsertFurnace, fuelCountFor, furnaceInterruptDecision, cookBatchDecision, huntSearchCandidates, huntSearchPick, huntStepTarget, huntPreyAllowed, chestLootPlan, armorScore, armorPlan, PLACE_CATEGORIES, placeCategoryOf, recordPlace, findPlaces, recordRoute, findRoute, routeGate, woolForBed, cleanChatText, chatCategory, chatGate,
    migrateHome, homeLoopDecision, houseMaterialGate, houseSiteCheck, houseCompleteness, shelterGate, skillTimeoutMs, interruptWrapDecision, HOUSE_NEEDS,
    goHomeReasonKey, goHomeCooldown, recordGoHomeFailure, clearGoHomeFailure, valuableHomeReason, collectSearchRadius, GO_HOME_COOLDOWN_MS, VALUABLE_HOME_MIN,
    campClosureDecision, deathDropClearDecision, reflexInterruptDecision, modeDecision, smoothLookStep, lookAngles, wrapAngle, sprintDecision, followOffset, followStandPoint, CRITICAL_SKILLS, fallVerdict, fallDamageFor, movementsConfig, scanLanding, LANDING_HAZARDS } }
