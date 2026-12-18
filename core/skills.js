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
  'cooked_salmon', 'cooked_rabbit', 'bread', 'baked_potato', 'carrot', 'apple', 'melon_slice', 'sweet_berries',
  'glow_berries', 'dried_kelp', 'beetroot', 'beef', 'porkchop', 'chicken', 'mutton', 'rabbit', 'cod', 'salmon',
  'potato', 'cookie', 'pumpkin_pie']
// 应急食物: 平时不吃(腐肉大概率饥饿效果), 饥饿<=6没别的食物时吃保命不饿死
// 2026-12-17真机: 血1.2饥饿5背包腐肉x4, 食物表没腐肉, 只会打猎采树叶空转等死
const EMERGENCY_FOODS = ['rotten_flesh']
const RAW_MEAT_RE = /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/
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
  { name: 'descend', args: '{x,z,y}', desc: '受控下降: 会摔伤优先落地水(放水减伤+回收水桶), 没水桶挖柱/搭台阶缓降或绕路, 绝不硬跳' },
  { name: 'mark', args: '{name,category,note}', desc: '标记多基地地点: 家/生存基地/生电基地/农场/刷怪塔/矿洞/村庄/传送门, 记名称坐标类别备注' },
  { name: 'places', args: '{query}', desc: '查记住的地点/基地, 问路时报名称类别坐标' },
  { name: 'route_record', args: '{name,action:"start|point|stop"}', desc: '记录路线: 跟随玩家时记路径点/传送门/维度切换, 存 routes 记忆' },
  { name: 'route', args: '{name}', desc: '按记住的路线复走(含地狱交通), 装备/储备不够不单独走地狱' },
  { name: 'wander', args: '{}', desc: '明确探索才用(带purpose), 无目的转develop按计划' },
  { name: 'idle', args: '{}', desc: '原地待机' },
  { name: 'stop', args: '{}', desc: '停下当前技能' }
]

// ---------- 技能验收证据判定(纯逻辑可单测): 靠方块/背包/位置/血饥饿/实体变化判定,
// 不靠"发了指令/计时到/AI说完成"自评。verdict: success=证据达标, partial=有实际变化
// 但未达标(ok=false), fail=无证据变化, noop=本来就无需动作(如饥饿已满, 证据写明)。
function invDiff (before = {}, after = {}) {
  const gained = {}, lost = {}
  for (const k of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) {
    const d = (after[k] || 0) - (before[k] || 0)
    if (d > 0) gained[k] = d
    else if (d < 0) lost[k] = -d
  }
  return { gained, lost }
}
function verdictCount (want, got) {
  const w = Math.max(0, +want || 0), g = Math.max(0, +got || 0)
  if (w === 0) return { verdict: 'noop', ok: true, want: w, got: g }
  if (g >= w) return { verdict: 'success', ok: true, want: w, got: g }
  if (g > 0) return { verdict: 'partial', ok: false, want: w, got: g }
  return { verdict: 'fail', ok: false, want: w, got: g }
}
// 快照形状: {inv:{name:count}, pos:{x,y,z}, hp, food, saturation, timeOfDay,
//   equipment:{head,torso,legs,feet,'off-hand'}, hostiles:数量, dimension}
// expect.kind: item_gain{item,want} / item_lose{item,want} / food_up /
//   dist_to{x,z,maxDist} / y_at_least{minY} / y_gain{minGain} / time_skip /
//   hostiles_gone / equipment_filled{slots:[...]} / blocks{want} (got 由调用方实块计数传入)
function judgeSnapshot (before = {}, after = {}, expect = {}) {
  const diff = invDiff(before.inv, after.inv)
  const base = { diff }
  switch (expect.kind) {
    case 'item_gain': {
      const got = diff.gained[expect.item] || 0
      return { ...base, ...verdictCount(expect.want, got), evidence: `${expect.item}到账${got}/${expect.want}` }
    }
    case 'item_lose': {
      const got = diff.lost[expect.item] || 0
      return { ...base, ...verdictCount(expect.want, got), evidence: `${expect.item}减少${got}/${expect.want}` }
    }
    case 'food_up': {
      const foodUp = (after.food || 0) - (before.food || 0)
      const satUp = Math.round(((after.saturation || 0) - (before.saturation || 0)) * 10) / 10
      const eaten = Object.values(diff.lost).reduce((x, v) => x + v, 0)
      const ok = foodUp > 0 || satUp > 0 || eaten > 0
      return { ...base, verdict: ok ? 'success' : 'fail', ok,
        evidence: `饥饿${before.food}->${after.food} 饱和${before.saturation ?? '?'}->${after.saturation ?? '?'} 食物减少${eaten}` }
    }
    case 'dist_to': {
      const d = Math.hypot((after.pos?.x || 0) - expect.x, (after.pos?.z || 0) - expect.z)
      const ok = d <= (expect.maxDist ?? 3)
      return { ...base, verdict: ok ? 'success' : 'fail', ok, dist: Math.round(d * 10) / 10,
        evidence: `距目标${d.toFixed(1)}格(要求<=${expect.maxDist ?? 3})` }
    }
    case 'y_at_least': {
      const y = after.pos?.y ?? 0
      const ok = y >= expect.minY
      const gained = y - (before.pos?.y ?? y)
      return { ...base, verdict: ok ? 'success' : gained > 3 ? 'partial' : 'fail', ok,
        evidence: `y ${Math.round(before.pos?.y ?? y)}->${Math.round(y)}(要求>=${expect.minY})` }
    }
    case 'y_gain': {
      const gained = (after.pos?.y ?? 0) - (before.pos?.y ?? 0)
      return { ...base, ...verdictCount(expect.minGain, Math.floor(gained)),
        evidence: `y上升${gained.toFixed(1)}/${expect.minGain}` }
    }
    case 'time_skip': {
      const wasNight = before.timeOfDay > 12500 && before.timeOfDay < 23500
      const isDay = after.timeOfDay != null && (after.timeOfDay < 12500 || after.timeOfDay >= 23500)
      const ok = wasNight && isDay
      return { ...base, verdict: ok ? 'success' : 'partial', ok,
        evidence: `timeOfDay ${before.timeOfDay}->${after.timeOfDay}` }
    }
    case 'hostiles_gone': {
      const ok = (after.hostiles || 0) === 0
      return { ...base, verdict: ok ? 'success' : (after.hostiles < before.hostiles ? 'partial' : 'fail'), ok,
        evidence: `附近怪${before.hostiles ?? '?'}->${after.hostiles ?? '?'}` }
    }
    case 'equipment_filled': {
      const slots = expect.slots || ['head', 'torso', 'legs', 'feet', 'off-hand']
      const filled = slots.filter(k => after.equipment && after.equipment[k])
      return { ...base, ...verdictCount(slots.length, filled.length),
        evidence: `装备槽${filled.map(k => k + '=' + after.equipment[k]).join(',') || '空'}` }
    }
    case 'blocks': {
      return { ...base, ...verdictCount(expect.want, expect.got),
        evidence: `实块${expect.got || 0}/${expect.want}` }
    }
    default:
      return { ...base, verdict: 'fail', ok: false, evidence: '无判定规则, 不自评成功' }
  }
}
// 双向存取判定: 背包减少与箱子增加都对上才算存入(取物反之), 只对上一边=部分
function judgeTransfer (invBefore = {}, invAfter = {}, boxBefore = {}, boxAfter = {}, item = null) {
  const inv = invDiff(invBefore, invAfter), box = invDiff(boxBefore, boxAfter)
  const names = item ? [item] : [...new Set([...Object.keys(inv.lost), ...Object.keys(box.gained),
    ...Object.keys(inv.gained), ...Object.keys(box.lost)])]
  let verified = 0, oneSided = 0
  const parts = []
  for (const n of names) {
    const stored = Math.min(inv.lost[n] || 0, box.gained[n] || 0)
    const taken = Math.min(inv.gained[n] || 0, box.lost[n] || 0)
    const v = stored + taken
    const claimed = Math.max(inv.lost[n] || 0, box.gained[n] || 0, inv.gained[n] || 0, box.lost[n] || 0)
    verified += v; oneSided += Math.max(0, claimed - v)
    if (claimed) parts.push(`${n}双向对上${v}/${claimed}`)
  }
  return { verified, oneSided,
    verdict: verified > 0 && oneSided === 0 ? 'success' : verified > 0 ? 'partial' : 'fail',
    ok: verified > 0 && oneSided === 0, evidence: parts.join(',') || '背包与箱子都无变化' }
}
function evidenceText (before = {}, after = {}) {
  const { gained, lost } = invDiff(before.inv, after.inv)
  const fmt = m => Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([k, v]) => `${k}x${v}`).join(',') || '无'
  const moved = before.pos && after.pos
    ? Math.hypot(after.pos.x - before.pos.x, after.pos.y - before.pos.y, after.pos.z - before.pos.z) : 0
  return `背包+${fmt(gained)} -${fmt(lost)} 移动${moved.toFixed(1)}格 ` +
    `位置${Math.round(after.pos?.x || 0)},${Math.round(after.pos?.y || 0)},${Math.round(after.pos?.z || 0)} ` +
    `血${Math.round(before.hp ?? 0)}->${Math.round(after.hp ?? 0)} 饥饿${before.food ?? '?'}->${after.food ?? '?'} ` +
    `怪${before.hostiles ?? '?'}->${after.hostiles ?? '?'} 时间${before.timeOfDay ?? '?'}->${after.timeOfDay ?? '?'}`
}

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
  coal: 8, charcoal: 8, cobblestone: 16, dirt: 16, rotten_flesh: 4 }
const ESSENTIAL = new Set(['torch', 'soul_torch', 'lantern', 'soul_lantern', 'stick',
  'crafting_table', 'furnace', 'chest', 'bucket', 'water_bucket', 'lava_bucket'])

// ---------- 自动穿甲纯逻辑: 玩家给/捡到/合成盔甲立刻穿最好的一件, 不躺背包 ----------
// 情境选甲(2026-12-17 用户要求): mineflayer-armor-manager 2.0.1 源码只有材质排名,
// 不认附魔/情境, 且 26.4+ViaProxy 未验, 故不引入该依赖, 在自研层加情境评分:
// 烈焰人/岩浆->火焰保护, 细雪->皮革靴(唯一能站细雪上), 水下->水下呼吸/深海探索者,
// 摔落->摔落保护靴, 战斗->保护/荆棘。没有对应装备就穿最高防御, 不为情境裸奔;
// 情境消失后经滞后保持(holdArmorContext)再换回最优甲, 防边界抖动反复换甲。
const ARMOR_DEST = { helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' }
// 附魔读取归一化: 兼容 prismarine-item 各版本形状——旧 NBT enchants=[{name,lvl}];
// 1.20.5+ 组件实测(1.21.4 隔离服 prismarine-item 1.18) item.enchants 返回
// {enchantments:[{id:11,level:4}],showTooltip:true}, id 是数字注册表 id 不是名字,
// 必须用 bot.registry.enchantments[id].name 映射(protection/respiration/thorns 的 id
// 在 1.21.4 与 26.1 还差一位, 硬编码会错位, 故 registry 优先、兜底表按 26.1)。
// 也兼容 {levels:{fire_protection:4}} 等命令式形状与测试 plain 对象。getter 会抛错, try/catch 兜底。
const ENCHANT_ID_FALLBACK = { 0: 'aqua_affinity', 3: 'blast_protection', 7: 'depth_strider', 9: 'feather_falling', 11: 'fire_protection', 14: 'frost_walker', 27: 'projectile_protection', 28: 'protection', 31: 'respiration', 39: 'thorns' }
function enchantLevels (item, registry = null) {
  const out = {}
  if (!item) return out
  const add = (name, lvl) => {
    let key = null
    if (typeof name === 'number' || (typeof name === 'string' && /^\d+$/.test(name))) {
      const id = Number(name)
      const reg = registry && registry.enchantments && registry.enchantments[id]
      key = (reg && reg.name) || ENCHANT_ID_FALLBACK[id] || null
    } else if (typeof name === 'string') key = name.replace(/^minecraft:/, '')
    const v = Number(lvl)
    if (key && key !== 'showTooltip' && Number.isFinite(v) && v > 0) out[key] = Math.max(out[key] || 0, v)
  }
  const eat = raw => {
    if (!raw) return
    if (Array.isArray(raw)) { for (const e of raw) { if (e) add(e.name != null ? e.name : e.id, e.lvl != null ? e.lvl : e.level) } return }
    if (typeof raw === 'object') {
      if (Array.isArray(raw.enchantments)) { eat(raw.enchantments); return }
      if (raw.levels != null) { eat(raw.levels); return }
      for (const [k, v] of Object.entries(raw)) { if (k !== 'showTooltip') add(k, (v && typeof v === 'object') ? (v.lvl != null ? v.lvl : v.level) : v) }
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
function armorContextBonus (item, ctx, registry = null) {
  if (!item || !item.name || !ctx) return 0
  const lv = enchantLevels(item, registry)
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
function armorScore (item, ctx = null, registry = null) {
  if (!item || !item.name) return -1
  const n = item.name
  if (n === 'elytra') return 15 // 没胸甲才穿鞘翅, 有甲优先防御
  const lv = enchantLevels(item, registry)
  const ench = Object.keys(lv).length
  const dur = item.maxDurability ? Math.max(0, (item.maxDurability - (item.durabilityUsed || 0)) / item.maxDurability) : 1
  if (n === 'turtle_helmet') return 22 + ench * 3 + dur + armorContextBonus(item, ctx, registry)
  const m = n.match(/^(leather|golden|copper|chainmail|iron|diamond|netherite)_(helmet|chestplate|leggings|boots)$/)
  if (!m) return -1
  const tier = { leather: 10, golden: 20, copper: 25, chainmail: 30, iron: 40, diamond: 50, netherite: 60 }[m[1]]
  const piece = { helmet: 2, chestplate: 5, leggings: 4, boots: 1 }[m[2]]
  return tier + piece + ench * 3 + dur + armorContextBonus(item, ctx, registry) // 同档选耐久高/附魔多的, 情境附魔按权重加分
}
function armorPlan (items, equipped = {}, ctx = null, registry = null) {
  const plan = []
  for (const [kind, dest] of Object.entries(ARMOR_DEST)) {
    const cands = (items || []).filter(i => i && (i.name.endsWith('_' + kind) || (kind === 'chestplate' && i.name === 'elytra')))
      .sort((a, b) => armorScore(b, ctx, registry) - armorScore(a, ctx, registry))
    if (!cands.length) continue
    const cur = equipped[dest]
    if (!cur || armorScore(cands[0], ctx, registry) > armorScore(cur, ctx, registry) + 0.01) plan.push({ item: cands[0], dest, replace: cur ? cur.name : null })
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
  if (/^(stone_pickaxe|stone_sword)$/.test(name)) return 1 // 备用石镐石剑多余1把存营地箱, 死亡分钟级恢复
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
  // 熟食按总量留16不是单品各留16: 牛10+鸡5+猪3=18多余2要存箱, 单品算永远存不进食物箱(01:51真机)
  let cookedExcess = Math.max(0, agg.filter(i => COOKED_RE.test(i.name)).reduce((n, i) => n + i.count, 0) - 16)
  return agg
    .filter(i => !args.category || chestCategory(i.name) === args.category)
    // 生肉不存箱: 留着烤成熟食储备, 存进食物箱只会躺着不用(收集不用教训); 垃圾上限0的不存, 丢弃处理
    .filter(i => !RAW_MEAT_RE.test(i.name) && !/^(leaf_litter|grass_block|rooted_dirt|poisonous_potato)$/.test(i.name))
    // 食物只存熟食超出随身16的余量; 苹果/胡萝卜等随身吃的不存箱, 饿了立刻能吃
    .filter(i => classifyItem(i.name) === 'material' || keepCount(i.name) > 0 || /^(cooked_|bread|baked_potato)/.test(i.name))
    .sort((x, y) => y.count - x.count)
    .map(i => {
      if (COOKED_RE.test(i.name)) {
        const n = Math.min(i.count, cookedExcess); cookedExcess -= n
        return { name: i.name, type: i.type, count: n }
      }
      return { name: i.name, type: i.type, count: i.count - keepCount(i.name) }
    })
    .filter(i => i.count > 0)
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
    // 空箱不默认标杂物箱: 标了杂物后食物/工具存物不认它又新建, 地上留一排空箱(截图教训); 空箱未分类可被任何分类复用收编
    if (first) entry.category = chestCategory(first)
  }
  entry.note = note || `${entry.category ? CHEST_CATEGORIES[entry.category] : '储物箱'}(自己放的, 不是建房)`
  const placeNote = `y=${y}; 分类=${entry.category ? CHEST_CATEGORIES[entry.category] : '未分类空箱可复用'}; 物品: ${itemsText(items)}`
  const placeName = entry.category ? CHEST_CATEGORIES[entry.category] : '储物箱'
  mem.places = mem.places.filter(p => !(p.x === x && p.z === z && p.name !== placeName &&
    (Object.values(CHEST_CATEGORIES).includes(p.name) || p.name === '储物箱')))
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

// 分类箱只放营地(截图教训: 四处放箱子不用): 一类一箱固定槽位, 空箱复用收编, 没营地/回不了营地绝不沿途新建
const CAMP_CHEST_RADIUS = 16
const CAMP_CHEST_SLOTS = { food: [-2, -2], ore: [-1, -2], tool: [0, -2], wood: [1, -2], misc: [2, -2] }
function placeYOf (place) {
  if (!place) return null
  if (place.y != null) return Math.round(place.y)
  const m = String(place.note || '').match(/y\s*=\s*(-?\d+)/)
  return m ? +m[1] : null
}
function campPlaceOf (mem = {}) {
  const places = Array.isArray(mem.places) ? mem.places : []
  // 优先级: 生存基地 > 家 > 普通base; 床/重生点也是base类, 不能抢营地坐标(否则分类箱/回营地全偏到床格)
  const place = places.find(x => x && x.x != null && x.z != null && x.category === 'survival_base') ||
    places.find(x => x && x.x != null && x.z != null && x.category === 'home') ||
    places.find(x => x && x.x != null && x.z != null && x.category === 'base' && !/床|重生点/.test(String(x.name || ''))) ||
    (mem.home && mem.home.x != null ? { name: '家', category: 'home', x: mem.home.x, y: mem.home.y, z: mem.home.z } : null)
  if (!place) return null
  return { name: place.name || '营地', category: place.category, x: Math.round(place.x), y: placeYOf(place), z: Math.round(place.z),
    bed: place.bed && place.bed.x != null ? { x: Math.round(place.bed.x), y: placeYOf(place.bed), z: Math.round(place.bed.z) } : null }
}
// 营地存在 != 验收建成: 有生存基地标记就必须回营地闭环, 不能因note没写"建成"就当没营地野外漂移
// (2026-12-17实证: 营地某处 note无"建成", hasCamp=false, 黄昏闭环永不触发, 夜里180格外砍树问羊毛)
function hasCampPlace (mem = {}) { return !!campPlaceOf(mem) }
function campBuiltOf (mem = {}) {
  if (mem.campBuilt) return true
  const places = Array.isArray(mem.places) ? mem.places : []
  return places.some(x => x && ['survival_base', 'base', 'home'].includes(x.category) && /建成/.test(String(x.note || '')))
}
// 营地地形平整判定: 一列地面在baseY-1实心、baseY/baseY+1可站(箱子床工作台熔炉火把除外)才算平
const CAMP_KEEP_RE = /(chest|barrel|_bed$|crafting_table|furnace|smoker|blast_furnace|torch$)/
function campColumnFlat (col = {}) {
  const solid = n => !!n && !/^(air|cave_air|water|lava)$/.test(n)
  const clear = n => !n || /^(air|cave_air|short_grass|tall_grass|fern|snow)$/.test(n) || CAMP_KEEP_RE.test(n)
  return solid(col.below) && clear(col.at) && clear(col.above)
}
function campBuiltDecision (st = {}) {
  const flat = st.flatColumns || 0; const perimeter = st.perimeter || 0
  const missing = []
  if (flat < 20) missing.push(`地形平整${flat}/25列`)
  if (perimeter < 40) missing.push(`围墙${perimeter}/46块`)
  if (!st.chestNear) missing.push('分类箱')
  if (!st.bedOk) missing.push('营地床')
  return { built: !missing.length, missing,
    reason: missing.length ? `营地未真建成缺:${missing.join('、')}` : '营地地形平整围墙床箱齐全真建成' }
}
// 营地床坐标结构化记忆: campBed > 家的床 > 营地条目bed字段 > 床/重生点地点(须在营地32格内, 野床不冒充营地床)
function campBedOf (mem = {}) {
  const camp = campPlaceOf(mem)
  const nearCamp = p => !camp || Math.hypot(p.x - camp.x, p.z - camp.z) <= 32
  const norm = (p, source) => (p && p.x != null && p.z != null && nearCamp(p))
    ? { x: Math.round(p.x), y: placeYOf(p), z: Math.round(p.z), source } : null
  return norm(mem.campBed, 'campBed') ||
    norm(mem.home && mem.home.bed, 'home') ||
    norm(camp && camp.bed, 'campPlace') ||
    norm((Array.isArray(mem.places) ? mem.places : []).find(x => x && x.x != null && (/床|重生点/.test(String(x.name || '')) || x.category === 'bed')), 'place')
}
// 扫到/睡到营地床立刻落盘: 以后远在百格外也知道营地有床, 不再问羊毛/凑羊毛做第二张床
function recordCampBed (mem = {}, pos, name) {
  if (!pos || pos.x == null || pos.z == null) return null
  const bed = { x: Math.round(pos.x), y: pos.y == null ? null : Math.round(pos.y), z: Math.round(pos.z),
    name: name || null, at: new Date().toISOString() }
  mem.campBed = bed
  if (!Array.isArray(mem.places)) mem.places = []
  const note = `y=${bed.y}; 营地床/重生点, 夜里回营地睡这张床`
  const old = mem.places.find(x => x && x.name === '床/重生点')
  if (old) Object.assign(old, { x: bed.x, y: bed.y, z: bed.z, note, category: 'bed', at: bed.at })
  else mem.places.push({ name: '床/重生点', x: bed.x, y: bed.y, z: bed.z, note, category: 'bed', at: bed.at })
  const campPlace = mem.places.find(x => x && x.category === 'survival_base')
  if (campPlace) campPlace.bed = { x: bed.x, y: bed.y, z: bed.z }
  if (mem.home && mem.home.x != null && Math.hypot(bed.x - mem.home.x, bed.z - mem.home.z) <= 32) mem.home.bed = { x: bed.x, y: bed.y, z: bed.z }
  return bed
}
function chestIsEmpty (c) { return !c || !c.items || Object.values(c.items).every(v => !(v > 0)) }
function chestIsOwn (c) { return !!c && !/发现/.test(String(c.note || '')) }
function campChestCandidates (mem = {}, category, camp) {
  if (!camp) return []
  return (Array.isArray(mem.chests) ? mem.chests : [])
    .filter(c => c && c.x != null && Math.hypot(c.x - camp.x, c.z - camp.z) <= CAMP_CHEST_RADIUS)
    .map(c => {
      const empty = chestIsEmpty(c)
      const rank = c.category === category && !empty ? 0
        : c.category === category ? 1
        : empty && chestIsOwn(c) ? 2 // 空箱收编改分类, 不新建
        : !c.category && Object.keys(c.items || {}).every(n => chestCategory(n) === category) ? 3
        : 9
      return { c, rank, d: Math.hypot(c.x - camp.x, c.z - camp.z) }
    })
    .filter(x => x.rank < 9)
    .sort((a, b) => a.rank - b.rank || a.d - b.d)
    .map(x => x.c)
}
function chestStoreDecision (mem = {}, category) {
  const camp = campPlaceOf(mem)
  if (!camp) return { ok: false, action: 'refuse', camp: null, reason: '还没营地/家, 分类箱只放营地, 不四处放箱子; 先建营地再存物' }
  const reuse = campChestCandidates(mem, category, camp)[0]
  if (reuse) return { ok: true, action: 'reuse', camp, chest: reuse, reason: `复用营地${CHEST_CATEGORIES[category]}(${reuse.x},${reuse.y},${reuse.z})${chestIsEmpty(reuse) && reuse.category !== category ? '空箱收编改分类' : ''}, 不新建` }
  const [dx, dz] = CAMP_CHEST_SLOTS[category] || [2, -2]
  return { ok: true, action: 'place_at_camp', camp, slot: { x: camp.x + dx, y: camp.y, z: camp.z + dz },
    reason: `营地没${CHEST_CATEGORIES[category]}, 只在营地固定槽位(${camp.x + dx},${camp.z + dz})放一个` }
}
// 营地空重复箱回收清单: 自己放的空箱且不在本次使用中, 挖回带走不留一排(有东西/发现的别人箱子不挖)
function emptyCampChestReclaimList (mem = {}, camp, keepKeys = new Set()) {
  if (!camp) return []
  return (Array.isArray(mem.chests) ? mem.chests : [])
    .filter(c => c && chestIsEmpty(c) && chestIsOwn(c) &&
      Math.hypot(c.x - camp.x, c.z - camp.z) <= CAMP_CHEST_RADIUS &&
      !keepKeys.has(`${c.x},${c.y},${c.z}`))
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
  // 天然方块(原木/树叶/土石)不因附近木板密集被误拦: 05:34真机深色橡木林+自家木板, 楼梯下探挖原木被拦死循环; 标记地点半径保护仍在下面生效
  const naturalTarget = opts.blockName && (isNaturalDigBlock(opts.blockName) || /(_log|_wood|_stem|_hyphae)$/.test(opts.blockName) && !/^stripped_/.test(opts.blockName))
  if (!naturalTarget && (opts.manMadeCount || 0) >= 4) return { protected: true, reason: '人造方块密集区(玩家建筑)不挖' }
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
  if (!mem.mine || !mem.mine.entrance) mem.mine = { entrance, targetY, mainTunnel: { dir: { x: 1, z: 0 }, length: 0 }, branches: [], hazards: [], layers: [], leaks: {}, patches: [] }
  if (targetY != null) mem.mine.targetY = targetY
  if (!Array.isArray(mem.mine.branches)) mem.mine.branches = []
  if (!Array.isArray(mem.mine.hazards)) mem.mine.hazards = []
  if (!Array.isArray(mem.mine.layers)) mem.mine.layers = []
  if (!mem.mine.leaks || typeof mem.mine.leaks !== 'object') mem.mine.leaks = {}
  if (!Array.isArray(mem.mine.patches)) mem.mine.patches = []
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
// 矿洞楼梯串分层鱼骨+补地板墙顶保回程+补两次漏停挖(2026-12-17 用户要求, 纯逻辑可单测)
// 分层: 主楼梯每 layerGap 格停一层开鱼骨(主巷+分支), 层间楼梯连通记 junction, 挖完能原路回地面
function mineLayerPlan (st = {}) {
  const entranceY = st.entranceY == null ? 64 : Math.floor(st.entranceY)
  const targetY = st.targetY == null ? 16 : Math.floor(st.targetY)
  const gap = Math.max(4, Math.min(32, st.layerGap || 16))
  if (entranceY <= targetY) return [{ y: targetY, final: true }]
  const layers = []
  for (let y = entranceY - gap; y > targetY; y -= gap) layers.push({ y, final: false })
  layers.push({ y: targetY, final: true })
  return layers
}
// 补块材料: 只用便宜块(圆石优先), 不浪费贵重材料(矿石/铁块/羊毛床等绝不拿来堵)
const MINE_PATCH_MATERIALS = ['cobblestone', 'cobbled_deepslate', 'dirt', 'stone', 'deepslate', 'granite', 'diorite', 'andesite', 'tuff', 'netherrack', 'sandstone']
function patchMaterial (inv = {}) {
  for (const m of MINE_PATCH_MATERIALS) if ((inv[m] || 0) > 0) return m
  const plank = Object.keys(inv).find(k => /_planks$/.test(k) && inv[k] > 0)
  return plank || null
}
// 漏判定: 挖穿水/岩浆=漏; 地板下大洞穴(drop>=4)或墙外大空腔=漏; 小缺口补好不算漏; 补块失败=漏
function classifyLeak (st = {}) {
  if (st.patchFailed) return 'patch_fail'
  if (st.fluid === 'lava' || st.fluid === 'water') return st.fluid
  if ((st.drop || 0) >= 4) return 'big_cave'
  if ((st.cavity || 0) >= 3) return 'big_cave'
  return null
}
// 补两次漏不再下挖: 同层/同巷道 count>=2 封好回程换层或回地面; 补失败立刻停(没封住不硬挖); 第一次补好绕开继续
function leakDecision (st = {}) {
  const count = st.count || 0
  if (st.patchOk === false) return { action: 'seal_and_return', stop: true, reason: `补漏失败(第${count}次漏没封住), 不再下挖, 封好回程撤回地面` }
  if (count >= 2) return { action: 'seal_and_return', stop: true, reason: `同一层/巷道已补漏${count}次, 不再下挖, 封好回程换层或回地面` }
  if (count === 1) return { action: 'patch_and_reroute', stop: false, reason: '第一次漏已补地板墙顶保回程, 绕开漏点继续, 再漏一次就停挖' }
  return { action: 'continue', stop: false, reason: '无漏继续' }
}
// 补块优先级: 地板(防掉) > 墙-岩浆 > 墙-水 > 墙-洞穴防怪 > 顶(防沙砾塌/怪掉)
function patchPriority (gaps = []) {
  const rank = g => g.kind === 'floor' ? 0 : g.kind === 'wall' ? (g.hazard === 'lava' ? 1 : g.hazard === 'water' ? 2 : 3) : 4
  return [...gaps].sort((a, b) => rank(a) - rank(b))
}

// 熔炉记忆: 记位置+物品+数量+开始/预计完成时间, 到时回来取, 不守但不忘(每件约10秒)
function furnaceRecord (pos2, item, count, now = Date.now(), placed = false) {
  return { x: Math.round(pos2.x), y: Math.round(pos2.y), z: Math.round(pos2.z), item, count,
    startedAt: now, readyAt: now + count * 10000 + 3000, placed: !!placed }
}
// 取炉距离按价值: 1件只顺路24格内取, 批量才值得跑远; 多台旧炉选最近的, 不被第一台陈年1块肉拖83格(监测教训)
function furnaceMaxDist (count) { return count >= 4 ? 160 : count >= 2 ? 48 : 24 } // 2026-12-17真机: 6块猪排炉子92格被64上限放弃, 批量炉值得跑远取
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
// 燃料全集含木棍(2026-12-17真机: 背包木棍3+生羊肉1, 木棍没算燃料, smelt连失败7次储备卡2/16)
// 优先级煤/木炭>木板/原木>木棍(木棍留做工具, 只在没别的燃料时烧)
const FUEL_RE = /^(coal|charcoal|stick)$|(_planks|_log|_wood|_stem|_hyphae)$/
function fuelCapacity (inv = {}) {
  return Object.entries(inv).reduce((s, [n, c]) => s +
    (/^(coal|charcoal)$/.test(n) ? c * 8 : n === 'stick' ? c * 0.5 : FUEL_RE.test(n) ? c * 1.5 : 0), 0)
}
// 燃料组合: 多种燃料一起进炉凑够件数(木棍5根只烧2.5件, 单选一种必熄火; 2026-12-17真机6猪排只放5木棍)
function fuelPlan (inv = {}, count = 1) {
  const per = n => /^(coal|charcoal)$/.test(n) ? 8 : n === 'stick' ? 0.5 : 1.5
  const names = Object.keys(inv).filter(n => inv[n] > 0 && FUEL_RE.test(n))
    .sort((a, b) => per(b) - per(a))
  const plan = []; let cap = 0
  for (const n of names) { if (cap >= count) break
    const take = Math.min(inv[n], Math.ceil((count - cap) / per(n)))
    if (take > 0) { plan.push({ name: n, count: take }); cap += take * per(n) } }
  return { plan, capacity: cap, enough: cap >= count }
}
// 没燃料不派smelt死循环: 先箱取燃料, 附近有煤挖煤, 否则砍原木当燃料, 补齐再烤
function smeltFuelDecision (st = {}) {
  const count = st.count || 1
  if (fuelCapacity(st.inventory || {}) >= count) return { action: 'smelt', reason: `燃料够烧${count}件, 开炉` }
  if (st.chestFuel) return { action: 'retrieve_material', item: st.chestFuel, count: fuelCountFor(st.chestFuel, count),
    reason: `没燃料烤${st.item || '生肉'}, 箱里有${st.chestFuel}先取燃料, 不派smelt空转` }
  // 下井补给不够不挖煤(2026-12-18 06:38真机: 生肉3熟食0火把0, mine被补给门禁连拒12次原地退避):
  // 改砍原木当燃料, 煤等补给达标再挖
  if (st.coalNear && (st.pickTier || 0) >= 1 && (st.cooked == null || st.cooked >= 8) && (st.torch == null || st.torch >= 16))
    return { action: 'mine', ore: 'coal_ore', count: Math.max(2, Math.ceil(count / 8)),
      reason: `没燃料烤${st.item || '生肉'}, 附近有煤先挖煤当燃料, 不派smelt空转` }
  return { action: 'collect_log', count: Math.max(2, Math.ceil(count / 1.5)),
    reason: `没燃料烤${st.item || '生肉'}, 先砍原木当燃料, 不派smelt空转` }
}
// hunt长循环中断取炉: 到期且<=96格且血>8就中断当前采食回来取, 不等develop
function furnaceInterruptDecision (mem = {}, now = Date.now(), pos = {}, hp = 20) {
  const rec = furnaceDue(mem, now, pos); if (!rec) return null
  const dist = pos.x == null ? null : Math.hypot(rec.x - pos.x, rec.z - pos.z)
  if (dist != null && dist > furnaceMaxDist(rec.count || 1)) return null
  if (hp <= 8) return null
  return { action: 'collect_furnace', rec, dist, reason: `熔炉${rec.item}x${rec.count}已到时, hunt中断回来取不忘` }
}
// 批量烤肉: 生肉攒够6或烤完能达标或快到时限才开炉, 不打一只烤一只(Gemini P0-1: 6~8块触发, 防凑大整数期间饿死)
function cookBatchDecision (st = {}) {
  const raw = st.raw || 0, cooked = st.cooked || 0, target = st.target || 18
  if (!raw) return { cook: false, reason: '无生肉' }
  if (st.force || raw >= 6 || cooked + raw >= target || (st.msLeft != null && st.msLeft < 90000) || st.hungry)
    return { cook: true, reason: `批量烤肉生肉${raw}熟食${cooked}/${target}` }
  return { cook: false, reason: `生肉${raw}<6先继续打猎攒批量, 不打一只烤一只` }
}
// 树叶只必要采苹果(2026-12-17用户: 胡乱砍树叶): 苹果掉率低, 不是常规食物来源。
// 只有真紧急(饥饿<=6)且无任何可吃、树叶就在10格内时才限量采4片碰苹果, 30分钟冷却;
// 2026-12-17 11:18实证饥饿8血7就去砍叶、还走24格追叶=不专心发育, 用户当场否定。
// 储备靠打猎/作物/浆果/回营地, 不靠砍树叶。挡路清叶(砍树主干)是另一回事, 不走这里。
function leafForageDecision (st = {}) {
  const limit = 4
  if ((st.apples || 0) >= 2) return { ok: false, limit: 0, reason: '已有苹果不采树叶' }
  if ((st.cooked || 0) > 0 || (st.raw || 0) > 0) return { ok: false, limit: 0, reason: '有肉先烤肉吃, 不采树叶' }
  if (st.msSinceLeaf != null && st.msSinceLeaf < 1800000) return { ok: false, limit: 0, reason: '树叶30分钟冷却内不重复采' }
  if (st.nearestLeafDist != null && st.nearestLeafDist > 10) return { ok: false, limit: 0, reason: `树叶在${Math.round(st.nearestLeafDist)}格外不追, 专心打猎回营地` }
  const emergency = st.food != null && st.food <= 6 && !st.hasEdible
  if (!emergency) return { ok: false, limit: 0, reason: '不紧急不采树叶, 打猎/作物/回营地优先' }
  return { ok: true, limit, reason: `饥饿${st.food}紧急没吃的且树叶在手边, 限量采${limit}片碰苹果` }
}
// hunt搜索: 候选点绕当前位置生成, 已搜区域(20分钟内)排除, 选离当前位置最近的未搜点,
// 不按固定圈顺序在锚点两侧来回跳(2026-12-17实证: 饥饿5->2走遍搜索圈0猎物饿死被怪打死)
function huntSearchCandidates (center = {}, radii = [24, 48, 72, 96]) {
  const out = []
  for (const r of radii) {
    for (let i = 0; i < 8; i++) {
      const ang = i * Math.PI / 4 + r / 100
      out.push({ x: center.x + Math.cos(ang) * r, z: center.z + Math.sin(ang) * r })
    }
  }
  return out
}
function huntSearchPick (candidates = [], pos = {}, visited = [], now = Date.now(), opts = {}) {
  const fresh = (visited || []).filter(v => v && now - (v.at || 0) < 1200000)
  const open = candidates.filter(c => !fresh.some(v => Math.hypot(c.x - v.x, c.z - v.z) < 24))
    // 营地/锚点拴绳: 候选点本身超距不选(不只拦猎物), 防搜索段把人带越走越远
    .filter(c => !(opts.camp && opts.maxCampDist != null &&
      Math.hypot(c.x - opts.camp.x, c.z - opts.camp.z) > opts.maxCampDist))
    .filter(c => !(opts.anchor && opts.maxAnchorDist != null &&
      Math.hypot(c.x - opts.anchor.x, c.z - opts.anchor.z) > opts.maxAnchorDist))
  if (!open.length) return null
  // 探索模式: 向外圈选未搜点, 不选最近点在出生点/营地周围神游打转(2026-12-17用户实证)
  if (opts.explore && opts.camp) {
    const reach = open.filter(c => Math.hypot(c.x - pos.x, c.z - pos.z) <= 192)
    if (reach.length) return reach.sort((a, b) =>
      Math.hypot(b.x - opts.camp.x, b.z - opts.camp.z) - Math.hypot(a.x - opts.camp.x, a.z - opts.camp.z) ||
      Math.hypot(a.x - pos.x, a.z - pos.z) - Math.hypot(b.x - pos.x, b.z - pos.z))[0]
  }
  return open.sort((a, b) => Math.hypot(a.x - pos.x, a.z - pos.z) - Math.hypot(b.x - pos.x, b.z - pos.z))[0]
}
// 探索半径分级: 近圈零收获证明营地周边没猎物, 白天早段有石核心件才扩圈找平原/村庄/新猎区,
// 不只在出生点周围神游; 饥饿<14/血<16/黄昏夜里收回拴绳保命(22:35饥饿10黄昏扩圈-220死亡实证)
function huntExploreDecision (st = {}) {
  const food = st.food == null ? 20 : st.food
  const hp = st.hp == null ? 20 : st.hp
  const daytime = !st.isNight && (st.timeOfDay == null || st.timeOfDay <= 8000)
  // 已知猎区也扩圈(2026-12-18 06:24真机: 西206格打到鸡烤熟1, huntZero清零后拴绳128
  // 把人拉回无猎营地): 白天血饥饿够就在猎区继续打, 不来回跑耗粮
  const explore = ((st.huntZeroStreak || 0) >= 2 || !!st.knownPreySpot) && !!st.hasCoreKit && food >= 14 && hp >= 16 && daytime
  return explore
    ? { explore: true, radius: 256, maxSegments: 12, radii: [64, 128, 192, 256],
        reason: `${st.knownPreySpot ? '已知猎区有猎物' : `近圈hunt零收获${st.huntZeroStreak}轮`}, 白天石核心件齐血${Math.round(hp)}饥饿${food}, 探索半径扩到营地256格在猎区继续打猎烤肉` }
    : { explore: false, radius: food <= 12 ? 96 : 128, maxSegments: food <= 12 ? 4 : 8, radii: [24, 48, 72, 96],
        reason: '未满足扩圈条件(零收获<2/没石核心件/夜里黄昏/血饥饿低), 营地拴绳内搜索保命' }
}
// 猎物目击点优先: 营地周边山地没猎物时回已知平原猎区, 不在无猎区链式漂移搜索
function huntPreySpotPick (spots = [], pos = {}, camp = null, visited = [], now = Date.now(), opts = {}) {
  // 已搜窗口20分钟与系统搜索一致(2026-12-17 21:25真机: 3分钟窗口下同一空猎区反复被选,
  // hunt四段零收获耗饥饿10->9血19->7); 目击越旧权重越低, 不被旧5只记录长期霸榜
  const freshVisited = (visited || []).filter(v => v && now - (v.at || 0) < 1200000)
  const score = s => (s.count || 1) * Math.exp(-(now - (s.at || 0)) / 1800000)
  return (spots || []).filter(s => s && now - (s.at || 0) < (opts.maxSpotAgeMs == null ? 7200000 : opts.maxSpotAgeMs)) // 动物会走/消失, 2小时前目击不追旧猎区烧粮
    .filter(s => Math.hypot(s.x - pos.x, s.z - pos.z) > 32)
    .filter(s => !camp || Math.hypot(s.x - camp.x, s.z - camp.z) <= (opts.maxCampDist || 192))
    // 饥饿低不远征已知猎区(21:41饥饿10往170格外猎区走, 途中耗粮夜里送死): 调用方按饥饿给上限
    .filter(s => opts.maxSpotDist == null || Math.hypot(s.x - pos.x, s.z - pos.z) <= opts.maxSpotDist)
    .filter(s => !freshVisited.some(v => Math.hypot(s.x - v.x, s.z - v.z) < 24))
    .sort((a, b) => score(b) - score(a) ||
      Math.hypot(a.x - pos.x, a.z - pos.z) - Math.hypot(b.x - pos.x, b.z - pos.z))[0] || null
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
// hunt紧急拴绳(2026-12-17 11:33-11:39实证: 饥饿<=6搜索第12/14段越走越远到某处,
// 血18->8.55疑摔落, 熟食0/16): 紧急最多4段、离营地<=96格、离出发锚点<=96格;
// 超段/超距一律回营地(营地周边找食/取箱), 不清已搜记忆扩大搜索, 不越走越远。
// 非紧急也限8段/营地128格, 段数到回营地交 develop 重新决策, 不在 hunt 里无限圈。
// hunt门禁(2026-12-17 11:49实证饿死死循环: 饥饿15->10夜里逃跑+collect_stone搜石耗粮,
// develop饥饿<=9才派hunt, hunt又因没石镐石剑且饥饿>6踢回develop挖石, 两边互踢饿到0):
// 有木镐/木剑/木板能做木剑且饥饿<=14没食物, 食物优先直接打猎采食, 不等石套;
// 空背包没工具且饥饿>6仍先develop砍树做工具; 饥饿>14储备打猎仍要石核心件防空手远猎。
function huntGateDecision (st = {}) {
  const food = st.food == null ? 20 : st.food
  const hp = st.hp == null ? 20 : st.hp
  // 夜猎门禁(2026-12-17 13:56真机: 饥饿9没石剑夜里远搜打猎, 被骷髅/蜘蛛连环追死):
  // 夜里没石核心件且猎物不在24格内, 不远搜; 先躲藏/回营地, 天亮再打猎烤肉凑羊毛。
  // 饥饿<=6紧急或猎物就在手边才例外, 石核心件齐夜里照常干活不怂。
  if (st.isNight && food > 6 && !st.hasCoreKit && !st.preyNear)
    return { allow: false, reason: `夜里没石核心件且猎物不在手边, 不远搜打猎送死, 先躲藏保命天亮再猎(饥饿${food})` }
  // hunt零收获换方法(2026-12-17 22:00真机外部生存循环连派hunt四轮打猎0只饥饿10->9):
  // 这片没猎物就先develop挖石做石核心件, 不空猎耗粮; 猎物手边/饥饿<=6/强制仍猎
  if ((st.huntZeroStreak || 0) >= 1 && !st.hasCoreKit && food > 6 && !st.preyNear && !st.force)
    return { allow: false, reason: `hunt已零收获${st.huntZeroStreak}轮且没石核心件, 先develop挖石合成石镐石剑再猎, 不空猎耗粮(饥饿${food})` }
  // 石套材料已齐不许外部hunt截胡(2026-12-18 05:54真机: 圆石15原木4够石斧石锹,
  // 生存循环直派hunt零收获): 先develop几秒合完石套再猎; 猎物手边/饥饿紧急/develop内派的例外
  if (st.stoneKitCraftable && food > 6 && !st.preyNear && !st.fromDevelop)
    return { allow: false, reason: `石斧石锹材料已齐, 先develop合完石套再打猎, 不被hunt截胡零收获耗粮(饥饿${food})` }
  if (st.isNight && st.nightHidePreserve && food > 6 && !st.preyNear && !st.fromDevelop)
    return { allow: false, reason: `夜里零收获熟食0没床, 先develop垫高躲到天亮保石套, 不夜猎送死(饥饿${food})` }
  if (st.hasCoreKit || st.force) return { allow: true, reason: '核心件齐/强制, 允许打猎' }
  if (food <= 6 || hp <= 8) return { allow: true, reason: `饥饿${food}/血${Math.round(hp)}紧急, 没石套也立刻采食保命` }
  if (food <= 14 && st.hasWoodKit) return { allow: true, reason: `饥饿${food}<=14没食物且有木工具, 食物优先打猎采食不等石套(饿死死循环教训)` }
  return { allow: false, reason: `饥饿${food}且${st.hasWoodKit ? '储备打猎等石核心件' : '没木工具先砍树做工具'}, 改develop补核心件` }
}
// 营地凑床门禁(2026-12-17 21:00真机: 黄昏没镐没石套熟食0饥饿14, camp打羊远搜
// 饥饿14->11打羊0只): 主线石套/食物没过关不为床远搜, 先做镐挖石打猎烤肉, 羊毛后补。
function campWoolHuntDecision (st = {}) {
  const food = st.food == null ? 20 : st.food
  const hp = st.hp == null ? 20 : st.hp
  if (!st.hasCoreKit) return { allow: false, reason: '没石核心件不为营地床打羊远搜, 先主线做镐挖石做石套' }
  if ((st.cooked || 0) < 8) return { allow: false, reason: `熟食储备${st.cooked || 0}/16太低不为床远搜, 先打猎烤肉补储备` }
  if (food <= 14 || hp <= 14) return { allow: false, reason: `饥饿${food}血${Math.round(hp)}不为床远搜耗粮, 先找食回血` }
  return { allow: true, reason: '石套储备血量够, 打羊凑同色羊毛做营地床' }
}
// 储备作业门禁(2026-12-17 21:04真机: collect_stone搜石血20被骷髅打到6仍继续,
// hunt被flee救下血13饥饿8怪17格又恢复hunt反复耗粮): 作业中怪近残血立刻停交保命,
// flee后血<16且怪24格内不恢复hunt, 改develop躲藏/回营地重新决策。
function reserveWorkGateDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const food = st.food == null ? 20 : st.food
  const nd = st.hostileDist == null ? 999 : st.hostileDist
  if (hp <= 8 && nd <= 16) return { abort: true, action: 'flee', reason: `血${Math.round(hp)}怪${Math.round(nd)}格, 停储备作业先撤退保命` }
  if (hp <= 12 && nd <= 12) return { abort: true, action: 'flee', reason: `血${Math.round(hp)}怪贴近${Math.round(nd)}格, 停作业撤离射程` }
  if (food <= 6 && !st.hasEdible && st.work !== 'hunt') return { abort: true, action: 'hunt', reason: `饥饿${food}没食物, 停${st.work || '作业'}先找食` }
  return { abort: false, action: 'continue', reason: '血量饥饿怪距允许继续储备作业' }
}
function reflexResumeDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const nd = st.hostileDist == null ? 999 : st.hostileDist
  if (st.resumeName === 'hunt' && hp < 16 && nd <= 24)
    return { resumeName: 'develop', reason: `血${Math.round(hp)}怪${Math.round(nd)}格, 不恢复hunt送回耗粮, 改主线躲藏/回营地决策` }
  if (st.resumeName === 'hunt' && nd <= 12)
    return { resumeName: 'develop', reason: '怪还没拉开, 不恢复打猎改主线决策' }
  return { resumeName: st.resumeName, reason: '安全, 恢复原技能' }
}
// flee省粮(2026-12-17实证夜里僵尸9格反复触发20格疾跑, 饥饿20->11两分钟):
// 怪>=10格只拉开12格就验收, 贴脸<8格/残血/苦力怕才跑20格; 安全线12格不反复横跳。
function fleeLegPlan (st = {}) {
  const nd = st.nearestDist == null ? 999 : st.nearestDist
  const hp = st.hp == null ? 20 : st.hp
  const urgent = nd < 8 || hp <= 10 || st.creeperNear || st.armedNear
  // 持械怪(僵尸捡石剑一刀10.5血, 2026-12-17连杀): 安全线拉到20格, 不按普通怪12格验收
  if (st.armedNear) return { legDist: 24, safeDist: 20, urgent: true, reason: '附近有持械怪一刀重伤, 跑24格拉开20格才算安全' }
  return { legDist: urgent ? 20 : 12, safeDist: 12, urgent,
    reason: urgent ? '怪贴脸/残血/苦力怕, 跑20格拉开' : `最近怪${nd === 999 ? '无' : Math.round(nd) + '格'}不贴脸, 只拉开12格省粮` }
}
// 悬崖边flee卡住(2026-12-17重生点末影人8.7格, flee反复hopAside原地不动):
// 移不动且怪不贴脸就冷却躲藏, 不反复寻路耗粮/摔落; 怪贴脸<6或残血仍必须逃。
function fleeStuckDecision (st = {}) {
  const moved = st.moved == null ? 999 : st.moved
  const nd = st.nearestDist == null ? 999 : st.nearestDist
  const hp = st.hp == null ? 20 : st.hp
  if (moved < 1 && nd >= 6 && hp > 8)
    return { stuck: true, cooldownMs: 45000, reason: `flee移动${moved.toFixed(1)}格卡住且最近怪${nd.toFixed(1)}格不贴脸, 冷却45秒潜行躲藏不反复hopAside` }
  return { stuck: false, cooldownMs: 0, reason: 'flee有进展或怪贴脸/残血, 继续逃' }
}
function huntEmergencyPlan (st = {}) {
  const food = st.food == null ? 20 : st.food
  const emergency = food <= 12 || (st.hp != null && st.hp <= 12) // 饥饿<=12或血<=12搜索拴绳收紧(00:32血8饥饿13八段扩圈漂离营地125格零收获)
  const explore = huntExploreDecision(st)
  const maxSegments = explore.explore ? explore.maxSegments : emergency ? 4 : 8
  const knownSpot = st.knownPreySpot && (st.hp == null || st.hp >= 14) && !st.isNight // 残血不因已知猎区放宽拴绳(00:45血8离营地136格仍外搜到238)
  const maxCampDist = explore.explore ? explore.radius : knownSpot ? 192 : emergency ? 96 : 128
  const maxAnchorDist = explore.explore ? explore.radius : knownSpot ? 192 : emergency ? 96 : 128
  const seg = st.searchIdx || 0
  const campDist = (st.camp && st.camp.x != null && st.pos)
    ? Math.hypot(st.pos.x - st.camp.x, st.pos.z - st.camp.z) : null
  const anchorDist = (st.anchor && st.anchor.x != null && st.pos)
    ? Math.hypot(st.pos.x - st.anchor.x, st.pos.z - st.anchor.z) : null
  if (seg >= maxSegments)
    return { action: st.camp ? 'return_camp' : 'stop_search', emergency, explore, maxSegments, maxCampDist,
      reason: `${emergency ? '饥饿紧急' : ''}搜索已${seg}/${maxSegments}段到上限, ${st.camp ? '回营地找食/取箱' : '停搜索交主线决策'}, 不越走越远` }
  if (campDist != null && campDist > maxCampDist)
    return { action: 'return_camp', emergency, explore, maxSegments, maxCampDist,
      reason: `离营地${Math.round(campDist)}格>${maxCampDist}格拴绳上限, 边找食边回营地, 不再往外搜` }
  if (anchorDist != null && anchorDist > maxAnchorDist)
    return { action: st.camp ? 'return_camp' : 'stop_search', emergency, explore, maxSegments, maxCampDist,
      reason: `离出发点${Math.round(anchorDist)}格>${maxAnchorDist}格, ${st.camp ? '回营地' : '停搜索'}, 不连环换区域耗饥饿` }
  return { action: 'search', emergency, explore, maxSegments, maxCampDist,
    reason: explore.explore ? `${explore.reason} 第${seg + 1}/${maxSegments}段` : `搜索第${seg + 1}/${maxSegments}段(营地拴绳${maxCampDist}格内)` }
}
// 垃圾上限(2026-12-17实证 leaf_litter涨到46/dirt17乱捡乱挖): 无用途不囤,
// leaf_litter零保留, dirt只留垫块32, 草方块/粗土/沙砾少量; 超量丢弃, 掉落不主动捡。
const JUNK_CAPS = { leaf_litter: 0, dirt: 32, grass_block: 0, coarse_dirt: 8, rooted_dirt: 0,
  sand: 16, red_sand: 8, gravel: 16, flint: 8, rotten_flesh: 4, poisonous_potato: 0 }
function junkExcess (inv = {}) {
  const out = []
  for (const [name, cap] of Object.entries(JUNK_CAPS)) {
    const have = inv[name] || 0
    if (have > cap) out.push({ name, have, keep: cap, excess: have - cap })
  }
  return out
}
function dropWorthPicking (name, inv = {}) {
  if (!name) return true // 认不出掉落类型不误丢贵重物, 靠背包上限丢弃兜底
  const cap = JUNK_CAPS[name]
  if (cap == null) return true
  return (inv[name] || 0) < cap
}
// collect_stone换方法(2026-12-17实证: 附近找不到露头石原地失败循环):
// 露头找不到 -> 已知矿洞/人工矿井入口(记忆 mine.entrance 或 places mine/矿洞标记)
// 在192格内先去入口挖露头; 已在入口/没已知入口 -> 楼梯下探6级挖石(留回程);
// 饥饿<=6/血<=8不下探先保命找食。入口坐标只认记忆, 不硬编码某次坐标。
function stoneCollectFallbackPlan (mem = {}, pos = {}, opts = {}) {
  const food = opts.food == null ? 20 : opts.food
  const hp = opts.hp == null ? 20 : opts.hp
  // 夜里就地楼梯挖石做核心件是活动不是挂机: 血够饥饿>8可下探6级, 但不横穿夜路去远矿洞入口
  if (opts.isNight && (food <= 8 || hp <= 12))
    return { action: 'abort_survival', reason: `夜里饥饿${food}/血${Math.round(hp)}低, 不下探挖石, 先保命躲藏/找食` }
  if (!opts.isNight && (food <= 10 || hp <= 8))
    return { action: 'abort_survival', reason: `饥饿${food}/血${Math.round(hp)}低, 不去矿洞/不下探挖石耗粮, 先找食保命(食物优先)` }
  const known = []
  if (mem.mine && mem.mine.entrance && mem.mine.entrance.x != null)
    known.push({ ...mem.mine.entrance, label: '人工矿井入口' })
  for (const pl of (mem.places || [])) {
    if (!pl || pl.x == null) continue
    if (pl.category === 'mine' || /矿洞|矿井|mine|cave/i.test(pl.name || ''))
      known.push({ x: pl.x, y: pl.y, z: pl.z, label: pl.name || '已知矿洞入口' })
  }
  const ranked = known.map(e => ({ ...e, dist: Math.hypot((pos.x || 0) - e.x, (pos.z || 0) - e.z) }))
    .sort((a, b) => a.dist - b.dist)
  const near = ranked[0]
  if (opts.isNight && near && near.dist > 24)
    return { action: 'stair_probe', entrance: near,
      reason: `夜里不横穿${Math.round(near.dist)}格去矿洞入口送死, 就地楼梯下探6级挖石做石核心件, 夜里也干活不挂机` }
  if (near && near.dist > 6 && near.dist <= 192 && !opts.triedEntrance)
    return { action: 'goto_entrance', entrance: near,
      reason: `附近无露头石, 去已知${near.label} ${Math.round(near.x)},${Math.round(near.z)}(距${Math.round(near.dist)}格)挖石, 不原地失败循环` }
  return { action: 'stair_probe', entrance: near || null,
    reason: near ? `已在${near.label}附近仍无露头石, 楼梯下探6级挖石留回程` : '无已知矿洞入口, 就地楼梯下探6级挖石留回程, 不原地失败循环' }
}
function upsertFurnace (mem, rec) {
  if (!Array.isArray(mem.furnaces)) mem.furnaces = []
  mem.furnaces = mem.furnaces.filter(f => !(f.x === rec.x && f.y === rec.y && f.z === rec.z))
  mem.furnaces.push(rec); return mem
}
// 苦力怕退7格保命反射: 7格内不管血满不满/白天夜里/有没有石剑立刻撤到7格外,
// 不等引线不等掉血(爆炸一发残血/清装备); 有弓也先拉开到7格外再谈射, 反射只管退。
function creeperReflexDecision (st = {}) {
  const d = st.creeperDist
  if (d == null || d >= 7) return { act: null, reason: '苦力怕不在7格内' }
  if (st.oxygenBusy) return { act: null, reason: '氧气上浮中不抢方向盘' }
  return { act: 'flee', reason: `苦力怕${d.toFixed(1)}格<7格, 立刻疾跑退到7格外保命, 不贴身不硬打` }
}
// 远程怪反射(2026-12-18 00:59真机: 血8骷髅12格外两箭4.5+3.5一秒打死, 反射只扫10格
// 且掉血阈值5没触发, 石套全掉评分32.8->15): 残血<=12时远程怪20格内就撤找掩体,
// 4秒掉血>=3.5立刻撤; 白天满血远处僵尸不打断主线(只认远程怪)
function rangedReflexDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  if ((st.hpDrop || 0) >= 3.5) return { act: 'flee', reason: `4秒掉血${st.hpDrop}, 立刻撤退找掩体不站着挨打` }
  if (/^(skeleton|stray|pillager|blaze|witch)$/.test(st.name || '') && st.dist != null && st.dist <= 24 &&
      (hp <= 14 || ((st.count || 1) >= 2 && hp < 18) || (st.hpDrop || 0) >= 0.5))
    return { act: 'flee', reason: `远程怪${st.name}x${st.count || 1} ${Math.round(st.dist)}格血${Math.round(hp)}, 撤退找掩体不吃箭(24格内/被射中一次就撤换场)` }
  return { act: null, reason: '远程怪不在反射范围' }
}
// 掩体选点(纯逻辑): 只认视线真被方块挡住的候选, 悬崖/危害/高差>2不选;
// 离自己近优先(少吃箭), 离远程怪远加分。没掩体返回null走之字撤退, 不假装躲好了。
function coverSpotPick (cands = []) {
  let best = null
  for (const c of cands) {
    if (!c || !c.occluded || c.hazard) continue
    if (c.heightDiff != null && c.heightDiff > 2) continue
    if (c.distBot == null || c.distBot > 10) continue
    const score = (c.distRanged || 0) * 2 - c.distBot * 3 - (c.heightDiff || 0) * 4
    if (!best || score > best.score) best = { ...c, score }
  }
  return best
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
  // 末影人中立不主动惹(2026-12-17 23:11真机: 石剑主动打末影人两下10.5+9.5直接死, 石套清零); 监守者/劫掠兽/凋灵等同理一律撤
  if (/^(enderman|warden|ravager|wither|ender_dragon|elder_guardian)$/.test(only.name))
    return { act: 'flee', count: 1, kinds, reason: `${only.name}不主动打, 低头避开撤退保命保装备` }
  const fightMinHp = st.fightMinHp == null ? 16 : st.fightMinHp // 死亡复盘阈值: 被怪打死过要求血更高才打
  if (/skeleton|stray/.test(only.name) && !st.hasShield && (only.dist == null || only.dist > 3.5))
    return { act: 'flee', count: 1, kinds, reason: '单个骷髅没盾不贴身, 撤退找掩体不吃箭(2026-12-17三箭打死)' }
  if (hp >= fightMinHp && st.hasSword) return { act: 'fight', count: 1, kinds, reason: `单个${only.name}血${Math.round(hp)}够有剑, 跳劈绕圈打` }
  return { act: 'flee', count: 1, kinds, reason: `单个${only.name}但血${Math.round(hp)}${st.hasSword ? '' : '没剑'}不够, 先撤退回血` }
}

// 出手选招: 跳劈暴击(求伤害) vs 疾跑击退(拉开距离/保命) vs 等冷却 vs 撤退。
// 暴击条件(Java版): 下落vy<0且离地、充能>=84.8%、非疾跑(疾跑出手变击退攻击无暴击)、
// 不在水/梯子藤蔓/蛛网、不骑乘、无缓降/失明/漂浮。充能没到不许乱砍(伤害打折, 红线)。
// 武器攻速: minecraft-data registry 的 itemsByName 不带 attackSpeed 字段(1.21.4核实),
// 按原版数值表(mineflayer-pvp AttackSpeeds.json 同表): 剑全1.6, 斧木/石0.8 铁0.9 钻/金/下界1.0。
const WEAPON_ATTACK_SPEED = { wooden_sword: 1.6, stone_sword: 1.6, iron_sword: 1.6, diamond_sword: 1.6,
  netherite_sword: 1.6, golden_sword: 1.6, wooden_axe: 0.8, stone_axe: 0.8, iron_axe: 0.9,
  diamond_axe: 1.0, netherite_axe: 1.0, golden_axe: 1.0, trident: 1.1 }
const CRIT_CHARGE_MIN = 0.848 // 出手充能下限; 实际等到起跳前>=0.90, 下落出手时已满充能
function weaponAttackSpeed (name) { return WEAPON_ATTACK_SPEED[name] || 4.0 } // 空手/其他4.0
function attackCharge (weapon, elapsedMs) {
  // 原版充能刻度: clamp((已过tick+0.5)/(20/攻速),0,1), +0.5是原版半tick修正
  const delayTicks = 20 / weaponAttackSpeed(weapon)
  const scale = ((Math.max(0, elapsedMs || 0) / 50) + 0.5) / delayTicks
  return Math.max(0, Math.min(1, scale))
}
function attackChargeWaitMs (weapon, elapsedMs, targetCharge = 0.9) {
  // 还要等多久充能才到 targetCharge (已到返回0)
  const delayTicks = 20 / weaponAttackSpeed(weapon)
  const needMs = (targetCharge * delayTicks - 0.5) * 50
  return Math.max(0, Math.ceil(needMs - Math.max(0, elapsedMs || 0)))
}
// 出手瞬间门禁: 任一条件不满足就不出手(不普通砍糊弄), 返回不满足原因
function critGate (st = {}) {
  const reasons = []
  if ((st.charge == null ? 1 : st.charge) < CRIT_CHARGE_MIN) reasons.push(`充能${Math.round((st.charge || 0) * 100)}%<84.8%`)
  if (st.onGround) reasons.push('脚在地面')
  if (!(st.vy < -0.08)) reasons.push(`vy=${st.vy == null ? '?' : st.vy.toFixed(2)}未下落`)
  if (st.sprinting) reasons.push('疾跑中(出手只击退不暴击)')
  if (st.inWater) reasons.push('在水中')
  if (st.onClimbable) reasons.push('在梯子/藤蔓上')
  if (st.inCobweb) reasons.push('在蛛网里')
  if (st.riding) reasons.push('骑乘中')
  if (st.badEffect) reasons.push(`有${st.badEffect}效果`)
  if (st.dist != null && st.dist > 3.4) reasons.push(`距离${st.dist.toFixed(1)}格够不着`)
  return { ok: reasons.length === 0, reasons }
}
// 选招: 单怪血够求伤害->跳劈; 需拉开/保命->疾跑击退后撤; 苦力怕不贴身不变
function attackMoveDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const dist = st.dist == null ? 99 : st.dist
  const charge = st.charge == null ? 1 : st.charge
  const canSprint = (st.food == null ? 20 : st.food) > 6 // 饥饿<=6原版不能疾跑
  const charged = charge >= CRIT_CHARGE_MIN
  if (hp <= 8) return { move: 'retreat', reason: `血${Math.round(hp)}<=8撤退保命, 不出手` }
  if (st.targetName === 'creeper') {
    // 苦力怕不贴身原则: 已被贴脸(<2.5格)且充能好就疾跑击退推开再撤, 否则直接撤, 绝不跳劈贴身
    if (dist < 2.5 && charged && canSprint) return { move: 'sprint_knockback', reason: '苦力怕贴脸, 疾跑击退推开后立刻撤退, 不贴身跳劈' }
    return { move: 'retreat', reason: '苦力怕不贴身, 拉开距离撤退/弓箭' }
  }
  if (!charged) return { move: 'wait_charge', reason: `充能${Math.round(charge * 100)}%<84.8%, 等冷却不乱砍` }
  const critBlocked = st.inWater ? '在水中' : st.onClimbable ? '在梯子/藤蔓上' : st.inCobweb ? '在蛛网里'
    : st.riding ? '骑乘中' : st.badEffect ? `有${st.badEffect}效果` : null
  if (st.edgeDanger && canSprint) return { move: 'sprint_knockback', reason: '怪逼到崖边, 疾跑击退把怪推开拉开距离再撤' }
  if (st.knockOffLedge && canSprint) return { move: 'sprint_knockback', reason: '怪在台阶/边缘上, 疾跑击退把怪打下台阶' }
  if (st.crowded && hp < 14 && canSprint) return { move: 'sprint_knockback', reason: `怪贴脸血${Math.round(hp)}<14, 疾跑击退拉开后撤` }
  if (critBlocked) {
    if (canSprint) return { move: 'sprint_knockback', reason: `${critBlocked}不能暴击, 疾跑击退拉开距离` }
    return { move: 'retreat', reason: `${critBlocked}不能暴击且饥饿不能疾跑, 先撤出再打` }
  }
  return { move: 'crit', reason: '单怪血够求伤害, 停疾跑跳劈下落暴击' }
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
// 死亡复盘实质化(2026-12-17用户): 教训不只写文字, 同类死亡直接改行为参数阈值并落盘,
// develop/反射/寻路/氧气/战斗全部读这组参数; 死得越多阈值越保守, 有上限不无限怂。
function deathThresholds (lessons) {
  const count = cause => (Array.isArray(lessons) ? lessons : [])
    .filter(e => e && (e.cause === cause || String(e.key || '').startsWith(cause + ':') || e.key === cause))
    .reduce((x, e) => x + (e.count || 1), 0)
  const starve = count('starve'); const mob = count('mob'); const fall = count('fall')
  const drown = count('drown'); const lava = count('lava'); const tap = count('player_tap_lowhp')
  const unknown = count('unknown')
  return {
    // 饿死过: 更早打猎采食/更早吃东西/更早禁疾跑省粮
    huntFood: Math.min(17, 14 + starve), // 饥饿<=此值没食物就打猎
    eatFood: Math.min(12, 10 + Math.min(2, starve)), // 饥饿<=此值有食物就吃
    sprintFoodGate: Math.min(12, 10 + Math.min(2, starve)), // 饥饿<=此值寻路禁疾跑
    // 被怪打死过: 残血更早撤退, 打架要求血更高
    fleeHp: Math.min(12, 8 + Math.min(4, mob + unknown)),
    fightMinHp: Math.min(19, 16 + Math.min(3, mob)),
    // 残血被轻拍死过: 血低更早吃东西回血
    healEatHp: Math.min(14, 8 + Math.min(4, tap * 2 + mob)),
    // 摔死过: 寻路下落上限收紧到1格, 脱困下崖也只许2格
    maxDropCap: fall >= 1 ? 1 : 2,
    escapeDropCap: fall >= 2 ? 2 : 3,
    // 溺死过: 氧气更早触发上浮(剩1/3提前到近半)
    oxygenTrigger: Math.min(10, 7 + drown),
    // 岩浆死过: 液体路径代价更高, 更绕开水/岩浆边
    liquidCost: Math.min(8, 3 + lava * 2),
    counts: { starve, mob, fall, drown, lava, tap, unknown }
  }
}
// 挖掘目标门禁: 必须有明确目标(挖石/挖矿/砍树/脱困/修缮/农场/收集), 无目标禁止乱挖
const DIG_PURPOSES = new Set(['collect_stone','mine','collect_log','collect','escape','repair','farm','reclaim_chest','camp_flatten'])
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
// 挖前统一检查(纯函数): 可见射线/距离/可挖/工具等级/露头/保护区一处判定, 所有挖掘入口共用 digTimeout
// action: dig可挖 detour绕到可见面 blacklist换目标拉黑 stop停下先补条件(没镐/保护区)
const DIG_STONE_LIKE_RE = /(stone|deepslate|cobblestone|granite|diorite|andesite|tuff|calcite|basalt|netherrack|obsidian|_ore$)/
function pickTierOf (itemNames = []) {
  let tier = 0
  for (const n of itemNames) {
    const m = String(n || '').match(/^(wooden|golden|stone|iron|diamond|netherite)_pickaxe$/)
    if (m) tier = Math.max(tier, { wooden: 1, golden: 1, stone: 2, iron: 3, diamond: 4, netherite: 5 }[m[1]])
  }
  return tier
}
function requiredPickTier (blockName) {
  const n = String(blockName || '')
  if (n === 'obsidian' || n === 'crying_obsidian') return 4 // 钻石镐
  const ore = n.replace(/^deepslate_/, '').match(/^(coal|copper|iron|lapis|gold|diamond|redstone|emerald)_ore$/)
  if (ore) return { coal: 1, copper: 2, iron: 2, lapis: 2, gold: 3, diamond: 3, redstone: 3, emerald: 3 }[ore[1]]
  if (DIG_STONE_LIKE_RE.test(n)) return 1 // 石类没镐不掉落
  return 0
}
// 挖矿前查镐(用户2026-12-17): 没镐/镐等级不够停下先做镐, 不空手挖不掉落还耗时间
function pickaxeGateDecision (itemNames = [], blockName = '') {
  const needTier = Math.max(1, requiredPickTier(blockName))
  const tier = pickTierOf(itemNames)
  if (tier >= needTier) return { ok: true, tier, needTier, reason: `有镐等级${tier}>=需${needTier}, 可以挖矿` }
  const craftItem = tier === 0 ? 'wooden_pickaxe' : needTier === 2 ? 'stone_pickaxe' : needTier === 3 ? 'iron_pickaxe' : 'diamond_pickaxe'
  return { ok: false, tier, needTier, craftItem,
    reason: tier === 0 ? `没镐停下挖矿, 先做木镐再挖 ${blockName || '石/矿'}` : `镐等级${tier}不够挖 ${blockName}(需${needTier}), 停下先做${craftItem}` }
}
function digCheck (st = {}) {
  const purpose = st.purpose || ''
  if (!DIG_PURPOSES.has(purpose)) return { ok: false, code: 'no_purpose', action: 'stop', reason: '无明确挖掘目标禁止挖方块' }
  const name = String(st.blockName || '')
  if (!name || /^(air|cave_air|void_air|water|lava)$/.test(name)) return { ok: false, code: 'not_block', action: 'blacklist', reason: `${name || '空'}不是可挖方块` }
  if (st.protectedReason && !st.ownTemp) return { ok: false, code: 'protected', action: 'stop', reason: `保护区/人造不挖 ${name}: ${st.protectedReason}` }
  if (st.underFoot && !st.ownTemp && purpose !== 'repair' && purpose !== 'reclaim_chest' && !st.allowUnderFoot)
    return { ok: false, code: 'under_foot', action: 'detour', reason: `脚下支撑方块 ${name} 不挖, 挖了掉坑/岩浆, 先站到旁边再挖` }
  // 脱困可挖非保护区天然原木(树冠困死, escapeOnce已查保护区/人造密集); 剥皮原木仍禁
  if (purpose === 'escape' && !isNaturalDigBlock(name) &&
    !(/(_log|_wood|_stem|_hyphae)$/.test(name) && !/^stripped_/.test(name)))
    return { ok: false, code: 'manmade', action: 'stop', reason: `脱困只挖天然方块, 不挖 ${name}` }
  if (st.diggable === false) return { ok: false, code: 'undiggable', action: 'blacklist', reason: `${name}挖不动(基岩类), 换目标` }
  const needTier = requiredPickTier(name)
  const tier = st.pickTier || 0
  if (needTier > 0 && tier === 0) return { ok: false, code: 'no_pick', action: 'stop', reason: `没镐禁止挖 ${name}, 先合成木镐` }
  if (needTier > tier) return { ok: false, code: 'tool_tier', action: 'blacklist', reason: `镐等级${tier}不够挖 ${name}(需${needTier}), 挖了不掉落换目标` }
  // 石头/矿石只挖露头面: 仅收集类; mine巷道/escape脱困挖的是自己开的面(邻格即巷道空气), 不在此拦
  if ((purpose === 'collect' || purpose === 'collect_stone') && DIG_STONE_LIKE_RE.test(name) && st.exposed === false)
    return { ok: false, code: 'not_exposed', action: 'blacklist', reason: `${name}没露头(邻格无空气/贴水), 不隔层挖换目标` }
  if (st.distance != null && st.distance > 5.1) return { ok: false, code: 'too_far', action: 'detour', reason: `距目标${st.distance.toFixed(1)}格够不着, 先走近` }
  if (st.visible === false) return { ok: false, code: 'blocked', action: 'detour', reason: `隔着方块不挖 ${name}, 先绕到能看见目标的位置` }
  return { ok: true, code: 'ok', action: 'dig', reason: '可见可挖' }
}
// 绕行站位: 目标水平四邻的空气格(站到露头面正前方), 离机器人近的先试; 上下邻格站不住不算
function digDetourSpots (target, neighbors = [], from = {}) {
  return neighbors
    .filter(n => n && n.dy === 0 && /^(air|cave_air)$/.test(n.name || ''))
    .map(n => ({ x: target.x + n.dx, y: target.y, z: target.z + n.dz,
      dist: Math.hypot(target.x + n.dx - (from.x || 0), target.z + n.dz - (from.z || 0)) }))
    .sort((a, b) => a.dist - b.dist)
}
// 绕行决策: 不可见先绕(限次), 绕过上限/无露头站位就拉黑换目标, 不原地反复试同一不可见目标
function digDetourDecision (st = {}) {
  if (st.visible) return { action: 'dig', reason: '已可见直接挖' }
  const tried = st.triedDetours || 0; const max = st.maxDetours == null ? 2 : st.maxDetours
  if (!st.hasSpots) return { action: 'blacklist', reason: '目标无露头站位, 绕不过换目标' }
  if (tried >= max) return { action: 'blacklist', reason: `绕行${tried}次仍不可见, 拉黑换目标不原地死试` }
  return { action: 'detour', reason: `第${tried + 1}次绕到可见面` }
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
const TABLE_REPLACEABLE = new Set(['air', 'cave_air', 'void_air', 'water', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'snow', 'leaf_litter', 'bush', 'wildflowers', 'pink_petals', 'seagrass', 'tall_seagrass'])
function tableSpotPick (cells = []) {
  // 工作台不需要头顶空着(那是箱盖的要求): 黑森林树冠+落叶层下 safeSpotNear 全拒,
  // 05:01真机背包有台有木板木棍却合不了木镐连败10次。贴身可替换格+下面实地即可,用完挖回。
  const ok = cells.filter(c => c && TABLE_REPLACEABLE.has(c.here) && c.belowSolid &&
    !/^(water|flowing_water|lava|flowing_lava|chest|trapped_chest|barrel|crafting_table)$/.test(c.below || ''))
  ok.sort((a, b) => (Math.abs(a.dy || 0) - Math.abs(b.dy || 0)) || ((a.dist || 0) - (b.dist || 0)))
  return ok.length ? ok[0] : null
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
  // 05:09真机: 树冠悬崖边距营地43格寻路算不出路, camp连败11次develop全空转不做木镐;
  // 回营地刚证明走不通就冷却, 先就地合成/挖石发育, 不反复派注定失败的camp
  if (st.campUnreachable) return null
  if (!st.hasCamp || (st.packedForTravel && (st.cooked == null || st.cooked >= 16))) return null // 死亡掉光后packed残留不拦回营地
  const dist = st.campDist == null ? 999 : st.campDist
  const maxDist = st.campBedKnown ? 256 : 192 // 已知营地有床: 黄昏更远也往营地赶, 不在野外过夜问羊毛
  if (dist <= 24 || dist > maxDist) return null
  // 营地没实床且储备不足时不长途横穿夜路(2026-12-17重生空背包距营地161格夜里被派回营地):
  // 营地只是箱子/围墙, 赶过去也睡不了; 先就地发育/躲藏, 天亮或储备够再回。
  if (!st.packedForTravel && !st.campBedKnown && st.cooked != null && st.cooked < 16 && dist > 96) return null
  if (!st.packedForTravel && !st.campBedKnown && st.cooked != null && st.cooked < 16 && st.isNight && dist > 64) return null
  if (st.y != null && st.y < 55) return null
  if ((st.hp == null ? 20 : st.hp) <= 8 || (st.food == null ? 20 : st.food) <= 6) return null // 饥饿7-10黄昏也先回营地(12:14猎到天黑被怪打死教训), 紧急饥饿<=6才先找食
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
// 死亡掉落价值: 只有少量木板/原木/木棍/泥土等随手可再做的, 不值得冒持械怪连杀回去捡
// (2026-12-17为7块木板回死亡点, 僵尸拿掉落石剑一刀10.5血连杀); 工具/武器/盔甲/食物/矿石/床才值得
function deathDropValueDecision (items = []) {
  const parsed = (items || []).map(s2 => { const m = String(s2).match(/^(.+?)x(\d+)$/); return m ? { name: m[1], count: +m[2] } : { name: String(s2), count: 1 } })
  if (!parsed.length) return { worth: false, reason: '掉落为空, 不回去捡' }
  const valuable = parsed.some(i => /(_pickaxe|_sword|_axe|_shovel|_hoe|_helmet|_chestplate|_leggings|_boots|_bed|shield|bow|crossbow|trident|furnace|crafting_table|chest)$/.test(i.name) ||
    /^(cooked_|bread|baked_potato|iron_ingot|gold_ingot|diamond|emerald|coal|raw_iron|raw_gold|raw_copper|iron_ore|gold_ore|diamond_ore|white_wool|.*_wool|.*_meat|beef|porkchop|chicken|mutton|rabbit|cod|salmon)/.test(i.name))
  if (valuable) return { worth: true, reason: '掉落含工具/食物/矿石等贵重物, 值得回去捡' }
  const total = parsed.reduce((x, i) => x + i.count, 0)
  const allCheap = parsed.every(i => /^(dirt|grass_block|cobblestone|gravel|sand|stick|leaf_litter|.*_planks|.*_log|.*_leaves|.*_sapling|.*_button|.*_slab|.*_stairs)$/.test(i.name))
  if (allCheap && total < 32) return { worth: false, reason: `掉落只有${total}件木板/原木等廉价物, 放弃不冒连杀回去捡` }
  return { worth: true, reason: '掉落量大或含其他材料, 值得回去捡' }
}
// 地下逃生不被反射打断: flee在洞里寻路穿墙必失败, 还重置escape; 血>8让escape继续上挖就是保命
function reflexInterruptDecision (st = {}) {
  if (st.inLava) return { interrupt: true, reason: '岩浆必须反射' }
  // 2026-12-18 01:33真机: 垫高躲藏后flee跳下摔血4.5->0.5, 附近没怪hpDrop又触发flee乱跑更摔
  if ((st.hostileDist == null || st.hostileDist > 20) && (st.hpDrop || 0) >= 3.5 && !(st.rangedDist != null && st.rangedDist <= 24)) {
    return { interrupt: false, reason: '附近20格没怪却掉血, 多半摔落/环境伤害, flee乱跑只会再摔, 原地潜行稳住' }
  }
  if (st.currentName === 'develop' && st.currentPlanAction === 'escape_up' && st.y != null && st.y < 55 && (st.hp == null ? 20 : st.hp) > 8) {
    return { interrupt: false, reason: '地下escape_up进行中, flee穿墙失败只会重置逃生, 继续上挖保命' }
  }
  if (['camp', 'sleep', 'go_home'].includes(st.currentName) && (st.hp == null ? 20 : st.hp) > 12 &&
      (st.hostileDist == null || st.hostileDist >= 6) && (st.hpDrop || 0) < 5) {
    return { interrupt: false, reason: '回营地/睡觉进行中且怪未贴脸血够, 回营地本身就是保命, 不打断改逃跑远离营地' }
  }
  return { interrupt: true, reason: '正常保命反射' }
}
// ---------- 氧气管理纯逻辑(2026-12-17 用户要求: 剩1/3上浮, 水下作业不频繁打断) ----------
// mineflayer bot.oxygenLevel = round(air_supply/15), air_supply 满值300ticks => 刻度0~20(气泡数)。
// 剩1/3 = 100ticks => round(100/15)=7, 故触发线 oxygen<=7(在跌破1/3当刻就触发, 不等到6)。
// 迟滞: 上浮后补到>=18(近满)才恢复作业, 中间不上下抖动反复打断; 恢复后4秒冷却防刚下水又触发,
// 但氧气<=3告急无视冷却。氧气>11且无快速下降预测时绝不打断水下挖矿/采集/战斗。
const OXYGEN_MAX = 20
const OXYGEN_TRIGGER = 7 // 剩1/3(100/300ticks)
const OXYGEN_RECOVER = 18 // 补到近满才恢复作业(迟滞上限)
const OXYGEN_EMERGENCY = 3 // 告急: 无视冷却, 可挖人造封堵保命(须记录)
const OXYGEN_PREDICT_MAX = 11 // 预测触发只在氧气<=11时考虑, 充足时不打断
function oxygenDecision (st = {}) {
  const oxygen = st.oxygen
  const mode = st.mode || 'normal'
  const now = st.now == null ? Date.now() : st.now
  if (oxygen == null || !Number.isFinite(oxygen)) {
    return { act: 'none', mode, reason: '氧气未知(metadata未到), 不凭空打断作业' }
  }
  if (mode === 'surfacing') {
    if (oxygen >= OXYGEN_RECOVER) {
      return { act: 'recovered', mode: 'normal', cooldownUntil: now + 4000,
        reason: `氧气已补到${oxygen}/${OXYGEN_MAX}(>=${OXYGEN_RECOVER}), 恢复作业` }
    }
    return { act: 'keep_surfacing', mode, urgent: oxygen <= OXYGEN_EMERGENCY,
      reason: `上浮换气中氧气${oxygen}, 没补到${OXYGEN_RECOVER}不恢复作业防抖动` }
  }
  if (!st.headInWater) return { act: 'none', mode: 'normal', reason: '头不在水下, 氧气在恢复' }
  const trigger = st.trigger == null ? OXYGEN_TRIGGER : st.trigger // 死亡复盘阈值: 溺死过更早触发上浮
  if (oxygen <= trigger) {
    if (now < (st.cooldownUntil || 0) && oxygen > OXYGEN_EMERGENCY) {
      return { act: 'none', mode: 'normal', reason: `氧气${oxygen}低但在恢复冷却内且未告急, 不频繁打断` }
    }
    return { act: 'surface', mode: 'surfacing', urgent: oxygen <= OXYGEN_EMERGENCY,
      reason: `氧气只剩${oxygen}/${OXYGEN_MAX}(<=触发线${trigger}), 立刻上浮保命打断水下作业` }
  }
  // 快速下降/深水预测: 剩余呼吸时间 < 上浮所需+余量时提前上浮, 不等跌到1/3才发现来不及。
  // 正常消耗1气泡/0.75秒; 上浮速度按2.5格/秒保守估。氧气>11永不预测打断(作业不频繁中断)。
  if (oxygen <= Math.max(OXYGEN_PREDICT_MAX, trigger + 2) && st.depthToAir != null && st.depthToAir > 0) {
    let drainPerSec = 1 / 0.75
    if (st.prevOxygen != null && st.prevAt != null && now - st.prevAt >= 2000 && st.prevOxygen > oxygen) {
      // 钳制到2/秒: 气泡是整数刻度, 短间隔采样量化误差会算出3/秒假快速下降误触发(隔离实测)
      drainPerSec = Math.min(2, Math.max(drainPerSec, (st.prevOxygen - oxygen) / ((now - st.prevAt) / 1000)))
    }
    const breathLeftSec = oxygen / drainPerSec
    const ascentSec = st.depthToAir / 2.5
    if (breathLeftSec < ascentSec + 3) {
      return { act: 'surface', mode: 'surfacing', urgent: false, predicted: true,
        reason: `氧气${oxygen}预测不够上浮: 剩余呼吸约${breathLeftSec.toFixed(1)}秒 < 上浮${st.depthToAir}格约${ascentSec.toFixed(1)}秒+3秒余量, 提前上浮` }
    }
  }
  return { act: 'none', mode: 'normal', reason: `氧气${oxygen}充足, 水下作业不打断` }
}
// 头顶封堵出口候选评分: 水面>灵魂沙上涌气泡柱>空气气穴>门/梯子等气穴>岩浆块下沉气泡柱(能换气但下拉)>挖开封堵。
// 人造/保护区封堵平时禁挖(-1000), 氧气告急(<=3)才允许并扣分, 保命优先且运行时记录。
const AIR_EXIT_BASE = { surface: 100, bubble_up: 90, air_pocket: 85, door_pocket: 80,
  ladder_pocket: 80, trapdoor_pocket: 78, sign_pocket: 76, bubble_down: 70, dig_ceiling: 40 }
function airExitScore (c = {}, opts = {}) {
  const base = AIR_EXIT_BASE[c.kind]
  if (base == null) return -1000
  const oxygen = opts.oxygen == null ? OXYGEN_TRIGGER : opts.oxygen
  let score = base - (c.dist || 0) * 4 - (c.digBlocks || 0) * 15
  if (c.hazard) score -= 40
  if (c.kind === 'dig_ceiling' && (c.manMade || c.protected)) {
    if (oxygen > OXYGEN_EMERGENCY) return -1000 // 平时不挖人造建筑/保护区封堵
    score -= 30 // 告急保命才挖, 仍排在天然出口之后
  }
  if (c.kind === 'dig_ceiling' && c.undiggable) return -1000
  return score
}
function chooseAirExit (candidates = [], opts = {}) {
  const scored = (candidates || [])
    .map(c => ({ ...c, score: airExitScore(c, opts) }))
    .filter(c => c.score > -500)
    .sort((a, b) => b.score - a.score || (a.dist || 0) - (b.dist || 0))
  return scored.length ? scored[0] : null
}
// 方块名->气穴类型(运行时扫描用): 门/梯子/活板门/告示牌所在格是空气格能换气; 气泡柱分上下涌由运行时看drag属性
function airPocketKind (name) {
  if (name === 'air' || name === 'cave_air') return 'air_pocket'
  if (/_door$/.test(name || '')) return 'door_pocket'
  if (name === 'ladder') return 'ladder_pocket'
  if (/_trapdoor$/.test(name || '')) return 'trapdoor_pocket'
  if (/_sign$/.test(name || '')) return 'sign_pocket'
  return null
}
const UNDIGGABLE_CEILING = new Set(['bedrock', 'obsidian', 'crying_obsidian', 'reinforced_deepslate',
  'barrier', 'end_portal_frame', 'command_block', 'structure_block', 'jigsaw'])
function isDiggableCeiling (name) {
  return !!name && !UNDIGGABLE_CEILING.has(name) && name !== 'water' && name !== 'lava'
}
// 发育主线写死顺序(2026-12-17用户: 无主线乱挖): 砍树->木镐->石套->食物16->营地->储备箱32->铁->钻石
// 每步以背包/营地/箱子实数验收, 未验收不跳步; 保命(血/饥饿紧急)可临时插队, 安全后回主线当前步。
function mainlineProgress (st = {}) {
  const inv = st.inventory || {}
  const has = n => (inv[n] || 0) > 0
  const tier = n => has('diamond_' + n) ? 4 : has('iron_' + n) ? 3 : has('stone_' + n) ? 2 : has('wooden_' + n) ? 1 : 0
  const logs = countOf(inv, /(_log|_wood|_stem|_hyphae)$/) + countOf(inv, /_planks$/)
  const cooked = cookedFoodCount(inv)
  const steps = [
    { id: 'chop', name: '砍树', ok: logs >= 3 || tier('pickaxe') >= 1, accept: `原木/木板${logs}` },
    { id: 'wood_pick', name: '木镐', ok: tier('pickaxe') >= 1, accept: `镐等级${tier('pickaxe')}` },
    { id: 'stone_kit', name: '石套', ok: tier('pickaxe') >= 2 && tier('sword') >= 2 && tier('axe') >= 2 && tier('shovel') >= 2,
      accept: `石镐${tier('pickaxe') >= 2 ? 1 : 0}石剑${tier('sword') >= 2 ? 1 : 0}石斧${tier('axe') >= 2 ? 1 : 0}石锹${tier('shovel') >= 2 ? 1 : 0}` },
    { id: 'food16', name: '食物16', ok: cooked >= 16, accept: `熟食${cooked}/16` },
    { id: 'camp', name: '营地', ok: !!st.hasCamp, accept: st.hasCamp ? '营地已建成标记' : '营地未建成' },
    { id: 'chest32', name: '储备箱32', ok: (st.chestFood || 0) >= 32, accept: `食物箱${st.chestFood || 0}/32` },
    { id: 'iron', name: '铁套', ok: tier('pickaxe') >= 3 && tier('sword') >= 3, accept: `铁镐${tier('pickaxe') >= 3 ? 1 : 0}铁剑${tier('sword') >= 3 ? 1 : 0}铁锭${inv.iron_ingot || 0}` },
    { id: 'diamond', name: '钻石', ok: tier('pickaxe') >= 4, accept: `钻石${inv.diamond || 0}钻镐${tier('pickaxe') >= 4 ? 1 : 0}` }
  ]
  const cur = steps.findIndex(s => !s.ok)
  return { steps, current: cur === -1 ? steps.length : cur + 1,
    currentName: cur === -1 ? '主线完成持续发育' : steps[cur].name,
    text: steps.map((s, i) => `${i + 1}${s.name}${s.ok ? '✓' : i === cur ? '←当前(' + s.accept + ')' : ''}`).join(' ') }
}
// 评分闭环(2026-12-17用户: 评分标准+半小时没进步反思): 只认背包/箱子/营地床实数, 不认自评。
// 石套30(镐10剑8斧6锹6) + 烤肉储备30(熟食16占25, 生肉流水线最多5防假分) +
// 食物箱20(32满分) + 营地床10(营地5+实床5) + 生存状态10(血5+饥饿5)。
// 分数涨=真进步; 30分钟不涨触发反思, 纠正动作指向最低分项, 不靠模型聪明。
function progressScore (st = {}) {
  const inv = st.inventory || {}
  const has = n => (inv[n] || 0) > 0
  const tier = n => has('diamond_' + n) || has('netherite_' + n) ? 4 : has('iron_' + n) ? 3 : has('stone_' + n) ? 2 : has('wooden_' + n) ? 1 : 0
  const cooked = st.cooked != null ? st.cooked : cookedFoodCount(inv)
  const raw = st.raw != null ? st.raw : countOf(inv, RAW_MEAT_RE)
  const chestFood = st.chestFood || 0
  const hp = st.hp == null ? 20 : st.hp
  const food = st.food == null ? 20 : st.food
  const parts = {
    stoneKit: (tier('pickaxe') >= 2 ? 10 : 0) + (tier('sword') >= 2 ? 8 : 0) +
      (tier('axe') >= 2 ? 6 : 0) + (tier('shovel') >= 2 ? 6 : 0),
    roastReserve: Math.min(16, cooked) / 16 * 25 + Math.min(8, raw) / 8 * 5,
    chestReserve: Math.min(32, chestFood) / 32 * 20,
    campBed: (st.hasCamp ? 5 : 0) + (st.campBed ? 5 : 0),
    survival: Math.max(0, Math.min(20, hp)) / 20 * 5 + Math.max(0, Math.min(20, food)) / 20 * 5
  }
  const score = Math.round(Object.values(parts).reduce((a, b) => a + b, 0) * 10) / 10
  const missing = []
  if (tier('pickaxe') < 2) missing.push('石镐')
  if (tier('sword') < 2) missing.push('石剑')
  if (tier('axe') < 2) missing.push('石斧')
  if (tier('shovel') < 2) missing.push('石锹')
  let correction = '主线推进中, 继续当前步验收'
  if (hp <= 8) correction = '残血先撤安全处吃熟食回血, 不作业不打猎'
  else if (food <= 6 && cooked === 0) correction = '饥饿紧急先近处找食/回营地取箱, 不远征'
  else if (missing.includes('石镐') || missing.includes('石剑')) correction = `先挖圆石合成${missing.join('/')}, 合成到账才算分`
  else if (cooked < 16 && food <= 12) correction = '石核心件齐但熟食0且饥饿低, 先步行近猎/采植物/回营地, 石斧石锹后补'
  else if (missing.length) correction = `先挖圆石合成${missing.join('/')}, 合成到账才算分`
  else if (cooked < 16) correction = raw >= 6 ? `生肉${raw}块立刻批量烤, 熟食到账才涨分` : '石套齐后扩圈找猎区打猎, 攒生肉批量烤到熟食16'
  else if (!st.hasCamp || !st.campBed) correction = '回营地补围墙火把分类箱, 凑羊毛做床真睡设重生点'
  else if (chestFood < 32) correction = '继续烤肉存食物箱到32, 存箱实数验收'
  return { score, parts, cooked, raw, chestFood, missing, correction,
    text: `总分${score}/100 石套${parts.stoneKit}/30 烤肉${Math.round(parts.roastReserve * 10) / 10}/30(熟食${cooked}/16生肉${raw}) 食物箱${Math.round(parts.chestReserve * 10) / 10}/20(${chestFood}/32) 营地床${parts.campBed}/10 生存${Math.round(parts.survival * 10) / 10}/10 纠正:${correction}` }
}

// 整树效率(2026-12-17 23:00真机: 空手砍深色橡树2x2粗干, 多柱各扫一遍整树, 3分钟还没进石套):
// 相邻柱(切比雪夫<=1)合并成一棵树只扫一遍; 没斧且原木>=3先合木斧再砍全, 不空手磨整棵巨树。
function treeColsMerge (spots = []) {
  const cols = []
  for (const sp of spots) {
    if (!sp || sp.x == null || sp.z == null) continue
    let c = cols.find(c => Math.max(Math.abs(c.x - sp.x), Math.abs(c.z - sp.z)) <= 1 ||
      (sp.x >= c.minX - 1 && sp.x <= c.maxX + 1 && sp.z >= c.minZ - 1 && sp.z <= c.maxZ + 1))
    if (!c) { c = { x: sp.x, z: sp.z, minX: sp.x, maxX: sp.x, minZ: sp.z, maxZ: sp.z }; cols.push(c) }
    c.minX = Math.min(c.minX, sp.x); c.maxX = Math.max(c.maxX, sp.x)
    c.minZ = Math.min(c.minZ, sp.z); c.maxZ = Math.max(c.maxZ, sp.z)
  }
  return cols
}
function axeBootstrapDecision (inv = {}) {
  const hasAxe = Object.keys(inv).some(n => /_axe$/.test(n) && inv[n] > 0)
  const logs = Object.entries(inv).filter(([n]) => /(_log|_wood)$/.test(n)).reduce((a, [, c]) => a + c, 0)
  if (hasAxe) return { craft: false, logs, reason: '已有斧头直接砍全' }
  if (logs >= 3) return { craft: true, logs, reason: `原木${logs}够先合木斧再砍全, 不空手磨巨树` }
  return { craft: false, logs, reason: `原木${logs}<3先砍够再合木斧` }
}
function progressAuditDecision (prev = {}, current = {}, now = Date.now()) {
  const score = current.score || 0
  if (!prev || prev.baselineAt == null) {
    return { record: { baselineAt: now, baselineScore: score, lastAt: now, lastScore: score, peakScore: score },
      delta: 0, elapsedMin: 0, reflectionDue: false, reason: '建立评分基线, 30分钟后看分数涨没涨' }
  }
  const elapsedMin = Math.max(0, (now - prev.baselineAt) / 60000)
  const delta = Math.round((score - (prev.baselineScore || 0)) * 10) / 10
  const reflectionDue = elapsedMin >= 30 && delta <= 0
  const record = reflectionDue || delta > 0
    ? { baselineAt: now, baselineScore: score, lastAt: now, lastScore: score,
        peakScore: Math.max(prev.peakScore || 0, score), lastReflectionAt: reflectionDue ? now : prev.lastReflectionAt || null }
    : { ...prev, lastAt: now, lastScore: score, peakScore: Math.max(prev.peakScore || 0, score) }
  return { record, delta, elapsedMin: Math.round(elapsedMin * 10) / 10, reflectionDue,
    reason: reflectionDue ? `30分钟分数没涨(${prev.baselineScore}→${score}), 反思卡点并换方法: ${current.correction || '查主线卡点'}`
      : delta > 0 ? `分数上涨${delta}, 真进步, 新基线${score}` : `观察中 ${Math.round(elapsedMin)}分钟分数变化${delta}` }
}
// 重生保命硬规则(2026-12-17僵尸连杀重生点): 知识喂模型管不了tick级生死, 必须本地硬执行。
// 同区域5分钟死>=2次=重生点/营地不安全: 夜里禁回营地取箱/睡觉/砍树/捡掉落, 先远离危险点躲到天亮或怪散。
function deathStreakUpdate (prev, pos, now = Date.now()) {
  const near = prev && prev.x != null && pos && Math.hypot(prev.x - pos.x, prev.z - pos.z) <= 32
  const count = (prev && near && now - (prev.lastAt || 0) < 300000) ? (prev.count || 1) + 1 : 1
  return { count, lastAt: now, x: pos ? Math.round(pos.x) : null, z: pos ? Math.round(pos.z) : null,
    campUnsafeUntil: count >= 2 ? now + 600000 : (prev && prev.campUnsafeUntil) || 0 }
}
function respawnSafetyDecision (st = {}) {
  const now = st.now || Date.now()
  const unsafe = !!(st.campUnsafeUntil && now < st.campUnsafeUntil)
  if (!unsafe) return { act: 'none', unsafe: false, reason: '重生点未判定不安全' }
  if (st.hostileNear) return { act: 'respawn_safe', unsafe: true, reason: `重生点不安全(连死${st.deathStreak || 2}次)且怪在附近, 立刻远离危险点不取箱不睡觉不砍树` }
  if (st.isNight) return { act: 'respawn_safe', unsafe: true, reason: `重生点不安全(连死${st.deathStreak || 2}次)夜里禁回营地, 躲到天亮或怪散再发育` }
  return { act: 'none', unsafe: true, reason: '重生点不安全但已天亮无怪, 可谨慎发育先做武器火把围墙照明' }
}
// 睡觉验收分开(2026-12-18业主纠正: 服务器有时有玩家, 不一定能跳夜):
// 重生点设上 != 真跳夜 != 夜里安全。跳夜不能当保命前提: 有玩家在线未全员睡,
// 尝试睡60秒设重生点就起床回庇护所夜班, 不躺5分钟不刷屏不卡死。
function sleepWaitDecision (st = {}) {
  const tod = st.timeOfDay
  const skipped = tod != null && (tod < 12500 || tod >= 23500)
  const timeoutMs = st.othersOnline ? 60000 : 180000
  if (skipped) return { done: true, skipped: true, timeoutMs, reason: '已跳夜到白天' }
  if ((st.elapsedMs || 0) >= timeoutMs) return { done: true, skipped: false, timeoutMs,
    reason: st.othersOnline ? '有玩家在线未全员睡觉, 60秒未跳夜起床回庇护所夜班, 不把跳夜当保命前提' : '180秒未跳夜起床夜班' }
  return { done: false, skipped: false, timeoutMs, reason: '等待跳夜中' }
}
function developPlan (st = {}) {
  const inv = st.inventory || {}
  const hp = st.hp == null ? 20 : st.hp
  const food = st.food == null ? 20 : st.food
  const target = st.target || 'diamond'
  const th = st.thresholds || {} // 死亡复盘阈值: 死过同类就更保守, 参数真改不是只写教训
  const fleeHp = th.fleeHp == null ? 8 : th.fleeHp
  const huntFood = th.huntFood == null ? 14 : th.huntFood
  const eatFood = th.eatFood == null ? 10 : th.eatFood
  const fightMinHp = th.fightMinHp == null ? 16 : th.fightMinHp
  const foodItems = countOf(inv, /^(cooked_|bread|baked_potato|carrot|apple|melon_slice|sweet_berries|glow_berries|dried_kelp|beetroot|beef|porkchop|chicken|mutton|rabbit|cod|salmon|potato|cookie|pumpkin_pie)/)
  const emergencyFood = countOf(inv, /^rotten_flesh$/) // 腐肉应急: 饿极没别的才吃, 不算储备
  // 现在真能吃的: 非生肉食物, 或熟食超出储备16, 或紧急(饥饿<=6/血<=8)可动储备吃生肉
  // 只有1块生牛肉时计划eat会反复失败空转(单人训练实测), 这种情况应打猎/烤肉不是eat
  const edibleNow = countOf(inv, /^(bread|baked_potato|carrot|apple|melon_slice|sweet_berries|glow_berries|dried_kelp|beetroot|potato|cookie|pumpkin_pie)/) +
    (cookedFoodCount(inv) > 16 || food <= 6 || hp <= fleeHp ? cookedFoodCount(inv) : 0) +
    (food <= 6 || hp <= 8 ? countOf(inv, RAW_MEAT_RE) : 0) + (food <= 6 || (hp <= 12 && cookedFoodCount(inv) === 0) ? emergencyFood : 0) // 残血熟食0腐肉应急顶饥饿回血(07:04血8.1饥饿9腐肉4不吃)
  // 箱子里已收集的材料先取用转成品, 不重复收集躺箱子不用(2026-12-17用户: 收集了根本不会用)
  const chestItems = st.chestItems || {}
  const chestNear = st.campDist == null || st.campDist <= 128
  const chestFind = re => chestNear
    ? Object.entries(chestItems)
        // 取箱刚失败(够不着/记忆过期)5分钟内不重复派同一物品, 先本地收集/主线推进防卡死
        .filter(([n, c]) => c > 0 && re.test(n) &&
          !(st.retrieveFail && st.retrieveFail.item === n && (st.now || Date.now()) - st.retrieveFail.at < 300000))
        .sort((a, b) => b[1] - a[1])[0] : null
  const retrieveMat = (found, need, why) => found
    ? { action: 'retrieve_material', item: found[0], count: Math.min(need, found[1]), stage,
        reason: `箱子里有${found[0]}x${found[1]}, 先取${Math.min(need, found[1])}个${why}, 不重复收集` } : null
  const has = n => (inv[n] || 0) > 0
  const tier = n => has('diamond_' + n) ? 4 : has('iron_' + n) ? 3 : has('stone_' + n) ? 2 : has('wooden_' + n) ? 1 : 0
  const logs = countOf(inv, /(_log|_wood|_stem|_hyphae)$/)
  const planks = countOf(inv, /_planks$/)
  const cobble = inv.cobblestone || 0
  const stage = tier('pickaxe') >= 3 ? 'iron' : tier('pickaxe') >= 2 ? 'stone' : 'wood'
  const stoneKitReady = tier('pickaxe') >= 2 && tier('axe') >= 2 && tier('sword') >= 2 && tier('shovel') >= 2
  const coreKitReady = tier('pickaxe') >= 2 && tier('sword') >= 2 // 石镐+石剑就能安全打猎, 石斧石锹熔炉缺件不挡食物(08:45饥饿11->9卡collect_stone教训)
  const huntZeroSwitch = !coreKitReady && tier('pickaxe') >= 1 && food > 6 && !st.preyNear &&
    (st.huntZeroStreak || 0) >= 1 // hunt零收获一轮后先挖石做核心件, 见下方hunt门禁注释
  // 0 紧急食物最高优先: 饥饿<=6立刻吃任何食物(含生肉应急), 没食物立刻打猎采食, 中断一切其他事
  if (food <= 6 && (foodItems || emergencyFood)) return { action: 'eat', stage, reason: `饥饿${food}紧急, 立刻吃任何食物(${foodItems ? '含生肉应急' : '腐肉应急'})保命` }
  if (food <= 6 && !foodItems && !emergencyFood) return { action: 'hunt', stage, reason: `饥饿${food}紧急没食物, 立刻打猎采食(附近有羊先打羊), 中断一切` }
  // 重生保命优先于取箱/营地/睡觉/主线: 连死判定不安全时夜里或怪近先远离躲藏
  const respawnSafe = respawnSafetyDecision({ campUnsafeUntil: st.campUnsafeUntil, deathStreak: st.deathStreak,
    isNight: st.isNight, hostileNear: st.hostileNear, now: st.now })
  if (respawnSafe.act === 'respawn_safe') return { action: 'respawn_safe', stage, reason: respawnSafe.reason }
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
  if (hp <= fleeHp && st.hostileNear) return { action: 'flee', stage, reason: `血量${Math.round(hp)}残血怪在附近, 先撤退到安全距离再吃东西回血, 不站着挨打吃` }
  if (hp < 16 && food < 18 && edibleNow) return { action: 'eat', stage, reason: `血量${Math.round(hp)}残血, 吃熟食把饥饿顶到18+回血(现饥饿${food}), 不打架` }
  if (hp <= fleeHp && edibleNow && food < 18 && !st.hostileNear) return { action: 'eat', stage, reason: `血量${Math.round(hp)}残血, 安全时抓紧吃东西回血(饱和度顶满), 不干等` } // 饥饿满不派eat空转(07:07腐肉顶满20后eat死循环)
  // 材料齐先合石核心件再躲/猎(2026-12-18 00:00真机: 血3饥饿8圆石24木棍5原木47,
  // hide两轮252秒砍树血没回, 石镐石剑一件没合评分卡死): 合成只要几秒且+18分,
  // 怪不贴脸/饥饿不紧急时不许hide/hunt截胡, 锁定合完核心件再下一步
  if (!coreKitReady && !st.hostileNear && food > 6 && cobble >= 3 && (inv.iron_ingot || 0) < 3) {
    // 没工作台且木板原木凑不出4木板做台: 先砍树, 不反复合石剑报没工作台死循环(01:10真机圆石5木板1)
    if (!has('crafting_table') && !st.tableNear && planks + logs * 4 < 4)
      return { action: 'collect_log', count: 2, stage, reason: `圆石${cobble}够合石件但木板${planks}做不了工作台, 先砍2原木补木板做台再合石套` }
    if ((inv.stick || 0) < 2 && planks >= 2) return { action: 'craft', item: 'stick', count: 4, stage, reason: `圆石${cobble}够合石核心件, 先补木棍合石镐石剑, 残血也不砍树空转` }
    if ((inv.stick || 0) < 2 && planks < 2 && logs >= 1) {
      const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n)) || 'oak_log'
      return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 4, stage, reason: `圆石${cobble}够合石核心件, 先合木板补木棍, 不hide砍树` }
    }
    if (tier('pickaxe') < 2 && (inv.stick || 0) >= 2) return { action: 'craft', item: 'stone_pickaxe', stage, reason: `圆石${cobble}木棍够, 立刻合石镐(+10分), 合完再合石剑, 不被hide/hunt截胡` }
    if (tier('sword') < 2 && cobble >= 2 && (inv.stick || 0) >= 1) return { action: 'craft', item: 'stone_sword', stage, reason: `圆石${cobble}木棍够, 立刻合石剑(+8分)自保打猎, 不被hide/hunt截胡` }
  }
  // 核心件齐材料还够: 熔炉/石斧/石锹一并合完再躲/猎(夜里残血hide前几秒合成+12分,
  // 熔炉是烤肉流水线前置; 怪贴脸/饥饿紧急不合)
  if (coreKitReady && !st.hostileNear && food > 6) {
    if (!has('crafting_table') && !st.tableNear && planks + logs * 4 < 4 && ((tier('axe') < 2 && cobble >= 3 && (inv.stick || 0) >= 2) || (tier('shovel') < 2 && cobble >= 1 && ((inv.stick || 0) >= 2 || planks >= 2)) || (!has('furnace') && cobble >= 8)))
      return { action: 'collect_log', count: 2, stage, reason: `补石套/熔炉缺工作台木板${planks}不够, 先砍2原木做台` }
    if (!has('furnace') && !st.furnaceNear && cobble >= 8) return { action: 'craft', item: 'furnace', stage, reason: `圆石${cobble}够, 先合熔炉备烤肉流水线, 合完再躲/猎` }
    // 缺木棍/木板不许落到hunt(2026-12-18 05:54真机: 石镐石剑+圆石15+原木4+工作台,
    // 木棍0木板0且营地有熔炉, 石斧石锹分支全跳过被hunt截走零收获耗粮): 先合木板->木棍补齐石套
    const stoneToolSticks = (tier('axe') < 2 && cobble >= 3 ? 2 : 0) + (tier('shovel') < 2 && cobble >= 1 ? 2 : 0)
    if (stoneToolSticks > (inv.stick || 0) && planks >= 2)
      return { action: 'craft', item: 'stick', count: 4, stage, reason: `圆石${cobble}够补石斧石锹但木棍${inv.stick || 0}不够, 先补木棍锁定补齐石套(+12分), 不被hunt截胡` }
    if (stoneToolSticks > (inv.stick || 0) && planks < 2 && logs >= 1) {
      const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n)) || 'oak_log'
      return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 4, stage, reason: `圆石${cobble}够补石斧石锹但木棍木板都不够, 先合木板补木棍锁定补齐石套(+12分), 不被hunt截胡` }
    }
    if (tier('axe') < 2 && cobble >= 3 && (inv.stick || 0) >= 2 && (inv.iron_ingot || 0) < 3) return { action: 'craft', item: 'stone_axe', stage, reason: `圆石${cobble}够, 合石斧(+6分)补石套` }
    if (tier('shovel') < 2 && cobble >= 1 && (inv.stick || 0) >= 2 && (inv.iron_ingot || 0) < 1) return { action: 'craft', item: 'stone_shovel', stage, reason: `圆石${cobble}够, 合石锹(+6分)补齐石套` }
  }
  // hunt零收获换方法(2026-12-18 00:55真机: 血8饥饿7石镐石剑石斧缺石锹, hunt连败4轮
  // 打猎0只饥饿9->7评分33.3->32.8, 日志说换食物来源代码却继续派hunt): 零收获>=3轮证明
  // 这片没猎物, 先就地挖4圆石补石锹(+6分)再猎, 不空猎耗粮; 猎物手边/怪近/饥饿<=6仍先猎保命
  if ((st.huntZeroStreak || 0) >= 3 && coreKitReady && !stoneKitReady && cobble < 1 &&
      food > 6 && !st.preyNear && !st.hostileNear && !st.isNight)
    return { action: 'collect_stone', count: 4, stage, reason: `hunt零收获${st.huntZeroStreak}轮没猎物, 先就地挖圆石补石锹(+6分)换方法, 不空猎耗粮到饿死` }
  if (hp <= 12 && food >= 18 && !st.hostileNear) return { action: 'hide', stage, reason: `血量${Math.round(hp)}残血饥饿${food}能回血, 边干活边回血到16+, 饥饿满不吃不傻站` }
  if (hp <= fleeHp && !foodItems && (st.isNight || st.hostileNear)) return { action: 'hide', stage, reason: `血量${Math.round(hp)}残血没食物且夜里/怪近, 先躲安全处等天亮/怪散再采食, 不残血打猎送死(监测教训)` }
  // 极残白天核心件齐: hide饥饿<18回不了血只会饿死, 落到下面hunt近猎补食物; 没核心件才躲
  if (hp <= 4 && !edibleNow && !st.preyNear && food > 6 && !coreKitReady) return { action: 'hide', stage, reason: `血量${Math.round(hp)}极残没石核心件且猎物不在手边, 先躲藏等怪散/天亮, 不残血远猎被骷髅一箭带走` }
  // hunt零收获残血换区域(2026-12-18 06:59真机: 南边血8饥饿11 hunt零收获8轮拴绳搜完,
  // develop仍反复派hunt原地耗粮): 先回营地方向换区域, 途中见猎物hunt反射再停
  if ((st.huntZeroStreak || 0) >= 4 && coreKitReady && hp <= 12 && food <= 12 && !st.preyNear && !st.hostileNear &&
      !st.isNight && st.hasCamp && st.campDist != null && st.campDist > 24 && st.campDist <= 128)
    return { action: 'go_home', stage, reason: `hunt零收获${st.huntZeroStreak}轮这片没猎物血${Math.round(hp)}饥饿${food}, 先回营地方向换区域找食, 不原地空猎耗粮` }
  if (hp <= 12 && !edibleNow && !st.hostileNear && (coreKitReady || food <= 9) && (hp > 8 || st.preyNear) &&
      !(st.isNight && food > 6 && !coreKitReady && !st.preyNear)) return { action: 'hunt', stage, reason: `血量${Math.round(hp)}残血没食物, 优先采食打猎补食物回血, 不打怪` } // 没核心件且饥饿>8先做工具, 空手远猎只耗血耗饥饿; 夜里无猎物hunt门禁必拒, 落到躲藏
  if (hp <= fleeHp && edibleNow) return { action: 'eat', stage, reason: `血量${Math.round(hp)}低, 先吃东西回血, 不打怪不下探` }
  // 地下低血夜里也不 hide 原地等怪: 先 escape_up 往地面逃, 边挖边拉开距离
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16) {
    return { action: 'escape_up', stage, reason: `血低且在地下 y=${Math.round(st.y)}, 先合成木镐/垫柱回地面, 不在洞里打猎/hide空转` }
  }
  if (hp <= fleeHp && (st.hostileNear || st.isNight)) return { action: 'hide', stage, reason: `血量${Math.round(hp)}低且附近危险, 先躲起来, 不打怪不下探` }
  if (hp <= fleeHp && food >= 18) return { action: 'hide', stage, reason: `血量${Math.round(hp)}低但饥饿${food}能自然回血, 边干活边回血不打猎送死, 饥饿满不吃` }
  // 任务锁定补武器(23:27真机: 血7饥饿10只有木镐木板1, develop每轮重选hunt秒失败退避原地跳):
  // 没剑/斧且做不出木剑时锁定一件事补武器做完再hunt, 不反复派注定失败的hunt
  const hasWeapon = tier('sword') >= 1 || tier('axe') >= 1
  const canCraftWeapon = logs >= 1 || (planks >= 2 && (inv.stick || 0) >= 1) || planks >= 4
  if (!hasWeapon && !canCraftWeapon && food > 9 && food <= huntFood && !st.hostileNear && (hp <= 12 || (st.huntZeroStreak || 0) >= 1)) { // 08:22真机血18饥饿14木板1: hp门槛漏掉满血无武器hunt秒失败循环
    const chestLog = chestFind(/(_log|_wood|_stem|_hyphae)$/)
    const got = retrieveMat(chestLog, 2, '合木板做木剑补武器, 有武器再打猎')
    if (got) return got
    return { action: 'collect_log', stage, reason: `没武器且木板${planks}做不出木剑, 锁定砍树补武器做完再打猎, 不空手hunt秒失败来回跳` }
  }
  if (hp <= fleeHp) return st.preyNear ? { action: 'hunt', stage, reason: `血量${Math.round(hp)}低但猎物手边, 近猎补食物回血` } : { action: 'hide', stage, reason: `血量${Math.round(hp)}<=8没食物猎物不在手边, 躲掩体/回营地不远猎送死(DeepSeek评审+09:00血5hunt教训)` }
  if (food <= eatFood && edibleNow) return { action: 'eat', stage, reason: `饥饿${food}, 先吃东西` }
  // 黄昏/夜里营地闭环优先于打猎: 12:14饥饿9黄昏hunt搜到天黑、回营地途中被僵尸打死; 先回营地睡觉保命, 天亮再猎
  const woolEarly = Object.keys(inv).find(n => /_wool$/.test(n) && inv[n] >= 3)
  if (woolEarly && st.hasCamp && st.campDist != null && st.campDist <= 32 && !st.campBedKnown &&
      !Object.keys(inv).some(n => /_bed$/.test(n) && inv[n] > 0)) {
    if (planks < 3 && logs > 0) {
      const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n))
      if (logName) return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 4, stage, reason: '已回营地羊毛够, 先合木板做营地床' }
    }
    if (planks >= 3) return { action: 'craft', item: woolEarly.replace(/_wool$/, '_bed'), stage, reason: '已回营地羊毛木板够, 先合成床放营地真睡, 不被营地闭环挡住' }
  }
  const campDusk = campClosureDecision({ hasCamp: st.hasCamp, campDist: st.campDist, packedForTravel: st.packedForTravel,
    y: st.y, hp, food, isNight: st.isNight, timeOfDay: st.timeOfDay, cooked: cookedFoodCount(inv), campBedKnown: !!st.campBedKnown, campUnreachable: !!st.campUnreachable })
  if (campDusk) return { action: 'camp', stage, reason: campDusk.reason }
  // 夜里没石核心件不远猎, 但也不原地挂机(2026-12-17 20:21真机: treeNear跳过hide后反复派hunt,
  // hunt夜猎门禁拒绝退避, 位置某处不动像挂机): 血够就就地挖石/砍树做核心件, 残血才躲藏
  const nightNoCoreNoPrey = st.isNight && food > 6 && !coreKitReady && !st.preyNear && !st.hostileNear
  if (nightNoCoreNoPrey && (hp <= 12 || (tier('pickaxe') < 1 && !st.treeNear)) &&
      (food <= huntFood || (logs === 0 && planks < 4 && cobble < 3)) &&
      !Object.keys(inv).some(n => /_bed$/.test(n) && inv[n] > 0) && !st.bedNear && !st.campBedKnown &&
      !(Object.keys(inv).some(n => /_wool$/.test(n) && inv[n] >= 3) && planks >= 3))
    return { action: 'hide', stage, reason: `夜里饥饿${food}血${Math.round(hp)}没石核心件且猎物不在手边, 先躲藏保命天亮再砍树打猎烤肉凑羊毛, 不夜里远搜送死` }
  if (st.hostileNear && !coreKitReady && food > 6 && food <= huntFood) return { action: 'flee', stage, reason: '怪在附近且没石核心件, 先撤离射程/贴脸范围再打猎, 不顶着骷髅箭赶路' }
  // 夜里没核心件没猎物时不派hunt(门禁必拒绝原地退避), 落到下面石套主线就地挖石/砍树活动
  // 圆石已够做石核心件时先合成再打猎(2026-12-17 21:12真机: 挖够18圆石饥饿14被hunt门禁截走,
  // 石镐石剑熔炉一件没做就远猎零收获耗粮; 合成只要几秒, 饥饿>9不算紧急, 硬规则兜底不靠模型)
  const cobbleForCore = !coreKitReady && cobble >= 3 && food > 9
  // hunt零收获换方法(2026-12-17 22:00真机: 营地边血13饥饿10->9, hunt连败4轮打猎0只,
  // 木镐木剑一直不挖石做石核心件, 空猎耗粮到饿死): 一轮零收获证明这片没猎物,
  // 没石核心件先就地挖石合成石镐石剑再猎; 猎物在手边/饥饿<=6紧急仍先猎, 不饿死等石套
  // 夜里零收获保石套(2026-12-18 06:11真机: 夜里石套齐饥饿11hunt被僵尸群打死石套清零,
  // 此前05:58同样夜死): 没盔甲没床熟食0, 夜猎零收获就垫高躲到天亮, 白天扩圈; 猎物手边/饥饿紧急例外
  if (st.isNight && stoneKitReady && cookedFoodCount(inv) === 0 && food > 6 && !st.preyNear &&
      (st.huntZeroStreak || 0) >= 1 && !st.campBedKnown)
    return { action: 'hide', stage, reason: `夜里hunt零收获${st.huntZeroStreak}轮熟食0没床, 垫高躲到天亮保石套, 不夜猎被怪群打死清零` }
  // hunt零收获回营地先取食物箱吃(2026-12-18 06:07真机: 石套齐饥饿12hunt连零收获,
  // 食物箱有熟牛排1却继续空猎耗粮): 吃掉顶饥饿>=14解锁白天扩圈找新猎区, 不守着1块储备饿死
  if (stoneKitReady && !foodItems && (st.chestFood || 0) >= 1 && food <= 14 && food > 6 &&
      (st.huntZeroStreak || 0) >= 1 && st.hasCamp && st.campDist != null && st.campDist <= 32 && !st.hostileNear)
    return { action: 'retrieve_food', stage, reason: `hunt零收获${st.huntZeroStreak}轮饥饿${food}, 回营地取食物箱熟食${st.chestFood}吃掉顶饥饿再扩圈找猎区, 不空猎耗粮` }
  if (food <= huntFood && !foodItems && !nightNoCoreNoPrey && !cobbleForCore && !huntZeroSwitch && (coreKitReady || food <= 9 || tier('pickaxe') >= 1)) return { action: 'hunt', stage, reason: `饥饿${food}<=${huntFood}没食物, 食物优先采食打猎防饿死(有木镐就不等石套搜石耗粮, 11:49饿死死循环教训)` } // 空背包没镐且饥饿>9先砍树做木镐, 不空手远猎
  // 地下储备不够先回地面, 优先级高于打猎/睡觉(洞里打猎只会饿死)
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16) {
    return { action: 'escape_up', stage, reason: `在地下 y=${Math.round(st.y)} 且装备/储备不够, 先楼梯挖回地面找吃的和羊毛, 不在洞里乱挖` }
  }
  if (food <= 6 && !foodItems) return { action: 'hunt', stage, reason: `饥饿${food}<=6紧急, 立刻找吃的(浆果/作物/打猎/钓鱼)` } // 7-12先补石套再打猎, 防 hunt<->develop 死循环空转
  const campClosure = campClosureDecision({ hasCamp: st.hasCamp, campDist: st.campDist, packedForTravel: st.packedForTravel,
    y: st.y, hp, food, isNight: st.isNight, timeOfDay: st.timeOfDay, cooked: cookedFoodCount(inv), campBedKnown: !!st.campBedKnown, campUnreachable: !!st.campUnreachable })
  if (campClosure) return { action: 'camp', stage, reason: campClosure.reason }
  // 床优先: 夜里有床就睡觉跳夜+设重生点; 没床才躲夜。白天优先集羊毛做床
  const woolName = Object.keys(inv).find(n => /_wool$/.test(n) && inv[n] >= 3)
  if (woolName && planks < 3 && logs > 0 && (st.y == null || st.y >= 55)) {
    const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n))
    if (logName) return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 4, stage, reason: '羊毛够但木板不够做床, 先合木板不空转合成床失败' }
  }
  const bedItem = Object.keys(inv).find(n => /_bed$/.test(n) && inv[n] > 0)
  const knownBed = !!(bedItem || st.bedNear || st.campBedKnown) // 营地床记在记忆里也算有床, 远了看不见不等于没床
  // 地下先回地面, 不在洞里反复放床睡觉失败空转
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16) {
    return { action: 'escape_up', stage, reason: `在地下 y=${Math.round(st.y)} 且装备/储备不够, 先楼梯挖回地面找吃的和羊毛, 不在洞里乱挖` }
  }
  if (st.isNight && (st.y == null || st.y >= 55) && (bedItem || st.bedNear) && st.playersOnline && st.sleepCooldown)
    return { action: st.hasCamp && st.campDist != null && st.campDist <= 24 ? 'camp' : 'hide', stage, reason: '有玩家在线刚试睡未跳夜, 不反复睡觉刷屏, 回营地/庇护所夜班保命, 重生点已试设' }
  if (st.isNight && (st.y == null || st.y >= 55) && (bedItem || st.bedNear)) return { action: 'sleep', stage, reason: '夜里有床尝试睡觉设重生点; 有玩家在线不一定跳夜, 超时起床夜班不把跳夜当保命前提' }
  if (st.isNight && (st.y == null || st.y >= 55) && st.campBedKnown && st.hasCamp && (st.campDist == null || st.campDist <= 256) && hp > 8 && food > 6) {
    return st.playersOnline && st.sleepCooldown && st.campDist != null && st.campDist <= 24 ? { action: 'camp', stage, reason: '有玩家在线刚试睡未跳夜, 营地内夜班作业保命, 不反复睡觉' } : { action: 'sleep', stage, reason: `夜里营地有床(距营地${st.campDist == null ? '?' : Math.round(st.campDist)}格), 回营地尝试睡设重生点, 有玩家不一定跳夜超时夜班` }
  }
  if (st.isNight && (st.y == null || st.y >= 55) && st.hasCamp && st.campDist != null && st.campDist <= 24 && !bedItem && !st.bedNear) {
    if (!coreKitReady && !woolName && (hp <= 12 || st.hostileNear)) return { action: 'hide', stage, reason: '夜里在营地没床没羊毛没石核心件且残血/怪近, 垫高躲藏等天亮, 不反复扫床空转被怪打' }
    // 夜里营地无床不修围墙(2026-12-18 06:31真机: 石套齐夜里反复camp平整围墙,
    // 怪进营地打死石套清零): 没羊毛做不了床就垫高躲到天亮保石套, 白天再建营地打猎
    if (coreKitReady && !woolName) return { action: 'hide', stage, reason: '夜里已在营地没床没羊毛, 垫高躲到天亮保石套, 不夜里修围墙暴露被怪群打死清零' }
    if (woolName) return { action: 'camp', stage, reason: '夜里已在营地羊毛够, 扫床/做床睡觉, 不出去凑羊毛' }
    // 血够无怪没核心件: 不整夜挂机也不反复扫床, 落到石套主线就地挖石/砍树(用户: 晚上也干活)
  }
  if (st.isNight && (st.y == null || st.y >= 55) && woolName && planks >= 3 && !st.hostileNear) {
    return { action: 'craft', item: woolName.replace(/_wool$/, '_bed'), stage, reason: '羊毛木板够, 先做床睡觉跳夜' }
  }
  // 夜里没床也干活不怂: 继续发育/砍树/挖矿/采食, 带火把照明; 怪靠近战斗或撤退, 血低才躲
  if (st.isNight && st.hostileNear) {
    const many = (st.hostileCount || 1) >= 2
    return tier('sword') >= 2 && hp >= fightMinHp && !many
      ? { action: 'fight', stage, reason: '夜里单个怪靠近, 有石剑血够就战斗自保' }
      : { action: 'flee', stage, reason: `夜里${many ? '多个' : ''}怪靠近且装备/血量不够硬打, 先逃到安全距离再干活` }
  }
  if (st.isNight && !(inv.torch > 0) && ((inv.coal || 0) + (inv.charcoal || 0)) > 0 && (inv.stick || 0) > 0) {
    return { action: 'craft', item: 'torch', count: 8, stage, reason: '夜里干活先做火把照明防刷怪' }
  }
  if ((st.y == null || st.y >= 55) && !knownBed && woolName && planks >= 3) {
    return { action: 'craft', item: woolName.replace(/_wool$/, '_bed'), stage, reason: '羊毛够了优先做床, 夜里睡觉跳夜设重生点' }
  }
  if (st.y != null && st.y < 55 && cookedFoodCount(inv) < 16) {
    return { action: 'escape_up', stage, reason: `在地下 y=${Math.round(st.y)} 且装备/储备不够, 先楼梯挖回地面找吃的和羊毛, 不在洞里乱挖` }
  }
  if (!knownBed && !woolName) {
    const chestWool = Object.entries(chestItems).find(([n, c]) => /_wool$/.test(n) && c >= 3)
    if (chestWool && chestNear) return retrieveMat(chestWool, 3, '做床睡觉设重生点')
  }
  if (!knownBed && !woolName && st.sheepNear && stoneKitReady) { // 完整石套后再批量打猎/集羊毛, 缺件先补石套防 hunt 瞬失败空转
    return { action: 'hunt', needWool: true, stage, reason: '附近有羊, 优先收集同色羊毛凑3做床(灰2白1凑不齐就继续打羊)' }
  }
  if (st.hostileNear && hp < 14) return { action: 'flee', stage, reason: '附近有怪且血不满, 先避开' }
  // 2 食物储备规则: 身上常备>=16熟食/面包, 箱子储备>=32, 低于就补; 多余生肉烤熟存食物箱
  const cooked = cookedFoodCount(inv)
  const rawMeat = countOf(inv, /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/)
  const chestFood = st.chestFood || 0
  if (rawMeat > 0 && (cooked < 16 || chestFood < 32) && (has('furnace') || st.furnaceNear || cobble >= 8)) {
    const rawName = Object.keys(inv).find(n => /^(beef|porkchop|chicken|mutton|rabbit|cod|salmon)$/.test(n))
    const fuel = smeltFuelDecision({ inventory: inv, count: rawMeat, item: rawName, coalNear: st.coalNear,
      pickTier: tier('pickaxe'), cooked, torch: inv.torch || 0, chestFuel: (chestFind(FUEL_RE) || [])[0] })
    if (fuel.action !== 'smelt') return { ...fuel, stage }
    return { action: 'smelt', item: rawName, stage, reason: `生肉${rawName}烤熟补储备(身上熟食${cooked}/16 箱子${chestFood}/32)` }
  }
  // 没熔炉没圆石时不死磕烤肉: 先走木镐->挖石->熔炉, 再回来烤(防 smelt 空转死循环)
  if (!st.packedForTravel && st.hasCamp && cooked > 16 && chestFood < 32) return { action: 'store_food', stage, reason: `身上熟食${cooked}多余, 存食物箱补储备(${chestFood}/32)` }
  if (cooked < 16 && chestFood >= 32 && stoneKitReady) return { action: 'retrieve_food', stage, reason: `身上熟食${cooked}/16, 食物箱有${chestFood}先取回来补满再营地/发育, 不远行打猎` }
  // 暂时用不到的材料存分类箱(2026-12-17用户): 营地附近且安全时, 超出随身保留量的余量够一趟就存,
  // 生肉不存留烤熟/熟食走store_food/工具食物随身; 存完主线继续, 需要时retrieve取用转成品
  const surplus = depositPlan(Object.entries(inv).map(([name, count]) => ({ name, count })), { allMaterials: true })
    .filter(i => !COOKED_RE.test(i.name))
  const surplusTotal = surplus.reduce((x, i) => x + i.count, 0)
  if (!st.packedForTravel && st.hasCamp && st.campDist != null && st.campDist <= 24 && hp > 12 && food > 10 &&
      !(st.storeSurplusFailAt && (st.now || Date.now()) - st.storeSurplusFailAt < 300000) &&
      (surplusTotal >= 16 || (st.emptySlots != null && st.emptySlots <= 4 && surplusTotal >= 8))) {
    return { action: 'store_surplus', stage,
      reason: `暂时用不到的余量${surplusTotal}件(${surplus.slice(0, 4).map(i => i.name + 'x' + i.count).join(',')})存营地分类箱, 随身保留量不动, 需要时取用` }
  }
  if (!st.packedForTravel && stoneKitReady && !st.hasCamp && (st.y == null || st.y >= 55)) {
    return { action: 'camp', stage, reason: '破死亡循环: 石套后先建安全营地(床重生点+分类箱+火把+围墙), 装备食物存箱死亡不全丢, 再打猎储备' }
  }
  if (cooked < 16 && stoneKitReady) {
    return { action: 'hunt', stage, reason: `石套+营地完成, 批量采食补储备(身上熟食${cooked}/16, 箱子${chestFood}/32), 不远行` }
  }
  // 顺序硬规则(DeepSeek harness评审): 猎羊->床睡->烤熟16->挖1铁做盾->食物箱32。
  // 盾排食物箱前: 继续猎/钓防骷髅; 白天血够才挖铁, 夜里/残血不为盾送死。
  if (cooked >= 16 && stoneKitReady && !has('shield') && hp > 12 && food > 6 && !st.isNight) {
    const chestShield = chestFind(/^shield$/)
    if (chestShield) return retrieveMat(chestShield, 1, '取盾防骷髅, 不重复挖铁')
    if ((inv.iron_ingot || 0) >= 1 && planks >= 6) return { action: 'craft', item: 'shield', stage, reason: '熟食16达标, 1铁6木板先做盾防骷髅, 再补食物箱32' }
    if ((inv.iron_ingot || 0) >= 1 && planks < 6 && logs > 0) {
      const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n))
      if (logName) return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 8, stage, reason: '有铁做盾缺木板, 先合木板凑6' }
    }
    if ((inv.iron_ingot || 0) >= 1 && planks < 6) return { action: 'collect_log', count: 2, stage, reason: '有铁做盾缺木板, 砍2原木凑木板' }
    if ((inv.raw_iron || 0) >= 1) {
      const fuel = smeltFuelDecision({ inventory: inv, count: 1, item: 'raw_iron', coalNear: st.coalNear, pickTier: tier('pickaxe'), cooked, torch: inv.torch || 0, chestFuel: (chestFind(FUEL_RE) || [])[0] })
      if (fuel.action !== 'smelt') return { ...fuel, stage }
      return { action: 'smelt', item: 'raw_iron', count: 1, stage, reason: '冶炼1粗铁做盾, 熟食16后盾优先于食物箱32' }
    }
    return retrieveMat(chestFind(/^(raw_iron|iron_ingot)$/), 1, '做盾防骷髅') ||
      { action: 'mine', ore: 'iron_ore', count: 2, stage, reason: '熟食16达标没盾, 浅层挖露头铁1块做盾, 再补食物箱32' }
  }
  // 备用石镐石剑存营地箱(DeepSeek评审): 石套齐+熟食16+有盾后, 营地附近补备用存箱
  if (cooked >= 16 && stoneKitReady && has('shield') && st.hasCamp && st.campDist != null && st.campDist <= 24 && hp > 12 && !st.isNight) {
    if ((inv.stone_pickaxe || 0) >= 2 || (inv.stone_sword || 0) >= 2)
      return { action: 'store_surplus', stage, reason: '备用石镐/石剑多余1把存营地工具箱, 死亡分钟级恢复不小时级重做' }
    const sparePick = !(chestItems.stone_pickaxe > 0) && (inv.stone_pickaxe || 0) < 2
    const spareSword = !(chestItems.stone_sword > 0) && (inv.stone_sword || 0) < 2
    if ((sparePick || spareSword) && cobble >= 3 && (inv.stick || 0) >= 2)
      return { action: 'craft', item: sparePick ? 'stone_pickaxe' : 'stone_sword', stage, reason: '补备用石镐/石剑存营地箱保底, 不拖食物箱主线太久' }
  }
  if (!st.packedForTravel && stoneKitReady && st.hasCamp && st.campBuilt === false && st.campDist != null && st.campDist <= 32 && (st.y == null || st.y >= 55)) {
    return { action: 'camp', stage, reason: '储备已达标且在营地附近但营地未验收建成, 回营地维护验收(围墙/分类箱/床识别记坐标), 不当没营地' }
  }
  // 食物箱<32但身上正好16时不死磕hunt(会立刻达标空转): 先发育, 有多余熟食再存箱补32
  if (!st.packedForTravel && st.hasCamp && cooked >= 32 && chestFood < 32) return { action: 'store_food', stage, reason: `熟食充足, 存食物箱补储备(${chestFood}/32)` }
  if (!foodItems && food <= 10 && stoneKitReady) return { action: 'hunt', stage, reason: '饥饿且石套完成, 采食补储备' } // 没石套先做石套, 紧急饥饿<=6上面已处理
  // 3 快速发育木阶段: 默认只做木镐直奔石套件; 木剑/木斧非必要不做, 有必要(防身/砍树效率)可以做
  if (tier('pickaxe') < 1) {
    const plankNeed = (has('crafting_table') || st.tableNear ? 0 : 4) + ((inv.stick || 0) >= 2 ? 0 : 2) + 3
    if (planks + logs * 4 < plankNeed) {
      const needLogs = Math.max(1, Math.ceil((plankNeed - planks) / 4))
      return retrieveMat(chestFind(/(_log|_wood|_stem|_hyphae)$/), needLogs, '合木板做木镐') ||
        { action: 'collect_log', count: needLogs, stage, reason: '砍原木够工作台+木棍+木镐就停, 不多砍夜里耗着掉血' }
    }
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
  if (ironMissing.length && (inv.iron_ingot || 0) < ironToolCost &&
      (inv.iron_ingot || 0) + (chestItems.iron_ingot || 0) >= ironToolCost) {
    const r = retrieveMat(chestFind(/^iron_ingot$/), ironToolCost - (inv.iron_ingot || 0), '直接做铁工具跳过石套收集')
    if (r) return r
  }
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
      return retrieveMat(chestFind(/^cobblestone$/), sk.collectCount, '合成石套缺件/熔炉') ||
        { action: 'collect_stone', count: sk.collectCount, stage,
          reason: `挖圆石${sk.collectCount}个凑缺件: 缺件[${sk.missing.join(',') || '无'}]${sk.furnaceMissing ? '+熔炉' : ''}需${sk.cobbleNeed}(现有${cobble}/${sk.cobbleTarget}), 够了立刻合成, ${sk.reserveTarget}储备石套齐后再补` }
    }
    const stickShort = sk.stickNeed - (inv.stick || 0)
    if (stickShort > 0) {
      const planksNeed = Math.ceil(stickShort / 4) * 2
      if (planks < planksNeed && logs > 0) {
        const logName = Object.keys(inv).find(n => /(_log|_wood|_stem|_hyphae)$/.test(n)) || 'oak_log'
        return { action: 'craft', item: logName.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 16, stage, reason: '先合木板补木棍做石套件' }
      }
      if (planks < planksNeed) {
        const foundWood = chestFind(/(_log|_wood|_stem|_hyphae|_planks)$/)
        const woodNeed = foundWood && /_planks$/.test(foundWood[0]) ? planksNeed : Math.ceil(planksNeed / 4)
        return retrieveMat(foundWood, woodNeed, '合木板补木棍做石套件') ||
          { action: 'collect_log', stage, reason: `砍原木补木棍做石套件(还差${stickShort}根)` }
      }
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
    return retrieveMat(chestFind(/^cobblestone$/), sk.reserveTarget - cobble, '补圆石储备') ||
      { action: 'collect_stone', count: sk.reserveTarget - cobble, stage,
        reason: `石套完成但圆石储备${cobble}/${sk.reserveTarget}, 补储备再出发` }
  }
  if (target === 'stone') return { action: 'collect_log', stage, reason: '石套+圆石储备完成, 继续收集原木材料' }
  if ((inv.torch || 0) < 16) {
    if ((inv.coal || 0) + (inv.charcoal || 0) < 4) return retrieveMat(chestFind(/^(coal|charcoal)$/), 4, '做火把/燃料') ||
      { action: 'mine', ore: 'coal_ore', count: 12, stage, reason: '挖煤做火把/燃料' }
    return { action: 'craft', item: 'torch', count: 16, stage, reason: '做火把下矿照明' }
  }
  // 5 铁阶段: 粗铁->冶炼->铁镐/铁剑/铁甲
  const ironNeed = 3 + 2 + 5 + 8 + 7 + 4 // 镐剑+全套甲
  const ironHave = (inv.iron_ingot || 0) + (inv.raw_iron || 0)
  const armorDone = has('iron_helmet') && has('iron_chestplate') && has('iron_leggings') && has('iron_boots')
  if (tier('pickaxe') < 3 || tier('sword') < 3 || !armorDone) {
    if ((inv.raw_iron || 0) > 0 && (inv.iron_ingot || 0) < ironNeed) {
      const fuel = smeltFuelDecision({ inventory: inv, count: inv.raw_iron, item: 'raw_iron', coalNear: st.coalNear,
        pickTier: tier('pickaxe'), cooked, torch: inv.torch || 0, chestFuel: (chestFind(FUEL_RE) || [])[0] })
      if (fuel.action !== 'smelt') return { ...fuel, stage }
      return { action: 'smelt', item: 'raw_iron', stage, reason: '冶炼粗铁成铁锭' }
    }
    if (ironHave < ironNeed) return retrieveMat(chestFind(/^(raw_iron|iron_ingot)$/), ironNeed - ironHave, '冶炼/合成铁套') ||
      { action: 'mine', ore: 'iron_ore', count: Math.min(24, ironNeed - ironHave + 4), stage, reason: '挖铁矿做铁套' }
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
// 保命反射超时(2026-12-18 00:17真机: 反射直调impl无超时, flee卡崖边reflexBusy永久true,
// develop被任务锁每秒拒绝上千次刷日志; DeepSeek评审建议2.5秒太短与flee两段20格实现不符,
// 按实现定: flee两段各15秒+余量35秒, eat15秒, fight30秒, hunt60秒, 超时清寻路释放锁由反射入口重评估)
function reflexTimeoutMs (act) {
  if (act === 'flee') return 35000
  if (act === 'eat') return 15000
  if (act === 'fight') return 30000
  if (act === 'hunt') return 60000
  return 30000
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
  if (old) {
    // 维护标记不能冲掉验收/床坐标: 营地每次mark都写普通note, 旧"建成"和bed字段必须保留
    if (/建成/.test(String(old.note || '')) && !/建成/.test(entry.note)) entry.note = (entry.note + ' 已建成').trim()
    if (old.bed && !entry.bed) entry.bed = old.bed
    if (old.door && !entry.door) entry.door = old.door
    Object.assign(old, entry)
  }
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
// 任务锁定(2026-12-17用户: 任务来回跳, 锁定一件事做完再切换):
// 当前任务没做完/没失败/没超时, 普通新任务一律拒绝不排队(排队只留最新=面板每20秒派新技能顶掉旧排队, 做完立刻跳走)。
// 只有保命(flee/eat/stop)、玩家强制指令、待机让位能切换; 切换后旧任务不恢复排队, 做完当前再重新决策。
const LOW_PRIORITY_SKILLS = new Set(['idle', 'wander', 'follow'])
const URGENT_SKILLS = new Set(['flee', 'eat', 'stop']) // come/follow/goto 只有玩家指令(force)才抢占
function skillPriority (name, args = {}) {
  if (URGENT_SKILLS.has(name) || args.urgent || args.force || args.playerCommand) return 3
  if (LOW_PRIORITY_SKILLS.has(name)) return 0
  return 1
}
function dispatchDecision (currentName, name, args = {}) {
  if (!currentName) return 'run'
  if (name === 'stop') return 'preempt'
  if (currentName === name && !args.force) return 'duplicate'
  if (skillPriority(name, args) >= 3) return 'preempt'
  if (LOW_PRIORITY_SKILLS.has(currentName)) return 'preempt'
  return 'locked'
}
// ---------- Gemini方案补缺口(2026-12-17): 任务状态锁/采集白名单/卡死看门狗 ----------
// 状态机口径: IDLE无任务 RUNNING执行中 PAUSED保命反射/氧气接管(原任务暂停待恢复)
// COOLDOWN同任务刚失败冷却中(防心跳反复派同一失败任务神游空转)
const TASK_STATES = ['IDLE', 'RUNNING', 'PAUSED', 'COOLDOWN']
function taskStateOf (st = {}) {
  if (st.reflexBusy || st.oxygenBusy) return 'PAUSED'
  if (st.currentName) return 'RUNNING'
  if (st.cooldownUntil && (st.now || Date.now()) < st.cooldownUntil) return 'COOLDOWN'
  return 'IDLE'
}
const TASK_COOLDOWN_EXEMPT = new Set(['flee', 'eat', 'stop', 'idle', 'develop', 'hunt', 'camp', 'go_home', 'travel', 'pack', 'sleep']) // 主线复合技能自带重试/冷却逻辑, 不双重拦截
function taskCooldownKey (name, args = {}) {
  const pick = {}
  for (const k of ['block', 'item', 'ore', 'target', 'x', 'z', 'player', 'blueprint']) {
    if (args && args[k] != null) pick[k] = args[k]
  }
  return name + ':' + JSON.stringify(pick)
}
function taskCooldownDecision (cooldowns, name, args = {}, now = Date.now()) {
  if (TASK_COOLDOWN_EXEMPT.has(name) || (args && (args.playerCommand || args.force || args.urgent || args._resume))) {
    return { blocked: false, reason: '保命/玩家指令/恢复任务不吃失败冷却' }
  }
  const rec = cooldowns && cooldowns[taskCooldownKey(name, args)]
  if (rec && now < rec.until) {
    return { blocked: true, remainMs: rec.until - now, fails: rec.fails || 1,
      reason: `${name} 刚失败${rec.fails || 1}次, 冷却${Math.ceil((rec.until - now) / 1000)}秒不重复派同一任务, 先换方法/换目标` }
  }
  return { blocked: false, reason: '不在失败冷却' }
}
// 失败记冷却(15秒起, 连败翻倍上限120秒), 成功清零; 返回记录或null(豁免技能)
function recordTaskOutcome (cooldowns, name, args = {}, ok, now = Date.now()) {
  if (!cooldowns || TASK_COOLDOWN_EXEMPT.has(name)) return null
  const key = taskCooldownKey(name, args)
  if (ok) { delete cooldowns[key]; return null }
  const fails = ((cooldowns[key] && cooldowns[key].fails) || 0) + 1
  const waitMs = Math.min(120000, 15000 * Math.pow(2, fails - 1))
  cooldowns[key] = { fails, until: now + waitMs, at: now }
  return cooldowns[key]
}
// 采集白名单: collect只许天然资源, 人造/建筑/容器/床一律拒(自己临时物走repair回收, 箱子走inspect_chest)
const COLLECT_ALLOWED_RE = new RegExp('^(' + [
  '.*(_log|_wood|_stem|_hyphae|_leaves)$',
  '(stone|cobblestone|deepslate|cobbled_deepslate|granite|diorite|andesite|tuff|calcite|dripstone_block|pointed_dripstone|obsidian|crying_obsidian)',
  '.*_ore$', 'ancient_debris',
  '(dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|mud|clay|sand|red_sand|gravel|snow|snow_block|ice|packed_ice|blue_ice)',
  '(sandstone|red_sandstone|netherrack|basalt|smooth_basalt|blackstone|end_stone|magma_block|glowstone|amethyst_block|budding_amethyst)',
  '(sugar_cane|bamboo|cactus|pumpkin|melon|sweet_berry_bush|cocoa|brown_mushroom|red_mushroom|crimson_fungus|warped_fungus)',
  '(wheat|carrots|potatoes|beetroots|nether_wart|kelp|seagrass|vine|glow_lichen|moss_block|moss_carpet|hanging_roots|spore_blossom)',
  '(dandelion|poppy|blue_orchid|allium|azure_bluet|red_tulip|orange_tulip|white_tulip|pink_tulip|oxeye_daisy|cornflower|lily_of_the_valley|sunflower|lilac|rose_bush|peony|torchflower|pitcher_plant|chorus_flower|chorus_plant)'
].join('|') + ')$')
function collectWhitelistDecision (block, args = {}) {
  const name = String(block || '')
  if (!name) return { ok: false, reason: '没说采集什么方块, 不乱挖' }
  if (isManMadeBlock(name)) return { ok: false, reason: `${name}是人造/建筑方块, collect白名单外不拆(自己临时物用repair回收, 箱子用inspect_chest看)` }
  if (!COLLECT_ALLOWED_RE.test(name)) return { ok: false, reason: `${name}不在采集白名单(只采天然资源: 原木/石矿/土沙/作物植物), 不乱挖` }
  return { ok: true, reason: '白名单天然资源' }
}
// 卡死看门狗分级: 想移动却没位移 -> 4秒跳侧移, 9秒清目标重规划, 15秒放弃当前路径换备选并汇报
function stuckWatchdogDecision (st = {}) {
  const stuckMs = st.stuckMs || 0
  if (!st.wantsMove || st.digging || st.pathWorking) return { act: 'none', reason: '没在移动/正在挖搭开路, 不算卡死' }
  if (stuckMs >= 15000) return { act: 'abandon', reason: `${Math.round(stuckMs / 1000)}秒没位移, 放弃当前路径标记不可达, 换备选任务并汇报` }
  if (stuckMs >= 9000) return { act: 'replan', reason: `${Math.round(stuckMs / 1000)}秒没位移, 清目标换路重规划` }
  if (stuckMs >= 4000) return { act: 'unstuck', reason: `${Math.round(stuckMs / 1000)}秒没位移, 跳侧移脱困` }
  return { act: 'none', reason: '位移正常' }
}
// ---------- 拟人化批次A: 反射modes + 拟人运动(纯逻辑可单测) ----------
// 学 Mindcraft modes: 本地300ms tick, 小动作不等AI决策。分三档抢占:
//  hard=保命(已有reflexTimer执行, 可中断一切); micro=微动作(侧移/脱困跳, 不取消当前技能);
//  soft=待机小事(插火把/捡掉落, 只在无技能/idle/wander时做, 新技能一来立刻让位)。
// 关键技能(战斗/逃跑/进食/睡觉/搭路/垫柱/合成/冶炼/建造/存取箱等)不被micro/soft打断。
const CRITICAL_SKILLS = new Set(['flee', 'fight', 'eat', 'sleep', 'hide', 'bridge', 'pillar',
  'sneak', 'craft', 'smelt', 'build', 'store', 'retrieve', 'inspect_chest', 'organize', 'pack', 'descend',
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
// 饥饿<=10禁疾跑跳耗粮(2026-12-17实证饥饿17->6快速掉疑疾跑耗粮), 步行省粮;
// 唯一例外保命 urgent(flee/fight/苦力怕贴脸)可疾跑拉开, 饥饿<=6原版也不能疾跑。
function sprintDecision (st = {}) {
  const dist = st.dist == null ? 999 : st.dist
  const food = st.food == null ? 20 : st.food
  if (food <= 6) return { sprint: false, reason: '饥饿<=6原版不能疾跑, 步行找食' }
  if (st.urgent) return { sprint: true, reason: '保命立刻疾跑' }
  if (food <= 10) return { sprint: false, reason: `饥饿${food}<=10禁疾跑耗粮, 步行` }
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
  const food = st.food == null ? 20 : st.food
  // 低血低饥饿更严(2026-12-17 hunt血18->8.55疑摔落): 饥饿<=10上限3格,
  // 血<=12且饥饿<=10上限2格; 会掉血的下落低血/低饥饿一律不主动跳。
  let cap = st.maxHeightDiff != null ? st.maxHeightDiff : (hp < 12 ? 3 : 4)
  if (st.maxHeightDiff == null && food <= 10) cap = Math.min(cap, 3)
  if (st.maxHeightDiff == null && hp <= 12 && food <= 10) cap = Math.min(cap, 2)
  if (h > cap) return { ok: false, damage: fallDamageFor(h, landing), reason: `下落${h}格超主动上限${cap}格(血${Math.round(hp)}饥饿${food}), 绕路不跳崖` }
  const damage = fallDamageFor(h, landing)
  const reserve = st.reserve == null ? 2 : st.reserve
  if (damage > 0 && (hp <= 12 || food <= 6)) return { ok: false, damage, reason: `血${Math.round(hp)}/饥饿${food}低不主动掉血(预计摔伤${damage}), 绕路` }
  if (damage >= hp - reserve) return { ok: false, damage, reason: `预计摔伤${damage}血${Math.round(hp)}留不够${reserve}血余量, 不跳` }
  return { ok: true, damage, reason: damage ? `下落${h}格预计摔伤${damage}血够` : `下落${h}格无摔伤` }
}

// ---------- 落地水/受控下降纯逻辑(2026-12-17用户要求: 高度会掉血就落地水, 没水桶绕路) ----------
// 与防跳崖的关系写清: movements infiniteLiquidDropdownDistance=false 管的是寻路器——
// 不许寻路为了落水无限下坠跳崖(盲跳); 落地水是技能层受控下降例外: 跳前已扫落点、
// 确认水桶在手、落点可放水且非岩浆/仙人掌, 下落中在窗口内放水、落地回收。
// 血量余量与 fallVerdict 一致: 无水桶硬跳仍受 cap/reserve/残血规则拦; 有水桶预计摔伤
// 被水抵消为0, 所以残血也可受控落地水(但落点危险/不可放水时一律绕路, 不赌)。
const WATERDROP_UNPLACEABLE = new Set([...LANDING_HAZARDS, 'water', 'cobweb', 'powder_snow',
  'slime_block', 'ladder', 'vine', 'scaffolding', 'pointed_dripstone'])
function waterPlaceableLanding (landing) {
  return !!landing && !WATERDROP_UNPLACEABLE.has(landing) && !/_leaves$/.test(landing)
}
// 主动下降决策矩阵: heightDiff/landing/waterDepth/hp/hasWaterBucket/scaffoldCount/canDigDown/hasDetour
// -> direct直接下 | waterdrop落地水 | dig_down挖柱缓降 | stairs搭台阶缓降 | detour绕路(不硬跳)
function descentDecision (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const h = st.heightDiff, landing = st.landing || null
  if (h == null || !isFinite(h) || !landing)
    return { action: 'detour', ok: false, damage: 99, reason: '无落点/虚空/未加载, 不跳, 绕路找缓坡' }
  if (LANDING_HAZARDS.has(landing))
    return { action: 'detour', ok: false, damage: 99, reason: `落点是${landing}危险方块, 落地水也不往这跳, 绕路` }
  // 浅水接不住高坠(与 fallVerdict 同口径): 已有水放水桶没用, 绕路/缓降
  const shallowWater = landing === 'water' && (st.waterDepth || 0) < 2 && h > 4
  const damage = shallowWater ? fallDamageFor(h, 'stone') : fallDamageFor(h, landing)
  if (damage <= 0)
    return { action: 'direct', ok: true, damage: 0, reason: `下落${h}格落${landing}无摔伤, 直接下` }
  // 预计摔伤>0: 有水桶且落点可放水 -> 优先落地水(残血也行, 水抵消摔伤; 跳前须确认桶在手)
  if (st.hasWaterBucket && waterPlaceableLanding(landing))
    return { action: 'waterdrop', ok: true, damage, reason: `下落${h}格预计摔伤${damage}, 有水桶且落点${landing}可放水, 受控落地水减伤` }
  const noBucketWhy = st.hasWaterBucket ? `落点${landing}不可放水` : '没水桶'
  // 没水桶/不可放水: 一律不硬跳——挖柱缓降 > 搭台阶缓降 > 绕路; 血量余量规则不再放行硬跳
  if (st.canDigDown)
    return { action: 'dig_down', ok: true, damage, reason: `${noBucketWhy}, 下落${h}格预计摔伤${damage}不硬跳, 挖脚下柱逐格缓降` }
  const stairsNeed = Math.max(1, Math.ceil(h - 3))
  if ((st.scaffoldCount || 0) >= stairsNeed && st.canStairs !== false)
    return { action: 'stairs', ok: true, damage, reason: `${noBucketWhy}, 垫块${st.scaffoldCount}够搭${stairsNeed}级台阶缓降, 不硬跳` }
  return { action: 'detour', ok: st.hasDetour !== false, damage,
    reason: `${noBucketWhy}且垫块不够/不能挖柱, 下落${h}格预计摔伤${damage}(血${Math.round(hp)})不硬跳, 绕路找缓坡` }
}
// 坠落中反射决策(被击退/挖穿掉落/主动跳都走这条): vy/groundDist(脚下到落点块的格数, 同旧反射口径)
// landing/hasWaterBucket/bucketHeld/onGround/inWater -> none|equip(提前拿桶低头)|place(窗口内放水)
function waterDropReflexDecision (st = {}) {
  if (st.onGround || st.inWater) return { act: 'none', reason: '已落地/在水里不放水' }
  if (!st.hasWaterBucket) return { act: 'none', reason: '没水桶, 反射无水可放' }
  const vy = st.vy == null ? 0 : st.vy
  if (vy > -0.55) return { act: 'none', reason: `下落速度vy=${vy.toFixed(2)}还小(普通跳跃/小落差), 不浪费水` }
  const landing = st.landing || null
  if (landing && (LANDING_HAZARDS.has(landing) || FALL_SOFT.has(landing)))
    return { act: 'none', reason: `落点${landing}${FALL_SOFT.has(landing) ? '本身免摔伤' : '危险'}不放水` }
  const gd = st.groundDist
  if (gd == null || !isFinite(gd) || gd > 30)
    return { act: 'equip', reason: '高速下落但离地不明, 先拿好水桶低头瞄地面, 不盲放' }
  if (gd > 4) return { act: 'equip', reason: `离地${gd}格还高, 先拿好水桶低头, 到窗口再放` }
  if (gd < 2) return { act: 'none', reason: `离地${gd}格太低来不及, 不乱放水` }
  return { act: 'place', reason: `vy=${vy.toFixed(2)}离地${gd}格在放水窗口, 脚下放水减伤` }
}
// 寻路 movements 统一配置: infiniteLiquidDropdownDistance=false 是关键(库默认true=为落水无限下坠跳崖)
// maxDropDown 血低(<12)/保命场景(safe)只许掉1格, 正常最多2格(掉2格无摔伤且能下台阶地形, 再多就是盲跳坑)
function movementsConfig (st = {}) {
  const hp = st.hp == null ? 20 : st.hp
  const food = st.food == null ? 20 : st.food
  const th = st.thresholds || {} // 死亡复盘阈值: 饿死过更早禁疾跑, 摔死过下落上限收紧, 岩浆死过液体更绕
  const sprintGate = th.sprintFoodGate == null ? 10 : th.sprintFoodGate
  const dropCap = th.maxDropCap == null ? 2 : th.maxDropCap
  const escapeCap = th.escapeDropCap == null ? 3 : th.escapeDropCap
  return {
    allowSprinting: !st.noSprint && food > sprintGate, // 饥饿低/搜索步行禁疾跑耗粮, 保命技能另行放行
    allowParkour: false, // 禁跑酷跳崖: 跳跃只走台阶/浅沟落点检查
    allow1by1towers: true,
    canOpenDoors: true,
    canDig: !!st.allowDig, // 默认禁挖, 只有脱困/回地面才开
    digCost: st.digCost == null ? 10 : st.digCost,
    placeCost: st.digCost == null ? 10 : st.digCost,
    // 脱困受控下崖(2026-12-17正式服悬崖边卡死实证): 第3级脱困放宽到3格=原版无摔伤上限,
    // 寻路器算出的落点才走, 不是盲跳; 再高会掉血, 残血绝不放宽过3; 摔死过脱困上限也收紧
    maxDropDown: st.escapeDrop ? Math.min(escapeCap, (hp <= 8 || food <= 6) ? 2 : 3)
      : Math.min(dropCap, (st.safe || hp < 16 || food <= sprintGate) ? 1 : 2), // 低血低饥饿只掉1格防摔
    infiniteLiquidDropdownDistance: false, // 不许为落水无限下坠
    dontCreateFlow: true,
    liquidCost: th.liquidCost == null ? 3 : th.liquidCost // 游泳路径加价: 优先绕岸/搭桥, 不轻易下水(溺水/被冲走)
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
// ---------- 下船清旧载具状态(纯逻辑可单测) ----------
// mineflayer set_passengers 只在自己出现在新名单时更新 bot.vehicle: 被踢下船/传送/
// 船被打掉后名单里没自己时 bot.vehicle 会残留旧引用, 以为还在船上(寻路/暴击门禁误判)。
// 以乘客名单为准主动校验: 在名单=正常骑乘不清; 不在名单/名单空=旧状态要清(先待确认
// confirmMs 防名单同步瞬间误清, force=下船后/上船前立刻清); 载具消失立刻清;
// 在名单但距离>24格=传送后残留实体位置, 清; 名单未知(null)且距离正常不误清。
function vehicleStaleDecision (st = {}) {
  if (!st.hasVehicle) return { clear: false, stale: false, riding: false, reason: '无载具' }
  if (st.vehicleExists === false || st.vehicleValid === false)
    return { clear: true, stale: true, riding: false, reason: '载具实体已消失' }
  const ids = Array.isArray(st.passengerIds) ? st.passengerIds : null
  const inList = ids ? ids.includes(st.selfId) : null
  const dist = st.dist == null || !isFinite(st.dist) ? null : +st.dist
  if (inList && dist != null && dist > 24)
    return { clear: true, stale: true, riding: false, reason: `乘客名单有自己但距载具${Math.round(dist)}格异常(传送/残留)` }
  if (inList) return { clear: false, stale: false, riding: true, reason: '在乘客名单, 正常骑乘' }
  if (ids) {
    const confirmMs = st.confirmMs == null ? 1000 : st.confirmMs
    if (!st.force && (st.staleMs || 0) < confirmMs)
      return { clear: false, stale: true, riding: false, reason: `不在乘客名单, 待确认${st.staleMs || 0}/${confirmMs}ms` }
    return { clear: true, stale: true, riding: false,
      reason: ids.length ? '乘客名单没有自己(已下船/被踢下)' : '乘客名单为空(已下船)' }
  }
  if (dist != null && dist > 24)
    return { clear: true, stale: true, riding: false, reason: `乘客名单未知但距载具${Math.round(dist)}格异常` }
  if (st.entityVehicleId != null && st.vehicleId != null && st.entityVehicleId !== st.vehicleId) {
    const confirmMs = st.confirmMs == null ? 1000 : st.confirmMs
    if (!st.force && (st.staleMs || 0) < confirmMs)
      return { clear: false, stale: true, riding: false, reason: 'bot.vehicle与entity.vehicle不一致, 待确认' }
    return { clear: true, stale: true, riding: false, reason: 'bot.vehicle与entity.vehicle不一致(串旧载具)' }
  }
  return { clear: false, stale: false, riding: true, reason: '乘客名单未知且距离正常, 不误清' }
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
  // 死亡复盘自适应阈值缓存: 从记忆教训计数算, 死亡时更新落盘, 全技能读同一组参数
  let adaptive = deathThresholds([])
  function refreshAdaptive (why) {
    try {
      const next = deathThresholds(loadMemory().lessons)
      if (JSON.stringify(next) !== JSON.stringify(adaptive)) {
        adaptive = next
        log(`[death-review] 阈值已调整(${why || '刷新'}): 打猎饥饿<=${adaptive.huntFood} 吃东西饥饿<=${adaptive.eatFood} 撤退血<=${adaptive.fleeHp} 打架血>=${adaptive.fightMinHp} 下落上限${adaptive.maxDropCap}格 氧气触发<=${adaptive.oxygenTrigger} 禁疾跑饥饿<=${adaptive.sprintFoodGate}`)
      }
    } catch {}
    return adaptive
  }
  function setSprintAllowed (v) {
    // 饥饿<=10硬门禁: 非保命技能不许把疾跑重新打开(finally恢复也不行)
    const urgent = current && ['flee', 'fight'].includes(current.name)
    if (v && bot.food != null && bot.food <= 10 && !urgent) v = false
    if (currentMovements && currentMovements.allowSprinting !== !!v) currentMovements.allowSprinting = !!v
  }
  // 直设疾跑按键统一入口: 饥饿<=10非保命不疾跑(步行), 保命 urgent 才放行
  function sprintKey (urgent = false) {
    if (bot.food != null && bot.food <= 6) return false
    if (bot.food != null && bot.food <= 10 && !urgent) return false
    try { bot.setControlState('sprint', true) } catch {}
    return true
  }
  function dropItemName (e) {
    try { const it = e && e.getDroppedItem && e.getDroppedItem(); return it ? it.name : null } catch { return null }
  }
  // 垃圾超量丢弃: leaf_litter全丢/dirt留32, 丢完背包复查; 丢弃失败如实记日志不假报
  async function discardJunk (gen) {
    const excess = junkExcess(invMapSafe())
    if (!excess.length) return { ok: true, discarded: [], detail: '无超量垃圾' }
    const done = []
    for (const j of excess) {
      if (gen != null && gen !== generation) break
      const item = bot.inventory.items().find(i => i.name === j.name)
      if (!item || typeof bot.toss !== 'function') continue
      try {
        await bot.toss(item.type, item.metadata != null ? item.metadata : null, j.excess)
        await sleep(300)
        const left = bot.inventory.items().filter(i => i.name === j.name).reduce((x, i) => x + i.count, 0)
        if (left <= j.keep) done.push(`${j.name}x${j.excess}`)
        else log(`[junk] 丢${j.name}后仍有${left}>上限${j.keep}, 下轮再丢`)
      } catch (e) { log(`[junk] 丢弃${j.name}失败: ${e.message}`) }
    }
    if (done.length) log(`[junk] 超量垃圾已丢弃 ${done.join(',')} (leaf_litter不囤/dirt留32垫块)`)
    return { ok: done.length === excess.length, discarded: done, detail: done.join(',') }
  }
  function invMapSafe () { const m = {}; try { for (const i of bot.inventory.items()) m[i.name] = (m[i.name] || 0) + i.count } catch {} return m }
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
  let escapeDropUntil = 0 // 脱困下崖窗口: 期间 tighten 不把 maxDropDown 收回1(否则刚放宽就被收, 悬崖边继续卡死)
  function applyMovements (digCost = 10, safe = false, allowDig = false, escapeDrop = false, opts = {}) {
    try {
      const { Movements } = require('mineflayer-pathfinder')
      const mv = new Movements(bot)
      // 全技能共用 movementsConfig: 禁跑酷、禁落水无限下坠、maxDropDown 血低1/正常2/脱困3(无摔伤)
      Object.assign(mv, movementsConfig({ hp: bot.health, food: bot.food, safe, allowDig, digCost, escapeDrop, noSprint: !!opts.noSprint, thresholds: adaptive }))
      if (escapeDrop) escapeDropUntil = Date.now() + 60000
      try { mv.scaffoldingBlocks = ['dirt', 'cobblestone', 'stone', 'netherrack', 'gravel', 'sand', 'oak_planks', 'birch_planks', 'spruce_planks', 'dark_oak_planks'].map(n => bot.registry.itemsByName[n] && bot.registry.itemsByName[n].id).filter(Boolean) } catch {}
      // 寻路挖穿旁路封堵: 注册表里全部人造方块禁挖(不只列举几种木板/门/羊毛), 脱困寻路也不拆建筑
      try { if (mv.blocksCantBreak) for (const b of Object.values(bot.registry.blocksByName || {})) if (b && isManMadeBlock(b.name)) mv.blocksCantBreak.add(b.id) } catch {}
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
    } catch (e) {
      // attach 时未 spawn 注册表没就绪会失败: 不能静默吞, 否则寻路一直用库默认(落水无限下坠/跑酷/掉4格)
      currentMovements = null
      log(`[防跳崖] movements 设置失败(${e.message}), spawn后重试, 期间不许用默认寻路配置`)
    }
  }
  applyMovements()
  try { bot.once('spawn', () => { refreshAdaptive('spawn读记忆教训'); applyMovements(); log('[防跳崖] spawn后已应用寻路配置: 禁跑酷/禁落水无限下坠/maxDropDown按死亡阈值') }) } catch {}
  // 血量中途掉到<12立刻收紧下落(直接改字段不重置路径, 同疾跑开关做法); 恢复靠下次 applyMovements
  let lastMovementsRetryAt = 0
  function tightenMovementsForHealth () {
    if (!currentMovements) { // 配置没应用上就自愈重试, 不许带着库默认配置寻路
      if (bot.entity && Date.now() - lastMovementsRetryAt > 3000) { lastMovementsRetryAt = Date.now(); applyMovements() }
      return
    }
    if (currentMovements.canDig && protectedZone()) { currentMovements.canDig = false; log('[dig] 进入家/基地保护区, 寻路挖穿已关') }
    if (currentMovements.infiniteLiquidDropdownDistance) currentMovements.infiniteLiquidDropdownDistance = false
    if (currentMovements.allowParkour) currentMovements.allowParkour = false
    if (((bot.health < 16 || (bot.food != null && bot.food <= adaptive.sprintFoodGate)) && currentMovements.maxDropDown > 1 && Date.now() > escapeDropUntil) || currentMovements.maxDropDown > Math.max(adaptive.maxDropCap, Date.now() <= escapeDropUntil ? adaptive.escapeDropCap : 0)) {
      currentMovements.maxDropDown = 1
      log(`[防跳崖] 血量${Math.round(bot.health)}/饥饿${bot.food}低, 寻路下落收紧到1格`)
    }
    if (bot.food != null && bot.food <= adaptive.sprintFoodGate && !(current && ['flee', 'fight'].includes(current.name))) {
      if (currentMovements.allowSprinting) { currentMovements.allowSprinting = false; log(`[省粮] 饥饿${bot.food}<=${adaptive.sprintFoodGate}, 寻路禁疾跑步行`) }
      try { if (bot.getControlState && bot.getControlState('sprint')) bot.setControlState('sprint', false) } catch {}
    }
  }
  // 某列落点生死判断(主动跳跃/侧移/逃跑方向共用): cell=目标列脚层坐标
  function landingVerdictAt (cell, opts = {}) {
    const nameAt = (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return b ? b.name : null }
    const solidAt = (x, y, z) => { const b = bot.blockAt(new Vec3(x, y, z)); return !!(b && b.boundingBox === 'block') }
    const scan = scanLanding(nameAt, solidAt, Math.floor(cell.x), Math.floor(cell.y), Math.floor(cell.z), opts.maxScan || 24)
    return { ...scan, verdict: fallVerdict({ heightDiff: scan.heightDiff, hp: bot.health, food: bot.food, landing: scan.landing, waterDepth: scan.waterDepth, maxHeightDiff: opts.maxHeightDiff }) }
  }
  // ---------- 落地水状态与回收: 放了水必须捡回水桶, 不把水源丢在地上 ----------
  let placedWater = null // {x,y,z,at} 水源格坐标(落地水放出的水)
  let lastWaterDrop = null // {at,vy,groundDist,landing,reclaimed}
  let reclaimingWater = false
  const scaffoldItems = () => bot.inventory.items().filter(x =>
    /^(dirt|grass_block|coarse_dirt|rooted_dirt|cobblestone|cobbled_deepslate|stone|netherrack|tuff|andesite|diorite|granite|sand|gravel)$/.test(x.name) || /_planks$/.test(x.name))
  const scaffoldCount = () => scaffoldItems().reduce((s, x) => s + x.count, 0)
  // 脚下柱能不能挖着缓降: 垫柱土石/树干可挖; 保护区/人造建筑/基岩黑曜石不挖; 柱下是岩浆/虚空不挖
  function canDigDownColumn () {
    try {
      if (protectedZone()) return false
      const feet = pos().floored()
      const under = bot.blockAt(feet.offset(0, -1, 0))
      if (!under || under.boundingBox !== 'block') return false
      if (isManMadeBlock(under.name) || /^(bedrock|obsidian|lava|water)$/.test(under.name)) return false
      if (!/^(dirt|grass_block|coarse_dirt|rooted_dirt|cobblestone|cobbled_deepslate|stone|netherrack|tuff|andesite|diorite|granite|sand|gravel|sandstone)$/.test(under.name) &&
        !/(_log|_wood|_stem|_hyphae)$/.test(under.name)) return false
      const below = bot.blockAt(feet.offset(0, -2, 0))
      if (below && LANDING_HAZARDS.has(below.name)) return false
      return true
    } catch { return false }
  }
  // 回收落地水: 空桶对准水源装回; 找不到源/装不回如实报, 不假装回收成功
  async function reclaimPlacedWater (gen) {
    if (!placedWater || reclaimingWater) return { ok: false, detail: '无待回收水源' }
    if (bot.inventory.items().some(i => i.name === 'water_bucket')) { placedWater = null; return { ok: true, detail: '水桶已在背包' } }
    reclaimingWater = true
    try {
      for (let t = 0; t < 8; t++) {
        if (gen != null && gen !== generation) return { ok: false, detail: '被新技能打断, 水源未回收' }
        const empty = bot.inventory.items().find(i => i.name === 'bucket')
        if (!empty) return { ok: false, detail: '背包没有空桶, 水源回收不了' }
        // 在脚边找水源格(记录坐标优先, 水流扩散后源头仍在原地)
        let src = null
        const cand = [new Vec3(placedWater.x, placedWater.y, placedWater.z)]
        const feet = pos().floored()
        for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++)
          for (let dy = -1; dy <= 1; dy++) cand.push(feet.offset(dx, dy, dz))
        for (const c of cand) { const b = bot.blockAt(c); if (b && b.name === 'water') { src = c; break } }
        if (!src) { await sleep(400); continue }
        if (pos().distanceTo(src.offset(0.5, 0.5, 0.5)) > 4.2) {
          await gotoNear(src.x, src.y, src.z, 2, gen != null ? gen : generation, 8000).catch(() => {})
        }
        try {
          if (!bot.heldItem || bot.heldItem.name !== 'bucket') await bot.equip(empty, 'hand')
          // 站在水源里对不准: 先退开两步从侧上方对准水源再装
          if (Math.floor(pos().x) === src.x && Math.floor(pos().z) === src.z) {
            bot.clearControlStates(); bot.setControlState('back', true); await sleep(650); bot.clearControlStates()
          }
          await bot.lookAt(src.offset(0.5, 0.4, 0.5), true)
          bot.activateItem(); await sleep(200); try { bot.deactivateItem() } catch {}
        } catch {}
        await sleep(450)
        if (bot.inventory.items().some(i => i.name === 'water_bucket')) {
          log(`[落地水] 已回收水源装回水桶 @${src.x},${src.y},${src.z}`)
          if (lastWaterDrop) lastWaterDrop.reclaimed = true
          placedWater = null
          return { ok: true, detail: '水源已回收装回水桶' }
        }
      }
      log('[落地水] 水源回收失败(对不准/水已流走), 空桶还在背包, 下次路过水源再装')
      return { ok: false, detail: '水源回收失败, 空桶保留' }
    } finally { reclaimingWater = false }
  }
  // ---------- 下船清旧载具状态: 按乘客名单主动校验, 不等 mineflayer 自己清 ----------
  let vehicleStaleSince = null, vehicleSeenId = null, vehicleSeenAt = 0
  function clearStaleVehicle (reason, oldVehicle) {
    const old = oldVehicle || bot.vehicle || (bot.entity && bot.entity.vehicle) || null
    if (!old && !bot.vehicle && !(bot.entity && bot.entity.vehicle)) return false
    // entity.vehicle 指向另一台且自己真在它名单里: 是串到新载具, 纠正指向不清新状态
    const ev = bot.entity && bot.entity.vehicle
    if (ev && old && ev !== old && Array.isArray(ev.passengers) &&
        ev.passengers.some(e => e && bot.entity && e.id === bot.entity.id)) {
      bot.vehicle = ev; vehicleStaleSince = null
      log(`[vehicle] 载具指向纠正: ${old.name || old.id} -> ${ev.name || ev.id} (${reason})`)
      return true
    }
    try { if (old && Array.isArray(old.passengers))
      old.passengers = old.passengers.filter(e => !(e && bot.entity && e.id === bot.entity.id)) } catch {}
    bot.vehicle = null
    if (bot.entity && (!ev || ev === old)) bot.entity.vehicle = null
    vehicleStaleSince = null; vehicleSeenId = null
    try { bot.clearControlStates() } catch {} // 船上残留 forward/sneak 一并清, 防下船还往前冲
    try { applyMovements() } catch {} // 恢复陆地寻路 movements(防跳崖配置)
    log(`[vehicle] 清旧载具状态: ${old ? (old.name || '载具') + '#' + old.id : '无实体'} ${reason}, 已恢复陆地移动`)
    return true
  }
  // 返回当前是否真在骑乘(名单为准); force=下船后/上船前不等确认立刻清旧状态
  function checkVehicleState (why = '定时校验', force = false) {
    try {
      if (!bot.entity) return false
      const vehicle = bot.vehicle || bot.entity.vehicle || null
      if (!vehicle) { vehicleStaleSince = null; vehicleSeenId = null; return false }
      if (vehicle.id !== vehicleSeenId) { vehicleSeenId = vehicle.id; vehicleSeenAt = Date.now(); vehicleStaleSince = null }
      const passengerIds = Array.isArray(vehicle.passengers)
        ? vehicle.passengers.filter(Boolean).map(e => e.id) : null
      const dist = vehicle.position && bot.entity.position
        ? vehicle.position.distanceTo(bot.entity.position) : null
      const now = Date.now()
      const d = vehicleStaleDecision({
        hasVehicle: true, selfId: bot.entity.id, vehicleId: vehicle.id,
        passengerIds, dist,
        vehicleExists: bot.entities ? bot.entities[vehicle.id] === vehicle : null,
        vehicleValid: vehicle.isValid,
        entityVehicleId: bot.entity.vehicle ? bot.entity.vehicle.id : null,
        staleMs: vehicleStaleSince ? now - vehicleStaleSince : 0, force })
      if (d.clear) {
        // 上船宽限: 刚上船1.5秒内名单可能还没同步, 非force/非消失不误清(误清会让dismount变空操作下不了船)
        if (!force && now - vehicleSeenAt < 1500 && d.reason.indexOf('已消失') < 0) return true
        clearStaleVehicle(`${why}: ${d.reason}`, vehicle)
        return false
      }
      if (d.stale) { if (!vehicleStaleSince) vehicleStaleSince = now; return false }
      vehicleStaleSince = null
      if (!bot.vehicle && bot.entity.vehicle === vehicle) bot.vehicle = vehicle // 名单确认在乘, 补回丢失的指向
      if (bot.entity.vehicle !== vehicle && d.riding) bot.entity.vehicle = vehicle
      return d.riding
    } catch { return !!bot.vehicle }
  }
  // 真下船: bot.dismount()在1.21.3+只发player_input jump, 隔离实测下不了船;
  // 1.21.4靠entity_action start_sneaking, 新版(26.1)靠player_input shift, 三路齐发
  // (不支持的包序列化会抛错, 逐个catch), 等名单确认已下再松开潜行。
  async function dismountVehicle (why = '下船') {
    if (!checkVehicleState(why + '前', true)) return true // 本来就不在船上/残留已清
    const sendSneak = on => {
      try { bot.setControlState('sneak', on) } catch {}
      try { bot._client.write('player_input', { inputs: { shift: on } }) } catch {}
      try { bot._client.write('entity_action', { entityId: bot.entity.id, actionId: on ? 'start_sneaking' : 'stop_sneaking', jumpBoost: 0 }) } catch {}
    }
    try { await bot.dismount() } catch {}
    sendSneak(true)
    let off = false
    for (let i = 0; i < 8 && !off; i++) { await sleep(300); off = !bot.vehicle && !bot.entity.vehicle }
    sendSneak(false)
    if (!off) off = !checkVehicleState(why + '后', true)
    log(`[vehicle] ${why}${off ? '成功, 载具状态已清' : '未确认, 仍在乘客名单不假报'}`)
    return off
  }
  try {
    setInterval(() => checkVehicleState('定时校验'), 500).unref?.()
    bot.on('mount', () => { vehicleSeenId = bot.vehicle ? bot.vehicle.id : null; vehicleSeenAt = Date.now(); vehicleStaleSince = null
      log(`[vehicle] 上船/上载具: ${bot.vehicle ? (bot.vehicle.name || '') + '#' + bot.vehicle.id : '?'} 乘客=${bot.vehicle && Array.isArray(bot.vehicle.passengers) ? bot.vehicle.passengers.map(e => e && e.id).join(',') : '未知'}`) })
    // dismount 事件时 mineflayer 只清 bot.vehicle, entity.vehicle/乘客名单可能残留: 延迟强制校验清尾
    bot.on('dismount', () => setTimeout(() => checkVehicleState('dismount事件后', true), 300).unref?.())
    bot.on('entityGone', e => { if (e && (e === bot.vehicle || (bot.entity && e === bot.entity.vehicle)))
      setTimeout(() => checkVehicleState('载具实体消失', true), 100).unref?.() })
    // 原始乘客名单包拦截(关键): mineflayer set_passengers 只处理名单内实体, 自己被移出
    // 名单时 bot.vehicle/entity.vehicle/passengers 全残留(隔离实测+上游issue同款)。
    // 以服务器名单为准: 当前载具名单里没自己立刻清; 有自己则同步指向防串。
    if (bot._client && bot._client.on) {
      bot._client.on('set_passengers', pkt => {
        try {
          if (!bot.entity || !pkt) return
          const vehicle = bot.vehicle || bot.entity.vehicle || null
          const ids = Array.isArray(pkt.passengers) ? pkt.passengers : []
          if (vehicle && pkt.entityId === vehicle.id) {
            vehicle.passengers = ids.map(id => bot.entities[id]).filter(Boolean)
            if (!ids.includes(bot.entity.id)) clearStaleVehicle('set_passengers名单已无自己(服务器已下船)', vehicle)
            else { bot.vehicle = vehicle; bot.entity.vehicle = vehicle; vehicleStaleSince = null }
          } else if (ids.includes(bot.entity.id) && bot.entities[pkt.entityId]) {
            const nv = bot.entities[pkt.entityId]
            if (vehicle && vehicle !== nv) clearStaleVehicle('set_passengers换到新载具, 清旧指向', vehicle)
            bot.vehicle = nv; bot.entity.vehicle = nv
            if (Array.isArray(nv.passengers) && !nv.passengers.some(e => e && e.id === bot.entity.id)) nv.passengers.push(bot.entity)
            vehicleSeenId = nv.id; vehicleSeenAt = Date.now(); vehicleStaleSince = null
          }
        } catch {}
      })
      bot._client.on('attach_entity', pkt => {
        try {
          if (!bot.entity || !pkt || pkt.entityId !== bot.entity.id) return
          if (pkt.vehicleId === -1) {
            const vehicle = bot.vehicle || bot.entity.vehicle || null
            if (vehicle) clearStaleVehicle('attach_entity已脱离载具', vehicle)
          } else if (bot.entities[pkt.vehicleId]) {
            bot.vehicle = bot.entities[pkt.vehicleId]; bot.entity.vehicle = bot.vehicle
            vehicleSeenId = pkt.vehicleId; vehicleSeenAt = Date.now(); vehicleStaleSince = null
          }
        } catch {}
      })
    }
  } catch {}
  // 寻路器算不出路会发 path_update status=noPath, 收到立刻重规划, 不等卡住超时
  let lastPath = { status: null, at: 0 }
  try { bot.on('path_update', r => { lastPath = { status: r.status, at: Date.now() } }) } catch {}
  let current = null // {name, args, startedAt, promise}
  const taskCooldowns = {} // 任务状态锁: 同任务失败冷却, 防心跳反复派同一失败任务
  let queued = null // {name, args, resolve} 普通技能排队, 只留最新一个, 不打断当前
  let reflexBusy = false; let reflexAct = null; let reflexStartedAt = 0 // 保命反射执行中: 状态要报出来, AI不许派技能打断找食/逃跑
  let currentPlan = null // develop 当前计划, 聊天汇报与实际技能绑定
  let fleeStuck = null // {x,z,until} 悬崖边flee移不动冷却, 防反复hopAside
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
        // 致命一击的source结算(等挥手包250ms)可能还没跑, 死亡复盘前先同步结算, 不拿上一击冒充死因
        try { if (typeof pendingHit !== 'undefined' && pendingHit) { const s = pendingHit; pendingHit = null; finalizeHit(s, s.damageKnown != null ? s.damageKnown : Math.max(0, s.hpBefore)) } } catch {}
        const snap0 = lastSnap || { hp: 0, food: bot.food, pos: bot.entity ? bot.entity.position : null }
        if (lastAttacker && Date.now() - lastAttacker.at < 8000 && lastAttacker.hpBefore != null) snap0.hp = lastAttacker.hpBefore
        const entry = deathLesson({ ...snap0, attacker: lastAttacker, attackerAgeMs: lastAttacker ? Date.now() - lastAttacker.at : null, at: Date.now() })
        const mem = loadMemory()
        mem.lessons = mergeLesson(mem.lessons, entry)
        mem.lastDeath = entry
        mem.thresholds = deathThresholds(mem.lessons) // 复盘实质化: 阈值落盘, 重启也按新参数活
        adaptive = mem.thresholds
        mem.packedForTravel = false // 死亡家当掉光, 打包赶路标记失效, 先回营地发育储备
        const dp0 = (lastSnap && lastSnap.pos) || (bot.entity && bot.entity.position)
        mem.deathStreak = deathStreakUpdate(mem.deathStreak, dp0, Date.now())
        if (mem.deathStreak.count >= 2) {
          mem.respawnDanger = { x: mem.deathStreak.x, z: mem.deathStreak.z, until: mem.deathStreak.campUnsafeUntil }
          log(`[respawn-safe] 同区域5分钟连死${mem.deathStreak.count}次, 重生点/营地判定不安全10分钟: 夜里禁回营地取箱睡觉砍树, 先远离躲到天亮`)
        }
        const dp = (lastSnap && lastSnap.pos) || (bot.entity && bot.entity.position)
        if (dp) mem.deathDrop = { x: Math.round(dp.x), y: Math.round(dp.y), z: Math.round(dp.z), at: Date.now(),
          items: (lastSnap && lastSnap.invItems) || [] }
        saveMemory(mem)
        if (mem.deathDrop) log(`[death-drop] 掉落物在 ${mem.deathDrop.x},${mem.deathDrop.y},${mem.deathDrop.z} 共${mem.deathDrop.items.length}种, 重生后5分钟内优先回去捡`)
        log(`[death-review] ${entry.text} (同类第${(mem.lessons.find(e => e.key === entry.key) || {}).count || 1}次)`)
        log(`[death-review] 参数阈值已改: 打猎饥饿<=${adaptive.huntFood} 吃东西饥饿<=${adaptive.eatFood} 撤退血<=${adaptive.fleeHp} 打架血>=${adaptive.fightMinHp} 下落上限${adaptive.maxDropCap}格 氧气触发<=${adaptive.oxygenTrigger} 禁疾跑饥饿<=${adaptive.sprintFoodGate} 液体代价${adaptive.liquidCost}`)
        try { applyMovements() } catch {}
      } catch (e) { log('[death-review] 复盘失败: ' + e.message) }
      // 死亡立刻取消当前/排队技能: 防重生后 flee/hunt 拿重生位移报假成功、又冲回死地
      lastDeathAt = Date.now(); generation++; try { lastReflexAt = 0 } catch {} // 重生立刻能反射, 不吃5秒冷却被连杀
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

  function result (name, ok, detail, extra = {}) {
    const r = { skill: name, ok, verdict: extra.verdict || (ok ? 'success' : 'fail'),
      detail: String(detail || ''), evidence: extra.evidence || null, at: Date.now() }
    log('[skill-result] ' + JSON.stringify(r))
    return r
  }
  // 技能前后证据快照: 运行器统一拍, 结果反馈给 AI 只认这份变化量不认模型自评
  function evidenceSnapshot () {
    try {
      const inv = {}
      for (const i of bot.inventory.items()) inv[i.name] = (inv[i.name] || 0) + i.count
      const slots = (bot.inventory && bot.inventory.slots) || []
      const eq = idx => slots[idx] ? slots[idx].name : null
      const p = pos()
      return { inv, pos: { x: p.x, y: p.y, z: p.z }, hp: bot.health, food: bot.food,
        saturation: bot.foodSaturation ?? null,
        timeOfDay: bot.time ? bot.time.timeOfDay : null,
        equipment: { head: eq(5), torso: eq(6), legs: eq(7), feet: eq(8), 'off-hand': eq(45) },
        hostiles: Object.values(bot.entities || {}).filter(e => e && HOSTILES.has(e.name) &&
          e.position && e.position.distanceTo(p) <= 16).length,
        dimension: bot.game ? bot.game.dimension : null }
    } catch { return { inv: {}, pos: { x: 0, y: 0, z: 0 } } }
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
  // hunt零收获计数落记忆: 重启不清零, 否则每重启都要再空猎3轮才换方法(2026-12-18真机)
  function huntZeroStreakNow () {
    return Math.max(globalThis.__bbHuntZeroStreak || 0, loadMemory().huntZeroStreak || 0)
  }
  function setHuntZeroStreak (n) {
    globalThis.__bbHuntZeroStreak = n
    const mem = loadMemory(); mem.huntZeroStreak = n; saveMemory(mem)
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
        .map(c => ({ x: c.x, y: c.y, z: c.z, category: c.category || null, items: c.items || {}, updatedAt: c.updatedAt || null }))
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
    try { // 床是硬事实不能被常见方块挤出摘要: 32格内实床单独补进
      const bedBlk = bot.findBlock({ matching: b => b && /_bed$/.test(b.name), maxDistance: 32 })
      if (bedBlk && !topBlocks.some(b => /_bed$/.test(b.name))) topBlocks.push({ name: bedBlk.name, count: 1 })
    } catch {}
    return {
      pos: xyz(p), hp: bot.health, food: bot.food,
      oxygen: bot.oxygenLevel == null ? null : bot.oxygenLevel,
      oxygenMode: (typeof oxygenMode !== 'undefined' ? oxygenMode : 'normal'),
      timeOfDay: bot.time ? bot.time.timeOfDay : null,
      isNight: bot.time ? (bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) : null,
      dimension: bot.game ? bot.game.dimension : null,
      inventory: inv, places: findPlaces(loadMemory()).slice(0, 20), routes: (loadMemory().routes || []).map(r => ({ name: r.name, waypoints: (r.waypoints || []).length })), foodReserve: foodReserveStatus(inv, chestSummary().filter(c => c.category === 'food').reduce((sum, c) => sum + Object.entries(c.items || {}).filter(([n]) => COOKED_RE.test(n)).reduce((x, [, v]) => x + v, 0), 0)), chests: chestSummary(), players, hostiles, animals: animals.slice(0, 6),
      nearbyBlocks: topBlocks,
      currentSkill: current ? { name: current.name, args: current.args, seconds: Math.round((Date.now() - current.startedAt) / 1000) }
        : (reflexBusy && reflexAct ? { name: reflexAct, args: {}, reflex: true, seconds: Math.round((Date.now() - reflexStartedAt) / 1000) } : null),
      queuedSkill: queued ? { name: queued.name, args: queued.args } : null,
      taskState: taskStateOf({ currentName: current && current.name, reflexBusy, oxygenBusy: (typeof oxygenBusy !== 'undefined' ? oxygenBusy : false),
        cooldownUntil: Math.max(0, ...Object.values(taskCooldowns).map(r => r.until || 0)) }),
      taskCooldowns: Object.entries(taskCooldowns).filter(([, r]) => r.until > Date.now())
        .map(([key, r]) => ({ key, fails: r.fails, remainMs: r.until - Date.now() })),
      lastWaterDrop: (typeof lastWaterDrop !== 'undefined' && lastWaterDrop) ? { ...lastWaterDrop } : null,
      lastMode: (typeof lastMode !== 'undefined' && lastMode)
        ? { mode: lastMode.mode, preempt: lastMode.preempt, reason: lastMode.reason } : null,
      currentPlan,
      thresholds: adaptive, // 死亡复盘自适应参数, 面板/AI可见当前阈值
      campUnsafeUntil: (loadMemory().deathStreak || {}).campUnsafeUntil || 0,
      deathStreak: (loadMemory().deathStreak || {}).count || 0,
      campBed: campBedOf(loadMemory()), // 结构化营地床坐标, 没扫到实床就是null不靠备注猜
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
        const beforeJump = pos().clone()
        bot.setControlState('forward', true); bot.setControlState('jump', true); sprintKey()
        await sleep(650); bot.clearControlStates()
        if (pos().distanceTo(beforeJump) <= 0.4) {
          // 坑里/贴墙跳不上台阶(2026-12-17 某处反复原地跳耗粮): 垫1格上台阶面, 不反复撞
          const headroom = !solid(bot.blockAt(pos().floored().offset(0, 2, 0)))
          if (headroom && typeof impl !== 'undefined' && impl.pillar) {
            try { bot.pathfinder.setGoal(null) } catch {}
            const pr = await impl.pillar({ height: 1 }, generation)
            log(`[step] 台阶跳不上, 垫1格脱坑: ${pr.detail}`)
          }
        }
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
        bot.setControlState('forward', true); bot.setControlState('jump', true); sprintKey()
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
        setSprintAllowed(!opts.noSprint && sprintDecision({ dist: d - range, movingMs: Date.now() - goalAt,
          food: bot.food, urgent: !!(current && ['flee', 'fight'].includes(current.name)) }).sprint)
        if (d <= (opts.exact ? Math.max(range, 0.6) : range + 1)) { try { bot.pathfinder.setGoal(null) } catch {}; return { ok: true, detail: `到达距目标${d.toFixed(1)}格` } } // 到达容差放宽防罚站; exact=巷道步进精确到格; 到达清目标防后台漂移
        if (Date.now() - t0 > timeoutMs) { bot.pathfinder.setGoal(null); return { ok: false, detail: `寻路超时, 距目标还有${d.toFixed(1)}格` } }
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
          if (await stepUpIfNeeded(target) && pos().distanceTo(beforeStep) > 0.4) { lastPos = pos().clone(); lastMoveAt = Date.now(); setGoal() } // 垫格脱坑清过目标, 重新下发寻路
        }
        const circling = Date.now() - lastProgressAt > 15000 && stuckMs > 1000
        if ((noPath && Date.now() - goalAt > 800) || stuckMs > 3000 || circling) {
          escapes++
          log(`[stuck] ${noPath ? '算不出路' : circling ? '绕圈没进展' : '3秒没移动'}, 第${escapes}级脱困 pos=${pos().floored()} target=${target}`)
          if (escapes > 3) { bot.pathfinder.setGoal(null); return { ok: false, detail: '卡住了, 脱困3次失败' } }
          if (escapes === 1) await hopAside()
          else if (escapes === 2) await escapeOnce(target)
          else if (pos().y < 55) { applyMovements(20, false, true, true); log('[stuck] 第3级脱困(地下): 高成本允许挖穿+受控下崖3格, 绕路优先不乱挖土') }
          else { applyMovements(10, false, false, true); log('[stuck] 第3级脱困(地面): 不开挖穿, 只受控下崖3格绕路, 禁止寻路挖土抄近道(2026-12-17乱挖土)') }
          if (gen !== generation) break
          setGoal() // 换路重算
          goalAt = Date.now(); lastPos = pos().clone(); lastMoveAt = Date.now(); lastProgressAt = Date.now()
          bestDist = distTo()
        }
        await sleep(200)
      }
      return { ok: false, detail: '被新技能打断' }
    } finally {
      if (!opts.noSprint) setSprintAllowed(true) // 减速只管这一段路; 搜索步行保持禁疾跑到hunt结束恢复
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
    bot.setControlState('jump', true); bot.setControlState(dir, true); sprintKey()
    await sleep(500)
    bot.clearControlStates()
  }
  async function escapeOnce (target) {
    // 挖开挡路方块脱困: 四个方向挑能挖的天然方块(树冠里正面是原木、侧面树叶能挖,
    // 只看正面会误判人造墙卡死, 05:29真机), 优先朝目标方向; 人造/保护区绝不挖
    try {
      const feet = pos().floored()
      // 脱困专用: 非保护区的天然原木也可挖(树冠里四周原木+树叶, 不挖原木永远出不去);
      // 剥皮原木/人造/保护区仍禁, isProtected含人造密集判定
      const escapeDiggable = b => {
        if (!b || b.boundingBox !== 'block') return false
        if (!(isNaturalDigBlock(b.name) || (/(_log|_wood|_stem|_hyphae)$/.test(b.name) && !/^stripped_/.test(b.name)))) return false
        // 人造密集判定排除木板: 自己垫的脚手架木板不该把树冠判成玩家建筑(05:34真机)
        let manMade = 0
        for (let dx = -3; dx <= 3; dx++) for (let dy = -2; dy <= 3; dy++) for (let dz = -3; dz <= 3; dz++) {
          const n = blockNameAt(b.position.offset(dx, dy, dz))
          if (n && n !== 'torch' && !/_planks$/.test(n) && isManMadeBlock(n)) manMade++
        }
        return !isProtectedPos(loadMemory(), b.position, { blockName: b.name, manMadeCount: manMade }).protected
      }
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => {
        const cells = [0, 1].map(dy => bot.blockAt(feet.offset(dx, dy, dz)))
        const diggable = cells.filter(escapeDiggable).length
        const blocked = cells.some(b => b && b.boundingBox === 'block' && !escapeDiggable(b))
        const align = target ? (dx * (target.x - pos().x) + dz * (target.z - pos().z)) /
          (Math.hypot(target.x - pos().x, target.z - pos().z) || 1) : 0
        return { dx, dz, cells, diggable, blocked, align }
      }).filter(d => d.diggable > 0 && !d.blocked)
        .sort((a, b) => (b.align - a.align) || (a.diggable - b.diggable))
      if (!dirs.length) {
        const yaw = bot.entity.yaw
        const front = bot.blockAt(pos().offset(-Math.sin(yaw), 0, -Math.cos(yaw)).floored())
        log(`[escape] 四周没有能挖的天然方块开路(正面${front ? front.name : '空'}), 不挖人造墙, 聊天求助玩家`)
        chatIfPlayers(['我被挡住了, 面前是建筑我不能挖, 能帮我开一下吗?', '救命, 我被墙堵住了, 这墙我不敢挖啊', '我卡在这了, 谁来给我开个门呀'][Math.floor(Math.random() * 3)],
          { key: `blocked:${Math.floor(pos().x / 16)},${Math.floor(pos().z / 16)}` })
      } else {
        const d = dirs[0]
        for (const blk of d.cells) {
          if (!escapeDiggable(blk)) continue
          log(`[escape] 挖${blk.name}@${blk.position} canDig=${bot.canDigBlock(blk)}`)
          if (bot.canDigBlock(blk)) { await equipBestTool(blk); await digTimeout(blk, 'escape') }
        }
        log(`[escape] 朝${d.dx},${d.dz}挖开天然方块脱困`)
      }
    } catch (e) { log(`[escape] 脱困挖方块出错: ${e.message}`) }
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
  function protectedZone (p, radius = 32) {
    // attach期pos还没初始化(TDZ): 没位置就当不在保护区, spawn后applyMovements会重算
    try { return nearHome(loadMemory(), p || pos(), radius) } catch { return false }
  }
  function isProtected (p, blockName) {
    let manMadeCount = 0
    try {
      for (let dx = -3; dx <= 3; dx++) for (let dy = -2; dy <= 3; dy++) for (let dz = -3; dz <= 3; dz++) {
        const b = bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz))
        if (b && b.name !== 'torch' && isManMadeBlock(b.name)) manMadeCount++ // 自家矿井路标火把不算玩家建筑密集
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
  // ---- 矿洞保回程: 补地板墙顶/漏计数/分层鱼骨(2026-12-17 用户要求) ----
  function newMineCtx (a = {}) {
    return { leaks: {}, patches: [], layers: [], layerY: null, tunnel: 'staircase', tunnelCells: new Set(),
      layerGap: a.layerGap || 16, probeLength: a.probeLength == null ? 6 : a.probeLength,
      probeBranch: a.probeBranch == null ? 4 : a.probeBranch, entranceY: null }
  }
  const isAirName = n => !n || ['air', 'cave_air', 'void_air'].includes(n)
  const isFluidName = n => ['water', 'lava', 'flowing_water', 'flowing_lava'].includes(n)
  function blkAt (v) { try { return bot.blockAt(v) } catch { return null } }
  function isSolidAt (v) { const b = blkAt(v); return !!(b && !isAirName(b.name) && !isFluidName(b.name) && b.boundingBox === 'block') }
  function persistMineCtx (ctx) {
    try {
      const m = loadMemory(); if (!m.mine) return
      ensureMineRegistry(m, m.mine.entrance, m.mine.targetY)
      m.mine.leaks = { ...(m.mine.leaks || {}), ...ctx.leaks }
      m.mine.patches = (m.mine.patches || []).concat(ctx.patches.splice(0)).slice(-200)
      for (const L of ctx.layers.splice(0)) {
        if (!m.mine.layers.some(x => x.y === L.y && x.x === L.x && x.z === L.z)) m.mine.layers.push(L)
      }
      saveMemory(m)
    } catch {}
  }
  // 补一块: 任意相邻实心面都能放(地板下是空洞也靠身后/侧面), 只用便宜材料, 放完验实心
  async function placePatchBlock (target) {
    const mat = patchMaterial(invMap())
    if (!mat) return { ok: false, detail: '没圆石/泥土等补块材料' }
    if (isSolidAt(target)) return { ok: true, detail: '已是实心不用补', material: mat }
    const item = bot.inventory.items().find(i => i.name === mat)
    if (!item) return { ok: false, detail: `背包里没有 ${mat}` }
    const faces = [[0, -1, 0, 0, 1, 0], [0, 1, 0, 0, -1, 0], [1, 0, 0, -1, 0, 0], [-1, 0, 0, 1, 0, 0], [0, 0, 1, 0, 0, -1], [0, 0, -1, 0, 0, 1]]
    let lastErr = ''
    try {
      await bot.equip(item, 'hand'); bot.setControlState('sneak', true)
      for (const [ox, oy, oz, fx, fy, fz] of faces) {
        const ref = blkAt(target.offset(ox, oy, oz))
        if (!ref || !isSolidAt(ref.position)) continue
        try {
          await bot.lookAt(ref.position.offset(0.5 + fx * 0.5, 0.5 + fy * 0.5, 0.5 + fz * 0.5), true)
          await bot.placeBlock(ref, new Vec3(fx, fy, fz)); await sleep(200)
          if (isSolidAt(target)) { bot.setControlState('sneak', false); return { ok: true, material: mat, detail: `已补 ${target.x},${target.y},${target.z}` } }
          lastErr = `放完检查是 ${(blkAt(target) || {}).name || '未知'}`
        } catch (e) { lastErr = e.message }
      }
    } catch (e) { lastErr = e.message }
    bot.setControlState('sneak', false)
    return { ok: false, detail: lastErr || '所有面都放不上' }
  }
  // 扫前方一格走廊缺口: 地板(脚下)/墙(两侧脚+头)/顶(头上); downStep=楼梯下探(顶在斜上方一格, 不补头顶斜面免堵回程)
  function scanCorridorGaps (feet, dx, dz, opts = {}) {
    const gaps = []; const occupied = feet.offset(dx, opts.downStep ? -1 : 0, dz)
    const underground = opts.underground != null ? opts.underground : isSolidAt(feet.offset(0, 2, 0))
    const floor = occupied.offset(0, -1, 0); const fb = blkAt(floor)
    if (fb && (isAirName(fb.name) || isFluidName(fb.name))) {
      let drop = 0; for (let d = 1; d <= 8; d++) { const b = blkAt(floor.offset(0, -d, 0)); if (b && (isAirName(b.name) || isFluidName(b.name))) drop++; else break }
      gaps.push({ kind: 'floor', pos: floor, hazard: isFluidName(fb.name) ? fb.name.replace('flowing_', '') : 'cave', drop: drop + 1 })
    }
    if (underground) {
      const px = dz, pz = dx
      const ownTunnel = opts.tunnelCells || new Set()
      for (const side of [1, -1]) for (const dy of [0, 1]) {
        const w = occupied.offset(px * side, dy, pz * side); const wb = blkAt(w)
        if (ownTunnel.has(`${w.x},${w.y},${w.z}`)) continue // 自家巷道口不补墙封回程
        if (wb && (isAirName(wb.name) || isFluidName(wb.name))) {
          let cavity = 0; for (let d = 1; d <= 4; d++) { const c2 = w.offset(px * side * d, 0, pz * side * d); if (ownTunnel.has(`${c2.x},${c2.y},${c2.z}`)) break; const b = blkAt(c2); if (b && (isAirName(b.name) || isFluidName(b.name))) cavity++; else break }
          gaps.push({ kind: 'wall', pos: w, hazard: isFluidName(wb.name) ? wb.name.replace('flowing_', '') : 'cave', cavity: cavity + 1 })
        }
      }
      const ceil = occupied.offset(0, opts.downStep ? 3 : 2, 0); const cb = blkAt(ceil)
      if (!ownTunnel.has(`${ceil.x},${ceil.y},${ceil.z}`) && cb && (isAirName(cb.name) || isFluidName(cb.name)))
        gaps.push({ kind: 'ceiling', pos: ceil, hazard: isFluidName(cb.name) ? cb.name.replace('flowing_', '') : 'cave' })
    }
    // 前方格本身/再前方是流体: 挖穿即漏, 封堵格=前方脚+头(封巷道端)或流体格本身
    let fluid = null
    const probeCells = [occupied, occupied.offset(0, 1, 0), occupied.offset(dx, 0, dz), occupied.offset(dx, 1, dz)]
    for (const c of probeCells) { const b = blkAt(c); if (b && isFluidName(b.name)) { fluid = { name: b.name.replace('flowing_', ''), pos: c }; break } }
    return { gaps, fluid, occupied }
  }
  // 先补地板墙顶保回程: 按优先级补, 补完验脚下实心+补块实心才算回程路通
  async function sealGaps (ctx, gaps, gen) {
    const patched = []; const failed = []; let skippedSolid = 0
    for (const g of patchPriority(gaps)) {
      if (gen !== generation) break
      if (isSolidAt(g.pos)) { skippedSolid++; continue } // 已有石墙封堵, 不用补
      const r = await placePatchBlock(g.pos)
      const rec = { kind: g.kind, hazard: g.hazard, x: g.pos.x, y: g.pos.y, z: g.pos.z, material: r.material || null, ok: r.ok, layerY: ctx.layerY, at: new Date().toISOString() }
      ctx.patches.push(rec)
      if (r.ok) { patched.push(rec); log(`[mine] 补${g.kind === 'floor' ? '地板' : g.kind === 'wall' ? '墙' : '顶'} ${g.pos.x},${g.pos.y},${g.pos.z} 用${r.material} 保回程(防${g.hazard === 'lava' ? '岩浆' : g.hazard === 'water' ? '水' : '掉洞/怪'})`) }
      else { failed.push(rec); log(`[mine] 补${g.kind}失败 ${g.pos.x},${g.pos.y},${g.pos.z}: ${r.detail}`) }
    }
    persistMineCtx(ctx)
    const feet = pos().floored(); const returnOk = isSolidAt(feet.offset(0, -1, 0)) && patched.every(p => isSolidAt(new Vec3(p.x, p.y, p.z)))
    if (patched.length) log(`[mine] 补块${patched.length}处, 回程路确认${returnOk ? '通(脚下实心)' : '异常'}`)
    return { ok: !failed.length && returnOk, patched, failed, skippedSolid, returnOk }
  }
  // 漏处理: 计数(同层/同巷道)+写日志+先补地板墙顶+决策(补两次停挖)
  async function handleLeak (ctx, leak, gaps, gen) {
    const key = `${ctx.layerY}` // 同一层补两次漏就停挖(主巷/分支/楼梯合计), 巷道名只记日志
    ctx.leaks[key] = (ctx.leaks[key] || 0) + 1
    const count = ctx.leaks[key]
    log(`[mine] 漏#${count} 层y=${ctx.layerY} 巷道${ctx.tunnel} 类型${leak.kind} 位置${leak.pos.x},${leak.pos.y},${leak.pos.z}, 先补地板墙顶保回程`)
    try {
      const m = loadMemory(); ensureMineRegistry(m, m.mine && m.mine.entrance, m.mine && m.mine.targetY)
      m.mine.hazards = (m.mine.hazards || []).concat([{ type: leak.kind, x: leak.pos.x, y: leak.pos.y, z: leak.pos.z, layerY: ctx.layerY, tunnel: ctx.tunnel, count }])
      saveMemory(m)
    } catch {}
    const seal = await sealGaps(ctx, gaps, gen)
    const decision = leakDecision({ count, patchOk: seal.ok })
    log(`[mine] 漏#${count} 补块${seal.patched.length}处${seal.skippedSolid ? `(另${seal.skippedSolid}处已有实心封堵)` : ''}${seal.ok ? '成功' : '失败'}, 决策: ${decision.reason}`)
    persistMineCtx(ctx)
    return { count, seal, decision }
  }
  function gapsLeakKind (scan) {
    if (scan.fluid) return { kind: scan.fluid.name, pos: scan.fluid.pos }
    for (const g of scan.gaps) {
      const k = classifyLeak({ fluid: (g.hazard === 'lava' || g.hazard === 'water') ? g.hazard : null, drop: g.drop || 0, cavity: g.cavity || 0 })
      if (k) return { kind: k, pos: g.pos }
    }
    return null
  }
  async function collectExposedOre (ore, count, gen) {
    // 只挖巷道暴露面: 附近4格内有露头矿才 collect, 没有不移动搜索乱走(鱼骨巷道里走24格找矿会丢回程)
    try {
      const id = bot.registry.blocksByName[ore] && bot.registry.blocksByName[ore].id
      if (id == null) return { ok: false, detail: `不认识方块 ${ore}` }
      const found = bot.findBlocks({ matching: id, maxDistance: 4, count: 8 })
        .filter(p => [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].some(([dx,dy,dz]) => isAirName((blkAt(p.offset(dx,dy,dz)) || {}).name)))
      if (!found.length) return { ok: false, detail: '巷道暴露面无矿' }
    } catch { return { ok: false, detail: '暴露面检查失败' } }
    return impl.collect({ block: ore, count }, gen)
  }
  async function walkStep (dx, dz, dy, gen) {
    // 巷道/楼梯直走一格到格中心: 不用寻路容差假到达, 走完验脚下格
    const feet = pos().floored()
    const cx = feet.x + dx + 0.5, cz = feet.z + dz + 0.5
    try { bot.pathfinder.setGoal(null) } catch {}
    for (let t = 0; t < 40 && gen === generation; t++) {
      const p = pos(); const hd = Math.hypot(p.x - cx, p.z - cz)
      if (hd < 0.35 && Math.floor(p.y) === feet.y + dy) break
      try { await bot.lookAt(new Vec3(cx, p.y + 1.62, cz), true) } catch {}
      bot.setControlState('forward', true)
      await sleep(100)
    }
    bot.clearControlStates(); await sleep(150)
    const now = pos().floored()
    return now.x === feet.x + dx && now.z === feet.z + dz && now.y === feet.y + dy
  }
  async function digTunnelStep (dx, dz, gen, ctx) {
    ctx = ctx || newMineCtx()
    const feet = pos().floored()
    ctx.tunnelCells.add(`${feet.x},${feet.y},${feet.z}`); ctx.tunnelCells.add(`${feet.x},${feet.y + 1},${feet.z}`)
    ctx.tunnelCells.add(`${feet.x + dx},${feet.y},${feet.z + dz}`); ctx.tunnelCells.add(`${feet.x + dx},${feet.y + 1},${feet.z + dz}`)
    // 先扫缺口先补地板墙顶, 补好确认回程才挖下一步
    let scan = scanCorridorGaps(feet, dx, dz, { tunnelCells: ctx.tunnelCells })
    let leak = gapsLeakKind(scan)
    if (leak) {
      const gaps = [...scan.gaps]
      if (scan.fluid) { gaps.push({ kind: 'wall', pos: scan.occupied, hazard: scan.fluid.name }); gaps.push({ kind: 'wall', pos: scan.occupied.offset(0, 1, 0), hazard: scan.fluid.name }) }
      const h = await handleLeak(ctx, leak, gaps, gen)
      return { ok: false, leak: true, leakStop: h.decision.stop, detail: h.decision.reason }
    }
    if (scan.gaps.length) {
      const seal = await sealGaps(ctx, scan.gaps, gen)
      if (!seal.ok) {
        const h = await handleLeak(ctx, { kind: 'patch_fail', pos: feet }, [], gen)
        return { ok: false, leak: true, leakStop: true, detail: h.decision.reason }
      }
    }
    for (let attempt = 0; attempt < 3; attempt++) { // 沙砾/沙塌下来重挖, 不卡死
      let dugAny = false
      for (const target of [feet.offset(dx, 1, dz), feet.offset(dx, 0, dz)]) {
        if ((blkAt(target) || {}).name === 'torch') continue
        const pr = isProtected(target, (blkAt(target) || {}).name)
        if (pr.protected) { log('[mine] 巷道遇保护区停挖: ' + pr.reason); return { ok: false, detail: pr.reason } }
        const blk = blkAt(target)
        if (blk && blk.name === 'torch') continue // 自家路标火把不挖, 直接走过去
        if (blk && !isAirName(blk.name) && !isFluidName(blk.name)) { await equipBestTool(blk); try { await digTimeout(blk, 'mine'); dugAny = true } catch { return { ok: false, detail: '巷道挖不动' } } }
      }
      const aheadBlk = blkAt(feet.offset(dx, 0, dz))
      if (!aheadBlk || isAirName(aheadBlk.name) || !dugAny) break
      if (!/^(sand|gravel|red_sand)$/.test(aheadBlk.name)) break
      log(`[mine] 巷道顶${aheadBlk.name}塌下, 重挖清通`)
    }
    // 挖开后复扫: 新暴露的地板/墙/顶缺口先补再进, 流体涌入算漏不进
    scan = scanCorridorGaps(feet, dx, dz, { tunnelCells: ctx.tunnelCells })
    leak = gapsLeakKind(scan)
    if (leak) {
      const gaps = [...scan.gaps]
      if (scan.fluid) { gaps.push({ kind: 'wall', pos: scan.occupied, hazard: scan.fluid.name }); gaps.push({ kind: 'wall', pos: scan.occupied.offset(0, 1, 0), hazard: scan.fluid.name }) }
      const h = await handleLeak(ctx, leak, gaps, gen)
      return { ok: false, leak: true, leakStop: h.decision.stop, detail: h.decision.reason }
    }
    if (scan.gaps.length) {
      const seal = await sealGaps(ctx, scan.gaps, gen)
      if (!seal.ok) {
        const h = await handleLeak(ctx, { kind: 'patch_fail', pos: feet }, [], gen)
        return { ok: false, leak: true, leakStop: true, detail: h.decision.reason }
      }
    }
    if (await walkStep(dx, dz, 0, gen)) return { ok: true, detail: '巷道步进一格' }
    const go = await gotoNear(feet.x + dx + 0.5, feet.y, feet.z + dz + 0.5, 0, gen, 10000, { exact: true })
    return { ok: go.ok, detail: go.detail }
  }
  async function fishboneTunnel (ore, count, gen, opts = {}) {
    // 鱼骨: 主巷2高1宽, 每3格分支(左右交替), 火把每7格, 岔口登记+火把; 漏封堵后分支结束/主巷换向, 补两次漏停挖回程
    const ctx = opts.ctx || newMineCtx()
    let mainDir = opts.mainDir || { x: 1, z: 0 }
    const length = opts.length == null ? 24 : opts.length
    const branchLen = opts.branchLen == null ? 6 : opts.branchLen
    if (opts.layerY != null) ctx.layerY = opts.layerY
    let dug = 0; let turned = false
    const mainStart = pos().floored()
    for (let i = 0; i < length && gen === generation; i++) {
      const finish = mineFinishReason({ hp: bot.health, freeSlots: freeSlots(), cooked: cookedFoodCount(invMap()), torch: invCount('torch') })
      if (finish) return returnFromMine(gen, finish)
      ctx.tunnel = opts.probe ? 'probe-main' : 'main'
      const step = await digTunnelStep(mainDir.x, mainDir.z, gen, ctx)
      if (!step.ok) {
        if (step.leakStop) { const back = await returnFromMine(gen, step.detail); return { ok: false, leakStop: true, detail: step.detail + '; ' + back.detail } }
        if (step.leak && !turned) { // 主巷第一次漏封好后换向绕开, 不挖穿封堵
          turned = true; mainDir = { x: mainDir.z, z: -mainDir.x }
          log(`[mine] 主巷漏已封, 换向(${mainDir.x},${mainDir.z})绕开漏点继续鱼骨`)
          continue
        }
        break
      }
      dug++
      if (!opts.probe) { const m2 = loadMemory(); if (m2.mine) { m2.mine.mainTunnel.length = (m2.mine.mainTunnel.length || 0) + 1; saveMemory(m2) } }
      if (i % 7 === 0) await placeTorchMine()
      const r = await collectExposedOre(ore, count, gen)
      if (r.ok) {
        if (/diamond|emerald|gold/.test(ore)) { const back = await returnFromMine(gen, '贵重矿到手'); return { ok: true, detail: r.detail + '; ' + back.detail } }
        return r
      }
      if (branchLen > 0 && i % 3 === 2) {
        const side = (Math.floor(i / 3) % 2 === 0) ? 1 : -1
        const perp = { x: mainDir.z * side, z: mainDir.x * side }
        const junction = pos().floored()
        await placeTorchMine()
        const m3 = loadMemory(); if (m3.mine) { ensureMineRegistry(m3, m3.mine.entrance, m3.mine.targetY); m3.mine.branches.push({ x: junction.x, y: junction.y, z: junction.z, dir: perp, length: branchLen, layerY: ctx.layerY }); saveMemory(m3) }
        log(`[mine] 层y=${ctx.layerY} 岔路口 ${junction.x},${junction.y},${junction.z} 开分支巷道向(${perp.x},${perp.z}) ${branchLen}格`)
        ctx.tunnel = opts.probe ? 'probe-branch' : 'branch'
        for (let b = 0; b < branchLen && gen === generation; b++) {
          const bs = await digTunnelStep(perp.x, perp.z, gen, ctx)
          if (!bs.ok) {
            if (bs.leakStop) { const back = await returnFromMine(gen, bs.detail); return { ok: false, leakStop: true, detail: bs.detail + '; ' + back.detail } }
            if (bs.leak) log('[mine] 分支漏已封堵, 分支结束回主巷继续')
            break
          }
          const rb = await collectExposedOre(ore, count, gen)
          if (rb.ok) return rb
        }
        const backJ2 = await gotoNear(junction.x + 0.5, junction.y, junction.z + 0.5, 0, gen, 30000, { exact: true })
        if (!backJ2.ok) log(`[mine] 分支回岔路口失败: ${backJ2.detail}, 现位置继续主巷`)
      }
    }
    return { ok: false, detail: `层y=${ctx.layerY} 主巷道+分支挖${dug}格还没找到 ${ore}(只挖暴露面, 主巷起点${mainStart.x},${mainStart.z})` }
  }
  async function digStaircase (targetY, gen, ctx, ore, count) {
    // 楼梯串分层: 主楼梯下探, 每层停 junction 开鱼骨探巷(横向主巷+分支), 登记层坐标/火把, 回 junction 继续下探到目标层
    ctx = ctx || newMineCtx()
    const start = pos().floored()
    ctx.entranceY = start.y
    const mem = loadMemory()
    if (!Array.isArray(mem.places)) mem.places = []
    if (!mem.places.some(pl => pl && pl.category === 'mine' && /人工矿井/.test(pl.name || ''))) {
      mem.places.push({ name: '人工矿井入口', x: start.x, y: start.y, z: start.z, note: `y=${start.y}; 固定人工矿井楼梯串分层鱼骨, 回程路标, 家附近不乱挖`, category: 'mine', at: new Date().toISOString() })
      saveMemory(mem); log(`[mine] 固定人工矿井入口标记 ${start.x},${start.y},${start.z}`)
    }
    const layers = mineLayerPlan({ entranceY: start.y, targetY, layerGap: ctx.layerGap })
    log(`[mine] 楼梯串分层规划: 入口y=${start.y} 目标y=${targetY} 共${layers.length}层 [${layers.map(L => L.y).join(',')}]`)
    let steps = 0
    for (const layer of layers) {
      ctx.layerY = layer.y; ctx.tunnel = 'staircase'
      while (gen === generation && Math.floor(pos().y) > layer.y && steps < 220) {
        if (bot.health <= 8) return { ok: false, detail: '血低停下探保命' }
        const feet = pos().floored()
        const underground = feet.y <= start.y - 3 || isSolidAt(feet.offset(0, 2, 0))
        ctx.tunnelCells.add(`${feet.x},${feet.y},${feet.z}`); ctx.tunnelCells.add(`${feet.x + 1},${feet.y - 1},${feet.z}`); ctx.tunnelCells.add(`${feet.x + 1},${feet.y},${feet.z}`)
        const scan = scanCorridorGaps(feet, 1, 0, { downStep: true, underground, tunnelCells: ctx.tunnelCells })
        const leak = gapsLeakKind(scan)
        if (leak) {
          const gaps = [...scan.gaps]
          if (scan.fluid) { gaps.push({ kind: 'wall', pos: feet.offset(1, 0, 0), hazard: scan.fluid.name }); gaps.push({ kind: 'wall', pos: feet.offset(1, -1, 0), hazard: scan.fluid.name }) }
          const h = await handleLeak(ctx, leak, gaps, gen)
          if (h.decision.stop) { const back = await returnFromMine(gen, h.decision.reason); return { ok: false, leakStop: true, detail: h.decision.reason + '; ' + back.detail } }
          // 第一次漏封好后侧移2格绕开漏点, 平行楼梯继续下探(不挖穿封堵)
          let sidestepped = false
          for (const side of [1, -1]) {
            ctx.tunnel = 'staircase'
            let okSide = true
            for (let s2 = 0; s2 < 2; s2++) { const st2 = await digTunnelStep(0, side, gen, ctx); if (!st2.ok) { if (st2.leakStop) { const back = await returnFromMine(gen, st2.detail); return { ok: false, leakStop: true, detail: st2.detail + '; ' + back.detail } } okSide = false; break } }
            if (okSide) { sidestepped = true; log(`[mine] 楼梯漏已封, 侧移向${side > 0 ? '+z' : '-z'}2格绕开继续下探`); break }
            await gotoNear(feet.x, feet.y, feet.z, 0, gen, 15000)
          }
          if (!sidestepped) { const back = await returnFromMine(gen, '楼梯漏封好但侧移绕不开'); return { ok: false, leakStop: true, detail: '楼梯漏封好但侧移绕不开, 撤回; ' + back.detail } }
          continue
        }
        if (scan.gaps.length) {
          const seal = await sealGaps(ctx, scan.gaps, gen)
          if (!seal.ok) {
            const h = await handleLeak(ctx, { kind: 'patch_fail', pos: feet }, [], gen)
            const back = await returnFromMine(gen, h.decision.reason)
            return { ok: false, leakStop: true, detail: h.decision.reason + '; ' + back.detail }
          }
        }
        for (const target of [feet.offset(1, 1, 0), feet.offset(1, 0, 0), feet.offset(1, -1, 0)]) {
          const blk = blkAt(target)
          if (blk && blk.name === 'torch') continue
          if (blk && !isAirName(blk.name) && !isFluidName(blk.name)) {
            if (protectedZone(target)) return { ok: false, detail: '进入家/基地保护区停挖' }
            await equipBestTool(blk)
            try { await digTimeout(blk, 'mine') } catch (e) { return { ok: false, detail: '楼梯下探挖不动: ' + e.message } }
          }
        }
        if (!await walkStep(1, 0, -1, gen)) {
          const go = await gotoNear(feet.x + 1.5, feet.y - 1, feet.z + 0.5, 0, gen, 15000, { exact: true })
          if (!go.ok) return { ok: false, detail: '楼梯下探走不下去: ' + go.detail }
        }
        steps++
        if (steps % 7 === 0) await placeTorchMine()
        if (steps % 16 === 0) log(`[mine] 楼梯下探 ${steps}级 y=${Math.floor(pos().y)} 回程朝矿洞入口 ${start.x},${start.z}`)
      }
      // 到层: 登记 junction(层间楼梯连通点)+火把路标; 中间层开横向鱼骨探巷, 挖完回 junction 继续下探
      const junction = pos().floored()
      ctx.layers.push({ y: layer.y, x: junction.x, z: junction.z, final: layer.final, at: new Date().toISOString() })
      persistMineCtx(ctx)
      await placeTorchMine()
      log(`[mine] 到层 y=${layer.y}${layer.final ? '(目标层)' : ''} junction ${junction.x},${junction.y},${junction.z} 已登记, 回程楼梯连通入口 ${start.x},${start.z}`)
      if (!layer.final && ore && ctx.probeLength > 0) {
        const probe = await fishboneTunnel(ore, count || 4, gen, { ctx, mainDir: { x: 0, z: 1 }, length: ctx.probeLength, branchLen: ctx.probeBranch, layerY: layer.y, probe: true })
        if (probe.ok || probe.leakStop) return probe
        log(`[mine] 层y=${layer.y} 鱼骨探巷完成(${probe.detail}), 回 junction 继续下探`)
        const backJ = await gotoNear(junction.x + 0.5, junction.y, junction.z + 0.5, 0, gen, 60000, { exact: true })
        if (!backJ.ok) return { ok: false, detail: `层y=${layer.y} 探巷后回 junction 失败: ${backJ.detail}, 停下探保回程` }
        ctx.layerY = layer.y
      }
    }
    return { ok: Math.floor(pos().y) <= targetY + 2, detail: `楼梯串分层下探${steps}级到y=${Math.floor(pos().y)} 共${layers.length}层, 矿洞入口路标${start.x},${start.z}` }
  }
  // 挖矿前查镐: 没镐/等级不够停下先做镐, 做不出来就不挖(回主线砍树/挖石补材料)
  async function ensurePickaxeBeforeMine (blockName, gen) {
    let gate = pickaxeGateDecision(bot.inventory.items().map(i => i.name), blockName)
    if (gate.ok) return { ok: true, detail: gate.reason }
    log('[pick-gate] ' + gate.reason)
    try { bot.pathfinder.setGoal(null); bot.clearControlStates() } catch {}
    // 做镐前置补料: 木棍<2先合木棍(有原木先合木板), 不然craft木镐直接报材料不够
    const planksOf = () => bot.inventory.items().filter(i => /_planks$/.test(i.name)).reduce((n, i) => n + i.count, 0)
    if (invCount('stick') < 2) {
      if (planksOf() < 2) {
        const logItem = bot.inventory.items().find(i => /(_log|_wood|_stem|_hyphae)$/.test(i.name))
        if (logItem) { const pr = await impl.craft({ item: logItem.name.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 8 }, gen); log('[pick-gate] 做镐前合木板: ' + pr.detail) }
      }
      if (planksOf() >= 2) { const sr = await impl.craft({ item: 'stick', count: 4 }, gen); log('[pick-gate] 做镐前合木棍: ' + sr.detail) }
    }
    const made = await impl.craft({ item: gate.craftItem, count: 1 }, gen)
    log(`[pick-gate] 先做镐 ${gate.craftItem}: ${made.detail}`)
    gate = pickaxeGateDecision(bot.inventory.items().map(i => i.name), blockName)
    if (!gate.ok) return { ok: false, detail: `${gate.reason}; 做镐结果:${made.detail}; 没镐不挖矿, 先回主线砍树/补材料做镐` }
    return { ok: true, detail: `已先做镐 ${gate.craftItem} 再挖矿` }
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
      const eEnd = bot.players[a.player] && bot.players[a.player].entity
      const dEnd = eEnd ? eEnd.position.distanceTo(pos()) : null
      const followed = dEnd != null && dEnd <= (off.range || 3) + 3
      return { ok: followed, verdict: followed ? 'success' : 'partial',
        detail: `跟随结束(被新技能/停下打断), 结束时距 ${a.player} ${dEnd == null ? '看不见' : dEnd.toFixed(1) + '格'}` }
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
      const wl = collectWhitelistDecision(a.block, a)
      if (!wl.ok) { log('[collect] 白名单拦截: ' + wl.reason); return { ok: false, detail: wl.reason } }
      if (requiredPickTier(a.block) > 0) { // 挖石/矿前查镐, 没镐停下先做镐不空手挖
        const pg = await ensurePickaxeBeforeMine(a.block, gen)
        if (!pg.ok) return { ok: false, detail: pg.detail }
      }
      // 无目的不挖土(2026-12-17乱挖土): 土/草/沙/沙砾只有明确垫块/建筑目的才收集, AI随手collect dirt直接拒
      if (/^(leaf_litter|grass_block|rooted_dirt)$/.test(a.block || '') && !a.playerCommand) {
        log(`[collect] 拦截无目的采集${a.block}: 垃圾不囤(上限${JUNK_CAPS[a.block] || 0}), 专心发育主线`)
        return { ok: false, detail: `无目的不采集${a.block}, 回发育主线` }
      }
      if (/^(dirt|coarse_dirt|sand|red_sand|gravel)$/.test(a.block || '') && !a.purpose && !a.playerCommand) {
        log(`[collect] 拦截无目的挖${a.block}: 没说垫块/建筑用途不挖土, 专心发育主线`)
        return { ok: false, detail: `无目的不挖${a.block}, 回发育主线(砍树/石套/食物/营地/储备)` }
      }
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
      const blacklist = new Set(); const triedMove = new Map() // target->已绕行次数(限2次)
      let protectedLogged=false; let gotoFails=0
      let searchStep = 0; let rounds = 0
      const pickupDrops = async () => {
        for (let t = 0; t < 6 && gen === generation && invCount() - startCount < want; t++) {
          const drops = Object.values(bot.entities || {})
            .filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(pos()) < 24)
            .filter(e => dropWorthPicking(dropItemName(e), invMapSafe()))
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
        { const h = nearestHostile(16)
          const wg = reserveWorkGateDecision({ hp: bot.health, food: bot.food, work: 'collect',
            hostileDist: h ? h.position.distanceTo(pos()) : 999,
            hasEdible: bot.inventory.items().some(i => FOODS.includes(i.name)) })
          if (wg.abort) { log('[collect] ' + wg.reason); break } }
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
          const isStoneBlock = /^(stone|deepslate|cobblestone|granite|diorite|andesite|tuff)$/.test(a.block || '')
          // 石头只移动搜索2方向x16格就换方法(已知矿洞/楼梯下探), 不四方向乱走耗饥饿
          if (searchStep >= (isStoneBlock ? 2 : 4) || digs > 0) break
          const [dx, dz] = searchDirs[searchStep++]
          const p = pos(); const stepLen = isStoneBlock ? 16 : 24
          log(`[skill] 附近没 ${a.block}, 移动搜索第${searchStep}个方向(${stepLen}格)${isStoneBlock ? ', 再没有换矿洞/楼梯下探' : ''}`)
          const mv = await gotoNear(p.x + dx * stepLen, p.y, p.z + dz * stepLen, 2, gen, 45000)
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
            // 隔墙不挖: 绕到露头面正前方站位(限2次), 绕不过拉黑换目标, 不原地反复试
            const spots = digDetourSpots(target, [[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dz]) => {
              const b = bot.blockAt(new Vec3(target.x + dx, target.y, target.z + dz))
              return { dx, dy: 0, dz, name: b ? b.name : 'air' }
            }), pos())
            const tried = triedMove.get(target.toString()) || 0
            const dec = digDetourDecision({ visible: false, triedDetours: tried, hasSpots: spots.length > 0 })
            if (dec.action !== 'detour') { log(`[collect] ${a.block}@${target} ${dec.reason}`); blacklist.add(target.toString()); continue }
            triedMove.set(target.toString(), tried + 1)
            const spot = spots[Math.min(tried, spots.length - 1)]
            log(`[collect] ${a.block}@${target} 隔着方块, ${dec.reason} 站位${spot.x},${spot.y},${spot.z}`)
            await gotoNear(spot.x, spot.y, spot.z, 1, gen, 20000)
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
            if (e.code === 'blocked' && (triedMove.get(target.toString()) || 0) < 2) {
              // digTimeout 射线拦下: 绕到露头面站位再重试, 还不行下轮拉黑换目标
              const spots = digDetourSpots(target, [[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dz]) => {
                const b = bot.blockAt(new Vec3(target.x + dx, target.y, target.z + dz))
                return { dx, dy: 0, dz, name: b ? b.name : 'air' }
              }), pos())
              const tried = triedMove.get(target.toString()) || 0
              if (spots.length) {
                triedMove.set(target.toString(), tried + 1)
                const spot = spots[Math.min(tried, spots.length - 1)]
                log(`[collect] ${a.block}@${target} 隔着方块, 绕到可见面站位${spot.x},${spot.y},${spot.z}再挖`)
                await gotoNear(spot.x, spot.y, spot.z, 1, gen, 20000)
              } else blacklist.add(target.toString())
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

      // collect_stone换方法: 露头石找不到/不够不原地失败, 去已知矿洞入口或楼梯下探挖石
      let stoneFallbackNote = ''
      if (/^(stone|deepslate|cobblestone)$/.test(a.block || '') && invCount() - startCount < want &&
          !a._stoneFallback && gen === generation) {
        const plan = stoneCollectFallbackPlan(loadMemory(), pos(),
          { food: bot.food, hp: bot.health, triedEntrance: !!a._triedEntrance,
            isNight: !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) })
        stoneFallbackNote = plan.reason
        log(`[collect_stone] 露头石不足(${invCount() - startCount}/${want}), 换方法: ${plan.reason}`)
        if (plan.action === 'goto_entrance') {
          const ent = plan.entrance
          const go = await gotoNearXZ(ent.x, ent.z, 2, gen, 180000) // 只定水平: 入口Y与崖边高差13格固定Y算不出路stuck循环(2026-12-18 08:20真机某处)
          log(`[collect_stone] 去已知矿洞入口 ${Math.round(ent.x)},${Math.round(ent.z)} 结果 ok=${go.ok} ${go.detail || ''}`)
          if (go.ok && gen === generation) {
            const remain = want - (invCount() - startCount)
            const r2 = await impl.collect({ ...a, count: remain, _triedEntrance: true }, gen)
            stoneFallbackNote += `; 入口挖石:${r2.detail}`
            if (invCount() - startCount > 0) digs = Math.max(digs, 1)
          } else stoneFallbackNote += `; 去入口失败:${go.detail}`
        } else if (plan.action === 'stair_probe') {
          // 脚下树叶/水面不适合下探就真换平地(11:53卡birch_leaves反复失败): 四方向走8格找实心地面
          const solidBelow = () => { const b = bot.blockAt(pos().floored().offset(0, -1, 0))
            return b && b.boundingBox === 'block' && !/_leaves$|water|lava/.test(b.name) ? b : null }
          if (!solidBelow()) {
            const p0 = pos()
            for (const [dx, dz] of [[8, 0], [-8, 0], [0, 8], [0, -8], [12, 12], [-12, -12]]) {
              if (gen !== generation || solidBelow()) break
              await gotoNearXZ(p0.x + dx, p0.z + dz, 2, gen, 20000).catch(() => {})
            }
            log(`[collect_stone] 换平地结果 脚下${(bot.blockAt(pos().floored().offset(0, -1, 0)) || {}).name || '无'} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}`)
          }
          const below0 = solidBelow()
          if (!below0) {
            stoneFallbackNote += `; 脚下${(bot.blockAt(pos().floored().offset(0, -1, 0)) || {}).name || '无方块'}换平地仍不适合楼梯下探`
            log(`[collect_stone] ${stoneFallbackNote}`)
          } else {
            if (!bot.inventory.items().some(i => /_pickaxe$/.test(i.name))) {
              const made = await impl.craft({ item: 'wooden_pickaxe', count: 1 }, gen)
              log(`[collect_stone] 下探前做木镐: ${made.detail}`)
            }
            const startPos = pos().clone()
            const stair = await digStaircase(Math.floor(pos().y) - 6, gen, newMineCtx(), null, 0)
            log(`[collect_stone] 楼梯下探6级结果 ok=${stair.ok} ${stair.detail}`)
            stoneFallbackNote += `; 楼梯下探:${stair.detail}`
            await pickupNearbyDrops(gen, 16).catch(() => {})
            if (invCount() - startCount > 0) digs = Math.max(digs, 1)
            // 沿楼梯回地面入口, 不留在地下让 hunt 空转
            const back = await gotoNearXZ(startPos.x, startPos.z, 1, gen, 60000) // 回地面只定水平, 固定Y崖边算不出路
            log(`[collect_stone] 下探后回地面入口 ok=${back.ok} ${back.detail || ''} 现位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}`)
            await pickupNearbyDrops(gen, 16).catch(() => {})
            await discardJunk(gen).catch(() => {})
          }
        }
      }
      // 砍树砍全: 主干+3x3树枝原木全扫, 够不着垫高(原木也能垫)砍完, 拆垫捡回, 还剩就报失败不假装砍完
      let treeRemaining = 0; const treeRemainSet = new Set()
      if (/(_log|_wood)$/.test(a.block) && digs > 0 && gen === generation) {
        await pickupDrops().catch(() => {})
        const axeDec = axeBootstrapDecision(invMapSafe())
        if (axeDec.craft) {
          const made = await impl.craft({ item: 'wooden_axe', count: 1 }, gen).catch(e => ({ ok: false, detail: e.message }))
          log(`[collect] ${axeDec.reason}: 木斧合成 ok=${made.ok} ${made.detail || ''}`)
        }
        const cols = treeColsMerge(dugSpots)
        for (const col of cols) {
          const baseY = Math.min(...dugSpots.filter(p2 => p2.x >= col.minX && p2.x <= col.maxX && p2.z >= col.minZ && p2.z <= col.maxZ).map(p2 => p2.y))
          for (let attempt = 0; attempt < 6 && gen === generation; attempt++) {
            const remaining = []
            for (let bx = col.minX - 1; bx <= col.maxX + 1; bx++) for (let bz = col.minZ - 1; bz <= col.maxZ + 1; bz++)
              for (let y = baseY; y <= baseY + 16; y++) {
                const b = bot.blockAt(new Vec3(bx, y, bz))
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
            let dugHigh = 0; let protectedFail = false
            for (const b of remaining) {
              const cur = bot.blockAt(b.position)
              if (cur && /(_log|_wood)$/.test(cur.name) && cur.position.distanceTo(pos()) <= 4.6) {
                try { await equipBestTool(cur); await digTimeout(cur, 'collect_log'); digs++; dugHigh++ } catch (e) { if (/保护区|人造/.test(e.message)) protectedFail = true; log('[collect] 高处原木挖失败 ' + e.message) }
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
            if (protectedFail && !dugHigh) { log('[collect] 原木在保护区/人造区, 整树拉黑换树不循环垫高'); break }
            if (!dugHigh && need > 0 && !placedN && attempt >= 2) break // 多侧都垫不上去才如实报剩余
          }
          // 复查剩余
          for (let bx = col.minX - 1; bx <= col.maxX + 1; bx++) for (let bz = col.minZ - 1; bz <= col.maxZ + 1; bz++)
            for (let y = baseY; y <= baseY + 16; y++) {
              const b = bot.blockAt(new Vec3(bx, y, bz))
              if (b && /(_log|_wood)$/.test(b.name)) treeRemainSet.add(`${bx},${y},${bz}`)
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
          .filter(e => dropWorthPicking(dropItemName(e), invMapSafe()))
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
          bot.setControlState('forward', true); sprintKey()
          await sleep(600); bot.clearControlStates()
        }
        await sleep(250)
      }
      const got = invCount() - startCount
      if (!digs) return { ok: false, detail: `附近找不到 ${a.block}${stoneFallbackNote ? '; 已换方法:' + stoneFallbackNote : ''}` }
      const treeNote = /(_log|_wood)$/.test(a.block) ? (treeRemaining ? ` 整树还剩${treeRemaining}原木未砍完` : ' 整树已砍全无悬空') : ''
      // 到账够数就停不游荡(01:19真机到账48/2因整树剩10判失败,wander夜里摔死48原木全丢):
      // 整树未砍完如实partial, 但主线先用材料合石套保命, 不为悬空原木送命
      return { ok: got >= want,
        verdict: got >= want && !treeRemaining ? 'success' : got > 0 ? 'partial' : 'fail',
        detail: (got >= want ? `收集 ${a.block} 到账${got}/${want}` : `收集 ${a.block} 到账不足 ${got}/${want}(挖了${digs}块掉落没捡全, 按缺口重挖)`) + treeNote + (stoneFallbackNote ? `; 换方法:${stoneFallbackNote}` : '') }
    },
    async mine_system (a, gen) {
      // P0-1 真人矿井: 补给门槛->固定入口->阶梯->主巷分支->只挖暴露面->收工回家
      const ore = a.ore || a.block || 'coal_ore'; const count = a.count || 4
      const pg = await ensurePickaxeBeforeMine(ore, gen) // 挖矿前查镐, 没镐停下先做镐不下井
      if (!pg.ok) return { ok: false, detail: pg.detail }
      const gate = mineSupplyGate(invMap(), { freeSlots: freeSlots(), pickDurabilityPct: pickDurabilityPct() })
      if (!gate.ok) {
        const mem = loadMemory(); const home = (mem.home && mem.home.x != null) ? mem.home : null
        if (home) await gotoNear(home.x, home.y != null ? home.y : pos().y, home.z, 2, gen, 180000)
        return { ok: false, detail: gate.reason }
      }
      const targetY = a.targetY != null ? Math.max(-64, Math.min(200, Math.floor(a.targetY))) : /diamond|redstone/.test(ore) ? -54 : /gold/.test(ore) ? -16 : /iron/.test(ore) ? 16 : /coal/.test(ore) ? 48 : 16
      const mineCtx = newMineCtx(a)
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
      // 入口附近暴露矿先挖(洞穴可见/露天), 不透视; direct=已知入口无露头矿直下矿井
      if (!a.direct) {
        const surface = await impl.collect({ block: ore, count }, gen)
        if (surface.ok) return surface
      }
      if (Math.floor(pos().y) > targetY) {
        const stair = await digStaircase(targetY, gen, mineCtx, ore, count)
        if (!stair.ok) return stair
        log('[mine] ' + stair.detail)
      }
      const r2 = await collectExposedOre(ore, count, gen)
      if (r2.ok) {
        if (/diamond|emerald|gold/.test(ore)) { const back = await returnFromMine(gen, '贵重矿到手'); return { ok: true, detail: r2.detail + '; ' + back.detail } }
        return r2
      }
      return fishboneTunnel(ore, count, gen, { ctx: mineCtx, layerY: targetY, length: a.fishboneLength, branchLen: a.branchLength })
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
          // 旧工作台走不过去不卡死合成(01:26真机熔炉被某处旧台挡住):
          // 放弃复用, 自带/新做一个放脚边用完挖回, 不留第二个
          if (!go.ok && found.position.distanceTo(pos()) > 4) { log(`[craft] 旧工作台${found.position.x},${found.position.y},${found.position.z}走不过去, 自带工作台合成用完挖回`); found = null }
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
            // 先贴身放台(树冠/落叶层下也行), 实在没有才走开找箱子式安全点
            const spot = tableSpotNear(tried) || (i === 0 ? await findSafePlaceSpot(gen, tried) : null)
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
          // 树冠兜底(05:14真机困黑森林树冠, 四周全树叶/原木没一格能放台, 木镐连败8次):
          // 挖一格天然树叶腾位放台, 保护区/人造密集处不挖, 台用完挖回
          if (!found && invCount('crafting_table') > 0) {
            const feet = pos().floored()
            const spots = []
            for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
              if (Math.abs(dx) + Math.abs(dz) < 1) continue
              for (const dy of [0, -1, 1, -2, 2]) spots.push(feet.offset(dx, dy, dz))
            }
            spots.sort((a2, b2) => a2.distanceTo(feet) - b2.distanceTo(feet))
            let leafSeen = 0; let leafProtected = 0
            for (const spot of spots) {
              if (found || gen !== generation) break
              const here = bot.blockAt(spot); const below = bot.blockAt(spot.offset(0, -1, 0))
              if (!here || !/_leaves$/.test(here.name)) continue
              leafSeen++
              if (below && /^(chest|trapped_chest|barrel|lava|flowing_lava)$/.test(below.name)) continue
              if (isProtected(spot, here.name).protected) { leafProtected++; continue }
              try {
                const tool = bot.inventory.items().find(i => /(_sword|shears)$/.test(i.name))
                if (tool) await bot.equip(tool, 'hand')
                await bot.lookAt(spot.offset(0.5, 0.5, 0.5), true)
                await Promise.race([bot.dig(here), sleep(6000)])
              } catch (e) { log(`[craft] 挖树叶腾位失败: ${e.message}`); continue }
              if (!['air', 'cave_air'].includes(blockNameAt(spot) || '')) continue
              const placed = await placeBlockAt(spot, 'crafting_table')
              log(`[craft] 挖树叶腾位放工作台 ${placed.ok ? placed.detail : '失败:' + placed.detail}`)
              if (placed.ok) { found = bot.blockAt(spot); placedTableSpot = spot }
            }
            if (!found) log(`[craft] 挖树叶腾位没成: 周围树叶${leafSeen}格 保护区${leafProtected}格 脚下${blockNameAt(feet.offset(0, -1, 0))}`)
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
      const beforeCount = invCount(a.item)
      try {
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
        const v = verdictCount(count, gained)
        if (gained <= 0) return { ok: false, verdict: 'fail', detail: `合成 ${a.item} 未到账0/${count}(背包无增加), 不报假成功` }
        return { ok: v.ok, verdict: v.verdict,
          detail: v.ok ? `合成 ${a.item} 到账${gained}/${count}` : `合成 ${a.item} 部分到账${gained}/${count}, 还差${count - gained}个材料/重试` }
      } catch (e) {
        if (placedTableSpot) scheduleTableReclaim(placedTableSpot)
        // 已部分到账再抛错(missing ingredient多合一轮, 2026-12-17木板实证): 按到账验收不报假失败
        const gained2 = invCount(a.item) - beforeCount
        if (gained2 > 0) { const v2 = verdictCount(count, gained2); return { ok: v2.ok, verdict: v2.verdict,
          detail: `合成 ${a.item} 到账${gained2}/${count}(后续多合报错已停: ${e.message})` } }
        return { ok: false, detail: '合成失败: ' + e.message }
      }
    },
    async fight (a, gen) {
      const t0 = Date.now(); let following = null; let bestDist = 999; let bestAt = Date.now()
      await equipBestArmor('战斗前'); await equipWeapon()
      while (gen === generation && Date.now() - t0 < 60000) {
        if (bot.health <= adaptive.fleeHp) return impl.flee(a, gen) // 血低撤退保命(死亡阈值)
        const hs = Object.values(bot.entities || {}).filter(e => e && HOSTILES.has(e.name) && e.position && e.position.distanceTo(pos()) <= 16)
          .map(e => ({ name: e.name, dist: e.position.distanceTo(pos()), e }))
        const decision = combatDecision({ hostiles: hs, hp: bot.health, fightMinHp: adaptive.fightMinHp,
          hasSword: bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_sword$/.test(i.name)),
          hasBow: bot.inventory.items().some(i => i.name === 'bow') && bot.inventory.items().some(i => i.name === 'arrow'),
          hasShield: bot.inventory.items().some(i => i.name === 'shield') })
        log(`[fight] 判断 ${decision.act}: ${decision.reason}`)
        if (decision.act === 'none') return { ok: true, verdict: 'noop', detail: '附近16格怪数=0, 无需战斗(未交战)' }
        if (decision.act === 'flee') return impl.flee(a, gen)
        const target = nearestHostile(16)
        if (!target) return { ok: true, verdict: 'success', detail: '附近16格怪数=0, 怪已消失/清完' }
        { const dNow = target.position.distanceTo(pos())
          if (dNow < bestDist - 0.5) { bestDist = dNow; bestAt = Date.now() }
          else if (dNow > 3.5 && Date.now() - bestAt > 8000) { log('[fight] 怪够不着8秒没接近, 撤退不空转'); bot.pathfinder.setGoal(null); return impl.flee(a, gen) } }
        if (decision.act === 'bow') {
          // 苦力怕弓箭风筝: 保持8格以上, 拉弓射, 近了后退不贴身
          const bow = bot.inventory.items().find(i => i.name === 'bow')
          try {
            await bot.equip(bow, 'hand')
            await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true)
            if (target.position.distanceTo(pos()) < 8) { bot.setControlState('back', true); sprintKey(true) /*保命/战斗豁免, 饥饿<=6仍禁*/; await sleep(700); bot.clearControlStates() }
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
          bot.setControlState('forward', true); sprintKey(true) /*保命/战斗豁免, 饥饿<=6仍禁*/; bot.setControlState(zig, true)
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
      const left = Object.values(bot.entities || {}).filter(e => e && HOSTILES.has(e.name) &&
        e.position && e.position.distanceTo(pos()) <= 16)
      const interrupted = gen !== generation
      return { ok: left.length === 0, verdict: left.length === 0 ? 'success' : 'partial',
        detail: left.length === 0
          ? `战斗结束, 附近16格怪数=0 血${Math.round(bot.health)}`
          : `战斗${interrupted ? '被打断' : '超时60秒'}未清完: 附近还剩${left.length}只怪(${[...new Set(left.map(e => e.name))].join(',')}) 血${Math.round(bot.health)}, 不报清完` }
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
      // 没怪不逃: 残血夜里hide分段结束误派flee, 从垫高柱跳下摔到0.5血(01:33真机)
      if (nearestDist() >= 24) {
        log(`[flee] 24格内没怪, 不乱跑跳崖, 原地潜行稳住 血${Math.round(bot.health)}`)
        bot.setControlState('sneak', true); await sleep(2000); bot.clearControlStates()
        return { ok: true, verdict: 'partial', detail: `附近没怪原地潜行不flee乱跑 血${Math.round(bot.health)}饥饿${bot.food}` }
      }
      if (fleeStuck && Date.now() < fleeStuck.until &&
          Math.hypot(pos().x - fleeStuck.x, pos().z - fleeStuck.z) < 4 && nearestDist() >= 6 && bot.health > 8) {
        log(`[flee] 悬崖边卡住冷却中, 最近怪${nearestDist().toFixed(1)}格不贴脸, 潜行躲藏不反复寻路`)
        bot.setControlState('sneak', true); await sleep(2500); bot.clearControlStates()
        return { ok: true, verdict: 'partial', detail: `悬崖边flee卡住冷却躲藏, 最近怪${nearestDist().toFixed(1)}格血${Math.round(bot.health)}, 不反复hopAside摔落` }
      }
      // 远程怪掩体(2026-12-18掠夺者三箭打死: 直线flee在开阔地就是活靶子):
      // 先扫9格内视线被方块挡住的落点躲进去, 没掩体才之字方向撤退; 苦力怕贴脸不躲掩体先拉开
      const rangedEnts = hostiles().filter(e => /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') ||
        /^(bow|crossbow)$/.test((e.heldItem && e.heldItem.name) || ''))
        .sort((x, y) => x.position.distanceTo(pos()) - y.position.distanceTo(pos()))
      const creeperClose = hostiles().some(e => e.name === 'creeper' && e.position.distanceTo(pos()) < 12)
      if (rangedEnts.length && rangedEnts[0].position.distanceTo(pos()) <= 24 && !creeperClose) {
        const shooter = rangedEnts[0]
        const losBlocked = (eye) => {
          const from = shooter.position.offset(0, 1.62, 0)
          const dist = from.distanceTo(eye); const steps = Math.max(2, Math.floor(dist * 2))
          for (let i = 2; i < steps - 1; i++) {
            const p = from.offset((eye.x - from.x) * i / steps, (eye.y - from.y) * i / steps, (eye.z - from.z) * i / steps)
            const b = bot.blockAt(p.floored())
            if (b && b.boundingBox === 'block') return true
          }
          return false
        }
        if (losBlocked(pos().offset(0, 1.62, 0))) {
          log(`[掩体] 已在${shooter.name}视线外, 潜行躲藏不露头`)
          bot.setControlState('sneak', true); await sleep(2500); bot.clearControlStates()
          return { ok: true, verdict: 'partial', detail: `已躲进掩体视线外(${shooter.name}${shooter.position.distanceTo(pos()).toFixed(1)}格) 血${Math.round(bot.health)}` }
        }
        const cands = []
        const feet = pos().floored()
        for (let dx = -9; dx <= 9; dx++) for (let dz = -9; dz <= 9; dz++) {
          const distBot = Math.hypot(dx, dz)
          if (distBot < 2 || distBot > 9) continue
          const cell = feet.offset(dx, 0, dz)
          const land = landingVerdictAt(cell, { maxScan: 8, maxHeightDiff: 2 })
          if (!land.verdict.ok || land.heightDiff == null) continue
          const feetY = feet.y - land.heightDiff
          const fb = bot.blockAt(new Vec3(cell.x, feetY, cell.z))
          const hb = bot.blockAt(new Vec3(cell.x, feetY + 1, cell.z))
          if ((fb && fb.boundingBox === 'block') || (hb && hb.boundingBox === 'block')) continue
          const eye = new Vec3(cell.x + 0.5, feetY + 1.62, cell.z + 0.5)
          if (!losBlocked(eye)) continue
          cands.push({ x: cell.x, y: feetY, z: cell.z, occluded: true, distBot,
            distRanged: shooter.position.distanceTo(eye), heightDiff: land.heightDiff,
            hazard: LANDING_HAZARDS.has(land.landing) || land.landing === 'water' })
        }
        const cover = coverSpotPick(cands)
        if (cover) {
          log(`[掩体] ${shooter.name}${shooter.position.distanceTo(pos()).toFixed(1)}格, 躲到${cover.x},${cover.y},${cover.z}(离我${cover.distBot.toFixed(1)}格视线挡住)`)
          const shield = bot.inventory.items().find(i => i.name === 'shield')
          if (shield) { try { await bot.equip(shield, 'off-hand'); bot.activateItem(true) } catch {} }
          applyMovements(10, true); sprintKey(true)
          try { await gotoNearXZ(cover.x + 0.5, cover.z + 0.5, 1, gen, 7000) } catch {}
          try { bot.deactivateItem(); bot.setControlState('sprint', false) } catch {}
          applyMovements()
          if (gen === generation && bot.health > 0 && losBlocked(pos().offset(0, 1.62, 0))) {
            bot.setControlState('sneak', true); await sleep(2500); bot.clearControlStates()
            return { ok: true, verdict: 'partial', detail: `躲进掩体${cover.x},${cover.y},${cover.z}视线挡住 血${Math.round(hp0)}->${Math.round(bot.health)}` }
          }
          log('[掩体] 没躲到位/视线还通, 转之字撤退')
        } else log(`[掩体] 9格内无掩体, 之字方向撤退躲${shooter.name}箭`)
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
          for (const e of hostiles()) {
            const armed = e.heldItem && /(_sword|_axe|bow|crossbow|trident)$/.test(e.heldItem.name || '')
            score += Math.min(32, Math.hypot(ex - e.position.x, ez - e.position.z)) * (armed ? 6 : 2)
            // 路径本身穿过怪身边也重罚: 只看终点会朝怪跑过去(21:37 flee目标朝持剑僵尸, 被砍10.5)
            for (let d2 = 2; d2 <= 20; d2 += 2) {
              const px = from.x + dx * d2, pz = from.z + dz * d2
              const pd = Math.hypot(px - e.position.x, pz - e.position.z)
              if (pd < 6) score -= (6 - pd) * (armed ? 60 : 25)
            }
          }
          // 无掩体躲远程怪: 方向与射线垂直最难命中(之字), 纯背向直线箭追着打
          for (const e of rangedEnts) {
            const rx = from.x - e.position.x, rz = from.z - e.position.z
            const rl = Math.hypot(rx, rz) || 1
            const dot = (dx * rx + dz * rz) / rl
            score += (1 - Math.abs(dot)) * 60 + dot * 25
          }
          // P1-1 flee优先往家方向(家在64格内): 朝家跑有墙有床有箱子, 不背向乱跑
          const homeF = homeStatus(loadMemory())
          const dangerF = loadMemory().respawnDanger
          const unsafeF = dangerF && dangerF.until > Date.now()
          if (unsafeF) score += Math.min(48, Math.hypot(ex - dangerF.x, ez - dangerF.z)) * 3 // 连杀点是陷阱, flee绝不往回跑
          else if (homeF.hasHome && Math.hypot(homeF.x - from.x, homeF.z - from.z) <= 64) {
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
          const leg = fleeLegPlan({ nearestDist: nearestDist(), hp: bot.health,
            creeperNear: hostiles().some(e => e.name === 'creeper' && e.position.distanceTo(pos()) < 10),
            armedNear: hostiles().some(e => e.heldItem && /(_sword|_axe|bow|crossbow|trident)$/.test(e.heldItem.name || '') && e.position.distanceTo(pos()) < 24) })
          const away = from.offset(best.dx * leg.legDist, 0, best.dz * leg.legDist)
          log(`[flee] 第${legs}段 无坑方向 score=${Math.round(best.score)} 目标 ${Math.round(away.x)},${Math.round(away.z)} 最近怪${nearestDist() === 999 ? '无' : nearestDist().toFixed(1) + '格'} ${leg.reason}`)
          sprintKey(true) /*保命/战斗豁免, 饥饿<=6仍禁*/
          await gotoNearXZ(away.x, away.z, 2, gen, 15000) // 只定水平: 固定Y崖边高差大算不出路反复脱困(00:17真机)
          bot.setControlState('sprint', false)
          if (nearestDist() >= leg.safeDist) break
          await sleep(300)
        }
      } finally {
        try { bot.setControlState('sprint', false) } catch {}
        applyMovements()
      }
      if (gen !== generation || !(bot.health > 0)) return { ok: false, verdict: 'fail', detail: '逃跑中死亡/被取消, 不拿重生位移报逃跑成功' }
      const moved = Math.hypot(pos().x - startPos.x, pos().z - startPos.z)
      const nd = nearestDist()
      const stuckD = fleeStuckDecision({ moved, nearestDist: nd, hp: bot.health })
      if (stuckD.stuck) { fleeStuck = { x: pos().x, z: pos().z, until: Date.now() + stuckD.cooldownMs }; log('[flee] ' + stuckD.reason) }
      const armedStill = hostiles().some(e => e.heldItem && /(_sword|_axe|bow|crossbow|trident)$/.test(e.heldItem.name || ''))
      const safe = armedStill ? nd >= 20 : (nd >= 12 || (nd >= 10 && moved >= 12))
      return { ok: safe,
        detail: safe
          ? `已逃到安全距离: 移动${moved.toFixed(1)}格 最近怪${nd === 999 ? '无' : nd.toFixed(1) + '格'} 血${Math.round(hp0)}->${Math.round(bot.health)}`
          : `逃跑未拉开: 移动${moved.toFixed(1)}格 最近怪${nd.toFixed(1)}格 血${Math.round(bot.health)}, 换方向继续逃/躲` }
    },
    async equip () {
      let worn = await equipBestArmor('指令')
      for (let attempt = 0; attempt < 3; attempt++) {
        const slots0 = bot.inventory.slots || []
        const eq0 = { head: slots0[5], torso: slots0[6], legs: slots0[7], feet: slots0[8], 'off-hand': slots0[45] }
        if (!armorPlan(bot.inventory.items(), eq0, null, bot.registry).length) break
        await sleep(700) // 定时自查可能正占着穿甲, 等它完再补穿没穿上的
        worn = worn.concat(await equipBestArmor('指令重试'))
      }
      const slots = bot.inventory.slots || []
      const equipped = { head: slots[5], torso: slots[6], legs: slots[7], feet: slots[8], 'off-hand': slots[45] }
      const slotText = Object.entries(equipped).map(([k, v]) => `${k}=${v ? v.name : '空'}`).join(' ')
      const stillBetter = armorPlan(bot.inventory.items(), equipped, null, bot.registry)
      if (stillBetter.length) return { ok: false, verdict: worn.length ? 'partial' : 'fail',
        detail: `穿甲未完成: 背包还有更好装备没穿上(${stillBetter.map(x => x.item.name + '->' + x.dest).join(',')}); 装备槽 ${slotText}` }
      return { ok: true, verdict: worn.length ? 'success' : 'noop',
        detail: worn.length ? `已穿上 ${worn.join(',')}; 装备槽 ${slotText}` : `已是最好盔甲无需更换; 装备槽 ${slotText}` }
    },
    async eat () {
      // 饥饿满/饱和度够回血就不吃不浪费, 回血期间干活不傻站拿食物等
      if (bot.food >= 20) return { ok: true, verdict: 'noop', detail: `饥饿已满${bot.food}饱和度${bot.foodSaturation ?? '?'}，不吃东西浪费，边干活边回血` }
      if (bot.food >= 18 && (bot.foodSaturation == null || bot.foodSaturation > 0) && bot.health < 20)
        return { ok: true, verdict: 'noop', detail: `饥饿${bot.food}饱和度${bot.foodSaturation ?? '?'}够自动回血，不吃，边干活边回血` }
      const items = bot.inventory.items().filter(i => FOODS.includes(i.name))
      // 生肉留着烤熟做储备, 不直接吃(生羊肉消失根因); 只有饿到<=6且没别的才吃生肉应急
      const RAW = RAW_MEAT_RE
      // 储备与进食分开: 熟食储备线16不随便吃, 先吃采摘食物/超出储备的熟食; 紧急(饥饿<=6或血<=8)才动储备
      const cookedTotal = items.filter(i => COOKED_RE.test(i.name)).reduce((x, i) => x + i.count, 0)
      const emergency = bot.food <= 12 || bot.health <= 8 || (bot.health < 16 && bot.food < 18) // 饿/残血就吃储备回血, 吃完从食物箱补, 不守储备饿着
      // 牛排时机(默认锁定知识): 饥饿<=12熟牛排/熟猪排回8正好顶满20, 优先吃它不先啃小食物
      const steakFirst = bot.food <= 12 ? (items.find(i => i.name === 'cooked_beef') || items.find(i => i.name === 'cooked_porkchop')) : null
      if (steakFirst) log(`[knowledge] 基础生存·牛排进食: 饥饿${bot.food}<=12吃${steakFirst.name}回8顶满20`)
      const food = steakFirst ||
        items.find(i => !COOKED_RE.test(i.name) && !RAW.test(i.name)) ||
        (cookedTotal > 16 || emergency ? items.find(i => COOKED_RE.test(i.name)) : null) ||
        (bot.food <= 6 ? items.find(i => RAW.test(i.name)) : null) ||
        // 腐肉最后应急: 饿极没别的食物才吃, 不饿死等打猎(2026-12-17血1饥饿5腐肉x4不吃教训)
        (bot.food <= 6 || (bot.health <= 12 && cookedTotal === 0) ? bot.inventory.items().find(i => EMERGENCY_FOODS.includes(i.name)) : null)
      if (!food && cookedTotal > 0 && !emergency) return { ok: false, detail: `熟食${cookedTotal}是储备线16内, 不吃储备; 先采摘/打猎补进食缓冲` }
      if (!food) return { ok: false, detail: '背包里没吃的' }
      const beforeEat = evidenceSnapshot()
      try {
        await bot.equip(food, 'hand'); await bot.consume(); await sleep(400)
        const v = judgeSnapshot(beforeEat, evidenceSnapshot(), { kind: 'food_up' })
        return { ok: v.ok, verdict: v.verdict,
          detail: v.ok ? `吃了 ${food.name}, ${v.evidence}` : `吃 ${food.name} 无证据变化(${v.evidence}), 不报吃成功` }
      }
      catch (e) { return { ok: false, detail: '吃东西失败: ' + e.message } }
    },
    async sleep (a, gen) {
      // 夜里放床睡觉跳夜+设重生点; 全员睡觉才跳夜, 有玩家在线先聊天确认
      if (pos().y < 55) return { ok: false, detail: `地下 y=${Math.round(pos().y)} 不放床不睡觉, 先回地面再睡(防重生点设洞里)` }
      const night = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
      if (!night) return { ok: false, detail: '还没到夜晚, 白天睡不了' }
      const others = Object.keys(bot.players || {}).filter(n => n !== bot.username)
      if (others.length && !a.confirmed) {
        if (Date.now() - (impl._lastSleepAsk || 0) < 600000) log('[sleep] 10分钟内已问过玩家, 不重复问, 回营地床睡觉设重生点')
        else {
        impl._lastSleepAsk = Date.now()
        chatIfPlayers(['天黑了, 我想睡一觉跳夜, 你们睡吗?', '我放床了, 一起睡跳过晚上吧', '夜里怪多, 睡一觉天亮再干活?', '困得眼睛都睁不开了, 一起睡吧'][Math.floor(Math.random() * 4)], { key: 'sleep-ask' })
        const confirmed = await new Promise(resolve => {
          const timer = setTimeout(() => { bot.removeListener('chat', onChat); resolve(false) }, 8000)
          function onChat (user, msg) {
            if (user === bot.username) return
            if (/(睡|好|可以|ok|yes|跳夜)/i.test(String(msg))) { clearTimeout(timer); bot.removeListener('chat', onChat); resolve(true) }
          }
          bot.on('chat', onChat)
        })
        if (!confirmed) log(`[sleep] 有玩家在线(${others.join(',')})未确认跳夜, 仍回营地床睡觉设重生点(没全员睡不跳夜算部分完成)`)
        }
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
      // 营地床优先于野床/凑羊毛: 已知坐标直奔床边验实块; 只知营地不知床就先回营地扫24格识别落盘
      const campS = campPlaceOf(loadMemory())
      const campBedS = campBedOf(loadMemory())
      if (campS && !a.atCamp) {
        const campDistS = Math.hypot(campS.x - pos().x, campS.z - pos().z)
        if (campBedS && campDistS <= 256) {
          log(`[sleep] 夜里回营地已知床 ${campBedS.x},${campBedS.y},${campBedS.z} 距营地${Math.round(campDistS)}格, 不问羊毛`)
          const goBed = await gotoNearXZ(campBedS.x, campBedS.z, 2, gen, 180000)
          if (goBed.ok || Math.hypot(campBedS.x - pos().x, campBedS.z - pos().z) <= 24) bed = await scanCampBed(campS)
          if (!bed) log('[sleep] 回到营地床附近没扫到床实块, 记忆可能过期, 再按附近床/背包床处理')
        } else if (!campBedS && campDistS > 24 && campDistS <= 192) {
          log(`[sleep] 夜里先回营地扫床距${Math.round(campDistS)}格, 营地有床就睡营地床不野外凑羊毛`)
          const goCamp = await gotoNearXZ(campS.x, campS.z, 2, gen, 180000)
          if (goCamp.ok || Math.hypot(campS.x - pos().x, campS.z - pos().z) <= 32) bed = await scanCampBed(campS)
        } else if (!campBedS && campDistS <= 24) {
          bed = await scanCampBed(campS)
        }
      }
      if (homeS.bed && !bed) {
        const hb = bot.blockAt(new Vec3(homeS.bed.x, homeS.bed.y, homeS.bed.z))
        if (hb && /_bed$/.test(hb.name)) bed = hb
      }
      if (!bed) bed = bot.findBlock({ matching: b => b && b.name && b.name.endsWith('_bed') && b.position && b.position.y >= 55, maxDistance: 32 })
      if (bed) rememberCampBedIfNear(bed)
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
        if (rememberCampBedIfNear(bed)) placedWildBed = null // 在营地放的床就是营地床, 睡完不拆, 记坐标以后回营地睡
        else {
          placedWildBed = bed.position.clone ? bed.position.clone() : bed.position // 野外临时床睡完拆掉带走, 不覆盖家的重生点
          const memW = loadMemory(); memW.wildBed = { x: bed.position.x, y: bed.position.y, z: bed.position.z, at: Date.now() }; saveMemory(memW) // 中断/重启后也能回来回收
        }
      }
      const go = await gotoNear(bed.position.x, bed.position.y, bed.position.z, 2, gen, 60000)
      if (!go.ok) return { ok: false, detail: '走不到床边: ' + go.detail }
      try {
        const before = bot.time.timeOfDay
        await bot.sleep(bed)
        if (!rememberCampBedIfNear(bed)) {
          const mem = loadMemory()
          if (!Array.isArray(mem.places)) mem.places = []
          const note = `y=${bed.position.y}; 床/重生点, 睡觉跳夜`
          const old = mem.places.find(x => x && x.name === '床/重生点')
          if (old) Object.assign(old, { x: bed.position.x, y: bed.position.y, z: bed.position.z, note, category: 'bed', at: new Date().toISOString() })
          else mem.places.push({ name: '床/重生点', x: bed.position.x, y: bed.position.y, z: bed.position.z, note, category: 'bed', at: new Date().toISOString() })
          saveMemory(mem)
        }
        // 等天亮/跳夜完成, 最多等5分钟; 没跳夜就起床躲着不躺着送
        globalThis.__bbSleepAttemptAt = Date.now()
        const t0 = Date.now(); let waitD = sleepWaitDecision({ othersOnline: others.length > 0, timeOfDay: before, elapsedMs: 0 })
        while (gen === generation && !waitD.done) {
          await sleep(2000)
          waitD = sleepWaitDecision({ othersOnline: others.length > 0, timeOfDay: bot.time ? bot.time.timeOfDay : null, elapsedMs: Date.now() - t0 })
        }
        const tod = bot.time ? bot.time.timeOfDay : 0
        const skipped = waitD.skipped
        if (!skipped) try { await bot.wake() } catch {}
        if (placedWildBed) await reclaimWildBed(placedWildBed, gen)
        // 验收分开报: 重生点(睡下即设)/真跳夜/玩家在线夜里安全(起床夜班)
        return { ok: skipped, verdict: skipped ? 'success' : 'partial', respawnSet: true, skipped, othersOnline: others.length > 0, detail: skipped
          ? `重生点已设+真跳夜成功(timeOfDay ${before}->${tod})`
          : `重生点已设(已睡下), 未跳夜: ${waitD.reason}; 玩家在线=${others.length > 0}, 起床回庇护所/营地夜班保命` }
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
          try {
            await digTimeout(bot.blockAt(new Vec3(b.x, b.y, b.z)), 'repair')
            await sleep(250)
            const afterBlk = bot.blockAt(new Vec3(b.x, b.y, b.z))
            if (!afterBlk || afterBlk.name === 'air') removed++ // 挖后实查变空气才计数
          } catch {}
        }
        const remainBlocks = (sh.blocks || []).filter(b => {
          const blk = bot.blockAt(new Vec3(b.x, b.y, b.z))
          return blk && blk.name !== 'air'
        }).length
        await pickupNearbyDrops(gen)
        const mem = loadMemory()
        const target = (mem.shelters || []).find(x => x && x.atMs === sh.atMs)
        if (target) target.dismantled = true
        saveMemory(mem)
        return { ok: remainBlocks === 0 && removed > 0,
          verdict: remainBlocks === 0 && removed > 0 ? 'success' : removed > 0 ? 'partial' : 'fail',
          detail: `临时遮挡拆除实查: 已变空气${removed}块, 登记块还剩${remainBlocks}块` }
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
      let placed = 0; let placedNew = 0; let existingBlocks = 0; const placedBlocks = []
      for (const [dx, dy, dz, mat] of plan) {
        if (gen !== generation || !mat) continue
        const target = base.offset(dx, dy, dz)
        const existing = bot.blockAt(target)
        if (existing && existing.name !== 'air') { placed++; existingBlocks++; continue }
        const ref = bot.blockAt(target.offset(0, -1, 0))
        if (!ref || ref.name === 'air') continue
        try {
          const item = bot.inventory.items().find(i => i.name === mat.name)
          if (!item) continue
          await bot.equip(item, 'hand'); await bot.placeBlock(ref, new Vec3(0, 1, 0)); await sleep(200)
          const placedBlk = bot.blockAt(target)
          if (placedBlk && placedBlk.name !== 'air') { // 放后实查有实块才计数, 不拿放置指令自评
            placed++; placedNew++
            placedBlocks.push({ x: target.x, y: target.y, z: target.z })
          }
        } catch {}
      }
      if (gate.temporary) {
        const mem = loadMemory()
        if (!Array.isArray(mem.shelters)) mem.shelters = []
        mem.shelters.push({ x: base.x, y: base.y, z: base.z, atMs: Date.now(), blocks: placedBlocks.slice(0, 200), dismantled: false })
        saveMemory(mem)
        return { ok: placed > 20, verdict: placed >= plan.length ? 'success' : placed > 20 ? 'partial' : 'fail',
          detail: `临时遮挡实块${placed}/${plan.length}(新放实查${placedNew} 已有${existingBlocks})已登记坐标(不算家, 未标记home; build dismantle可拆除回收)` }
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
      return { ok: true, detail: `固定家完工 ${base.x},${base.y},${base.z}: 石地基+原木柱+木板墙+玻璃窗+斜屋顶屋檐+门廊, 结构实块${placed}/${plan.length}(新放实查${placedNew} 已有${existingBlocks}), 门/床/箱/熔炉/工作台/火把${torches}齐全, 已标记home(door/bed坐标已存)` }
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
      if (Date.now() - (globalThis.__bbLeafAt || 0) < 1800000) forageTried.add('oak_leaves') // 跨hunt轮次树叶30分钟冷却
      const hasCoreKit = (invCount('stone_pickaxe') > 0 || bot.inventory.items().some(i => /^(iron|diamond|netherite)_pickaxe$/.test(i.name))) &&
        (invCount('stone_sword') > 0 || bot.inventory.items().some(i => /^(iron|diamond|netherite)_sword$/.test(i.name)))
      // 木镐不是武器(23:23只有木镐+木板1空手追牛): 有剑/斧或能现做木剑才算木套
      const planksNow = aggregateItems(bot.inventory.items()).filter(i => /_planks$/.test(i.name)).reduce((x, i) => x + i.count, 0)
      const logsNow = aggregateItems(bot.inventory.items()).filter(i => /(_log|_wood|_stem|_hyphae)$/.test(i.name)).reduce((x, i) => x + i.count, 0)
      const hasWoodKit = bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name)) ||
        logsNow >= 1 || (planksNow >= 2 && invCount('stick') >= 1) || planksNow >= 4
      const preyNearNow = () => Object.values(bot.entities || {}).some(e => e && e.position &&
        (needWool ? e.name === 'sheep' : ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name)) &&
        Math.abs(e.position.y - pos().y) <= 12 && e.position.distanceTo(pos()) <= 24)
      const missingAxe = !bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_axe$/.test(i.name))
      const missingShovel = !bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_shovel$/.test(i.name))
      const missingStoneTools = (missingAxe ? 1 : 0) + (missingShovel ? 1 : 0)
      const stoneKitCraftable = hasCoreKit && missingStoneTools > 0 &&
        invCount('cobblestone') >= (missingAxe ? 3 : 0) + (missingShovel ? 1 : 0) &&
        invCount('stick') + Math.floor(planksNow / 2) * 4 + logsNow * 8 >= missingStoneTools * 2
      const gate = huntGateDecision({ food: bot.food, hp: bot.health, hasCoreKit, hasWoodKit, force: a.force,
        huntZeroStreak: huntZeroStreakNow(), stoneKitCraftable, fromDevelop: !!a.fromDevelop,
        nightHidePreserve: hasCoreKit && !missingAxe && !missingShovel && cookedNow() === 0 && huntZeroStreakNow() >= 1,
        isNight: !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000), preyNear: preyNearNow() })
      if (!gate.allow) { // 空背包没工具先develop; 有木工具饥饿<=14食物优先不等石套(11:49死循环)
        log('[hunt] ' + gate.reason)
        if (a.fromDevelop) return { ok: false, detail: '核心件不齐且已在develop内, 不嵌套死循环, 回develop补核心件' }
        return impl.develop({ target: 'stone', minutes: 3 }, gen)
      }
      // 没武器不空手打猎: 有木板先做木剑+木镐(必要工具), 再打猎/挖石做熔炉
      if (!bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name))) {
        const logItem = aggregateItems(bot.inventory.items()).find(i => /(_log|_wood|_stem|_hyphae)$/.test(i.name))
        if (logItem) await impl.craft({ item: logItem.name.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'), count: 4 }, gen)
        if (invCount('stick') < 1) await impl.craft({ item: 'stick', count: 4 }, gen)
        const r = await impl.craft({ item: 'wooden_sword', count: 1 }, gen); notes.push('做木剑:' + r.detail)
        if (!bot.inventory.items().some(i => /_(sword|axe)$/.test(i.name)) && bot.food > 6) {
          log('[hunt] 没武器且做不出木剑, 不空手打猎, 转develop砍树/挖石补武器')
          if (a.fromDevelop) return { ok: false, detail: '没武器做不出木剑, 回develop补武器不空手打猎' }
          return impl.develop({ target: 'stone', minutes: 3 }, gen)
        }
      }
      if (!bot.inventory.items().some(i => /_pickaxe$/.test(i.name))) {
        const r = await impl.craft({ item: 'wooden_pickaxe', count: 1 }, gen); notes.push('做木镐:' + r.detail)
      }
      await discardJunk(gen).catch(() => {}) // leaf_litter46/dirt超量先丢, 不占背包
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
        for (const crop of ['sweet_berry_bush', 'carrots', 'potatoes', 'wheat', 'beetroots', 'kelp', 'oak_leaves']) { // 树叶最后且只紧急限量采苹果
          if (gen !== generation || cookedNow() >= targetCooked) break
          if (forageTried.has(crop)) continue; forageTried.add(crop)
          let leafLimit = 0
          const cid = bot.registry.blocksByName[crop] && bot.registry.blocksByName[crop].id
          if (cid == null) continue
          // hunt零收获>=3轮换食物来源: 浆果/作物搜索48->96格(树叶仍12格限量, 不乱砍叶)
          const cropRadius = crop === 'oak_leaves' ? 12 : (huntZeroStreakNow() >= 3 ? 96 : 48)
          const found = bot.findBlocks({ matching: cid, maxDistance: cropRadius, count: 1 })
          if (!found.length) continue
          if (crop === 'oak_leaves') {
            const d = leafForageDecision({ food: bot.food, hp: bot.health, cooked: cookedNow(),
              raw: rawNames.reduce((n, r) => n + invCount(r), 0), apples: invCount('apple'),
              hasEdible: bot.inventory.items().some(i => FOODS.includes(i.name)),
              nearestLeafDist: found[0].distanceTo(pos()),
              msSinceLeaf: globalThis.__bbLeafAt ? Date.now() - globalThis.__bbLeafAt : null })
            log('[hunt] 树叶采苹果判定: ' + d.reason)
            if (!d.ok) continue
            leafLimit = d.limit; globalThis.__bbLeafAt = Date.now()
          }
          const before = invMap()
          const r = await impl.collect({ block: crop, count: crop === 'oak_leaves' ? leafLimit : 16 }, gen)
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
          const fishBefore = invMap()
          await Promise.race([bot.fish(), sleep(45000).then(() => { throw new Error('钓鱼超时') })])
          await sleep(600)
          const fishGain = invDiff(fishBefore, invMap()).gained
          if (!Object.keys(fishGain).length) { notes.push('钓鱼无到账(背包无增加)'); return false }
          notes.push('钓鱼到账' + Object.entries(fishGain).map(([k, v]) => `${k}x${v}`).join(','))
          await cookRaw(); return true
        } catch (e) { notes.push('钓鱼失败:' + e.message); return false }
      }
      // 系统搜索: 候选点绕当前位置生成+已搜区域跨轮次记忆20分钟, 选最近未搜点分段步行,
      // 途中出现猎物立刻中断寻路去打; 不固定Y、不一口气走90格(2026-12-17饥饿5->2饿死实证)
      if (!Array.isArray(globalThis.__bbHuntVisited)) globalThis.__bbHuntVisited = []
      globalThis.__bbHuntVisited = globalThis.__bbHuntVisited.filter(v => Date.now() - v.at < 1200000)
      const visited = globalThis.__bbHuntVisited
      const markVisited = (x, z) => { if (!visited.some(v => Math.hypot(v.x - x, v.z - z) < 12)) visited.push({ x, z, at: Date.now() }) }
      const memCamp = loadMemory()
      const campPos = (memCamp.places || []).find(p => p && p.category === 'survival_base') ||
        (memCamp.home && memCamp.home.x != null ? memCamp.home : null) ||
        (memCamp.places || []).find(p => p && ['base', 'home'].includes(p.category)) || null
      const preyNear = () => Object.values(bot.entities || {}).some(e => e && e.position &&
        (needWool ? e.name === 'sheep' : ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name)) &&
        !preyBlacklist.has(e.id) && Math.abs(e.position.y - pos().y) <= 12 && e.position.distanceTo(pos()) < 44 &&
        huntPreyAllowed(pos(), e.position, campPos, bot.food <= 6 ? 96 : 128))
      let searchIdx = 0; let campFails = 0
      async function walkSearch (tx, tz, why, maxStep = 32) {
        markVisited(pos().x, pos().z)
        const step = huntStepTarget(pos(), { x: tx, z: tz }, maxStep)
        log(`[hunt] ${why} -> ${Math.round(tx)},${Math.round(tz)} 本段步行到${Math.round(step.x)},${Math.round(step.z)} 途中见猎物立刻停`)
        applyMovements(10, true, false, false, { noSprint: true }) // 搜索真步行不疾跑省饱食度 + safe限下落1格防摔
        const go = await gotoNearXZ(step.x, step.z, 3, gen, 45000, { shouldStop: preyNear, noSprint: true })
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
        { // 记猎物目击点: 下次优先回有猎物平原, 不在营地山地无猎区漂移
          const seen = Object.values(bot.entities || {}).filter(e => e && e.position &&
            ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name) && e.position.distanceTo(pos()) < 56)
          if (seen.length && Date.now() - (globalThis.__bbPreySpotAt || 0) > 60000) {
            globalThis.__bbPreySpotAt = Date.now()
            const mem = loadMemory(); const spots = Array.isArray(mem.preySpots) ? mem.preySpots : []
            const cx = Math.round(seen.reduce((s, e) => s + e.position.x, 0) / seen.length)
            const cz = Math.round(seen.reduce((s, e) => s + e.position.z, 0) / seen.length)
            const old = spots.find(s => Math.hypot(s.x - cx, s.z - cz) < 32)
            if (old) { old.x = cx; old.z = cz; old.count = Math.max(old.count || 1, seen.length); old.at = Date.now() }
            else spots.push({ x: cx, z: cz, count: seen.length, at: Date.now() })
            mem.preySpots = spots.slice(-8); saveMemory(mem)
            log(`[hunt] 记猎物目击点 ${cx},${cz} 共${seen.length}只, 下次优先回猎区`)
          }
        }
        const prey = Object.values(bot.entities || {})
          .filter(e => e && e.position && (needWool ? e.name === 'sheep' : ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name)) &&
            !preyBlacklist.has(e.id) && Math.abs(e.position.y - pos().y) <= 12 &&
            e.position.distanceTo(pos()) < 56 && huntPreyAllowed(pos(), e.position, campPos,
              bot.food <= 6 ? 96 : (bot.health >= 16 && !(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) ? 192 : 128)))
          .sort((x, y) => { const rank = n => wool < 3 && n === 'sheep' ? 0 : n === 'cow' ? 1 : n === 'pig' ? 2 : n === 'sheep' ? 3 : 4; return rank(x.name) - rank(y.name) || x.position.distanceTo(pos()) - y.position.distanceTo(pos()) })[0]
        if (prey) {
          log(`[hunt] 目标${prey.name}${prey.name === 'sheep' && wool < 3 ? '(剪羊毛/打羊做床)' : '(打猎食物)'}`)
          const shears = bot.inventory.items().find(i => i.name === 'shears')
          if (prey.name === 'sheep' && wool < 3 && shears) {
            await gotoNear(prey.position.x, prey.position.y, prey.position.z, 1, gen, 15000)
            try {
              const woolBefore = aggregateItems(bot.inventory.items()).filter(i => /_wool$/.test(i.name)).reduce((x, i) => x + i.count, 0)
              await bot.equip(shears, 'hand'); await bot.useOn(prey); await sleep(900)
              await pickupNearbyDrops(gen, 8).catch(() => {})
              const woolAfter = aggregateItems(bot.inventory.items()).filter(i => /_wool$/.test(i.name)).reduce((x, i) => x + i.count, 0)
              notes.push(woolAfter > woolBefore ? `剪羊毛到账+${woolAfter - woolBefore}` : '剪羊毛无到账(羊毛没捡到)')
              continue
            } catch {}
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
              await critAttack(cur, { knockOffLedge: false, crowded: false }) // 打猎求伤害跳劈, 不击退推远猎物(崖边保命仍击退)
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
        // 夜里没石核心件: 手边猎物打完/跑掉就收工躲藏, 不采植物/农场/钓鱼/步行搜索远漂
        if (bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000 &&
            bot.food > 6 && !hasCoreKit && !preyNearNow()) {
          notes.push('夜里没石核心件且猎物不在手边, 停止远搜先躲藏天亮再猎')
          break
        }
        if (!needWool && huntZeroStreakNow() >= 2 && await fishOnce()) continue // hunt两轮零收获换源: 先钓鱼不空猎(DeepSeek评审)
        if (!needWool && await foragePlants()) continue // 凑床不采树叶浆果, 只找羊
        // 农场: 收成熟作物补种+繁殖, 有收获就继续
        const farmR = needWool ? { ok: false, detail: '凑床跳过农场' } : await impl.farm({}, gen).catch(e => ({ ok: false, detail: e.message }))
        if (farmR.ok) { notes.push('农场:' + farmR.detail); await cookRaw(); continue }
        if (!needWool && await fishOnce()) continue
        // hunt拴绳: 紧急<=4段/营地96格, 非紧急<=8段/营地128格; 超限回营地或停搜索交主线,
        // 不清已搜记忆扩大搜索, 不越走越远(11:39搜索12/14段远离营地摔血教训)
        {
          const plan = huntEmergencyPlan({ food: bot.food, hp: bot.health, pos: pos(),
            camp: campPos, anchor, searchIdx, hasCoreKit,
            huntZeroStreak: huntZeroStreakNow(),
            timeOfDay: bot.time ? bot.time.timeOfDay : null,
            knownPreySpot: !!(loadMemory().preySpots || []).length,
            isNight: !!(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) })
          if (plan.action !== 'search') {
            log(`[hunt] ${plan.reason} 熟食${cookedNow()}/${targetCooked} 血${Math.round(bot.health)} 饥饿${bot.food}`)
            notes.push(plan.reason)
            if (plan.action === 'return_camp' && campPos) {
              const go = await walkSearch(campPos.x, campPos.z,
                `${plan.reason}, 步行回营地找食/取箱`, bot.food <= 6 ? 24 : 32)
              if (!go.ok && !go.interrupted) campFails++
              // 回营地一段后若已到营地附近或回营失败2次, 结束本轮hunt交develop(取箱/营地闭环)
              if (Math.hypot(campPos.x - pos().x, campPos.z - pos().z) <= 24 || campFails >= 2) break
              searchIdx = plan.maxSegments // 保持到上限状态, 下轮继续回营地不恢复外搜
              continue
            }
            break // stop_search: 交主线决策, 不原地等死也不扩大搜索
          }
          searchIdx++
          const emergency = bot.food <= 6
          const maxStep = emergency ? 24 : 32
          // 回营地优先: 紧急且离营地>24先朝营地搜, 营地方向走不到2次才在拴绳内换区域
          if (emergency && campPos && campFails < 2 &&
              Math.hypot(campPos.x - pos().x, campPos.z - pos().z) > 24) {
            notes.push(`饥饿紧急步行回营地方向找食物第${searchIdx}/${plan.maxSegments}段`)
            const go = await walkSearch(campPos.x, campPos.z,
              `饥饿${bot.food}紧急附近无食物, 步行回营地方向找食物第${searchIdx}/${plan.maxSegments}段`, maxStep)
            if (!go.ok && !go.interrupted) campFails++
            continue
          }
          if (await collectDueFurnace()) continue
          const spot = !emergency ? huntPreySpotPick(loadMemory().preySpots || [], pos(), campPos, visited, Date.now(), { maxCampDist: plan.maxCampDist, maxSpotDist: plan.explore && plan.explore.explore ? 256 : bot.food <= 12 ? 64 : bot.food < 18 ? 96 : 192 }) : null // 饥饿<18不追180格旧猎区烧粮
          if (spot) {
            notes.push(`回已知猎区${spot.x},${spot.z}`)
            await walkSearch(spot.x, spot.z,
              `回已知猎物目击点${spot.x},${spot.z}(曾见${spot.count || 1}只)打猎烤肉凑羊毛, 不在无猎区漂移`, maxStep)
            continue
          }
          const pick = huntSearchPick(
            huntSearchCandidates(plan.explore && plan.explore.explore && campPos ? campPos : pos(),
              plan.explore ? plan.explore.radii : undefined),
            pos(), visited, Date.now(),
            { camp: campPos, maxCampDist: plan.maxCampDist, anchor, maxAnchorDist: plan.maxCampDist,
              explore: !!(plan.explore && plan.explore.explore) })
          if (!pick) {
            log(`[hunt] 拴绳${plan.maxCampDist}格内未搜区域已走完, ${campPos ? '回营地' : '停搜索交主线'}, 不清记忆扩大搜索`)
            notes.push('拴绳内搜完回营地/停搜索')
            if (campPos && Math.hypot(campPos.x - pos().x, campPos.z - pos().z) > 24) {
              await walkSearch(campPos.x, campPos.z, '拴绳内搜完, 步行回营地找食/取箱', maxStep)
            }
            break
          }
          notes.push(`${emergency ? '饥饿紧急' : '系统'}步行搜索第${searchIdx}/${plan.maxSegments}段`)
          await walkSearch(pick.x, pick.z,
            `${emergency ? `饥饿${bot.food}紧急附近无食物, ` : ''}步行搜索第${searchIdx}/${plan.maxSegments}段 熟食${cookedNow()}/${targetCooked}`, maxStep)
          continue
        }
      }
      await collectDueFurnace()
      await cookRaw(true)
      if ((bot.food < 14 || bot.health < 16) && bot.inventory.items().some(i => FOODS.includes(i.name))) {
        await impl.eat({}, gen)
      }
      const cooked = cookedNow()
      // 跨轮次零收获记账: 打到猎/采到植物/熟食到账清零, 全零累计供门禁换挖石
      if (killed > 0 || foraged > 0 || cooked > 0) setHuntZeroStreak(0)
      else if (gen === generation) setHuntZeroStreak(huntZeroStreakNow() + 1) // 被保命打断gen失效不记零收获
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
        // 放不下换点重试(2026-12-18 06:45真机: 同一点某处服务器拒放连败6次原地退避)
        const triedSpots = new Set(); let placed = null; let spot = null
        for (let attempt = 0; attempt < 3 && gen === generation; attempt++) {
          spot = await findSafePlaceSpot(gen, triedSpots)
          if (!spot) break
          triedSpots.add(`${spot.x},${spot.y},${spot.z}`)
          placed = await placeBlockAt(spot, 'furnace')
          if (placed.ok) break
          log(`[smelt] 熔炉放不下(${placed.detail}), 换点重试${attempt + 1}/3`)
          await gotoNear(pos().x + 4, pos().y, pos().z + 4, 2, gen, 15000).catch(() => {})
        }
        if (!spot) return { ok: false, detail: '找不到安全地点放熔炉' }
        if (!placed || !placed.ok) return { ok: false, detail: '熔炉放不下: ' + (placed && placed.detail) }
        furnaceBlock = bot.blockAt(spot)
        placedFurnaceSpot = spot
        log(`[smelt] 熔炉放在 ${spot.x},${spot.y},${spot.z}`)
      }
      await gotoNear(furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 2, gen, 30000)
      const findFuel = () => bot.inventory.items().find(i => ['coal', 'charcoal'].includes(i.name)) ||
        bot.inventory.items().find(i => /_planks$/.test(i.name) || /(_log|_wood|_stem|_hyphae)$/.test(i.name)) ||
        bot.inventory.items().find(i => i.name === 'stick')
      let fuelItem = findFuel()
      if (!fuelItem) {
        // 没燃料自备不报错空转: 附近有煤挖煤, 否则砍原木, 补到再开炉
        const coalBlk = bot.findBlock({ matching: b => b && /^(coal_ore|deepslate_coal_ore)$/.test(b.name || ''), maxDistance: 24 })
        const logBlk = bot.findBlock({ matching: b => b && /(_log|_wood)$/.test(b.name || ''), maxDistance: 32 })
        log(`[smelt] 没燃料, 自备燃料: ${coalBlk ? '挖附近煤' : logBlk ? '砍' + logBlk.name : '附近没煤没树'}`)
        try {
          if (coalBlk && bot.inventory.items().some(i => /_pickaxe$/.test(i.name))) await impl.collect({ block: coalBlk.name, count: 2 }, gen)
          else if (logBlk) await impl.collect({ block: logBlk.name, count: 2 }, gen)
        } catch (e) { log('[smelt] 自备燃料失败: ' + e.message) }
        fuelItem = findFuel()
        if (fuelItem) await gotoNear(furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 2, gen, 30000)
      }
      if (!fuelItem) {
        if (placedFurnaceSpot) await reclaimBlock(placedFurnaceSpot, 'furnace')
        return { ok: false, detail: '没燃料(煤/木炭/木板/原木/木棍)且附近没煤没树, 先砍树补燃料' }
      }
      let win = null
      try {
        win = await bot.openFurnace(furnaceBlock)
        const inputType = bot.registry.itemsByName[inputName].id
        await win.putInput(inputType, null, count)
        const invObj = {}; for (const i of bot.inventory.items()) invObj[i.name] = (invObj[i.name] || 0) + i.count
        const fp = fuelPlan(invObj, count)
        for (const f of fp.plan) { const it = bot.inventory.items().find(i => i.name === f.name); if (it) await win.putFuel(it.type, null, f.count) }
        log(`[smelt] 冶炼 ${inputName}x${count}, 燃料 ${fp.plan.map(f => f.name + 'x' + f.count).join('+')} 能烧${fp.capacity}件${fp.enough ? '' : '(燃料不够, 取炉时补燃料)'}, 等出炉`)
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
              await impl.organize({}, gen) // 只在炉边整理, 不砍整树走远忘炉(2026-12-17真机砍树2分钟炉子被放弃)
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
        const outName = out2 ? out2.name : null
        const invBeforeTake = outName ? invCount(outName) : 0
        if (done) { try { const taken = await win.takeOutput(); got = taken ? taken.count : 0 } catch {} }
        await closeChestWindow(win); win = null; await sleep(300)
        const invGain = outName ? invCount(outName) - invBeforeTake : 0
        if (done) { const memF = loadMemory(); memF.furnaces = (memF.furnaces || []).filter(f => !(f.x === furnaceBlock.position.x && f.y === furnaceBlock.position.y && f.z === furnaceBlock.position.z)); saveMemory(memF) }
        if (done && placedFurnaceSpot) await reclaimBlock(placedFurnaceSpot, 'furnace')
        if (!done) return { ok: false, detail: `冶炼 ${inputName}x${count} 还没烧完(出炉${out2 ? out2.count : 0}), 熔炉留着不挖, 之后回来取; 生肉不吃等熟肉` }
        const vSmelt = verdictCount(count, Math.min(got, invGain))
        return { ok: vSmelt.ok, verdict: vSmelt.verdict,
          detail: `冶炼 ${inputName}x${count} 出炉取出${got}个 背包${outName || '成品'}到账+${invGain}/${count}${vSmelt.ok ? ' 才回收熔炉' : ' 未达标不报冶炼完成'}, 饥饿${bot.food} 血量${Math.round(bot.health)}` }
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
      if (!rec) return { ok: true, verdict: 'noop', detail: '到期熔炉数=0, 无需专程取(旧炉顺路再取, 不为1块肉跑远)' }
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
          if (!fuelNow) { const f = bot.inventory.items().find(i => ['coal','charcoal'].includes(i.name)) || bot.inventory.items().find(i => /_planks$/.test(i.name) || /(_log|_wood|_stem|_hyphae)$/.test(i.name)) || bot.inventory.items().find(i => i.name === 'stick')
            if (f) { try { await win.putFuel(f.type, null, Math.min(f.count, fuelCountFor(f.name, inp.count))); log('[smelt] 取炉发现熄火, 补燃料' + f.name) } catch {} } }
          // 还没烧完: 更新预计完成时间, 继续干别的到时再来, 不守不挖
          const m2 = loadMemory(); upsertFurnace(m2, { ...rec, count: inp.count, readyAt: Date.now() + inp.count * 10000 + 3000 }); saveMemory(m2)
          await closeChestWindow(win)
          return { ok: false, detail: `熔炉${rec.item}还没烧完剩${inp.count}, 已记新时间约${inp.count * 10}秒后回来取, 不守炉` }
        }
        let got = 0
        const outName2 = out ? out.name : null
        const invBeforeTake2 = outName2 ? invCount(outName2) : 0
        if (out && out.count > 0) { const taken = await win.takeOutput(); got = taken ? taken.count : 0 }
        await closeChestWindow(win); win = null; await sleep(300)
        const invGain2 = outName2 ? invCount(outName2) - invBeforeTake2 : 0
        const m2 = loadMemory(); m2.furnaces = (m2.furnaces || []).filter(f => !(f.x === rec.x && f.y === rec.y && f.z === rec.z)); saveMemory(m2)
        if (rec.placed) await reclaimBlock(new Vec3(rec.x, rec.y, rec.z), 'furnace')
        log(`[smelt] 回来取熔炉 ${rec.item} 成品取出${got}个 背包到账+${invGain2}, 记忆已清`)
        return { ok: got > 0 && invGain2 > 0, verdict: got > 0 && invGain2 > 0 ? 'success' : 'fail',
          detail: got > 0 && invGain2 > 0
            ? `熔炉到时回来取了 ${rec.item} 成品${got}个 背包${outName2}到账+${invGain2}${rec.placed ? ', 空炉挖回' : ''}`
            : `熔炉 ${rec.item} 成品取出${got}个 背包到账+${invGain2}, 无到账不报取炉成功(炉已空记忆已清)` }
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
        if (pos().y > startY + 3) return { ok: false, verdict: 'partial', detail: `垫柱上升 y ${Math.round(startY)}->${Math.round(pos().y)} 但未回地面(y<=55/头顶有遮挡), 部分脱困继续想办法` }
      }
      let dir = [1, 0]
      for (let step = 0; step < 60 && gen === generation; step++) {
        const p = pos().floored()
        const sky = (() => { for (let y = p.y + 2; y < p.y + 40; y++) { const b = bot.blockAt(p.offset(0, y - p.y, 0)); if (b && b.name !== 'air' && b.boundingBox === 'block') return false } return true })()
        if (sky && p.y > 55) return { ok: true, detail: `已回地面 y=${p.y}` }
        if (p.y >= startY + 40) return { ok: sky && p.y > 55, verdict: sky && p.y > 55 ? 'success' : 'partial', detail: `已上挖到 y=${p.y}${sky && p.y > 55 ? ' 已回地面' : ' 但未确认回地面, 部分脱困'}` }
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
      const escY = pos().y
      return { ok: escY >= 60, verdict: escY >= 60 ? 'success' : escY > startY + 5 ? 'partial' : 'fail',
        detail: `上挖 y ${Math.round(startY)}->${Math.round(escY)}${escY >= 60 ? ' 已回地面' : ' 未回地面(y<60), 不报脱困成功'}` }
    },
    async camp (a, gen) {
      // 安全营地: 标记生存基地+围墙+火把+分类箱存物+床; 夜里回营地睡觉
      // 已有生存基地就回原地维护, 不到处新建营地(死亡循环/多营地教训)
      const existing = campPlaceOf(loadMemory())
      if (existing && Math.hypot(existing.x - pos().x, existing.z - pos().z) > 6) {
        const back = await gotoNearXZ(existing.x, existing.z, 2, gen, 180000) // 坡地营地固定Y算不出路, 只定水平坐标
        if (!back.ok && Math.hypot(existing.x - pos().x, existing.z - pos().z) > 24) return { ok: false, detail: `回已有生存基地 ${existing.x},${existing.z} 失败: ${back.detail}, 不另建营地` }
      }
      const base = existing ? new Vec3(existing.x, existing.y == null ? Math.floor(pos().y) : existing.y, existing.z) : pos().floored()
      const notes = []
      try { await impl.mark({ name: '生存基地', category: 'survival_base', x: base.x, y: base.y, z: base.z, note: '安全营地: 床/分类箱/火把/围墙, 夜里回来' }, gen); notes.push('标记生存基地') } catch {}
      let campBedBlock = await scanCampBed({ x: base.x, z: base.z })
      if (campBedBlock) notes.push(`营地床已识别 ${campBedBlock.position.x},${campBedBlock.position.y},${campBedBlock.position.z} 不凑羊毛`)
      const nightNow = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
      if (nightNow && (campBedBlock || bot.inventory.items().some(i => /_bed$/.test(i.name)))) {
        const r = await impl.sleep({ atCamp: true }, gen)
        return { ok: r.ok, verdict: r.verdict || (r.ok ? 'success' : 'partial'),
          detail: `回营地 ${base.x},${base.y},${base.z} 夜里先睡营地床: ${r.detail}; ` + notes.join('; ') }
      }
      // 地形平整锁定一件事: 7x7挖高填低到同一地面(baseY-1), 坡地围墙不悬空不埋土, 床箱有平地放
      let dugFlat = 0; let filledFlat = 0
      for (let dx = -3; dx <= 3 && gen === generation; dx++) for (let dz = -3; dz <= 3 && gen === generation; dz++) {
        const colX = base.x + dx; const colZ = base.z + dz
        if (Math.hypot(colX - pos().x, colZ - pos().z) > 4) await gotoNearXZ(colX, colZ, 2, gen, 30000)
        for (let dy = 2; dy >= 0; dy--) {
          const target = base.offset(dx, dy, dz)
          const ex = bot.blockAt(target)
          if (!ex || /^(air|cave_air|short_grass|tall_grass|fern|snow)$/.test(ex.name) || CAMP_KEEP_RE.test(ex.name)) continue
          if (!isNaturalDigBlock(ex.name) && !/_leaves$/.test(ex.name)) continue // 人造/玩家方块不拆
          if (target.x === Math.floor(pos().x) && target.z === Math.floor(pos().z)) continue
          try { await digTimeout(ex, 'camp_flatten'); dugFlat++ } catch {}
        }
        const below = bot.blockAt(base.offset(dx, -1, dz))
        if (!below || /^(air|cave_air|water|lava)$/.test(below.name)) {
          const mat = bot.inventory.items().find(i => /^(dirt|cobblestone|grass_block|.*_planks)$/.test(i.name))
          if (mat) { const r = await placeBlockAt(base.offset(dx, -1, dz), mat.name); if (r.ok) filledFlat++ }
        }
      }
      notes.push(`地形平整挖${dugFlat}填${filledFlat}`)
      // 围墙一圈2高(留门洞), 平整地面上放, 材料用圆石/泥土/木板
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
          try {
            await bot.equip(mat, 'hand'); await bot.placeBlock(ref, new Vec3(0, 1, 0)); await sleep(150)
            const wb = bot.blockAt(target)
            if (wb && wb.name !== 'air') wall++
          } catch {}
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
      // 分类箱不预做: store 只在营地固定槽位缺哪类做哪类/空箱复用, 预做2个是地上多空箱来源之一
      for (const cat of ['food', 'tool']) {
        try { const r = await impl.store({ category: cat }, gen); notes.push('存箱' + cat + ':' + r.detail) } catch (e) { notes.push('存箱失败:' + e.message) }
      } // 营地只存食物/工具备份, 矿石木材箱缺木板不反复失败卡营地
      // 床: 有羊毛木板就做, 夜里睡觉设重生点
      const woolAgg = () => { const w = woolForBed(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))); return w.ok ? { name: w.name, count: w.count } : null }
      let wool = woolAgg()
      let bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
      if (!bedItem && !campBedBlock) {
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
        const woolGate = campWoolHuntDecision({ food: bot.food, hp: bot.health,
          cooked: cookedFoodCount(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))),
          hasCoreKit: bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_pickaxe$/.test(i.name)) &&
            bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_sword$/.test(i.name)) })
        if (!bedItem && !wool && !woolGate.allow) notes.push('凑床门禁: ' + woolGate.reason)
        for (let round = 0; !bedItem && !wool && woolGate.allow && round < 3 && gen === generation; round++) {
          const w0 = woolForBed(Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count])))
          notes.push(`缺床凑羊毛第${round + 1}轮(现有${w0.name || '无'}x${w0.count}, 还差${w0.need}同色)`)
          try { const r = await impl.hunt({ needWool: true, purpose: 'bed', force: true, fromDevelop: true, minutes: 3 }, gen); notes.push('打羊凑床:' + r.detail) } catch (e) { notes.push('打羊失败:' + e.message); break }
          wool = woolAgg()
          bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
          if (pos().distanceTo(base) > 24) { const back2 = await gotoNear(base.x, base.y, base.z, 2, gen, 90000); notes.push('凑羊毛后回营地:' + (back2.ok ? 'ok' : back2.detail)) }
        }
      }
      if (!bedItem && !campBedBlock && !wool && bot.food <= 12) notes.push(`饥饿${bot.food}低, 营地没扫到床也不凑羊毛, 先找食储备天亮再补床`)
      if (!bedItem && wool) {
        const planksNow = bot.inventory.items().filter(i => /_planks$/.test(i.name)).reduce((x, i) => x + i.count, 0)
        if (planksNow < 3) { const logItem = bot.inventory.items().find(i => /(_log|_wood)$/.test(i.name)); if (logItem) await impl.craft({ item: logItem.name.replace(/(_log|_wood)$/, '_planks'), count: 4 }, gen) }
        const r = await impl.craft({ item: wool.name.replace(/_wool$/, '_bed'), count: 1 }, gen); notes.push('床:' + r.detail)
      }
      bedItem = bot.inventory.items().find(i => /_bed$/.test(i.name))
      if (!campBedBlock && bedItem && !(bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500)) {
        // 白天把床真正放进营地记坐标, 不带在身上走人后营地又没床
        for (const [dx, dz] of [[1, 1], [-1, 1], [1, -1], [-1, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
          const spot = base.offset(dx, 0, dz)
          const here = bot.blockAt(spot); const below = bot.blockAt(spot.offset(0, -1, 0))
          if (!here || !['air', 'cave_air', 'short_grass', 'tall_grass', 'fern', 'snow'].includes(here.name)) continue
          if (!below || below.name === 'air' || LIQUIDS.has(below.name)) continue
          const pr = await placeBlockAt(spot, bedItem.name)
          campBedBlock = await scanCampBed({ x: base.x, z: base.z })
          if (campBedBlock) { notes.push(`营地床已放置识别 ${campBedBlock.position.x},${campBedBlock.position.y},${campBedBlock.position.z}`); break }
          if (!pr.ok) notes.push('放营地床失败换位:' + pr.detail)
        }
      }
      const night = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
      if (night) { const r = await impl.sleep({ atCamp: true }, gen); notes.push('营地睡觉:' + r.detail); campBedBlock = await scanCampBed({ x: base.x, z: base.z }) || campBedBlock }
      else notes.push('白天营地建成, 夜里回来睡觉设重生点')
      // 如实判定建成: 围墙周长实块+箱子+床(身上或附近)缺一不可, 不假报ok
      let perimeter = 0
      for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
        if (Math.abs(dx) !== 3 && Math.abs(dz) !== 3) continue
        if (dx === 0 && dz === 3) continue
        for (let dy = 0; dy < 2; dy++) { const b = bot.blockAt(base.offset(dx, dy, dz)); if (b && b.name !== 'air') perimeter++ }
      }
      const chestNear = (bot.findBlocks({ matching: b => b && /chest$/.test(b.name), maxDistance: 40, count: 16 }) || [])
        .some(pp => Math.hypot(pp.x - base.x, pp.z - base.z) <= 24)
      if (!campBedBlock) campBedBlock = await scanCampBed({ x: base.x, z: base.z })
      const bedOk = !!campBedBlock
      let flatColumns = 0
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
        const nameAt = dy => { const b = bot.blockAt(base.offset(dx, dy, dz)); return b ? b.name : 'air' }
        if (campColumnFlat({ below: nameAt(-1), at: nameAt(0), above: nameAt(1) })) flatColumns++
      }
      const verdict = campBuiltDecision({ flatColumns, perimeter, chestNear, bedOk })
      const built = verdict.built
      if (built) {
        try { await impl.mark({ name: '生存基地', category: 'survival_base', x: base.x, y: base.y, z: base.z, note: '安全营地建成: 地形平整/围墙/分类箱/床, 夜里回来' }, gen) } catch {}
        const memB = loadMemory(); memB.campBuilt = true; saveMemory(memB)
      } else { const memB = loadMemory(); if (memB.campBuilt) { memB.campBuilt = false; saveMemory(memB) } }
      notes.push(`验收 平整${flatColumns}/25列 围墙实块${perimeter}/46 箱子${chestNear ? '有' : '无'} 床${bedOk ? '有' : '无'} ${verdict.reason}`)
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
      const goIn = await gotoNear(home.x, home.y == null ? pos().y : home.y, home.z, 2, gen, 60000)
      const homeDistNow = Math.hypot(home.x - pos().x, home.z - pos().z)
      if (!goIn.ok || homeDistNow > 4) {
        return fail(`到门外但进不了屋: 距家中心${homeDistNow.toFixed(1)}格 ${goIn.detail || ''}, 不报已回家`)
      }
      const doorBlock2 = bot.blockAt(new Vec3(door.x, door.y, door.z))
      if (doorBlock2 && /_door$/.test(doorBlock2.name)) {
        try { await bot.lookAt(doorBlock2.position.offset(0.5, 0.5, 0.5), true); await bot.activateBlock(doorBlock2) } catch {}
      }
      const notes = [`已回家 ${home.x},${home.y},${home.z} 距家中心${homeDistNow.toFixed(1)}格 血${Math.round(bot.health)} 饥饿${bot.food}`]
      const mem = loadMemory(); mem.lastHomeAt = new Date().toISOString(); clearGoHomeFailure(mem); saveMemory(mem) // 到家成功, 失败计数清零
      if (a.store !== false) {
        const sr = await impl.store({ allMaterials: true, local: true }, gen)
        notes.push('存仓:' + sr.detail)
      }
      const night = bot.time && bot.time.timeOfDay > 12500 && bot.time.timeOfDay < 23500
      let sleepOk = true
      if (a.sleep || night) {
        const sl = await impl.sleep({ atHome: true, confirmed: a.confirmed }, gen)
        sleepOk = sl.ok
        notes.push('睡觉:' + sl.detail)
      }
      // 明确要求睡觉却没跳夜: 到家是证据, 睡觉未达标, 整体部分完成不报全成功
      const homeOk = !a.sleep || sleepOk
      return { ok: homeOk, verdict: homeOk ? 'success' : 'partial', detail: notes.join('; ') }
    },
    async develop (a, gen) {
      // 阶段发育循环: 每轮按 developPlan 决策一步, 保命+食物永远排在装备前面
      const target = a.target || 'diamond'
      const minutes = Math.min(a.minutes || 5, 5.5)
      const t0 = Date.now(); const steps = []; let okSteps = 0; let failSteps = 0; let failKey = ''; let failStreak = 0
      let retrieveFail = null; let storeSurplusFailAt = 0 // 取箱/存箱失败冷却, 防够不着箱子反复派卡死主线
      let huntZeroStreak = 0; let stoneFailStreak = 0 // hunt零收获换挖石/挖石连败换回找食, 两边都不死循环
      const invMap = () => Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
      while (gen === generation && Date.now() - t0 < minutes * 60000) {
        const plan = developPlan({
          inventory: invMap(), hp: bot.health, food: bot.food, target, y: pos().y,
          isNight: bot.time ? (bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) : false,
          hostileNear: !!nearestHostile(14),
          sheepNear: Object.values(bot.entities || {}).some(e => e && e.name === 'sheep' && e.position && e.position.distanceTo(pos()) < 56),
          preyNear: Object.values(bot.entities || {}).some(e => e && e.position &&
            ['pig', 'cow', 'sheep', 'chicken', 'rabbit'].includes(e.name) &&
            Math.abs(e.position.y - pos().y) <= 12 && e.position.distanceTo(pos()) <= 24),
          treeNear: !!bot.findBlock({ matching: b => b && /(_log|_wood|_stem|_hyphae)$/.test(b.name || ''), maxDistance: 16 }),
          bedNear: !!bot.findBlock({ matching: b => b && b.name && b.name.endsWith('_bed') && b.position, maxDistance: 32 }),
          tableNear: !!bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 32 }),
          furnaceNear: !!bot.findBlock({ matching: b => b && (b.name === 'furnace' || b.name === 'blast_furnace' || b.name === 'smoker'), maxDistance: 32 }),
          coalNear: !!bot.findBlock({ matching: b => b && /^(coal_ore|deepslate_coal_ore)$/.test(b.name || ''), maxDistance: 24 }),
          packedForTravel: !!loadMemory().packedForTravel,
          hasHome: homeStatus(loadMemory()).hasHome,
          homeDist: (() => { const h = homeStatus(loadMemory()); return h.hasHome ? Math.hypot(h.x - pos().x, h.z - pos().z) : 999 })(),
          timeOfDay: bot.time ? bot.time.timeOfDay : null,
          emptySlots: typeof bot.inventory.emptySlotCount === 'function' ? bot.inventory.emptySlotCount() : 99,
          valuable: Object.entries(invMap()).filter(([n]) => /^(diamond|netherite_ingot|emerald|ancient_debris)$/.test(n)).reduce((x, [, c]) => x + c, 0),
          goHomeFail: loadMemory().goHomeFail,
          hasCamp: hasCampPlace(loadMemory()),
          campBuilt: campBuiltOf(loadMemory()),
          campBedKnown: !!campBedOf(loadMemory()), playersOnline: Object.keys(bot.players || {}).some(n => n !== bot.username), sleepCooldown: Date.now() - (globalThis.__bbSleepAttemptAt || 0) < 600000,
          campDist: (() => { const c = campPlaceOf(loadMemory()); return c ? Math.hypot(c.x - pos().x, c.z - pos().z) : 999 })(),
          furnaceDue: furnaceDue(loadMemory(), Date.now(), pos()),
          furnaceDist: (() => { const f = furnaceDue(loadMemory(), Date.now(), pos()); return f ? Math.hypot(f.x - pos().x, f.z - pos().z) : null })(),
          chestFood: chestSummary().filter(c => c.category === 'food')
            .reduce((sum, c) => sum + Object.entries(c.items || {})
              .filter(([n]) => /^(cooked_|bread|baked_potato)/.test(n)).reduce((x, [, v]) => x + v, 0), 0),
          // 箱内全部材料汇总: 主线先取用已收集材料转成品, 不重复收集
          chestItems: chestSummary().reduce((acc, c) => {
            for (const [n, v] of Object.entries(c.items || {})) acc[n] = (acc[n] || 0) + v
            return acc
          }, {}),
          retrieveFail, storeSurplusFailAt, campUnreachable: Date.now() < (globalThis.__bbCampFailUntil || 0), huntZeroStreak: Math.max(huntZeroStreak, huntZeroStreakNow()), now: Date.now(), thresholds: refreshAdaptive('develop读教训'),
          campUnsafeUntil: (loadMemory().deathStreak || {}).campUnsafeUntil || 0,
          deathStreak: (loadMemory().deathStreak || {}).count || 0
        })
        // 死亡掉落回收优先: 5分钟消失, 重生后先回去捡, 危险先保命
        let dd = loadMemory().deathDrop
        // 掉落不值钱(空/只有泥土树叶)不回去捡, 放弃继续发育(用户: 找不到就放弃)
        const ddValue = dd ? deathDropValueDecision(dd.items || []) : null
        if (dd && !ddValue.worth) {
          const mem0 = loadMemory(); mem0.deathDrop = null; saveMemory(mem0); dd = null
          log('[death-drop] ' + ddValue.reason + ', 继续发育')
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
        const campUnsafeNow = ((loadMemory().deathStreak || {}).campUnsafeUntil || 0) > Date.now()
        if (dd && campUnsafeNow && bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) {
          log('[respawn-safe] 重生点不安全夜里不回去捡掉落送死, 先保命躲到天亮')
        } else if (dd && Date.now() - dd.at < 270000 && bot.health > 6 && !(dd.lastTryAt && Date.now() - dd.lastTryAt < 30000)) {
          const dist = Math.hypot(dd.x - pos().x, dd.z - pos().z)
          const nightNow = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
          if (dist > 32 && (nightNow || bot.food <= 14)) {
            // 夜里/饥饿低远掉落不耗粮送死(11:48距68格夜里反复去捡, 饥饿20->17): 记录保留, 先食物/主线
            const mem2 = loadMemory(); if (mem2.deathDrop) { mem2.deathDrop.lastTryAt = Date.now(); saveMemory(mem2) }
            log(`[death-drop] 掉落距${Math.round(dist)}格且${nightNow ? '夜里' : ''}饥饿${bot.food}, 先食物优先不远捡耗粮`)
          } else
          if (dist > 3 && dist <= 128) {
            const armedAtDrop = Object.values(bot.entities || {}).some(e => e && HOSTILES.has(e.name) && e.position &&
              e.heldItem && /(_sword|_axe|bow|crossbow|trident)$/.test(e.heldItem.name || '') &&
              Math.hypot(e.position.x - dd.x, e.position.z - dd.z) < 20)
            const dangerAtDrop = Object.values(bot.entities || {}).some(e => e && HOSTILES.has(e.name) && e.position &&
              Math.hypot(e.position.x - dd.x, e.position.z - dd.z) < 12)
            if (armedAtDrop) {
              const mem2 = loadMemory(); if (mem2.deathDrop) { mem2.deathDrop.lastTryAt = Date.now(); saveMemory(mem2) }
              log('[death-drop] 死亡点有持械怪守着(一刀重伤), 不回去捡送死, 先主线发育等怪散')
            } else if (dangerAtDrop && bot.health < 16) { log('[death-drop] 掉落点附近有怪血不够, 先保命不冲'); await impl.flee({}, gen) }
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
        // 任务锁定: 路过没标记箱子只在当前步本就是营地/存取时顺手看, 不打断砍树挖石打猎主线步
        if (['camp', 'store', 'retrieve', 'inspect_chest', 'go_home'].includes(plan.action) &&
            bot.health > 12 && !nearestHostile(10)) {
          const memC = loadMemory(); const knownC = new Set((memC.chests || []).map(c => `${c.x},${c.y},${c.z}`))
          const chestId = bot.registry.blocksByName.chest && bot.registry.blocksByName.chest.id
          const nearChest = chestId != null && bot.findBlocks({ matching: chestId, maxDistance: 14, count: 8 }).some(p2 => !knownC.has(`${p2.x},${p2.y},${p2.z}`))
          if (nearChest) { const rc = await impl.inspect_chest({}, gen); log('[develop] 检查没标记箱子: ' + rc.detail) }
        }
        // 白天路过/醒来先回收自己野外临时床(记录在记忆), 不把床丢在野外
        const wildBedRec = loadMemory().wildBed
        if (['sleep', 'camp', 'hide', 'go_home'].includes(plan.action) && wildBedRec && !(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000) &&
            !bot.inventory.items().some(i => /_bed$/.test(i.name)) &&
            Math.hypot(wildBedRec.x - pos().x, wildBedRec.z - pos().z) <= 64 && bot.health > 8) {
          log(`[sleep] 白天回收野外临时床 ${wildBedRec.x},${wildBedRec.y},${wildBedRec.z}`)
          await reclaimWildBed(new Vec3(wildBedRec.x, wildBedRec.y, wildBedRec.z), gen)
          continue
        }
        currentPlan = { action: plan.action, item: plan.item || null, reason: plan.reason, at: Date.now() }
        await placeTorchIfDark(gen)
        const chestFoodNow = chestSummary().filter(c => c.category === 'food').reduce((sum, c) => sum + Object.entries(c.items || {}).filter(([n]) => /^(cooked_|bread|baked_potato)/.test(n)).reduce((x, [, v]) => x + v, 0), 0)
        log(`[主线] ${mainlineProgress({ inventory: invMap(), hasCamp: campBuiltOf(loadMemory()), chestFood: chestFoodNow }).text}`)
        const scoreNow = progressScore({ inventory: invMap(), hp: bot.health, food: bot.food,
          hasCamp: hasCampPlace(loadMemory()), campBed: !!campBedOf(loadMemory()), chestFood: chestFoodNow })
        const memScore = loadMemory()
        const auditNow = progressAuditDecision(memScore.progressAudit || {}, scoreNow, Date.now())
        if (!memScore.progressAudit || auditNow.reflectionDue || auditNow.delta > 0 ||
            Date.now() - (memScore.progressAudit.lastAt || 0) >= 300000) {
          memScore.progressAudit = auditNow.record; saveMemory(memScore)
        }
        log(`[评分] ${scoreNow.text} | 基线变化${auditNow.delta >= 0 ? '+' : ''}${auditNow.delta}/${auditNow.elapsedMin}分钟${auditNow.reflectionDue ? ' | [反思] ' + auditNow.reason : ''}`)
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
          if (plan.action === 'respawn_safe') {
            // 远离危险点+垫高/躲藏等天亮: 怪近先flee(方向避开危险点), 没怪也离营地32格外等, 有方块垫3格防僵尸
            const danger = loadMemory().respawnDanger || {}
            if (nearestHostile(16)) r = await impl.flee({}, gen)
            else if (danger.x != null && Math.hypot(danger.x - pos().x, danger.z - pos().z) < 32) {
              const ang = Math.atan2(pos().z - danger.z, pos().x - danger.x)
              const tx = Math.round(pos().x + Math.cos(ang) * 24), tz = Math.round(pos().z + Math.sin(ang) * 24)
              log(`[respawn-safe] 远离危险点${danger.x},${danger.z} -> ${tx},${tz}`)
              const go = await gotoNearXZ(tx, tz, 3, gen, 30000)
              r = { ok: go.ok, detail: `远离不安全重生点到${Math.round(pos().x)},${Math.round(pos().z)} ${go.detail || ''}` }
            } else {
              const pads = bot.inventory.items().filter(i => /^(dirt|grass_block|cobblestone|stone|netherrack|gravel|sand)$/.test(i.name)).reduce((x, i) => x + i.count, 0)
              if (pads >= 3 && bot.time && bot.time.timeOfDay > 13000) { const pr = await impl.pillar({ height: 3 }, gen); log('[respawn-safe] 垫高3格防僵尸等天亮: ' + pr.detail) }
              await sleep(8000)
              r = { ok: !nearestHostile(12), detail: `重生点不安全夜里躲藏等待天亮/怪散 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 血${Math.round(bot.health)}` }
            }
          }
          else if (plan.action === 'eat') r = await impl.eat({}, gen)
          else if (plan.action === 'sleep') r = await impl.sleep({}, gen)
          else if (plan.action === 'fight') r = await impl.fight({}, gen)
          else if (plan.action === 'hide') {
            const nightHide = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
            if (nightHide && !bot.findBlock({ matching: b => b && /_bed$/.test(b.name), maxDistance: 32 })) {
              // 夜里没床躲藏: 有垫块垫高3格防僵尸, 分段等天亮; 怪贴脸才逃, 不远猎不乱跑耗饥饿
              let sheltered = false
              const lastShelter = globalThis.__bbNightShelter || {}
              const pads = bot.inventory.items()
                .filter(i => /^(dirt|grass_block|cobblestone|stone|netherrack|gravel|sand)$/.test(i.name) || /(_planks|_log|_wood)$/.test(i.name))
                .reduce((x, i) => x + i.count, 0)
              if (pads >= 3 && !nearestHostile(6) &&
                  !(Date.now() - (lastShelter.at || 0) < 600000 &&
                    Math.hypot((lastShelter.x || 0) - pos().x, (lastShelter.z || 0) - pos().z) < 12)) {
                const pr = await impl.pillar({ height: 3 }, gen)
                sheltered = !!pr.ok
                if (sheltered) globalThis.__bbNightShelter = { x: Math.round(pos().x), z: Math.round(pos().z), at: Date.now() }
                log('[night-hide] 夜里没床垫高躲藏: ' + pr.detail)
              }
              const tNight = Date.now()
              while (gen === generation && bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000 &&
                     Date.now() - tNight < 60000) {
                const h = nearestHostile(10)
                if (h && h.position.distanceTo(pos()) < (sheltered ? 4 : 8)) { r = await impl.flee({}, gen); break }
                if (bot.food < 18 && bot.inventory.items().some(i => FOODS.includes(i.name))) await impl.eat({}, gen)
                await sleep(2000)
              }
              const dawn = !(bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000)
              if (dawn && sheltered && gen === generation) {
                const dr = await impl.descend({}, gen).catch(e => ({ ok: false, detail: e.message }))
                log('[night-hide] 天亮受控下降: ' + dr.detail)
              }
              if (!r.detail) r = { ok: bot.health > 6,
                detail: `夜里没床${sheltered ? '垫高3格' : '就地'}躲藏${dawn ? '到天亮' : '60秒分段等待'} 血${Math.round(bot.health)} 饥饿${bot.food} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
            } else if (bot.food < 18 && !bot.inventory.items().some(i => FOODS.includes(i.name))) {
              // 饥饿<18且没吃的回不了血(2026-12-18真机hide两轮252秒砍47原木血卡3):
              // 不做砍树轻活空转, 短等后交回develop重决策合石件/近猎补食物
              await sleep(3000)
              r = { ok: false, detail: `残血饥饿${bot.food}<18没食物回不了血, 不hide砍树空转, 交主线合石核心件/找食物 血${Math.round(bot.health)}` }
            } else {
              // 回血期间干活不傻站: 饥饿<18才吃顶到18+, 满了不吃; 附近整理/砍树/挖石轻活, 怪靠近立刻逃
              const tHide = Date.now(); let worked = 0
              while (gen === generation && bot.health < 16 && Date.now() - tHide < 90000) {
                if (nearestHostile(10)) { r = await impl.flee({}, gen); break }
                if (bot.food < 18 && bot.inventory.items().some(i => FOODS.includes(i.name))) await impl.eat({}, gen)
                try { await impl.organize({}, gen); worked++ } catch {}
                if (bot.health >= 16 || gen !== generation) break
                const logHave = bot.inventory.items().filter(i => /(_log|_wood)$/.test(i.name)).reduce((x, i) => x + i.count, 0)
                const nearLog = logHave < 12 ? bot.findBlock({ matching: b => b && /(_log|_wood)$/.test(b.name), maxDistance: 16 }) : null
                if (nearLog && !nearestHostile(12)) { try { await impl.collect({ block: nearLog.name, count: 2 }, gen); worked++ } catch {} }
                else await sleep(2000)
              }
              if (!r.detail) r = { ok: bot.health >= 14, detail: `边干活边回血结束(轻活${worked}轮) 血${Math.round(bot.health)} 饥饿${bot.food}饱和度${bot.foodSaturation ?? '?'}` }
            }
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
          else if (plan.action === 'retrieve_material') {
            r = await impl.retrieve({ item: plan.item, count: plan.count || 16 }, gen)
          }
          else if (plan.action === 'store_surplus') {
            r = await impl.store({ allMaterials: true }, gen)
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
        if (r.ok) okSteps++; else failSteps++
        if (plan.action === 'retrieve_material') retrieveFail = r.ok ? null : { item: plan.item, at: Date.now() }
        if (plan.action === 'store_surplus' && !r.ok) storeSurplusFailAt = Date.now()
        log(`[develop] ${plan.action} 结果 ok=${r.ok} ${r.detail}`)
        if (plan.action === 'camp') {
          if (r.ok) globalThis.__bbCampFailUntil = 0
          else if (/卡住|脱困|算不出路|失败/.test(r.detail || '')) {
            globalThis.__bbCampFailUntil = Date.now() + 600000
            log('[develop] 回营地寻路走不通, 营地闭环冷却10分钟, 先就地合成挖石发育不空转')
          }
        }
        if (plan.action === 'hunt') {
          if (r.ok) huntZeroStreak = 0
          else if (/打猎0只|熟食0\//.test(r.detail || '') && !/残血撤退|被新技能打断|被打断/.test(r.detail || '')) { huntZeroStreak++ // 被flee打断不算零收获证据
            const coreNow = bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_pickaxe$/.test(i.name)) &&
              bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_sword$/.test(i.name))
            log(`[develop] hunt零收获第${huntZeroStreak}轮, ${coreNow ? '石核心件齐, 下一步步行扩圈/换食物来源' : '没石核心件下一步先挖石合成再猎'}, 不空猎耗粮`) }
        }
        if (plan.action === 'collect_stone') {
          if (r.ok) stoneFailStreak = 0
          else if (++stoneFailStreak >= 2) { stoneFailStreak = 0; huntZeroStreak = 0; setHuntZeroStreak(0); log('[develop] collect_stone连败2次, 换回找食打猎, 不挖石死循环饿死') }
        }
        if (!r.ok) {
          const key = plan.action + ':' + (plan.item || '')
          failStreak = key === failKey ? failStreak + 1 : 1; failKey = key
          const wait = Math.min(30000, 3000 * failStreak)
          log(`[develop] ${key} 连续失败${failStreak}次, 退避${wait / 1000}秒再决策, 不空转`)
          await sleep(wait)
          // 同一收集连败2次=这地方没目标, 换地方再找, 不原地重试死循环(树冠找石教训)
          if (failStreak >= 2 && ['collect_stone', 'collect_log', 'collect'].includes(plan.action) && gen === generation) {
            if (plan.action === 'collect_stone') {
              // collect内部已换矿洞/楼梯下探, 再wander只耗饥饿; 回主线重新决策(找食/回营地优先)
              log(`[develop] collect_stone连败${failStreak}次且已换方法仍失败, 不wander耗粮, 回主线决策保命/找食`)
            } else {
              log(`[develop] ${key} 连败${failStreak}次, 换地方搜索, 不原地死循环`)
              await impl.wander({ purpose: '换地方找目标' }, gen)
            }
            failStreak = 0; failKey = ''
          }
        } else { failKey = ''; failStreak = 0 }
        if (bot.health <= 6) { await impl.flee({}, gen); break }
      }
      const inv = invMap()
      const devOk = okSteps > 0 && bot.health > 0
      return { ok: devOk, verdict: devOk ? 'success' : 'fail',
        detail: `发育${Math.round((Date.now() - t0) / 1000)}秒 子步骤成功${okSteps}/失败${failSteps} 步骤[${steps.join('>')}] 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 血量${Math.round(bot.health)} 饥饿${bot.food} 钻石${inv.diamond || 0} 铁锭${inv.iron_ingot || 0} 背包:${itemsText(inv, 12)}${devOk ? '' : ' 无一子步骤成功, 计时到不报发育成功'}` }
    },

    async farm (a, gen) {
      // 长期食物来源: 收成熟作物并补种 + 动物繁殖; 村庄农田只收成熟的并补种, 不拿玩家东西
      let harvested = 0; let planted = 0; let fed = 0
      const farmInvBefore = aggregateToMap(bot.inventory.items())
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
          try {
            await digTimeout(bot.blockAt(spot), 'farm'); await sleep(250)
            const afterCrop = bot.blockAt(spot)
            if (!afterCrop || afterCrop.name === 'air') harvested++
            else continue
          } catch { continue }
          await sleep(400)
          const seedName = { wheat: 'wheat_seeds', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot_seeds' }[crop]
          const seed = bot.inventory.items().find(i => i.name === seedName)
          const soil = bot.blockAt(spot.offset(0, -1, 0))
          if (seed && soil && soil.name === 'farmland') {
            try {
              await bot.equip(seed, 'hand'); await bot.placeBlock(soil, new Vec3(0, 1, 0)); await sleep(250)
              const plantedBlk = bot.blockAt(spot)
              if (plantedBlk && plantedBlk.name === crop) planted++
            } catch {}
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
          try {
            const feedBefore = invCount(feed)
            await bot.equip(item, 'hand'); await bot.useOn(e); await sleep(300)
            if (invCount(feed) < feedBefore) fed++ // 饲料真减少才算喂上, 幼崽出生未验不报繁殖成功
          } catch {}
          await sleep(400)
        }
      }
      const farmGain = invDiff(farmInvBefore, aggregateToMap(bot.inventory.items())).gained
      const farmOk = harvested + planted + fed > 0
      return { ok: farmOk, verdict: farmOk ? 'success' : 'fail',
        detail: `农场实查: 收获变空气${harvested} 补种成作物${planted} 喂食饲料减少${fed}次(幼崽未验) 背包到账${itemsText(farmGain)} 食物:${itemsText(Object.fromEntries(aggregateItems(bot.inventory.items()).filter(i => FOODS.includes(i.name)).map(i => [i.name, i.count])))}` }
    },

    async travel (a, gen) {
      // 边发育边赶路: 分段路标, 每段前查保命/食物, 遇水坐船, 夜躲
      const tx = +a.x, tz = +a.z
      { const m = loadMemory(); m.packedForTravel = true; m.travelGoal = { x: tx, z: tz }; saveMemory(m) }
      const minutes = Math.min(a.minutes || 5.5, 5.5)
      const t0 = Date.now(); const notes = []; let lastPosReportAt = Date.now()
      const distTo = () => Math.hypot(tx - pos().x, tz - pos().z)
      while (gen === generation && Date.now() - t0 < minutes * 60000) {
        const d = distTo()
        log(`[travel] 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 距目标${Math.round(d)}格 血${Math.round(bot.health)} 饿${bot.food}`)
        if (a.playerCommand && Date.now() - lastPosReportAt >= 120000 &&
            Object.keys(bot.players || {}).some(n => n !== bot.username)) {
          lastPosReportAt = Date.now() // 玩家命令的赶路周期报位置(直答不走同类冷却, 2分钟一次不刷屏)
          try { bot.chat(`赶路中, 我在 ${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}, 距标记点${Math.round(d)}格`) } catch {}
        }
        // 硬规则: 身上熟食<16 不许赶路远行, 先在附近采食储备; 储备达标才走路标
        const gateInv = Object.fromEntries(aggregateItems(bot.inventory.items()).map(i => [i.name, i.count]))
        const gate = travelGate(gateInv)
        // 玩家坚持出发(forceTravel)且保命线没破: 放行真赶路; 血<=8/饥饿<=6仍拦截先保命
        const forceOk = a.forceTravel && bot.health > 8 && bot.food > 6
        if (!gate.ok && forceOk && d >= 24) log(`[travel] 玩家坚持出发放行: 熟食${gate.cooked}/16 血${Math.round(bot.health)} 饿${bot.food}`)
        if (!gate.ok && !forceOk && d >= 24) {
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
              const nearWater = waters.slice().sort((a2, b2) => a2.distanceTo(pos()) - b2.distanceTo(pos()))[0]
              const wb = bot.blockAt(nearWater)
              await bot.lookAt(wb.position.offset(0.5, 0.9, 0.5), true)
              // 船是右键水面放实体, 不是普通方块放置; activateBlock 失败再退回 placeBlock
              try { await bot.activateBlock(wb) } catch { await bot.placeBlock(wb, new Vec3(0, 1, 0)) }
              await sleep(600)
              const boatEnt = Object.values(bot.entities).filter(e => e && /boat|raft/.test(e.name || '') && e.position.distanceTo(pos()) < 6).sort((a2, b2) => a2.position.distanceTo(pos()) - b2.position.distanceTo(pos()))[0]
              if (boatEnt) {
                checkVehicleState('重上船前', true) // 先清旧载具状态防串到新船
                if (bot.vehicle && bot.vehicle !== boatEnt) await dismountVehicle('重上船前退旧载具')
                await bot.mount(boatEnt)
                let mounted = false
                for (let i = 0; i < 6 && !mounted; i++) { await sleep(300); mounted = bot.vehicle === boatEnt && Array.isArray(boatEnt.passengers) && boatEnt.passengers.some(e => e && e.id === bot.entity.id) } // 名单同步有延迟, 确认期不force清
                if (!mounted) { notes.push('上船未确认(乘客名单无自己), 不盲开船改陆路'); checkVehicleState('上船失败清状态', true) }
                else notes.push('上船走水路(乘客名单确认)')
                const sailT0 = Date.now()
                while (mounted && gen === generation && Date.now() - sailT0 < 90000 && distTo() > 24) {
                  if (!checkVehicleState('航行中校验')) { notes.push('航行中已不在乘客名单/载具消失, 停船清状态'); break }
                  await bot.lookAt(new Vec3(wx, pos().y, wz), true)
                  bot.setControlState('forward', true)
                  try { if (bot.moveVehicle) bot.moveVehicle(0, 1) } catch {} // player_input前进, 只按forward键船不一定动
                  await sleep(1000)
                  const blk = bot.blockAt(pos().floored().offset(0, -1, 0))
                  if (blk && blk.name !== 'water' && blk.name !== 'air') break // 上岸
                }
                bot.clearControlStates()
                if (mounted) {
                  if (!await dismountVehicle('下船')) notes.push('下船未确认仍在乘客名单, 不收船不假报下船')
                } else checkVehicleState('未上船清状态', true)
                // 收船带走: 打掉掉落捡回(确认不在船上才打, 防把自己坐的船打掉)
                const be = !bot.vehicle ? Object.values(bot.entities).find(e => e && /boat|raft/.test(e.name || '') && e.position.distanceTo(pos()) < 5) : null
                if (be) { try { const bw = await equipWeapon(); await bot.lookAt(be.position, true); bot.attack(be); lastAttackAt = Date.now(); lastAttackWeapon = bw; await sleep(800) } catch {} } // 收船攻击也重置充能刻度, 记账防下一刀误判充能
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
      const elapsed = (Date.now() - t0) / 1000
      const movedSneak = pos().distanceTo(start)
      const sneakOk = elapsed >= seconds * 0.9 && (!a.forward || movedSneak >= 0.5)
      return { ok: sneakOk, verdict: sneakOk ? 'success' : 'partial',
        detail: `潜行实测${elapsed.toFixed(1)}/${seconds}秒${a.forward ? '缓慢前移' : ''} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 移动${movedSneak.toFixed(1)}格 血量${Math.round(bot.health)}${sneakOk ? '' : ' 未达要求不报潜行完成'}` }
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
          bot.clearControlStates(); return { ok: false, verdict: placed > 0 ? 'partial' : 'fail', detail: `搭路前方是${existing.name}危险块, 不走上去, 已搭实块${placed}/${distance}格` }
        }
        if (!existing || ['air', 'cave_air', 'water', 'lava', 'fire', 'soul_fire'].includes(existing.name)) {
          const blockItem = bot.inventory.items().find(i =>
            /^(dirt|cobblestone|stone|grass_block|netherrack)$/.test(i.name) || /_planks$/.test(i.name))
          if (!blockItem) { bot.clearControlStates(); return { ok: false, verdict: placed > 0 ? 'partial' : 'fail', detail: `搭路没方块了, 已搭实块${placed}/${distance}格` } }
          const ref = bot.blockAt(supportPos)
          if (!ref || ref.name === 'air') { bot.clearControlStates(); return { ok: false, detail: '脚下没支撑方块, 不能搭路' } }
          bot.setControlState('sneak', true)
          // 潜行挪到边缘: 朝搭路方向慢移, 游戏机制防掉落
          try { await bot.lookAt(targetPos.offset(0.5, 0.5, 0.5), true) } catch {}
          bot.setControlState('forward', true); await sleep(450); bot.setControlState('forward', false)
          try {
            await bot.equip(blockItem, 'hand')
            try { await bot.lookAt(supportPos.offset(0.5 + dx * 0.5, 0.5, 0.5 + dz * 0.5), true) } catch {}
            await bot.placeBlock(ref, dir); await sleep(200)
            const bridgeBlk = bot.blockAt(targetPos)
            if (bridgeBlk && bridgeBlk.name !== 'air') placed++
            else throw new Error('放后实查仍是空气')
          } catch (e) {
            bot.clearControlStates()
            return { ok: false, verdict: placed > 0 ? 'partial' : 'fail', detail: `搭路第${step + 1}格失败: ${e.message}, 已搭实块${placed}/${distance}格` }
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
      const bridgeV = verdictCount(distance, placed)
      return { ok: bridgeV.ok, verdict: bridgeV.verdict,
        detail: `搭路实块${placed}/${distance}格 方向${dx},${dz} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)} 血量${Math.round(bot.health)}${bridgeV.ok ? '' : ' 未搭满不报搭路完成'}` }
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
        if (!blockItem) return { ok: false, verdict: placed > 0 ? 'partial' : 'fail', placed, column: pos().floored(), detail: `垫脚没方块了, 已放${placed}/${height}格 y ${startY}->${Math.floor(pos().y)}` }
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
          return { ok: false, verdict: placed > 0 ? 'partial' : 'fail', placed, column: pos().floored(), detail: `垫脚第${i + 1}格失败: ${e.message}, 已放${placed}/${height}格 y ${startY}->${Math.floor(pos().y)}` }
        }
      }
      bot.clearControlStates()
      const pillarGain = Math.floor(pos().y) - startY
      const pillarV = verdictCount(height, pillarGain)
      return { ok: pillarV.ok, verdict: pillarV.verdict, placed, column: pos().floored(),
        detail: `垫脚实升${pillarGain}/${height}格(放块${placed}) y ${startY}->${Math.floor(pos().y)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}${pillarV.ok ? '' : ' 未升满不报垫脚完成'}` }
    },
    async descend (a, gen) {
      // 受控下降: 会摔伤优先落地水, 没水桶挖柱/搭台阶缓降或绕路, 绝不硬跳(用户2026-12-17)
      const hp0 = bot.health
      const feet0 = pos().floored()
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]]
      const hasBucket = () => bot.inventory.items().some(i => i.name === 'water_bucket')
      const scanDir = (dx, dz, dist = 1) => landingVerdictAt(
        new Vec3(feet0.x + dx * dist, feet0.y, feet0.z + dz * dist), { maxScan: 48 })
      // 相邻列地面落差: 脚/头层被墙占的列不算地面(贴柱螺旋时柱壁heightDiff=0会误判已到地面)
      const adjGroundDiffs = feet => dirs.map(([adx, adz]) => {
        const c = new Vec3(feet.x + adx, feet.y, feet.z + adz)
        const fb = bot.blockAt(c), hb = bot.blockAt(c.offset(0, 1, 0))
        if ((fb && fb.boundingBox === 'block') || (hb && hb.boundingBox === 'block')) return 99
        const r = landingVerdictAt(c, { maxScan: 48 })
        return r.heightDiff == null ? 99 : r.heightDiff
      })
      // 选方向: 有目标先朝目标; 否则四向扫落点, 优先能落地水/无摔伤/落差小的
      let candDirs = dirs
      if (a.x != null && a.z != null) {
        const dx = Math.sign(Math.round(a.x - pos().x)), dz = Math.sign(Math.round(a.z - pos().z))
        candDirs = dirs.slice().sort((d1, d2) =>
          (Math.abs(d1[0] - dx) + Math.abs(d1[1] - dz)) - (Math.abs(d2[0] - dx) + Math.abs(d2[1] - dz)))
      }
      const evaluated = candDirs.map(([dx, dz]) => {
        const scan = scanDir(dx, dz)
        const scan2 = scanDir(dx, dz, 2) // 走出惯性落点可能在2格外, 两列都不能是危险落点
        const decision = descentDecision({ hp: bot.health, heightDiff: scan.heightDiff,
          landing: scan.landing, waterDepth: scan.waterDepth, hasWaterBucket: hasBucket(),
          scaffoldCount: scaffoldCount(), canDigDown: canDigDownColumn(),
          canStairs: true, hasDetour: a.x != null })
        const farHazard = scan2.landing && LANDING_HAZARDS.has(scan2.landing)
        return { dx, dz, scan, decision, farHazard }
      })
      const rank = e => e.farHazard ? 9
        : e.decision.action === 'direct' ? 0
        : e.decision.action === 'waterdrop' ? 1
        : e.decision.action === 'dig_down' ? 2
        : e.decision.action === 'stairs' ? 3 : 4
      evaluated.sort((e1, e2) => rank(e1) - rank(e2) ||
        (e1.scan.heightDiff == null ? 99 : e1.scan.heightDiff) - (e2.scan.heightDiff == null ? 99 : e2.scan.heightDiff))
      const pick = a.x != null && evaluated[0].decision.action === 'detour'
        ? evaluated[0] : evaluated[0]
      const { dx, dz, scan, decision } = pick
      const groundFeetY = scan.heightDiff == null ? null : feet0.y - scan.heightDiff // 地面脚层, 防台阶旁误判已到地面
      log(`[descend] 方向${dx},${dz} 下落${scan.heightDiff}格 落点${scan.landing} 决策=${decision.action}: ${decision.reason}`)
      const waitLand = async (ms = 12000) => {
        const t0 = Date.now(); let airborne = false
        while (Date.now() - t0 < ms && gen === generation) {
          if (!bot.entity.onGround) airborne = true
          else if (airborne || Date.now() - t0 > 2500) return true
          await sleep(100)
        }
        return bot.entity.onGround
      }
      const walkOff = async () => {
        for (let t = 0; t < 3 && gen === generation; t++) {
          bot.clearControlStates()
          try { await bot.lookAt(pos().offset(dx * 4, 1.62, dz * 4), true) } catch {}
          await sleep(150)
          bot.setControlState('forward', true)
          const t0 = Date.now()
          while (Date.now() - t0 < 2000 && gen === generation && bot.entity.onGround) await sleep(80)
          bot.clearControlStates()
          if (!bot.entity.onGround) return true
          log(`[descend] 走出边缘第${t + 1}次没动, 重试`)
          await sleep(400)
        }
        return !bot.entity.onGround
      }
      if (decision.action === 'direct' && a.y != null && pos().y - a.y > (scan.heightDiff || 0) + 1) {
        log(`[descend] 相邻落点只降${scan.heightDiff}格, 离目标层y=${a.y}还远, 不冒充下降完成, 寻路绕行`)
        const go = await gotoNear(+a.x, +a.y, +a.z, 2, gen, 120000)
        return { ok: go.ok && bot.health >= hp0, detail: `绕路下降${go.ok ? '到达' : '未到达'}: ${go.detail || ''} 血${Math.round(hp0)}->${Math.round(bot.health)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
      }
      if (decision.action === 'direct') {
        await walkOff(); await waitLand()
        return { ok: bot.health >= hp0, detail: `直接下${scan.heightDiff}格无摔伤, 血${Math.round(hp0)}->${Math.round(bot.health)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
      }
      if (decision.action === 'waterdrop') {
        // 跳前确认: 水桶装到手(快捷栏), 落点两列非危险, 才走出去; 反射负责下落中放水
        const bucket = bot.inventory.items().find(i => i.name === 'water_bucket')
        if (!bucket || pick.farHazard) return { ok: false, detail: `落地水跳前确认失败(${!bucket ? '水桶不在背包' : '惯性落点危险'}), 不跳改绕路` }
        try { await bot.equip(bucket, 'hand') } catch {}
        if (!bot.heldItem || bot.heldItem.name !== 'water_bucket')
          return { ok: false, detail: '水桶没能拿上手, 不跳改绕路' }
        log(`[descend] 水桶已在手, 受控落地水下${scan.heightDiff}格(寻路禁跳水≠技能受控落地水)`)
        await walkOff()
        const landed = await waitLand(15000)
        await sleep(500)
        const rec = placedWater ? await reclaimPlacedWater(gen) : { ok: hasBucket(), detail: hasBucket() ? '水桶还在' : '没放出水/水桶变空桶未回收' }
        const ok = landed && bot.health >= hp0 && hasBucket() && pos().y < feet0.y - 3 // 没真下去不许报成功
        return { ok, detail: `落地水下${scan.heightDiff}格 血${Math.round(hp0)}->${Math.round(bot.health)} ${rec.detail} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
      }
      if (decision.action === 'dig_down') {
        let dug = 0
        while (gen === generation && dug < 48) {
          const feet = pos().floored()
          if (adjGroundDiffs(feet).some(d => d <= 0) && (groundFeetY == null || feet.y - groundFeetY <= 1)) break // 已到地面层
          if (!canDigDownColumn()) break
          const under = bot.blockAt(feet.offset(0, -1, 0))
          try { await equipBestTool(under); await digTimeout(under, 8000, 'repair') } catch (e) {
            return { ok: dug > 0, detail: `挖柱缓降${dug}格后停(${e.message}), 血${Math.round(bot.health)}不硬跳` }
          }
          dug++; await sleep(350)
        }
        await waitLand(4000)
        const feet = pos().floored()
        const adjMin = Math.min(...adjGroundDiffs(feet))
        return { ok: adjMin <= 0 && bot.health >= hp0, detail: `没水桶挖柱逐格缓降${dug}格到地面层, 血${Math.round(hp0)}->${Math.round(bot.health)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
      }
      if (decision.action === 'stairs') {
        // 绕脚下柱螺旋搭台阶: 每级贴柱面放一块降1格, 降到离地<=3直接走下(无摔伤)
        let placed = 0
        const col = pos().floored()
        const cycle = [[1, 0], [0, 1], [-1, 0], [0, -1]]
        while (gen === generation && placed < 48) {
          const feet = pos().floored()
          const adj = adjGroundDiffs(feet)
          const groundBelow = Math.min(...adj)
          if (groundBelow <= 3 && (groundFeetY == null || feet.y - groundFeetY <= 3)) { // 离真地面<=3才走下, 台阶旁的0落差不算
            const dir = dirs[adj.findIndex(d => d === groundBelow)]
            const sdx = dir[0], sdz = dir[1]
            bot.clearControlStates()
            try { await bot.lookAt(pos().offset(sdx * 4, 1.62, sdz * 4), true) } catch {}
            bot.setControlState('forward', true); await sleep(900); bot.clearControlStates()
            await waitLand(5000)
            return { ok: bot.health >= hp0, detail: `没水桶搭台阶缓降${placed}级后走下最后${groundBelow}格, 血${Math.round(hp0)}->${Math.round(bot.health)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
          }
          const [sdx, sdz] = cycle[placed % 4]
          const stepY = feet.y - 2 // 台阶块顶面=feet.y-1, 走上去降1格
          const ref = bot.blockAt(new Vec3(col.x, stepY, col.z))
          const item = scaffoldItems()[0]
          if (!item) return { ok: false, detail: `搭台阶垫块用完(已搭${placed}级), 停在原地不硬跳` }
          if (!ref || ref.boundingBox !== 'block')
            return { ok: false, detail: `脚下柱面无支撑搭不了台阶(已搭${placed}级), 不硬跳改绕路` }
          try {
            await bot.equip(item, 'hand')
            await bot.placeBlock(ref, new Vec3(sdx, 0, sdz))
          } catch (e) {
            return { ok: false, detail: `搭台阶第${placed + 1}级失败(${e.message}), 不硬跳` }
          }
          const stepBlk = bot.blockAt(new Vec3(col.x + sdx, stepY, col.z + sdz))
          if (!stepBlk || stepBlk.boundingBox !== 'block')
            return { ok: false, detail: `台阶第${placed + 1}级没放到位(贴错面), 停在原地不盲走不硬跳` }
          placed++
          // 走上台阶(降1格): 朝台阶方向走, 落到台阶顶
          bot.clearControlStates()
          try { await bot.lookAt(new Vec3(col.x + sdx + 0.5, feet.y + 0.5, col.z + sdz + 0.5), true) } catch {}
          bot.setControlState('forward', true)
          const t0 = Date.now()
          while (Date.now() - t0 < 1800 && gen === generation && Math.floor(pos().y) >= feet.y) await sleep(80)
          bot.clearControlStates(); await sleep(300)
          if (Math.floor(pos().y) >= feet.y)
            return { ok: false, detail: `台阶已搭${placed}级但没走下去, 停在原地不硬跳` }
        }
        return { ok: false, detail: `搭台阶缓降超限(已搭${placed}级), 不硬跳` }
      }
      // detour: 没水桶不硬跳, 交寻路器绕缓坡/楼梯(maxDropDown已限下落, 不会跳崖)
      if (a.x != null && a.z != null) {
        log(`[descend] ${decision.reason}, 寻路绕行到${Math.round(a.x)},${Math.round(a.z)}`)
        const go = await gotoNear(+a.x, a.y != null ? +a.y : pos().y, +a.z, 2, gen, 120000, { xz: a.y == null })
        return { ok: go.ok && bot.health >= hp0, detail: `没水桶绕路下降${go.ok ? '到达' : '未到达'}: ${go.detail || ''} 血${Math.round(hp0)}->${Math.round(bot.health)} 位置${Math.round(pos().x)},${Math.round(pos().y)},${Math.round(pos().z)}` }
      }
      return { ok: false, detail: `${decision.reason}; 没给绕路目标坐标, 停在高处不硬跳, 给descend{x,z}或水桶再下` }
    },
    async mark (a, gen) {
      const p = pos()
      const mem = loadMemory()
      const entry = recordPlace(mem, { name: a.name, category: a.category, note: a.note,
        x: a.x != null ? +a.x : p.x, y: a.y != null ? +a.y : p.y, z: a.z != null ? +a.z : p.z,
        dimension: dimensionNow() })
      saveMemory(mem)
      const readBack = findPlaces(loadMemory()).find(x => x.name === entry.name &&
        x.x === entry.x && x.z === entry.z)
      return { ok: !!readBack, verdict: readBack ? 'success' : 'fail',
        detail: readBack
          ? `已标记${PLACE_CATEGORIES[entry.category]}「${entry.name}」在 ${entry.x},${entry.y},${entry.z} 记忆读回验证${entry.note ? ' ' + entry.note : ''}`
          : `标记「${entry.name}」写后读回不到, 不报标记成功` }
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
        return { ok: recordingRoute.waypoints.length >= 1,
          detail: `开始记录路线「${recordingRoute.name}」起点已记${recordingRoute.waypoints.length}点, 跟随玩家时自动记路径点/传送门/维度切换` }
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
      const routeBack = findRoute(loadMemory(), name)
      const routeOk = n >= 2 && routeBack && (routeBack.waypoints || []).length === n
      return { ok: routeOk, verdict: routeOk ? 'success' : 'partial',
        detail: `路线「${name}」${routeOk ? '已存记忆读回验证' : '存后读回不一致'}, ${n}个路径点(含传送门/维度切换), 下次 route 可复走` }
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
      let detail = `背包整理实查(移动${r.moves}次 合并${r.mergedOk ? '完' : '未完'} 错位${r.misplaced}格): ${r.summary.text}`
      let autoStoreOk = true
      // 背包满(空位<=1)自动把材料存进箱子腾地方, 工具/食物/火把留随身
      if (r.summary.freeSlots <= 1 && a.autoStore !== false && !loadMemory().packedForTravel && gen === generation) {
        const plan = depositPlan(bot.inventory.items(), { allMaterials: true })
        if (plan.length) {
          const s = await impl.store({ allMaterials: true }, gen)
          autoStoreOk = s.ok
          detail += `; 背包满自动存材料: ${s.detail}`
        }
      }
      const orgOk = r.verified && autoStoreOk
      return { ok: orgOk, verdict: orgOk ? 'success' : 'partial', detail, summary: r.summary }
    },
    async store (a, gen) {
      // 分类箱只放营地: 没营地/回不了营地/已打包赶路一律不沿途放箱子; 一类一箱固定槽位, 空箱复用收编
      if (loadMemory().packedForTravel && !a.force) {
        return { ok: false, detail: '已打包赶路, 不存箱也不沿途乱放箱子; 到达安家后再存' }
      }
      const camp0 = campPlaceOf(loadMemory())
      if (!camp0) return { ok: false, detail: '还没营地/家, 分类箱只放营地, 不四处放箱子不用; 先建营地再存物' }
      const baseArgs = a.item ? { item: a.item, count: a.count } : { allMaterials: true }
      const plan0 = depositPlan(bot.inventory.items(), a.category ? { ...baseArgs, category: a.category } : baseArgs)
      if (!plan0.length) {
        return { ok: false, detail: a.item
          ? `背包里没有 ${a.item} 或留作随身储备(熟食常备16), 没东西可存, 不放空箱子`
          : '没有可存的(工具/随身熟食16/火把留随身, 多余的才存分类箱子), 不放空箱子' }
      }
      const campDist = Math.hypot(camp0.x - pos().x, camp0.z - pos().z)
      if (campDist > 12) {
        const go = await gotoNear(camp0.x, camp0.y == null ? Math.round(pos().y) : camp0.y, camp0.z, 3, gen, 180000)
        if (!go.ok) return { ok: false, detail: `回营地存箱失败(${go.detail}), 不沿途乱放箱子, 东西先带身上稍后再存` }
      }
      const cats = a.category ? [a.category]
        : a.item ? [chestCategory(a.item)]
        : [...new Set(plan0.map(i => chestCategory(i.name)))]
      const results = []; let catsOk = 0; const usedKeys = new Set()
      for (const cat of cats) {
        if (gen !== generation) break
        const args = { ...baseArgs, category: cat }
        if (!depositPlan(bot.inventory.items(), args).length) continue
        let chestPos = null
        for (let attempt = 0; attempt < 2 && !chestPos; attempt++) {
          const decision = chestStoreDecision(loadMemory(), cat)
          if (!decision.ok) { results.push(decision.reason); break }
          log(`[store] ${decision.reason}`)
          if (decision.action === 'reuse') {
            const c = decision.chest
            const target = new Vec3(c.x, c.y, c.z)
            const go = await gotoNear(target.x, target.y, target.z, 2, gen, 60000)
            if (!go.ok) { results.push(`${CHEST_CATEGORIES[cat]}(${c.x},${c.y},${c.z})走不到: ${go.detail}, 不另放新箱子`); break }
            const blk = bot.blockAt(target)
            if (!blk || !/chest|barrel/.test(blk.name)) {
              removeChestMemory(target)
              log(`[store] 记忆箱子(${c.x},${c.y},${c.z})实际不见了已清记忆, 重新判定复用/营地槽位`)
              continue
            }
            chestPos = target
          } else {
            const made = await ensureChestItem(gen)
            if (!made.ok) { results.push(`${CHEST_CATEGORIES[cat]}: ${made.detail}`); break }
            if (!depositPlan(bot.inventory.items(), args).length) break
            const spot = campChestSpot(decision.camp, cat)
            if (!spot) { results.push(`${CHEST_CATEGORIES[cat]}营地固定槽位附近没空位, 不到营地外乱放`); break }
            const placed = await placeBlockAt(spot, 'chest')
            if (!placed.ok) { results.push(`${CHEST_CATEGORIES[cat]}营地槽位放不下: ${placed.detail}, 不换地方乱放`); break }
            chestPos = spot
            log(`[skill] ${CHEST_CATEGORIES[cat]}放在营地固定槽位 ${chestPos.x},${chestPos.y},${chestPos.z}`)
          }
        }
        if (!chestPos) continue
        usedKeys.add(`${chestPos.x},${chestPos.y},${chestPos.z}`)
        const r = await depositIntoChest(chestPos, args, gen, cat)
        if (r.ok) catsOk++
        results.push(`${CHEST_CATEGORIES[cat]}(${chestPos.x},${chestPos.y},${chestPos.z}): ${r.detail}`)
      }
      // 存完顺手回收营地空重复箱(自己放的空箱, 开箱验空才挖), 地上不留一排空箱
      let reclaimed = 0
      if (catsOk > 0 && gen === generation && bot.health >= 10) {
        try { reclaimed = await reclaimEmptyCampChests(campPlaceOf(loadMemory()), usedKeys, gen) } catch (e) { log('[store] 回收空箱失败: ' + e.message) }
      }
      const ok = catsOk === cats.length && cats.length > 0
      return { ok, verdict: ok ? 'success' : catsOk > 0 ? 'partial' : 'fail',
        detail: (results.join(' | ') || '没存进去') + ` [分类存好${catsOk}/${cats.length}]` + (reclaimed ? ` 回收营地空箱x${reclaimed}` : '') }
    },
    async inspect_chest (a, gen) {
      // 没标记箱子打开看: 有用基础物拿, 贵重不拿, 标记记录坐标+剩余清单
      const mem0 = loadMemory()
      const known = new Set((mem0.chests || []).map(c => `${c.x},${c.y},${c.z}`))
      const ids = ['chest','barrel'].map(n => bot.registry.blocksByName[n] && bot.registry.blocksByName[n].id).filter(x => x != null)
      let spots = []
      for (const id of ids) spots = spots.concat(bot.findBlocks({ matching: id, maxDistance: 32, count: 16 }))
      spots = spots.filter(p2 => !known.has(`${p2.x},${p2.y},${p2.z}`)).sort((x, y) => x.distanceTo(pos()) - y.distanceTo(pos()))
      if (!spots.length) return { ok: true, verdict: 'noop', detail: '附近32格没标记箱子数=0, 无需检查' }
      const chestPos = spots[0]
      const go = await gotoNear(chestPos.x, chestPos.y, chestPos.z, 2, gen, 60000)
      if (!go.ok) return { ok: false, detail: `没标记箱子 ${chestPos.x},${chestPos.y},${chestPos.z} 走不到: ${go.detail}` }
      const blk = bot.blockAt(chestPos)
      if (!blk || !/chest|barrel/.test(blk.name)) return { ok: false, detail: '箱子不见了' }
      let win = null
      try {
        win = await openChestWindow(blk)
        const inside = readContainerItems(win)
        const insideMap = aggregateToMap(inside) // 槽引用会被取物改写, 先拍快照
        const plan = chestLootPlan(inside, {})
        const invBeforeInspect = windowInvMap(win)
        for (const t of plan.take) {
          const takeN = Math.min(t.count, inventorySpaceFor(t.name))
          if (takeN <= 0) continue
          try { await win.withdraw(t.type, null, takeN); await sleep(150) } catch {}
        }
        await sleep(250)
        const after = readContainerItems(win)
        const inspectTransfer = judgeTransfer(invBeforeInspect, windowInvMap(win),
          insideMap, aggregateToMap(after))
        const taken = Object.entries(invDiff(invBeforeInspect, windowInvMap(win)).gained)
          .map(([k, v]) => `${k}x${v}`)
        await closeChestWindow(win); win = null
        updateChestMemory(chestPos, aggregateToMap(after), `发现的没标记箱子已检查标记, 拿了有用基础物[${taken.join(',') || '无'}], 贵重/用不上的留着不拿别人贵重物品`)
        const mem = loadMemory(); if (!Array.isArray(mem.places)) mem.places = []
        if (!mem.places.some(pl => pl.name === '发现箱子' && pl.x === chestPos.x && pl.z === chestPos.z))
          mem.places.push({ name: '发现箱子', x: chestPos.x, y: chestPos.y, z: chestPos.z, category: 'other', note: `y=${chestPos.y}; 已检查标记, 剩余: ${itemsText(aggregateToMap(after))}`, at: new Date().toISOString() })
        saveMemory(mem)
        log(`[chest] 没标记箱子 ${chestPos.x},${chestPos.y},${chestPos.z} 里面[${itemsText(aggregateToMap(inside))}] 拿[${taken.join(',')}] 留[${plan.leave.map(x => x.name + 'x' + x.count).join(',')}] 已标记记录`)
        return { ok: true, detail: `没标记箱子(${chestPos.x},${chestPos.y},${chestPos.z})打开看了: 里面${itemsText(insideMap)}; 拿有用背包到账${taken.join(',') || '无'}(双向${inspectTransfer.evidence}); 贵重不拿; 已标记记录剩余${itemsText(aggregateToMap(after))}` }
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
          const insideMapRet = aggregateToMap(inside)
          const invBeforeRet = windowInvMap(win)
          await win.withdraw(type, null, take)
          await sleep(300)
          const after = readContainerItems(win)
          updateChestMemory(chestPos, aggregateToMap(after))
          const retTransfer = judgeTransfer(invBeforeRet, windowInvMap(win),
            insideMapRet, aggregateToMap(after), a.item)
          const gainedRet = retTransfer.verified
          const retV = verdictCount(want, gainedRet)
          return { ok: retV.ok, verdict: retV.verdict,
            detail: `从${CHEST_CATEGORIES[c.category || chestCategory(a.item)]}(${c.x},${c.y},${c.z})取出 ${a.item} 背包到账${gainedRet}/${want}(双向${retTransfer.evidence}); 箱内剩余: ${itemsText(aggregateToMap(after))}${retV.ok ? '' : ' 未取满不报取物完成'}` }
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
      const leftImportant = (loadMemory().chests || []).filter(c => Math.hypot(c.x - cx, c.z - cz) <= 64)
        .flatMap(c => Object.entries(c.items || {}).filter(([n]) => prio(n) < 5).map(([n, v]) => `${n}x${v}`))
      const packOk = cooked >= 16 && leftImportant.length === 0
      return { ok: packOk, verdict: packOk ? 'success' : 'partial',
        detail: `收拾营地家当${packOk ? '完成' : '未完全'}: 身上熟食${cooked}/16 穿甲${worn.join(',') || '已穿'} 背包${itemsText(invNow, 14)}; 营地箱重要家当剩余${leftImportant.length ? leftImportant.join(',') : '无'} 全部剩余${left.length ? left.join(',') : '空'}; ${notes.join('; ')}` }
    },
    async idle (a, gen) { const tIdle = Date.now(); while (gen === generation) await sleep(1000); return { ok: true, verdict: 'noop', detail: `待机结束(待机${Math.round((Date.now() - tIdle) / 1000)}秒被新技能/停下打断)` } },
    async stop () { return { ok: true, verdict: 'noop', detail: '已停下当前技能' } }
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
    await discardJunk(gen).catch(() => {}) // 整理先丢超量垃圾, 不给leaf_litter排位置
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
    // 验收实查: 同类非满堆<=1(合并完) + 前 items.length 个目标格与期望顺序一致
    const partialByName = {}
    for (const i of items) if ((i.stackSize || 64) > 1 && i.count < (i.stackSize || 64)) partialByName[i.name] = (partialByName[i.name] || 0) + 1 // 工具/盔甲不可堆叠不算未合并
    const mergedOk = Object.values(partialByName).every(n => n <= 1)
    const desiredNow = [...items].sort((x, y) =>
      rank[classifyItem(x.name)] - rank[classifyItem(y.name)] ||
      x.name.localeCompare(y.name) || y.count - x.count)
    const slotMap = slotOf()
    let misplaced = 0
    for (let idx = 0; idx < desiredNow.length; idx++) {
      const cur = slotMap.get(targets[idx])
      if (!cur || cur.name !== desiredNow[idx].name) misplaced++
    }
    return { moves, mergedOk, misplaced, verified: mergedOk && misplaced === 0,
      summary: inventorySummary(items, targets.length - items.length) }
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
  function tableSpotNear (exclude = new Set()) {
    const feet = pos().floored()
    const cells = []
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      if (Math.abs(dx) + Math.abs(dz) < 1) continue
      for (const dy of [0, -1, 1]) {
        const target = feet.offset(dx, dy, dz)
        if (exclude.has(`${target.x},${target.y},${target.z}`)) continue
        const belowBlock = (() => { try { return bot.blockAt(target.offset(0, -1, 0)) } catch { return null } })()
        cells.push({ x: target.x, y: target.y, z: target.z, dy, dist: Math.hypot(dx, dz),
          here: blockNameAt(target), below: belowBlock ? belowBlock.name : null,
          belowSolid: !!(belowBlock && belowBlock.boundingBox === 'block'), target })
      }
    }
    const pick = tableSpotPick(cells)
    return pick ? pick.target : null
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
    if (!ref) return { ok: false, detail: '下面没有实地垫着' } // 下面是空气也能贴侧面方块放(树冠悬空放台)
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
  function windowInvMap (win) {
    // 箱子/熔炉窗口打开期间 bot.inventory.items() 不随存取更新, 双向判定必须读窗口内玩家栏
    try { if (win && typeof win.items === 'function') return aggregateToMap(win.items()) } catch {}
    return aggregateToMap(bot.inventory.items())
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
  // 营地固定槽位找空位: 槽位优先, 其次营地内圈(-2..2)离槽位近的空地; 不贴已有箱子(防并成大箱子), 不出营地
  function campChestSpot (camp, category) {
    const [sx, sz] = CAMP_CHEST_SLOTS[category] || [2, -2]
    const offsets = []
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      if (dx === 0 && dz === 0) continue
      offsets.push([dx, dz, Math.hypot(dx - sx, dz - sz)])
    }
    offsets.sort((a, b) => a[2] - b[2])
    const baseY = camp.y == null ? Math.floor(pos().y) : camp.y
    for (const dy of [0, -1, 1, -2, 2]) {
      for (const [dx, dz] of offsets) {
        const target = new Vec3(camp.x + dx, baseY + dy, camp.z + dz)
        const blk = bot.blockAt(target)
        const below = bot.blockAt(target.offset(0, -1, 0))
        if (!blk || blk.name !== 'air' || !below || below.name === 'air' || LIQUIDS.has(below.name)) continue
        const adjacentChest = [[1,0],[-1,0],[0,1],[0,-1]].some(([ax, az]) => {
          const b = bot.blockAt(target.offset(ax, 0, az)); return b && /^(chest|barrel)$/.test(b.name)
        })
        if (adjacentChest) continue
        return target
      }
    }
    return null
  }
  async function reclaimEmptyCampChests (camp, keepKeys, gen) {
    const list = emptyCampChestReclaimList(loadMemory(), camp, keepKeys).slice(0, 4)
    let done = 0
    for (const c of list) {
      if (gen !== generation) break
      const target = new Vec3(c.x, c.y, c.z)
      const blk = bot.blockAt(target)
      if (!blk || !/^(chest|barrel)$/.test(blk.name)) { removeChestMemory(target); continue }
      const go = await gotoNear(target.x, target.y, target.z, 2, gen, 60000)
      if (!go.ok) continue
      // 挖前开箱验空: 记忆说空不算, 实际有东西更新记忆不挖(不挖有物/别人箱子)
      let win = null
      try {
        win = await openChestWindow(bot.blockAt(target))
        const inside = aggregateToMap(readContainerItems(win))
        await closeChestWindow(win); win = null
        if (Object.values(inside).some(v => v > 0)) { updateChestMemory(target, inside); continue }
      } catch { if (win) await closeChestWindow(win); continue }
      try {
        await digTimeout(bot.blockAt(target), 'reclaim_chest')
        await sleep(400)
        const after = bot.blockAt(target)
        if (after && /^(chest|barrel)$/.test(after.name)) continue
        removeChestMemory(target)
        await pickupNearbyDrops(gen, 8)
        done++
        log(`[store] 回收营地空箱(${c.x},${c.y},${c.z})挖回带走, 不留空箱占地`)
      } catch (e) { log(`[store] 回收空箱(${c.x},${c.y},${c.z})失败: ${e.message}`) }
    }
    return done
  }
  async function depositIntoChest (chestPos, args, gen, category) {
    const blk = bot.blockAt(chestPos)
    if (!blk) return { ok: false, detail: `箱子(${chestPos.x},${chestPos.y},${chestPos.z})不见了` }
    let win = null
    try {
      win = await openChestWindow(blk)
      const plan = depositPlan(bot.inventory.items(), args)
      if (!plan.length) return { ok: false, detail: '打开箱子后发现没有可存的材料了' }
      const before = windowInvMap(win)
      const boxBefore = aggregateToMap(readContainerItems(win))
      const errors = []
      for (const p of plan) {
        if (gen !== generation) break
        const type = p.type != null ? p.type
          : (bot.registry.itemsByName[p.name] && bot.registry.itemsByName[p.name].id)
        try { await win.deposit(type, null, p.count); await sleep(150) } catch (e) { errors.push(`${p.name}: ${e.message}`) }
      }
      await sleep(200)
      const after = windowInvMap(win)
      // 打开箱子读实际内容更新记忆, 不靠自己记的账; 双向判定: 背包减少=箱子增加才算存入
      const inside = aggregateToMap(readContainerItems(win))
      updateChestMemory(chestPos, inside, null, category)
      const transfer = judgeTransfer(before, after, boxBefore, inside)
      const deposited = {}
      for (const p of plan) {
        const n = Math.min((before[p.name] || 0) - (after[p.name] || 0),
          (inside[p.name] || 0) - (boxBefore[p.name] || 0))
        if (n > 0) deposited[p.name] = n
      }
      if (!transfer.verified) return { ok: false, verdict: 'fail',
        detail: `没存进去双向无对上(${transfer.evidence}, 箱子可能满了)${errors.length ? ': ' + errors.join('; ') : ''}; 箱内: ${itemsText(inside)}` }
      const planTotal = plan.reduce((x, q) => x + q.count, 0)
      const depOk = transfer.verified >= planTotal && transfer.oneSided === 0
      return { ok: depOk, verdict: depOk ? 'success' : 'partial',
        detail: `存入双向验证 ${itemsText(deposited)}(${transfer.verified}/${planTotal}) 到储物箱(${chestPos.x},${chestPos.y},${chestPos.z}); 箱内现有: ${itemsText(inside)}; 工具/食物/火把留随身${errors.length ? '; 部分失败: ' + errors.join('; ') : ''}` }
    } catch (e) {
      return { ok: false, detail: `打开/存入箱子(${chestPos.x},${chestPos.y},${chestPos.z})失败: ${e.message}` }
    } finally { await closeChestWindow(win) }
  }
  async function pickupNearbyDrops (gen, maxDist = 16) {
    // 挖/打/合成后捡完附近掉落再走, 背包到账确认
    const before = bot.inventory.items().reduce((x, i) => x + i.count, 0)
    for (let t = 0; t < 10 && gen === generation; t++) {
      const drops = Object.values(bot.entities || {}).filter(e => e && e.name === 'item' && e.position && e.position.distanceTo(pos()) < maxDist)
        .filter(e => dropWorthPicking(dropItemName(e), invMapSafe())) // leaf_litter/超量dirt不主动捡
        .sort((a, b) => a.position.distanceTo(pos()) - b.position.distanceTo(pos()))
      if (!drops.length) break
      const dp = drops[0].position
      if (dp.distanceTo(pos()) > 2.5) await gotoNear(dp.x, dp.y, dp.z, 1, gen, 8000)
      else { try { await bot.lookAt(dp.offset(0, 0.3, 0), true) } catch {}; bot.setControlState('forward', true); await sleep(500); bot.clearControlStates() }
      await sleep(250)
    }
    const after = bot.inventory.items().reduce((x, i) => x + i.count, 0)
    if (after > before) log(`[pickup] 捡掉落到账 +${after - before}`)
    await discardJunk(gen).catch(() => {}) // 路过自动吸进的leaf_litter/超量dirt丢掉不囤
    return after - before
  }
  async function digTimeout (blk, ms = 12000, purpose) {
    if (typeof ms === 'string') { purpose = ms; ms = 12000 }
    const fail = chk => { const e = new Error(chk.reason); e.code = chk.code; e.action = chk.action; log(`[dig] 挖前拦截 ${blk && blk.name}@${blk && blk.position} purpose=${purpose}: ${chk.reason}`); throw e }
    if (!blk || !blk.position) fail({ code: 'not_block', action: 'blacklist', reason: '目标方块不存在, 换目标' })
    // 中央硬门禁: 所有入口(collect/mine/escape/repair/farm/砍树/拆垫)挖前统一过 digCheck
    const ownShelter = purpose === 'repair' && (loadMemory().shelters || []).some(sh => sh && !sh.dismantled &&
      (sh.blocks || []).some(b => b.x === blk.position.x && b.y === blk.position.y && b.z === blk.position.z))
    const campFlatOwn = purpose === 'camp_flatten' && isNaturalDigBlock(blk.name) &&
      (() => { const c = campPlaceOf(loadMemory()); return c && Math.hypot(blk.position.x - c.x, blk.position.z - c.z) <= 4 })()
    // 脱困挖天然方块(原木/树叶/土石)豁免保护区半径/密集拦截: 05:39真机卡树冠, escapeDiggable已筛天然+非人造, digTimeout再拦等于永远出不去; 人造方块本身仍禁挖
    const escapeNatural = purpose === 'escape' && !isManMadeBlock(blk.name) &&
      (isNaturalDigBlock(blk.name) || (/(_log|_wood|_stem|_hyphae)$/.test(blk.name) && !/^stripped_/.test(blk.name)))
    const ownTemp = escapeNatural || campFlatOwn || (purpose === 'repair' && (['crafting_table','furnace','torch','wall_torch'].includes(blk.name) || /_bed$/.test(blk.name) || ownShelter)) || (purpose === 'reclaim_chest' && /^(chest|barrel)$/.test(blk.name))
    const pr = isProtected(blk.position, ownTemp ? null : blk.name)
    const eye = pos().offset(0, bot.entity.eyeHeight || 1.62, 0)
    const center = blk.position.offset(0.5, 0.5, 0.5)
    const solidAt = (x, y, z) => {
      const b = bot.blockAt(new Vec3(x, y, z))
      return !!(b && b.boundingBox === 'block' && !['air','cave_air','water','lava'].includes(b.name) && !/_leaves$|vine/.test(b.name))
    }
    const exposed = dryExposedTarget([[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].map(([dx,dy,dz]) => {
      const b = bot.blockAt(blk.position.offset(dx, dy, dz)); return b ? b.name : 'air'
    }))
    const chk = digCheck({ purpose, blockName: blk.name,
      protectedReason: (pr.protected && !ownTemp) ? pr.reason : '',
      ownTemp, diggable: blk.diggable,
      pickTier: pickTierOf(bot.inventory.items().map(i => i.name)),
      exposed, distance: eye.distanceTo(center),
      underFoot: blk.position.x === Math.floor(pos().x) && blk.position.z === Math.floor(pos().z) &&
        blk.position.y === Math.floor(pos().y) - 1,
      visible: digLineClear(eye, blk.position, solidAt) })
    if (!chk.ok) fail(chk)
    log(`[dig] 目标${purpose} 挖 ${blk.name}@${blk.position} (可见可挖检查过)`)
    await equipBestTool(blk)
    try { await bot.lookAt(center, true) } catch {}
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
  function rememberCampBedIfNear (bedBlock) {
    if (!bedBlock || !bedBlock.position) return false
    const camp = campPlaceOf(loadMemory())
    if (!camp || Math.hypot(bedBlock.position.x - camp.x, bedBlock.position.z - camp.z) > 24) return false
    const mem = loadMemory(); const bed = recordCampBed(mem, bedBlock.position, bedBlock.name); saveMemory(mem)
    log(`[camp-bed] 营地床已识别记坐标 ${bed.x},${bed.y},${bed.z} (${bedBlock.name}), 以后夜里回营地睡这张床不问羊毛`)
    return true
  }
  async function scanCampBed (camp) {
    // 营地床扫24格(旧逻辑只扫身边8格, 床在营地另一头/坡下就当没床凑羊毛)
    if (!camp) return null
    try {
      const positions = bot.findBlocks({ matching: b => b && /_bed$/.test(b.name || ''), maxDistance: 48, count: 32 }) || []
      const beds = positions.map(pp => bot.blockAt(pp)).filter(b => b && /_bed$/.test(b.name) && b.position.y >= 55 &&
        Math.hypot(b.position.x - camp.x, b.position.z - camp.z) <= 24)
        .sort((x, y) => Math.hypot(x.position.x - camp.x, x.position.z - camp.z) - Math.hypot(y.position.x - camp.x, y.position.z - camp.z))
      log(`[camp-bed] 扫营地床 camp=${camp.x},${camp.z} 候选${positions.length} 营地24格内${beds.length}${beds.length ? ' 最近' + beds[0].name + '@' + beds[0].position.x + ',' + beds[0].position.y + ',' + beds[0].position.z : ' 没扫到实床'}`)
      if (beds.length) { rememberCampBedIfNear(beds[0]); return beds[0] }
    } catch (e) { log('[camp-bed] 扫营地床失败: ' + e.message) }
    return null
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
  let armorCtxState = null // 情境滞后保持状态(holdArmorContext), 防边界抖动
  let lastArmorCtxKey = ''
  function armorEnvNow () {
    const p = bot.entity.position
    const feet = p.floored()
    const nameAt = v => { try { const b = bot.blockAt(v); return b ? b.name : null } catch { return null } }
    let powderSnowNear = false, lavaNear = false, fireNear = false
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 1; dy++) {
      const n = nameAt(feet.offset(dx, dy, dz))
      if (n === 'powder_snow') powderSnowNear = true
      else if (n === 'lava') lavaNear = true
      else if (n === 'fire' || n === 'soul_fire' || n === 'magma_block') fireNear = true
    }
    const feetBlock = nameAt(feet), headBlock = nameAt(feet.offset(0, 1, 0))
    let biome = null
    try { const b = bot.blockAt(feet); biome = b && b.biome ? b.biome.name : null } catch {}
    const entities = Object.values(bot.entities || {})
      .filter(e => e && e !== bot.entity && e.name && e.position)
      .map(e => ({ name: e.name, distance: e.position.distanceTo(p) }))
    return {
      dimension: bot.game ? bot.game.dimension : null, biome, entities,
      feetBlock, belowBlock: nameAt(feet.offset(0, -1, 0)), powderSnowNear, lavaNear, fireNear,
      inLava: feetBlock === 'lava' || headBlock === 'lava',
      inWater: feetBlock === 'water', headInWater: headBlock === 'water',
      onGround: bot.entity.onGround, vy: bot.entity.velocity ? bot.entity.velocity.y : 0
    }
  }
  async function equipBestArmor (why = '自查') {
    if (armorBusy || !bot.entity || !(bot.health > 0) || bot.targetDigBlock) return []
    armorBusy = true
    const worn = []
    try {
      const held = holdArmorContext(armorCtxState, armorContextFrom(armorEnvNow()), Date.now())
      armorCtxState = held.state
      const ctx = held.ctx
      const ctxKey = ARMOR_CTX_KEYS.filter(k => ctx[k]).join('+') || '无情境'
      if (ctxKey !== lastArmorCtxKey) { lastArmorCtxKey = ctxKey; log(`[equip] 选甲情境: ${ctxKey}${ctx.reasons.length ? ' (' + ctx.reasons.join(',') + ')' : ''}`) }
      const slots = bot.inventory.slots || []
      const equipped = { head: slots[5], torso: slots[6], legs: slots[7], feet: slots[8], 'off-hand': slots[45] }
      for (const step of armorPlan(bot.inventory.items(), equipped, ctx, bot.registry)) {
        try {
          await bot.equip(step.item, step.dest)
          worn.push(step.item.name)
          log(`[equip] 自动穿甲(${why}/${ctxKey}): ${step.item.name} -> ${step.dest}${step.replace ? ' 换下' + step.replace : ''}`)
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
  let lastAttackAt = 0; let lastAttackWeapon = null
  // 当前充能: 换武器原版重置充能刻度, 按刚出手算保守等满
  function currentCharge (weapon) {
    if (weapon !== lastAttackWeapon && lastAttackAt) return attackCharge(weapon, 0)
    return attackCharge(weapon, Date.now() - lastAttackAt)
  }
  async function waitCharge (weapon, targetCharge = 0.9) {
    if (weapon !== lastAttackWeapon && lastAttackAt) lastAttackAt = Date.now() // 换武器重置充能
    const wait = attackChargeWaitMs(weapon, Date.now() - lastAttackAt, targetCharge)
    if (wait > 0) await sleep(wait)
  }
  // 暴击环境: 水/梯子藤蔓/蛛网/骑乘/缓降失明漂浮都会让暴击失效
  function combatEnv () {
    const feet = bot.blockAt(pos().floored()); const head = bot.blockAt(pos().offset(0, 1, 0).floored())
    const names = [feet && feet.name, head && head.name]
    const CLIMB = /^(ladder|vine|cave_vines|cave_vines_plant|twisting_vines|twisting_vines_plant|weeping_vines|weeping_vines_plant|scaffolding)$/
    let badEffect = null
    try {
      const eff = bot.entity.effects || {}
      const byName = (bot.registry && bot.registry.effectsByName) || {}
      for (const [label, keys, fallbackId] of [['缓降', ['SlowFalling', 'slow_falling'], 28],
        ['失明', ['Blindness', 'blindness'], 15], ['漂浮', ['Levitation', 'levitation'], 25]]) {
        const id = keys.map(k => byName[k] && byName[k].id).find(v => v != null)
        if (eff[id != null ? id : fallbackId]) { badEffect = label; break }
      }
    } catch {}
    return { inWater: names.includes('water'), onClimbable: names.some(n => n && CLIMB.test(n)),
      inCobweb: names.includes('cobweb'), riding: checkVehicleState('战斗状态判定'), badEffect }
  }
  // 选招上下文: 崖边(身后落差>=3或危险落点)/怪在台阶边缘/怪贴脸
  function attackContext (target) {
    const p = pos(); const tp = target.position
    const dx = tp.x - p.x; const dz = tp.z - p.z; const len = Math.hypot(dx, dz) || 1
    const ux = dx / len; const uz = dz / len
    let edgeDanger = false; let knockOffLedge = false
    try {
      const behind = landingVerdictAt(new Vec3(Math.floor(p.x - ux * 2), Math.floor(p.y), Math.floor(p.z - uz * 2)), { maxScan: 16 })
      edgeDanger = behind.heightDiff >= 3 || !behind.verdict.ok
      const behindTarget = landingVerdictAt(new Vec3(Math.floor(tp.x + ux * 2), Math.floor(tp.y), Math.floor(tp.z + uz * 2)), { maxScan: 16 })
      knockOffLedge = (tp.y - p.y >= 0.9) || behindTarget.heightDiff >= 2
    } catch {}
    return { targetName: target.name, dist: tp.distanceTo(p), hp: bot.health, food: bot.food,
      edgeDanger, knockOffLedge, crowded: tp.distanceTo(p) < 1.8, ...combatEnv() }
  }
  // 疾跑击退: 疾跑+出手=击退增强(无暴击), 推开后立刻后撤拉开; 充能同样等>=84.8%不打折砍
  async function sprintKnockbackAttack (target, why) {
    const weapon = await equipWeapon()
    await waitCharge(weapon, 0.9)
    if (!target.position || target.isValid === false) return { ok: false, move: 'sprint_knockback', detail: '目标已消失' }
    try { bot.pathfinder.setGoal(null) } catch {}
    bot.clearControlStates()
    try { await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true) } catch {}
    bot.setControlState('forward', true); sprintKey(true) /*保命/战斗豁免, 饥饿<=6仍禁*/ // 疾跑状态下出手才有击退增强
    let dist = target.position.distanceTo(pos())
    for (let i = 0; i < 16 && dist > 3.0; i++) { await sleep(25); if (!target.position) break; dist = target.position.distanceTo(pos()) }
    const charge = currentCharge(weapon)
    if (!target.position || dist > 3.4 || charge < CRIT_CHARGE_MIN) {
      bot.clearControlStates()
      log(`[combat] 疾跑击退取消: 距离${dist.toFixed(1)}格 充能${Math.round(charge * 100)}%, 不乱砍`)
      return { ok: false, move: 'sprint_knockback', detail: '距离/充能不满足, 未出手' }
    }
    bot.attack(target) // 出手瞬间保持forward+sprint
    lastAttackAt = Date.now(); lastAttackWeapon = weapon
    log(`[combat] 疾跑击退 weapon=${weapon || '空手'} 充能${Math.round(charge * 100)}% 距离${dist.toFixed(1)}格 ${why || ''}`)
    await sleep(150)
    bot.clearControlStates()
    bot.setControlState('back', true); sprintKey(true) /*保命/战斗豁免, 饥饿<=6仍禁*/ // 推开后立刻后撤拉开
    await sleep(450)
    bot.clearControlStates()
    return { ok: true, move: 'sprint_knockback', detail: '疾跑击退后撤' }
  }
  async function critAttack (target, ctx = {}) {
    const weapon = await equipWeapon()
    // 选招: 需拉开/保命/暴击环境不成立 -> 疾跑击退; 苦力怕/血低 -> 不出手交回上层撤退
    const decision = attackMoveDecision({ ...attackContext(target), charge: 1, ...ctx })
    if (decision.move === 'sprint_knockback') return sprintKnockbackAttack(target, decision.reason)
    if (decision.move === 'retreat') { log(`[combat] 不出手: ${decision.reason}`); return { ok: false, move: 'retreat', detail: decision.reason } }
    await waitCharge(weapon, 0.9) // 起跳前充能>=90%, 下落出手时满充能(>=84.8%下限)
    if (!target.position || target.isValid === false) return { ok: false, move: 'crit', detail: '目标已消失' }
    try { bot.pathfinder.setGoal(null) } catch {}
    // 出手前停疾跑: 清全部控制再跳, 疾跑出手只击退不暴击
    bot.clearControlStates()
    bot.setControlState('sprint', false)
    try { await bot.lookAt(target.position.offset(0, target.height * 0.8, 0), true) } catch {}
    bot.setControlState('jump', true)
    await sleep(120)
    bot.setControlState('jump', false)
    let gate = null
    for (let i = 0; i < 30; i++) {
      gate = critGate({ charge: currentCharge(weapon), onGround: bot.entity.onGround,
        vy: bot.entity.velocity ? bot.entity.velocity.y : 0,
        sprinting: bot.getControlState('sprint') && bot.getControlState('forward'),
        dist: target.position ? target.position.distanceTo(pos()) : 99, ...combatEnv() })
      if (gate.ok) break
      if (bot.entity.onGround && i > 8) break // 已落地还没等到下落窗口, 本轮不出手
      await sleep(20)
    }
    if (!gate || !gate.ok) {
      // 等不到下落/环境不成立: 不普通砍糊弄, 侧移拉开等下一轮(充能保持满)
      log(`[combat] 跳劈取消不出手: ${gate ? gate.reasons.join('/') : '无状态'} weapon=${weapon || '空手'}`)
      bot.clearControlStates()
      return { ok: false, move: 'crit', detail: `暴击条件不满足未出手: ${gate ? gate.reasons.join('/') : ''}` }
    }
    const chargeAtHit = currentCharge(weapon)
    bot.attack(target)
    lastAttackAt = Date.now(); lastAttackWeapon = weapon
    log(`[combat] 下落暴击 weapon=${weapon || '空手'} vy=${bot.entity.velocity ? bot.entity.velocity.y.toFixed(2) : '?'} 充能${Math.round(chargeAtHit * 100)}%`)
    let dir = Math.random() < 0.5 ? 'left' : 'right'
    const sideOk = d => { const yaw = bot.entity.yaw || 0; const sgn = d === 'left' ? 1 : -1
      const cell = pos().offset(Math.cos(yaw) * sgn * 1.5, 0, -Math.sin(yaw) * sgn * 1.5).floored()
      const f = bot.blockAt(cell)
      return (f && f.boundingBox === 'block' && !LANDING_HAZARDS.has(f.name)) || landingVerdictAt(cell, { maxHeightDiff: 2 }).verdict.ok }
    if (!sideOk(dir)) dir = sideOk(dir === 'left' ? 'right' : 'left') ? (dir === 'left' ? 'right' : 'left') : null
    if (dir) bot.setControlState(dir, true) // 两边都是悬崖就不侧移, 不为走位掉坑
    await sleep(300)
    bot.clearControlStates()
    return { ok: true, move: 'crit', detail: '下落暴击' }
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


// ---------- 氧气上浮保命(最高优先): 剩1/3打断一切水下作业, 头顶封堵水平找出口/气穴 ----------
  let oxygenMode = 'normal'; let oxygenBusy = false
  let oxygenCooldownUntil = 0; let oxygenSample = { oxygen: null, at: 0 }
  let lastOxygenHelpAt = 0
  function headBlockName () {
    const b = bot.blockAt(pos().floored().offset(0, 1, 0))
    return b ? b.name : null
  }
  function depthToAirAbove () {
    const feet = pos().floored()
    for (let dy = 1; dy <= 40; dy++) {
      const b = bot.blockAt(feet.offset(0, dy, 0))
      if (!b) return null
      if (b.name === 'air' || b.name === 'cave_air') return dy - 1
      if (b.name !== 'water' && b.name !== 'bubble_column') return null // 头顶封堵
    }
    return null
  }
  function scanAirExits (tried) {
    const feet = pos().floored(); const p = pos(); const out = []; const seen = new Set()
    const add = c => {
      const key = `${c.x},${c.y},${c.z},${c.kind}`
      if (seen.has(key) || (tried && tried.has(`${c.x},${c.y},${c.z}`))) return
      seen.add(key)
      c.dist = Math.hypot(c.x + 0.5 - p.x, c.y + 0.5 - p.y, c.z + 0.5 - p.z)
      out.push(c)
    }
    for (let dx = -12; dx <= 12; dx++) for (let dz = -12; dz <= 12; dz++) {
      if (dx * dx + dz * dz > 144) continue
      const colX = feet.x + dx, colZ = feet.z + dz
      // 水面出口: 该列从脚层往上水柱连通到空气
      let sawWater = false; let surfaceY = null; let blocked = false
      for (let dy = 0; dy <= 24; dy++) {
        const b = bot.blockAt(new Vec3(colX, feet.y + dy, colZ))
        if (!b) { blocked = true; break }
        if (b.name === 'water' || b.name === 'bubble_column') { sawWater = true; continue }
        if (b.name === 'air' || b.name === 'cave_air') { if (sawWater) surfaceY = feet.y + dy; break }
        blocked = true; break // 封堵/实心, 这列到不了水面
      }
      if (surfaceY != null && !blocked) add({ kind: 'surface', x: colX, y: surfaceY, z: colZ }) // y=水面空气格, 头要进这格换气
      // 气穴/气泡柱: 脚层附近上下几格的空气格、门梯子格、气泡柱、岩浆块上方下沉气泡
      for (let dy = -1; dy <= 5; dy++) {
        const cell = new Vec3(colX, feet.y + dy, colZ)
        const b = bot.blockAt(cell)
        if (!b) continue
        if (b.name === 'bubble_column') {
          let drag = false
          try { const pr = b.getProperties ? b.getProperties() : null; drag = !!(pr && (pr.drag === true || pr.drag === 'true')) } catch {}
          add({ kind: drag ? 'bubble_down' : 'bubble_up', x: colX, y: cell.y, z: colZ })
        } else if (b.name === 'magma_block') {
          const above = bot.blockAt(cell.offset(0, 1, 0))
          if (above && (above.name === 'water' || above.name === 'bubble_column')) {
            add({ kind: 'bubble_down', x: colX, y: cell.y + 1, z: colZ, hazard: true })
          }
        } else {
          const kind = airPocketKind(b.name)
          // 只认被水包围/贴水的气穴(水下洞穴/门后空气), 地面普通空气由surface候选覆盖
          if (kind && kind !== 'air_pocket') add({ kind, x: colX, y: cell.y, z: colZ })
          else if (kind === 'air_pocket') {
            const below = bot.blockAt(cell.offset(0, -1, 0))
            const above = bot.blockAt(cell.offset(0, 1, 0))
            const sideWater = [[1,0],[-1,0],[0,1],[0,-1]].some(([ox, oz]) => {
              const s = bot.blockAt(cell.offset(ox, 0, oz)); return s && s.name === 'water'
            })
            // 封闭气穴: 贴水且上方不是开阔空气(水面空气走surface候选, 玻璃顶上空气下方是玻璃不算气穴)
            if (((below && below.name === 'water') || sideWater) && above && above.name !== 'air' && above.name !== 'cave_air') {
              add({ kind, x: colX, y: cell.y, z: colZ })
            }
          }
        }
      }
      // 挖开封堵: 近处(<=4格)列头顶第一块实心, 其上是空气才值得挖(冰/玻璃/石盖)
      if (dx * dx + dz * dz <= 16) {
        for (let dy = 2; dy <= 5; dy++) {
          const cell = new Vec3(colX, feet.y + dy, colZ)
          const b = bot.blockAt(cell)
          if (!b) break
          if (b.name === 'water' || b.name === 'bubble_column' || b.name === 'air' || b.name === 'cave_air') continue
          const above = bot.blockAt(cell.offset(0, 1, 0))
          if (above && (above.name === 'air' || above.name === 'cave_air') && isDiggableCeiling(b.name)) {
            add({ kind: 'dig_ceiling', x: colX, y: cell.y, z: colZ, blockName: b.name,
              digBlocks: 1, manMade: isManMadeBlock(b.name),
              protected: (() => { try { return isProtected(cell, b.name).protected } catch { return false } })() })
          }
          break
        }
      }
    }
    return out
  }
  async function swimToward (target, gen, timeoutMs) {
    const t0 = Date.now(); let lastPos = pos().clone(); let lastMoveAt = Date.now()
    while (gen === generation && Date.now() - t0 < timeoutMs) {
      const p = pos()
      const d = p.distanceTo(target)
      if (d < 0.6) break
      if (d < 1.1 && headBlockName() !== 'water') break // 头还在水里不算到达, 继续跳着把头顶出水面
      if (headBlockName() !== 'water' && (bot.oxygenLevel == null || bot.oxygenLevel >= OXYGEN_RECOVER)) break
      try { await bot.lookAt(target, true) } catch {}
      bot.setControlState('forward', Math.hypot(target.x - p.x, target.z - p.z) > 0.4) // 已在目标列正下方只跳不上墙
      sprintKey(true) // 水下换气保命疾跑豁免
      bot.setControlState('jump', target.y > p.y - 0.2) // 目标不低于脚层就上浮游, 低处气穴平游不顶天花板
      if (p.distanceTo(lastPos) > 0.3) { lastPos = p.clone(); lastMoveAt = Date.now() }
      else if (Date.now() - lastMoveAt > 3000) break // 卡住换出口, 不原地耗氧
      await sleep(150)
    }
    try { bot.clearControlStates() } catch {}
    return pos().distanceTo(target) < 1.6
  }
  async function surfaceForAir (gen) {
    const tried = new Set(); const t0 = Date.now()
    while (gen === generation && bot.health > 0 && Date.now() - t0 < 60000) {
      const oxygen = bot.oxygenLevel
      if (headBlockName() !== 'water' && oxygen != null && oxygen >= OXYGEN_RECOVER) {
        log(`[氧气] 已换气补满 ${oxygen}/${OXYGEN_MAX}, 安全`)
        return { ok: true, detail: `氧气补到${oxygen}` }
      }
      if (headBlockName() !== 'water') {
        // 头已出水/进气穴: 原地保持等补到18, 不立刻下潜作业(迟滞)
        bot.setControlState('jump', true)
        await sleep(300)
        continue
      }
      const exits = scanAirExits(tried)
      const best = chooseAirExit(exits, { oxygen: oxygen == null ? OXYGEN_TRIGGER : oxygen })
      if (!best) {
        // 实在出不去: 贴最近气穴续命(scan已含)都没有时, 告急挖头顶/聊天求助, 保命优先
        if (Date.now() - lastOxygenHelpAt > 30000) {
          lastOxygenHelpAt = Date.now()
          const pp = pos()
          log(`[氧气] 头顶封堵且12格内无出口/气穴, 氧气${oxygen}, 求助并继续找`)
          try {
            const others = Object.keys(bot.players || {}).filter(n => n !== bot.username)
            if (others.length) bot.chat(`救命, 我被困水下了氧气快没了, 在 ${Math.round(pp.x)},${Math.round(pp.y)},${Math.round(pp.z)} 附近`)
          } catch {}
        }
        bot.setControlState('jump', true) // 贴顶找缝隙空气, 不沉底
        await sleep(600)
        try { bot.clearControlStates() } catch {}
        if (oxygen != null && oxygen <= OXYGEN_EMERGENCY) tried.clear() // 告急重试所有出口含挖人造封堵
        continue
      }
      const exitKey = `${best.kind}@${best.x},${best.y},${best.z}`
      if (exitKey !== surfaceForAir._lastExitKey || Date.now() - (surfaceForAir._lastExitLogAt || 0) > 5000) {
        surfaceForAir._lastExitKey = exitKey; surfaceForAir._lastExitLogAt = Date.now()
        log(`[氧气] 氧气${oxygen}, 前往出口 ${exitKey} 距${best.dist.toFixed(1)}格 评分${Math.round(best.score)}${best.blockName ? ' 封堵=' + best.blockName : ''}`)
      }
      if (best.kind === 'dig_ceiling') {
        const cell = new Vec3(best.x, best.y, best.z)
        await swimToward(cell.offset(0.5, -1.6, 0.5), gen, 8000)
        const blk = bot.blockAt(cell)
        if (blk && blk.name !== 'air' && blk.name !== 'cave_air' && blk.name !== 'water') {
          bot.setControlState('jump', true) // 水下挖封堵按住上浮贴顶, 不沉底把挖掘进度清掉(隔离实测挖玻璃超时)
          try {
            if ((best.manMade || best.protected) && oxygen != null && oxygen <= OXYGEN_EMERGENCY) {
              // 告急挖人造/保护区封堵保命: 绕过常规门禁但必须记录, 事后可查可补
              log(`[氧气] 告急保命挖开人造封堵 ${blk.name}@${cell} 氧气${oxygen}`)
              try {
                const mem = loadMemory()
                mem.oxygenEmergencyDigs = [...(mem.oxygenEmergencyDigs || []),
                  { block: blk.name, x: cell.x, y: cell.y, z: cell.z, oxygen, at: Date.now() }].slice(-20)
                saveMemory(mem)
              } catch {}
              if (!bot.canDigBlock(blk)) throw new Error(`封堵${blk.name}挖不动/够不着, 换出口`)
              await equipBestTool(blk)
              try { await bot.lookAt(cell.offset(0.5, 0.5, 0.5), true) } catch {}
              await Promise.race([bot.dig(blk), sleep(15000).then(() => { throw new Error('挖封堵超时') })])
            } else {
              await digTimeout(blk, 15000, 'escape')
            }
          } catch (e) {
            log(`[氧气] 挖封堵 ${blk.name} 失败: ${e.message}, 换出口`)
            tried.add(`${best.x},${best.y},${best.z}`)
            try { bot.stopDigging(); bot.clearControlStates() } catch {}
            continue
          }
        }
        bot.setControlState('jump', true); await sleep(800)
        try { bot.clearControlStates() } catch {}
        continue
      }
      const target = new Vec3(best.x + 0.5, best.y - (best.kind === 'surface' ? 0.4 : 0.9), best.z + 0.5) // 头进目标格; 水面目标脚要更高才顶得出头
      const arrived = await swimToward(target, gen, 15000)
      if (!arrived && headBlockName() === 'water') {
        tried.add(`${best.x},${best.y},${best.z}`)
        log(`[氧气] 出口 ${best.kind}@${best.x},${best.y},${best.z} 没游到, 换下一个`)
      }
      // 到气穴/气泡柱/水面后循环顶部等补满; 头还在水里先跳着顶出水面再重扫, 不原地耗氧
      if (headBlockName() === 'water') { bot.setControlState('jump', true); await sleep(800); try { bot.clearControlStates() } catch {} }
      if (best.kind === 'bubble_down') { bot.setControlState('jump', true); await sleep(500) }
    }
    try { bot.clearControlStates() } catch {}
    const ok = bot.oxygenLevel != null && bot.oxygenLevel >= 16
    return { ok, detail: ok ? `氧气恢复${bot.oxygenLevel}` : `上浮换气未完成氧气${bot.oxygenLevel}` }
  }
  function startOxygenRescue (decision) {
    oxygenBusy = true; oxygenMode = 'surfacing'
    const resume = current ? { name: current.name, args: current.args } : null
    log(`[氧气保命] ${decision.reason}, 中断 ${resume ? resume.name : '无'} -> 上浮换气(最高优先)`)
    generation++
    current = null
    if (queued) { const q = queued; queued = null; q.resolve(result(q.name, false, '氧气保命抢占, 排队技能取消')) }
    try { bot.pathfinder.setGoal(null); bot.clearControlStates(); bot.stopDigging() } catch {}
    const gen = generation
    ;(async () => {
      try {
        const r = await surfaceForAir(gen)
        log(`[氧气保命] ${r.ok ? '换气成功' : '换气未完成'}: ${r.detail}`)
      } catch (e) { log('[氧气保命] 出错: ' + e.message) }
      oxygenBusy = false; oxygenMode = 'normal'
      oxygenCooldownUntil = Date.now() + 4000
      try { bot.clearControlStates() } catch {}
      if (resume && ['develop', 'travel', 'hunt', 'collect', 'mine', 'farm'].includes(resume.name) &&
        bot.health > 6 && gen === generation) {
        log(`[氧气保命] 安全, 恢复 ${resume.name}`)
        run(resume.name, { ...resume.args, _resume: true }).catch(() => {})
      }
    })()
  }
  // 300ms保命反射: 不等技能/AI决策, 危险立刻中断当前动作逃跑/进食, 安全后恢复原技能
  let lastReflexAt = 0; let reflexPromise = null // reflexBusy/reflexAct 在 current 旁声明, state() 要报
  let hpTrack = { hp: 20, at: Date.now() } // 掉血速率: 夜里僵尸11秒打掉16血, 只看血量阈值太晚
  const reflexTimer = setInterval(async () => {
    try {
      if (!bot.entity || !(bot.health > 0)) return // 出生/死亡血量0不误触发
      // 氧气保命最高优先, 不受下面5秒反射冷却门挡(旧版<=6才跳2.5秒且不打断挖掘/封堵顶天花板):
      // 剩1/3(<=7/20)或深水预测不够上浮时抢占一切水下作业, 补到>=18才恢复(迟滞防抖动)
      if (!oxygenBusy) {
        const nowMs0 = Date.now()
        const od = oxygenDecision({ oxygen: bot.oxygenLevel, headInWater: headBlockName() === 'water',
          mode: oxygenMode, now: nowMs0, cooldownUntil: oxygenCooldownUntil,
          prevOxygen: oxygenSample.oxygen, prevAt: oxygenSample.at, depthToAir: depthToAirAbove(), trigger: adaptive.oxygenTrigger })
        if (nowMs0 - oxygenSample.at >= 2000) oxygenSample = { oxygen: bot.oxygenLevel, at: nowMs0 }
        if (od.act === 'surface') { startOxygenRescue(od); return }
      } else return // 上浮换气中, 其他反射不抢方向盘
      if (reflexBusy || Date.now() - lastReflexAt < 5000) return
      if (current && ['flee','fight','eat','sleep','hide'].includes(current.name)) return
      const rangedNear = Object.values(bot.entities || {}).filter(e => e && /^(skeleton|stray|pillager|blaze|witch)$/.test(e.name || '') && e.position && e.position.distanceTo(pos()) <= 24)
        .sort((x, y) => x.position.distanceTo(pos()) - y.position.distanceTo(pos()))
      const hostile = nearestHostile(10) || rangedNear[0] || null
      const rangedReflex = rangedNear.length ? rangedReflexDecision({ name: rangedNear[0].name,
        dist: rangedNear[0].position.distanceTo(pos()), hp: bot.health, count: rangedNear.length, hpDrop: (nowMs0 - hpTrack.at <= 4000) ? hpTrack.hp - bot.health : 0 }) : { act: null }
      const isNight = bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000
      const hasStoneSword = bot.inventory.items().some(i => /^(stone|iron|diamond|netherite)_sword$/.test(i.name))
      const inLava = (() => { const b = bot.blockAt(pos().floored()); return b && b.name === 'lava' })()
      let act = null; let why = ''
      const nowMs = Date.now()
      const hpDrop = (nowMs - hpTrack.at <= 4000) ? hpTrack.hp - bot.health : 0
      if (nowMs - hpTrack.at > 4000 || bot.health > hpTrack.hp) hpTrack = { hp: bot.health, at: nowMs }
      const hostileDist = hostile ? hostile.position.distanceTo(pos()) : 999
      const creeperEnt = Object.values(bot.entities || {}).filter(e => e && e.name === 'creeper' && e.position)
        .sort((x, y) => x.position.distanceTo(pos()) - y.position.distanceTo(pos()))[0]
      const creeperReflex = creeperReflexDecision({ creeperDist: creeperEnt ? creeperEnt.position.distanceTo(pos()) : null, oxygenBusy })
      const campUnsafeR = ((loadMemory().deathStreak || {}).campUnsafeUntil || 0) > nowMs
      const respawnGrace = campUnsafeR || (lastDeathAt && nowMs - lastDeathAt < 90000)
      if (inLava || creeperReflex.act || rangedReflex.act || (respawnGrace && hostile && (hostileDist < 8 || bot.health < 16 || isNight)) || (bot.health <= adaptive.fleeHp && hostile) || hpDrop >= 3.5 || (hostile && bot.health < adaptive.fightMinHp) || // 重生保命只防贴脸/残血/夜里: 白天满血僵尸9格不打断捡掉落主线(23:41真机); 血低无怪不逃; 苦力怕7格内例外满血也退
        (isNight && hostile && (hostileDist < 8 || !hasStoneSword || bot.health < adaptive.fightMinHp + 2))) {
        // 夜里怪贴脸(<8格)不管血满不满先拉开, 有石剑血>=16改战斗不怂跑
        const hsAll = Object.values(bot.entities || {}).filter(e => e && HOSTILES.has(e.name) && e.position && e.position.distanceTo(pos()) <= 16)
          .map(e => ({ name: e.name, dist: e.position.distanceTo(pos()) }))
        const cd = combatDecision({ hostiles: hsAll, hp: bot.health, fightMinHp: adaptive.fightMinHp, hasSword: hasStoneSword,
          hasBow: bot.inventory.items().some(i => i.name === 'bow') && bot.inventory.items().some(i => i.name === 'arrow'),
          hasShield: bot.inventory.items().some(i => i.name === 'shield') })
        act = (!creeperReflex.act && !respawnGrace && cd.act === 'fight' && hpDrop < 3.5 && hostileDist < 10) ? 'fight' : 'flee' // 重生连杀期/苦力怕7格内不打, 先退7格外
        why = inLava ? '岩浆' : creeperReflex.act ? creeperReflex.reason : rangedReflex.act ? rangedReflex.reason
          : `怪${hostile ? hostile.name : ''}${hostileDist.toFixed(1)}格/血${Math.round(bot.health)}/4秒掉${Math.round(hpDrop)}${hasStoneSword ? '' : '/没石剑'} | ${cd.reason}`
      }
      else if (bot.food <= 6) { // 紧急食物最高优先, 中断一切: 有食物吃任何食物, 没食物立刻打猎采食
        act = bot.inventory.items().some(i => FOODS.includes(i.name) || EMERGENCY_FOODS.includes(i.name)) ? 'eat' : 'hunt'
        why = `饥饿${bot.food}紧急, ${act === 'eat' ? '吃任何食物保命' : '没食物立刻打猎采食'}`
      }
      else if (bot.food <= adaptive.eatFood && bot.inventory.items().some(i => FOODS.includes(i.name))) { act = 'eat'; why = `饥饿${bot.food}<=${adaptive.eatFood}, 本地反射立刻吃不走大模型等待` }
      else if (bot.health < 16 && bot.food < 18 && bot.inventory.items().some(i => FOODS.includes(i.name))) { act = 'eat'; why = `残血${Math.round(bot.health)}/饥饿${bot.food}, 吃熟食顶到18+回血` }
      // flee已卡住冷却(悬崖/树冠移不动)且怪不贴脸没掉血: 反射不再反复派flee占主线, 让develop脱困/发育
      if (act === 'flee' && !creeperReflex.act && fleeStuck && Date.now() < fleeStuck.until &&
          Math.hypot(pos().x - fleeStuck.x, pos().z - fleeStuck.z) < 4 &&
          hostileDist >= 6 && bot.health > 12 && hpDrop < 3.5 && !inLava) {
        lastReflexAt = Date.now(); return
      }
      if (!act) return
      const gate = reflexInterruptDecision({ currentName: current && current.name, currentPlanAction: currentPlan && currentPlan.action,
        y: pos().y, hp: bot.health, inLava, hostileDist, hpDrop, rangedDist: rangedNear.length ? rangedNear[0].position.distanceTo(pos()) : null })
      if (!gate.interrupt) { lastReflexAt = Date.now(); log('[保命反射] 不打断: ' + gate.reason); return }
      lastReflexAt = Date.now(); reflexBusy = true; reflexStartedAt = Date.now()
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
          let reflexTimedOut = false
          const r = await Promise.race([impl[act]({}, gen),
            sleep(reflexTimeoutMs(act)).then(() => { reflexTimedOut = true; return { ok: false, detail: `保命反射${act}超时${reflexTimeoutMs(act) / 1000}秒, 清寻路释放锁重评估` } })])
          if (reflexTimedOut && gen === generation) {
            generation++ // 旧反射gen失效, 迟到结果不回写不抢方向盘
            try { bot.pathfinder.setGoal(null); bot.clearControlStates(); bot.stopDigging() } catch {}
            log(`[保命反射] ${act} 超时释放锁, 不永久锁定主线`)
            return result(act, false, r.detail)
          }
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
      if (resume && ['develop','travel','hunt','collect','mine','camp','sleep','go_home'].includes(resume.name) && bot.health > 6 &&
          !(((loadMemory().deathStreak || {}).campUnsafeUntil || 0) > Date.now() && bot.time && bot.time.timeOfDay > 13000 && bot.time.timeOfDay < 23000)) {
        // flee后血<16怪24格内不恢复hunt送回耗粮, 改develop重新决策躲藏/回营地
        const hNear = nearestHostile(24)
        const rd = reflexResumeDecision({ resumeName: resume.name, hp: bot.health,
          hostileDist: hNear ? hNear.position.distanceTo(pos()) : 999 })
        const resumeName = act === 'flee' ? rd.resumeName : resume.name
        const resumeArgs = resumeName === 'develop' && resume.name !== 'develop' ? { target: 'diamond', minutes: 4 } : resume.args
        log(`[保命反射] ${act === 'flee' ? rd.reason : '安全, 恢复'} ${resumeName}`)
        run(resumeName, { ...resumeArgs, _resume: true }).catch(() => {})
      } else if (queued && !current) {
        drainQueue() // 反射期间排队的普通技能等保命动作做完才开始, 不打断找食/逃跑
      }
    } catch { reflexBusy = false; reflexPromise = null; reflexAct = null }
  }, 300)
  if (reflexTimer.unref) reflexTimer.unref()
  // 拟人化批次A modes: 300ms本地tick(保命hard由上面reflexTimer管, 这里只做micro/soft,
  // 不generation++不取消当前技能; soft只在待机时做, 新技能抢占idle后gen变化自动退出)
  let modeBusy = false; let lastMode = null
  const modeCooldownUntil = {}
  let modeAnchor = null; let modeAnchorAt = Date.now(); let nextGlanceAt = Date.now() + 4000
  let watchdogAnchor = null; let watchdogSince = Date.now(); let watchdogStage = 0 // 卡死看门狗: 跳->换路->放弃, 位移>0.5格才清零
  const modesTimer = setInterval(async () => {
    try {
      if (!bot.entity || !(bot.health > 0) || modeBusy || reflexBusy || oxygenBusy) return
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
      // 卡死看门狗(跟随/过来类, gotoNear自带脱困不重复): 分级升级不原地耗
      {
        const wantsMoveW = (cur === 'follow' || cur === 'come') && playerDist != null && playerDist > 4
        if (!watchdogAnchor || p.distanceTo(watchdogAnchor) > 0.5 || !wantsMoveW) {
          watchdogAnchor = p.clone(); watchdogSince = now; watchdogStage = 0
        }
        const wd = stuckWatchdogDecision({ stuckMs: now - watchdogSince, wantsMove: wantsMoveW,
          digging: !!bot.targetDigBlock,
          pathWorking: !!(bot.pathfinder.isMining && (bot.pathfinder.isMining() || bot.pathfinder.isBuilding())) })
        const stageOf = { unstuck: 1, replan: 2, abandon: 3 }[wd.act] || 0
        if (stageOf > watchdogStage) {
          watchdogStage = stageOf
          log(`[watchdog] ${wd.act}: ${wd.reason} 当前技能=${cur}`)
          modeBusy = true
          try {
            if (wd.act === 'abandon') {
              chatIfPlayers(['我卡住了过不去, 先换个事干, 你发坐标我再寻路', '这路走不通卡死了, 我先发育, 喊我我再来'][Math.floor(Math.random() * 2)],
                { key: 'watchdog-abandon' })
              watchdogSince = now; watchdogStage = 0
              run('develop', { target: 'diamond', minutes: 4, force: true }).catch(() => {})
            } else {
              await hopAside()
              if (wd.act === 'replan') { bot.setControlState('back', true); await sleep(500); bot.clearControlStates() }
            }
          } finally { modeBusy = false }
          return
        }
      }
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
    if (!snap.candidates.length) { try { snap.candidates = hitSnapshot().candidates } catch {} } // 受伤瞬间实体还没同步到, 结算时补扫
    for (const c of snap.candidates) { // 挥手动画包常比受伤/掉血包晚到, 结算时刷新
      if (c.entity && c.entity.position && c.dist == null) c.dist = c.entity.position.distanceTo(pos()) // 距离记受伤瞬间, 不记击退后
      if (c.entity && lastSwingAt.has(c.entity.id)) c.swingAgeMs = now - lastSwingAt.get(c.entity.id)
      if (c.entity && c.entity.heldItem) c.heldItem = c.entity.heldItem.name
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
    // 反应(聊天带冷却防刷屏, 记录本身每次都记; 已死亡只记source不跳不聊天)
    if (!(bot.health > 0)) return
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
            : [`哎哟 ${name} 你偷袭我`, `嘿 ${name}, 等我发育好了再找你玩`, `${name} 别闹, 我正忙着呢`, `哎 ${name} 拍我干嘛, 我可看见你了`, `${name} 你手速挺快啊, 我都没反应过来`, `吓我一跳 ${name}, 还以为苦力怕来了`]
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
            bot.setControlState('forward', true); sprintKey(true) /*保命/战斗豁免, 饥饿<=6仍禁*/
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
        if (pendingHit && bot.health < pendingHit.hpBefore && !pendingHit.damageKnown) {
          pendingHit.damageKnown = pendingHit.hpBefore - bot.health
          const snap = pendingHit
          setTimeout(() => { if (pendingHit === snap) { pendingHit = null; finalizeHit(snap, snap.damageKnown) } }, 250)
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
  // 落地水反射: 被击退/挖穿/主动跳的高速下落统一走 waterDropReflexDecision
  // equip=离地还高先拿桶低头; place=离地2~4格窗口放水; 太低/落点危险/已有水不乱放; 落地回收水源
  let lastFallAt = 0
  let fallEquipBusy = false
  let fallPlaceBusy = false // 放水tick不重入: 重入的空桶activate会把刚放的水又装回去
  const fallTimer = setInterval(async () => {
    try {
      if (!bot.entity || !(bot.health > 0)) return
      // 落地后回收: 放过水且已站稳/在浅水里, 非战斗逃跑时装回水桶
      if (placedWater && !reclaimingWater && Date.now() - placedWater.at > 600 &&
        (bot.entity.onGround || (bot.entity.isInWater && bot.entity.velocity && Math.abs(bot.entity.velocity.y) < 0.1)) &&
        !(current && ['flee', 'fight'].includes(current.name))) {
        reclaimPlacedWater().catch(() => {})
        return
      }
      if (bot.entity.onGround || Date.now() - lastFallAt < 2500) return // lastFallAt只在放水确认后置, 未确认下个tick重试(离地4格够不着地面放不出)
      const vy = bot.entity.velocity ? bot.entity.velocity.y : 0
      const feet = pos().floored()
      let groundDist = null, landing = null
      for (let dy = 1; dy <= 48; dy++) {
        const b = bot.blockAt(feet.offset(0, -dy, 0))
        if (!b) break
        if (b.name === 'water' || b.name === 'lava' || LANDING_HAZARDS.has(b.name) ||
          FALL_SOFT.has(b.name) || b.boundingBox === 'block') { groundDist = dy; landing = b.name; break }
      }
      const bucket = bot.inventory.items().find(i => i.name === 'water_bucket')
      const d = waterDropReflexDecision({ vy, groundDist, landing,
        hasWaterBucket: !!bucket, bucketHeld: !!(bot.heldItem && bot.heldItem.name === 'water_bucket'),
        onGround: false, inWater: !!bot.entity.isInWater })
      if (d.act === 'none') return
      if (d.act === 'equip') {
        if (fallEquipBusy) return
        fallEquipBusy = true
        try {
          if (!bot.heldItem || bot.heldItem.name !== 'water_bucket') await bot.equip(bucket, 'hand')
          try { await bot.lookAt(pos().offset(0, -3, 0), true) } catch {}
        } catch {} finally { fallEquipBusy = false }
        return
      }
      // place: 窗口内连放确认循环(高速下落vy-1.7=34格/秒, 等下个tick重试来不及, 隔离实测摔死)
      if (fallPlaceBusy) return
      fallPlaceBusy = true
      const srcY = feet.y - groundDist + 1 // 水源格=落点块上方一格(决策时刻算, 落地后脚层已变不能重算)
      if (!bot.heldItem || bot.heldItem.name !== 'water_bucket') await bot.equip(bucket, 'hand')
      // 放出确认看世界方块优先(水源格出现water), 背包更新慢于下落, 只看背包会连放把水装回去
      const placedOk = () => {
        const f = pos().floored()
        for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
          const b = bot.blockAt(new Vec3(f.x + dx, srcY, f.z + dz))
          if (b && b.name === 'water') return true
        }
        return bot.inventory.items().some(i => i.name === 'bucket') &&
          !bot.inventory.items().some(i => i.name === 'water_bucket')
      }
      let gdNow = groundDist
      for (let attempt = 0; attempt < 4 && !placedOk(); attempt++) {
        // 同步低头+立刻放: await转头会错过窗口; equip阶段已低头瞄地面
        try { bot.look(bot.entity.yaw, -1.54, true).catch(() => {}); bot.activateItem() } catch {}
        // 确认轮询: 离地>=4可能够不着没放出, 40ms就连放; 离地<=3够得着多半已放出,
        // 背包更新慢时急着连放会用空桶把水又装回去(隔离实测), 等200ms确认再决定
        const confirmMs = gdNow >= 4 ? 40 : 200
        for (let waited = 0; waited < confirmMs && !placedOk(); waited += 20) await sleep(20)
        if (placedOk()) break
        // 重扫离地: 还在窗口(>=2)立刻连放, 太低停手不乱放
        const fNow = pos().floored(); gdNow = null
        for (let dy = 1; dy <= 8; dy++) {
          const b = bot.blockAt(fNow.offset(0, -dy, 0))
          if (b && (b.boundingBox === 'block' || b.name === 'water')) { gdNow = dy; break }
        }
        log(`[落地水] 放水尝试${attempt + 1}未确认, 现离地${gdNow}格${gdNow != null && gdNow >= 2 ? '连放' : '太低停手'}`)
        if (gdNow == null || gdNow < 2 || bot.entity.onGround) break
      }
      if (placedOk()) {
        const f2 = pos().floored()
        lastFallAt = Date.now()
        log(`[落地水] ${d.reason} 落点${landing}`)
        placedWater = { x: f2.x, y: srcY, z: f2.z, at: Date.now() }
        lastWaterDrop = { at: Date.now(), vy, groundDist, landing, reclaimed: false }
        log(`[落地水] 水已放出(桶变空桶), 落地回收水源@${placedWater.x},${placedWater.y},${placedWater.z}`)
      }
      fallPlaceBusy = false
    } catch { fallPlaceBusy = false }
  }, 50)
  if (fallTimer.unref) fallTimer.unref()
  // 防苦力怕反射: 7格内立刻疾跑拉开(听声撤退的等价: 实体接近即撤, 不等引线)
  let lastCreeperFleeAt = 0
  const creeperTimer = setInterval(() => {
    try {
      if (!bot.entity || oxygenBusy || reflexBusy || (current && current.name === 'flee') || Date.now() - lastCreeperFleeAt < 4000) return // 氧气/保命flee执行中不抢方向盘, 300ms反射已接管退7格
      const c = Object.values(bot.entities || {}).find(e => e && e.name === 'creeper' && e.position && e.position.distanceTo(pos()) < 7)
      if (!c) return
      lastCreeperFleeAt = Date.now()
      log(`[苦力怕] ${c.position.distanceTo(pos()).toFixed(1)}格<7格, 立刻疾跑退7格外`)
      try { bot.pathfinder.setGoal(null) } catch {}
      const away = pos().minus(c.position); away.y = 0
      const awayDir = away.norm() > 0.01 ? away.normalize() : new Vec3(1, 0, 0)
      bot.lookAt(pos().plus(awayDir.scaled(12)).offset(0, 1.6, 0), true).catch(() => {})
      bot.clearControlStates()
      // 逃跑方向先查落点: 按远离苦力怕的真实方向查2-3格(不用旧yaw, lookAt异步没转完会查错方向)
      const fwdCell = d => pos().offset(awayDir.x * d, 0, awayDir.z * d).floored()
      const fwdSafe = [2, 3].every(d => { const cell = fwdCell(d); const f = bot.blockAt(cell)
        return (f && f.boundingBox === 'block' && !LANDING_HAZARDS.has(f.name)) || landingVerdictAt(cell, { maxHeightDiff: 2 }).verdict.ok })
      if (fwdSafe) {
        sprintKey(true) /*保命/战斗豁免, 饥饿<=6仍禁*/; bot.setControlState('forward', true); bot.setControlState('jump', true)
      } else {
        const sideSafe = dir => { const sgn = dir === 'left' ? 1 : -1
          const cell = pos().offset(-awayDir.z * sgn * 2, 0, awayDir.x * sgn * 2).floored()
          const f = bot.blockAt(cell)
          return (f && f.boundingBox === 'block' && !LANDING_HAZARDS.has(f.name)) || landingVerdictAt(cell, { maxHeightDiff: 2 }).verdict.ok }
        const dir = sideSafe('left') ? 'left' : sideSafe('right') ? 'right' : null
        log(`[苦力怕] 前方落点不安全不盲跳, ${dir ? '侧移' + dir + '拉开' : '四周危险原地潜行'}`)
        if (dir) { sprintKey(true) /*保命/战斗豁免, 饥饿<=6仍禁*/; bot.setControlState(dir, true) } else bot.setControlState('sneak', true)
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
      if (!bot.entity || oxygenBusy || !bot.entity.onGround || Date.now() - lastEdgeStopAt < 1500) return
      if (current && ['bridge', 'pillar', 'sneak', 'mine', 'craft', 'descend'].includes(current.name)) return // descend受控下降自带落点决策, 防掉洞急停会把人钉在崖边走不下去; develop/hunt/collect/flee 也防掉洞: 正式服追羊掉 y36 连死, 深坑急停优先于动作连贯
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
      if (!bot.entity || oxygenBusy) return // 氧气上浮中头顶封堵由氧气逻辑找出口/告急挖, 不双头抢挖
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
  let lastTaskLockLogAt = 0; let taskLockSuppressed = 0 // 任务锁拒绝日志10秒节流(00:17每秒上千次刷爆日志)
  function logTaskLock (msg) {
    const now = Date.now()
    if (now - lastTaskLockLogAt < 10000) { taskLockSuppressed++; return }
    log(msg + (taskLockSuppressed ? ` (10秒内已抑制${taskLockSuppressed}次同类拒绝)` : ''))
    lastTaskLockLogAt = now; taskLockSuppressed = 0
  }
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
    const cdGate = taskCooldownDecision(taskCooldowns, name, args)
    if (cdGate.blocked) { log('[task-lock] ' + cdGate.reason); return result(name, false, cdGate.reason + '(冷却中未执行)') }
    if (reflexBusy && reflexPromise && name === reflexAct) {
      log(`[skill] 保命反射 ${name} 执行中, 重复派发合并, 不并发`)
      return reflexPromise
    }
    // 血/饥饿紧急先保命找食, AI派睡觉只会打断hunt空转等死(2026-12-17血1饥饿5反复sleep教训); 玩家明确指令除外
    if (name === 'sleep' && !(args && args.playerCommand) && bot.entity &&
        ((bot.food != null && bot.food <= 6) || (bot.health != null && bot.health > 0 && bot.health <= 8))) {
      log(`[skill] 拦截 sleep: 血${Math.round(bot.health || 0)}饥饿${bot.food}紧急, 先吃东西/找食保命不睡觉`)
      return result(name, false, `血${Math.round(bot.health || 0)}饥饿${bot.food}紧急, 先保命找食不睡觉`)
    }
    // 保命反射执行中锁定: 普通技能拒绝不排队, 做完保命再重新决策, 不来回跳
    if (reflexBusy && reflexAct && name !== reflexAct && skillPriority(name, args) < 3 && !(args && args.playerCommand)) {
      logTaskLock(`[task-lock] 保命反射 ${reflexAct} 执行中, 锁定做完再切换, 拒绝 ${name} 不排队`)
      return result(name, false, `任务锁定: 保命反射${reflexAct}没做完, ${name}未执行, 做完再重新决策`)
    }
    const decision = dispatchDecision(current && current.name, name, args)
    if (decision === 'duplicate') {
      log(`[skill] ${name} 已在执行, 重复派发合并, 不打断`)
      return current.promise
    }
    if (decision === 'locked') {
      logTaskLock(`[task-lock] ${current.name} 执行中锁定做完再切换, 拒绝 ${name} 不排队`)
      return result(name, false, `任务锁定: ${current.name}没做完, ${name}未执行, 做完/失败/超时后再重新决策`)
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
    const snapBefore = evidenceSnapshot()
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
        recordTaskOutcome(taskCooldowns, name, args, !!r.ok)
        const evidence = evidenceText(snapBefore, evidenceSnapshot())
        behaviorLog(r.ok ? '完成' : '失败', name, `${r.detail} 证据=${evidence}`)
        return result(name, r.ok, r.detail, { verdict: r.verdict, evidence })
      } catch (e) {
        recordTaskOutcome(taskCooldowns, name, args, false)
        if (name === 'go_home') { const mem = loadMemory(); recordGoHomeFailure(mem, args.reason || '回家', '出错: ' + e.message); saveMemory(mem) }
        log(`[skill-error] ${name} ${(e && e.stack || e.message || e).toString().split('\n').slice(0, 3).join(' | ')}`)
        return result(name, false, '出错: ' + e.message,
          { evidence: evidenceText(snapBefore, evidenceSnapshot()) })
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

  return { run, stop, state, catalog: CATALOG, current: () => current, vehicleState: () => checkVehicleState('外部查询'), dismountVehicle }
}

module.exports = { attach, CATALOG,
  _test: { classifyItem, keepCount, depositPlan, inventorySummary, itemsText,
    recordChestInMemory, findChestsForItem, developPlan, mainlineProgress, progressScore, progressAuditDecision, treeColsMerge, axeBootstrapDecision, digLineClear, digGate, digCheck, digDetourSpots, digDetourDecision, pickTierOf, requiredPickTier, pickaxeGateDecision, classifyDeath, deathLesson, mergeLesson, deathThresholds, classifyHitSource, heldKindOf, attackerText, creeperReflexDecision, rangedReflexDecision, coverSpotPick, combatDecision, weaponAttackSpeed, attackCharge, attackChargeWaitMs, critGate, attackMoveDecision, CRIT_CHARGE_MIN, mineMethod, orePickable, ORE_PRIORITY, stoneKitPlan, dryExposedTarget, craftTablePlan, tableSpotPick, dispatchDecision, skillPriority, TASK_STATES, taskStateOf, taskCooldownKey, taskCooldownDecision, recordTaskOutcome, collectWhitelistDecision, stuckWatchdogDecision, chestCategory, CHEST_CATEGORIES, campPlaceOf, hasCampPlace, campBuiltOf, campColumnFlat, campBuiltDecision, campBedOf, recordCampBed, chestStoreDecision, campChestCandidates, emptyCampChestReclaimList, CAMP_CHEST_SLOTS, cookedFoodCount, foodReserveStatus, travelGate, homeStatus, buildGate, protectedSpots, nearHome, mineSitePlan, isProtectedPos, isManMadeBlock, isNaturalDigBlock, mineSupplyGate, mineEntrancePlan, ensureMineRegistry, mineFinishReason, mineLayerPlan, patchMaterial, classifyLeak, leakDecision, patchPriority, MINE_PATCH_MATERIALS, furnaceRecord, furnaceDue, upsertFurnace, fuelCountFor, fuelCapacity, fuelPlan, smeltFuelDecision, furnaceInterruptDecision, cookBatchDecision, leafForageDecision, huntSearchCandidates, huntSearchPick, huntPreySpotPick, huntStepTarget, huntPreyAllowed, huntEmergencyPlan, huntExploreDecision, huntGateDecision, campWoolHuntDecision, reserveWorkGateDecision, reflexResumeDecision, fleeLegPlan, fleeStuckDecision, junkExcess, dropWorthPicking, JUNK_CAPS, stoneCollectFallbackPlan, chestLootPlan, armorScore, armorPlan, enchantLevels, armorContextFrom, armorContextBonus, holdArmorContext, PLACE_CATEGORIES, placeCategoryOf, recordPlace, findPlaces, recordRoute, findRoute, routeGate, woolForBed, cleanChatText, chatCategory, chatGate,
    migrateHome, homeLoopDecision, houseMaterialGate, houseSiteCheck, houseCompleteness, shelterGate, skillTimeoutMs, reflexTimeoutMs, interruptWrapDecision, HOUSE_NEEDS,
    goHomeReasonKey, goHomeCooldown, recordGoHomeFailure, clearGoHomeFailure, valuableHomeReason, collectSearchRadius, GO_HOME_COOLDOWN_MS, VALUABLE_HOME_MIN,
    invDiff, verdictCount, judgeSnapshot, judgeTransfer, evidenceText,
    campClosureDecision, sleepWaitDecision, deathDropClearDecision, deathDropValueDecision, reflexInterruptDecision, deathStreakUpdate, respawnSafetyDecision, oxygenDecision, airExitScore, chooseAirExit, airPocketKind, isDiggableCeiling, OXYGEN_MAX, OXYGEN_TRIGGER, OXYGEN_RECOVER, OXYGEN_EMERGENCY, modeDecision, smoothLookStep, lookAngles, wrapAngle, sprintDecision, followOffset, followStandPoint, CRITICAL_SKILLS, fallVerdict, fallDamageFor, movementsConfig, scanLanding, LANDING_HAZARDS, vehicleStaleDecision, descentDecision, waterDropReflexDecision, waterPlaceableLanding } }
